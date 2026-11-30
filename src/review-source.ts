import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { AppError } from './model.ts';
import { gitLabHttp, gitLabReader, readJsonBody, type GitLabRequest } from './gitlab-client.ts';
import { gitLabObservationOrigin } from './work-stage.ts';

export type ReviewTarget = {
  provider: 'gitlab' | 'gerrit';
  gerritTransport?: 'rest' | 'ssh';
  origin: string;
  project: string;
  number: number;
  url: string;
};

export type ReviewSnapshot = {
  head: string;
  state: 'open' | 'merged' | 'closed';
  commit?: string;
  activityStamp?: string;
  gerritTransport?: 'ssh';
  /** Gerrit project rules are context for the Worker; their neutral states do not schedule a run. */
  submitRequirements?: Record<string, string>;
  facts: Record<string, string>;
};

type Config = {
  gitLabObserverOrigin?: string;
  gerritObserverOrigin?: string;
  gerritSshHost?: string;
};
type JsonObject = Record<string, unknown>;
const invalid = () => new AppError('review-data', '评审服务返回的对象、版本或分页数据不完整。');
const badUrl = () => new AppError('review-url', '需要明确的 HTTPS GitLab MR 或 Gerrit CR 链接。');
function object(v: unknown): JsonObject {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw invalid();
  return v as JsonObject;
}
function array(v: unknown): unknown[] {
  if (!Array.isArray(v)) throw invalid();
  return v;
}
function str(v: unknown): string {
  if (typeof v !== 'string' || !v) throw invalid();
  return v;
}
function id(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) throw invalid();
  return v;
}
function sha(v: unknown): string {
  const s = str(v);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(s)) throw invalid();
  return s;
}
function stateOf(
  v: unknown,
  open: string,
  closed: string,
  merged: string,
): ReviewSnapshot['state'] {
  if (v === open) return 'open';
  if (v === closed) return 'closed';
  if (v === merged) return 'merged';
  throw invalid();
}

export function parseReviewUrl(raw: unknown): ReviewTarget {
  if (
    typeof raw !== 'string' ||
    raw.length > 2048 ||
    !/^https:\/\//u.test(raw) ||
    /[\\\s\u0000-\u001f]/u.test(raw) ||
    /\/(?:\.|%2e){1,2}(?:[/?#]|$)/iu.test(raw)
  )
    throw badUrl();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw badUrl();
  }
  if (url.username || url.password) throw badUrl();
  const gitlab =
    /^\/(.+)\/-\/merge_requests\/([1-9]\d*)(?:\/(?:diffs|commits|pipelines))?\/?$/u.exec(
      url.pathname,
    );
  const gerrit = /^\/c\/(.+)\/\+\/([1-9]\d*)(?:\/[1-9]\d*(?:\/[^?#]*)?)?\/?$/u.exec(url.pathname);
  const match = gitlab ?? gerrit;
  if (!match) throw badUrl();
  const project = match[1],
    number = Number(match[2]);
  if (
    !Number.isSafeInteger(number) ||
    !project.split('/').every((segment) => /^[\w-][\w.-]*$/u.test(segment)) ||
    (gitlab && !project.includes('/'))
  )
    throw badUrl();
  return {
    provider: gitlab ? 'gitlab' : 'gerrit',
    origin: url.origin,
    project,
    number,
    url:
      url.origin +
      (gitlab ? '/' + project + '/-/merge_requests/' : '/c/' + project + '/+/') +
      number,
  };
}
export function reviewUrlInText(text: string, target: ReviewTarget): boolean {
  const urls =
    text.match(/[a-z][a-z\d+.-]*:\/\/[^\s<>"'`()\[\]【】（）「」。，、；：！？]+/giu) ?? [];
  return urls.some((token) => {
    try {
      return parseReviewUrl(token.replace(/[)\].,;:!?}]+$/u, '')).url === target.url;
    } catch {
      return false;
    }
  });
}

function put(facts: Record<string, string>, key: string, text: string) {
  if (Object.hasOwn(facts, key)) throw invalid();
  facts[key] = text;
}

function gitlabIdentity(v: unknown, target: ReviewTarget) {
  const m = object(v);
  if (m.iid !== target.number || m.web_url !== target.url) throw invalid();
  str(m.updated_at);
  const state = stateOf(m.state, 'opened', 'closed', 'merged'),
    head = sha(m.sha);
  let commit: string | undefined;
  if (state === 'merged') {
    // The source SHA alone does not identify the result of a merge or squash.
    commit = sha(m.merge_commit_sha ?? m.squash_commit_sha);
  }
  return { head, state, ...(commit ? { commit } : {}) };
}
function gitlabFacts(m: JsonObject, head: string, facts: Record<string, string>) {
  if (m.detailed_merge_status === 'requested_changes')
    put(facts, 'mr:requested-changes', 'GitLab requests changes on ' + head);
  if (m.head_pipeline != null) {
    const p = object(m.head_pipeline);
    const revision = sha(p.sha),
      status = str(p.status);
    if (revision === head && status === 'failed')
      put(facts, 'pipeline:' + id(p.id), 'GitLab pipeline ' + p.id + ' failed on ' + head);
  }
}
function gitlabDiscussion(item: unknown, own: string | undefined, facts: Record<string, string>) {
  const d = object(item),
    thread = str(d.id),
    notes = array(d.notes).map(object);
  if (!notes.length) throw invalid();
  if (notes[0].resolvable === true && notes[0].resolved === true) return;
  for (const note of notes) {
    const n = id(note.id);
    if (typeof note.system !== 'boolean') throw invalid();
    if (note.system) continue;
    const author = object(note.author),
      authorId = id(author.id);
    if (String(authorId) === own || note.resolved === true) continue;
    if (note.resolvable === true && typeof note.resolved !== 'boolean') throw invalid();
    const position = note.position ? object(note.position) : undefined;
    const file =
      position?.old_line && !position.new_line
        ? position.old_path
        : (position?.new_path ?? position?.old_path);
    const anchor = position
      ? [file, position.new_line ?? position.old_line, position.head_sha].filter(Boolean).join(':')
      : '';
    const who = author.username ?? author.name ?? authorId;
    put(
      facts,
      'note:' + n,
      `GitLab discussion ${thread}, note ${n}, ${who} (#${authorId}) ${anchor}\n${str(note.body)}`,
    );
  }
}

async function gitlabSnapshot(
  target: ReviewTarget,
  signal: AbortSignal,
  read: GitLabRequest,
  own?: string,
): Promise<ReviewSnapshot> {
  const base =
    '/api/v4/projects/' + encodeURIComponent(target.project) + '/merge_requests/' + target.number;
  const get = async (path: string) => {
    const res = await read(path, signal);
    signal.throwIfAborted();
    if (res.code !== 200)
      throw new AppError('review-read', `无可用的 GitLab 评审读回（${res.code}）。`);
    return res;
  };
  const first = object((await get(base)).data);
  const identity = gitlabIdentity(first, target);
  const facts: Record<string, string> = {};
  if (identity.state !== 'open') return { ...identity, facts };
  const firstStatus: Record<string, string> = {};
  gitlabFacts(first, identity.head, firstStatus);
  Object.assign(facts, firstStatus);
  const discussionsPath = base + '/discussions';
  const seen = new Set<string>();
  for (let page = 1; ; page++) {
    if (page > 20) throw new AppError('review-size', '讨论分页超过单次完整读取上限。');
    const path = discussionsPath + '?per_page=100&page=' + page;
    const res = await get(path),
      rows = array(res.data);
    if (rows.length > 100) throw invalid();
    for (const row of rows) {
      const key = str(object(row).id);
      if (seen.has(key)) throw invalid();
      seen.add(key);
      gitlabDiscussion(row, own, facts);
    }
    const nextLink = res.link
      ?.split(/,(?=\s*<)/u)
      .find((l) => /;\s*rel=(?:"next"|next)(?:\s*;|\s*$)/iu.test(l));
    if (nextLink) {
      const match = /<([^>]+)>/u.exec(nextLink);
      if (!match) throw invalid();
      const next = new URL(match[1], target.origin);
      if (
        next.origin !== target.origin ||
        next.username ||
        next.password ||
        (decodeURIComponent(next.pathname) !== decodeURIComponent(discussionsPath) &&
          !(
            Number.isSafeInteger(first.project_id) &&
            next.pathname ===
              '/api/v4/projects/' +
                first.project_id +
                '/merge_requests/' +
                target.number +
                '/discussions'
          )) ||
        next.searchParams.get('page') !== String(page + 1)
      )
        throw invalid();
    }
    if (res.nextPage !== undefined) {
      if (res.nextPage === '') {
        if (nextLink) throw invalid();
        break;
      }
      if (res.nextPage !== String(page + 1)) throw invalid();
    } else if (!nextLink && rows.length < 100) break;
    if (!rows.length) throw invalid();
  }
  const end = object((await get(base)).data),
    after = gitlabIdentity(end, target);
  const endFacts: Record<string, string> = {};
  gitlabFacts(end, after.head, endFacts);
  if (
    after.head !== identity.head ||
    after.state !== identity.state ||
    first.updated_at !== end.updated_at ||
    first.user_notes_count !== end.user_notes_count ||
    JSON.stringify(endFacts) !== JSON.stringify(firstStatus)
  )
    throw new AppError('review-stale', '读取讨论期间 MR 或流水线已更新，稍后重新读取。');
  return { ...identity, activityStamp: str(end.updated_at), facts };
}

function gerritIdentity(v: unknown, target: ReviewTarget) {
  const d = object(v);
  if (d.project !== target.project || d._number !== target.number) throw invalid();
  str(d.updated);
  const state = stateOf(d.status, 'NEW', 'ABANDONED', 'MERGED'),
    head = sha(d.current_revision);
  const rev = object(object(d.revisions)[head]);
  return { state, head, patch: id(rev._number) };
}
function account(v: unknown) {
  const a = object(v),
    n = id(a._account_id);
  return {
    id: n,
    name: String(a.username ?? a.name ?? n),
    service: array(a.tags ?? []).includes('SERVICE_USER'),
  };
}
// ChangeMessageInfo.message prefixes free text with a generated voting line and comment count.
function gerritMessageBody(message: string): string {
  return message
    .replace(/^Patch Set \d+:(?:\s*(?:[\w.-]+[+-]\d+|-[\w.-]+))*[ \t]*(?:\r?\n|$)/u, '')
    .replace(/^(?:\s*\(\d+ comments?\)\s*)/u, '')
    .trim();
}
function gerritFacts(
  d: JsonObject,
  patch: number,
  own: string | undefined,
  facts: Record<string, string>,
) {
  const requirements = Object.fromEntries(
    array(d.submit_requirements ?? []).map((raw) => {
      const requirement = object(raw);
      return [str(requirement.name), str(requirement.status)] as const;
    }),
  );
  for (const [name, label] of Object.entries(object(d.labels))) {
    const detail = object(label);
    // DETAILED_LABELS supplies the voter list whenever votes exist.
    if (detail.all == null && (detail.rejected || detail.disliked)) throw invalid();
    for (const entry of array(detail.all ?? [])) {
      const vote = object(entry);
      if (vote.value === undefined) continue;
      if (typeof vote.value !== 'number' || !Number.isInteger(vote.value)) throw invalid();
      if (vote.value >= 0) continue;
      const a = account(vote);
      // A negative CI vote still matters even for the configured review account.
      put(
        facts,
        'vote:' + name + ':' + a.id,
        `${name} ${vote.value} by ${a.name} (#${a.id}) on patchset ${patch}. Submit requirements: ${requirements[name] ?? 'see project submit requirements'}`,
      );
    }
  }
  for (const raw of array(d.messages ?? [])) {
    const m = object(raw);
    if (!m.author || String(m.tag ?? '').startsWith('autogenerated:gerrit:')) continue;
    const a = account(m.author);
    const message = str(m.message);
    if (
      a.service &&
      typeof m._revision_number === 'number' &&
      m._revision_number < patch &&
      /^Patch Set \d+:[^\n]*\bVerified[+-]\d+/u.test(message)
    )
      continue;
    const body = gerritMessageBody(message);
    if (String(a.id) === own || !body) continue;
    put(
      facts,
      'message:' + str(m.id),
      `Gerrit message ${m.id}, ${a.name} (#${a.id}), patchset ${m._revision_number ?? '?'}\n${body}`,
    );
  }
  return requirements;
}

function gerritComments(data: unknown, own: string | undefined, facts: Record<string, string>) {
  const entries = new Map<string, { file: string; c: JsonObject }>();
  for (const [file, rows] of Object.entries(object(data)))
    for (const raw of array(rows)) {
      const c = object(raw),
        key = str(c.id);
      if (entries.has(key)) throw invalid();
      entries.set(key, { file, c });
    }
  const roots = new Map<string, string>(),
    open = new Map<string, JsonObject>();
  for (const [key, { c }] of entries) {
    const path = new Set<string>();
    let current = key;
    while (!roots.has(current)) {
      if (path.has(current)) throw invalid();
      path.add(current);
      const found = entries.get(current);
      if (!found) throw invalid();
      if (!found.c.in_reply_to) break;
      current = str(found.c.in_reply_to);
    }
    const root = roots.get(current) ?? current;
    for (const member of path) roots.set(member, root);
    if (c.unresolved !== undefined && typeof c.unresolved !== 'boolean') throw invalid();
    const last = open.get(root);
    const timestamp = str(c.updated);
    if (!last || timestamp >= str(last.updated)) open.set(root, c);
  }
  for (const [key, { file, c }] of entries) {
    const root = roots.get(key)!;
    if (open.get(root)?.unresolved !== true) continue;
    const a = account(c.author),
      patch = id(c.patch_set);
    if (String(a.id) === own || String(c.tag ?? '').startsWith('autogenerated:gerrit:')) continue;
    put(
      facts,
      'comment:' + key,
      `Gerrit thread ${root}, comment ${key}, ${a.name} (#${a.id}), patchset ${patch} ${file}:${c.line ?? 'file'}${c.side === 'PARENT' ? ' (parent ' + (c.parent ?? 1) + ')' : ''}\n${str(c.message)}`,
    );
  }
}
async function gerritSnapshot(
  target: ReviewTarget,
  signal: AbortSignal,
  request: typeof fetch,
  own?: string,
): Promise<ReviewSnapshot> {
  const user = process.env.SUPER_BOT_GERRIT_USER,
    token = process.env.SUPER_BOT_GERRIT_TOKEN;
  if (Boolean(user) !== Boolean(token) || user?.includes(':'))
    throw new AppError('review-auth', 'Gerrit 读取用户名和 HTTP token 需要成对配置。');
  const base =
    target.origin +
    (user ? '/a' : '') +
    '/changes/' +
    encodeURIComponent(target.project) +
    '~' +
    target.number;
  const get = async (path: string) => {
    const res = await request(base + path, {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      headers: {
        Accept: 'application/json',
        ...(user
          ? { Authorization: 'Basic ' + Buffer.from(user + ':' + token).toString('base64') }
          : {}),
      },
    });
    if (res.status !== 200) {
      void res.body?.cancel().catch(() => {});
      throw new AppError('review-read', `Gerrit 评审读取失败（HTTP ${res.status}）。`);
    }
    return object(await readJsonBody(res, ")]}'\n").catch(() => undefined));
  };
  const detail =
    '/detail?o=CURRENT_REVISION&o=DETAILED_LABELS&o=DETAILED_ACCOUNTS&o=MESSAGES&o=SUBMIT_REQUIREMENTS';
  const first = await get(detail),
    { head, state, patch } = gerritIdentity(first, target);
  const facts: Record<string, string> = {};
  // Gerrit attests the submitted patch set; the destination merge commit may be different.
  if (state !== 'open') return { head, state, facts };
  gerritComments(await get('/comments'), own, facts);
  const end = await get(detail),
    after = gerritIdentity(end, target);
  if (after.head !== head || after.state !== state || first.updated !== end.updated)
    throw new AppError('review-stale', '读取讨论期间 CR 已更新，稍后重新读取。');
  const submitRequirements = gerritFacts(end, patch, own, facts);
  return {
    head,
    state,
    activityStamp: str(end.updated),
    facts,
    ...(Object.keys(submitRequirements).length ? { submitRequirements } : {}),
  };
}

const sshExec = promisify(execFile);
async function runGerritQuery(args: string[], signal: AbortSignal) {
  try {
    // SSH may inherit SendEnv rules from the local config.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          !key.startsWith('SUPER_BOT_') &&
          !['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN', 'CI_JOB_TOKEN'].includes(key),
      ),
    );
    const { stdout } = await sshExec('ssh', args, {
      cwd: '/',
      env: { ...env, LC_ALL: 'C' },
      encoding: 'utf8',
      timeout: 12_000,
      killSignal: 'SIGKILL',
      maxBuffer: 1024 * 1024,
      signal,
    });
    return stdout;
  } catch (error) {
    signal.throwIfAborted();
    const failed = error as { code?: number; stderr?: string };
    const unreachable =
      failed.code === 255 &&
      /^ssh: connect to host .+ port \d+: (?:Connection refused|Connection timed out|Operation timed out|No route to host)$/m.test(
        failed.stderr ?? '',
      );
    throw new AppError(
      unreachable ? 'review-ssh-connect' : 'review-ssh',
      'Gerrit SSH 查询失败，请核对 SSH 主机、已知主机指纹、账号权限和 ssh-agent。',
    );
  }
}

function sshReviewer(value: unknown, bound: boolean) {
  const a = object(value);
  const identity =
    a.accountId != null ? String(id(a.accountId)) : str(a.username ?? a.email ?? a.name);
  return {
    identity,
    name: str(a.username ?? a.name ?? a.email ?? identity),
    own:
      bound &&
      ((a.accountId != null && identity === process.env.SUPER_BOT_GERRIT_REVIEW_ACCOUNT_ID) ||
        (typeof a.username === 'string' &&
          a.username === process.env.SUPER_BOT_GERRIT_REVIEW_USERNAME)),
  };
}

function sameSshChange(url: unknown, target: ReviewTarget): boolean {
  if (typeof url !== 'string') return false;
  const expected = [
    target.url,
    target.origin + '/' + target.number,
    target.origin + '/c/' + target.number,
    target.origin + '/#/c/' + target.number,
  ];
  return expected.includes(url.replace(/\/$/u, ''));
}

// The SSH query format exposes published comments without a thread resolution flag.
async function gerritSshSnapshot(
  target: ReviewTarget,
  alias: string | undefined,
  bound: boolean,
  signal: AbortSignal,
  query = runGerritQuery,
): Promise<ReviewSnapshot> {
  const hostname = alias ?? new URL(target.origin).hostname;
  if (
    !/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?(?:[A-Za-z0-9][A-Za-z0-9_.-]*|\[[a-f0-9:]+\])$/i.test(
      hostname,
    )
  )
    throw new AppError('review-ssh-host', '请填写本机 SSH 主机别名或 user@host。');
  const options = [
    '-nT',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=4',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'ForwardAgent=no',
  ];
  const command = [
    '--',
    hostname,
    'gerrit',
    'query',
    '--format=JSON',
    '--current-patch-set',
    '--patch-sets',
    '--comments',
    '--submit-records',
    '--',
    'change:' + target.number,
  ];
  // OpenSSH reports 22 for both an explicit Port 22 and its built-in default.
  // Prefer Gerrit's standard port in that case, then try native 22 only if it was unreachable.
  const effective = alias ? '' : await query(['-G', '--', hostname], signal);
  const useGerritPort =
    /^port 22$/m.test(effective) && effective.split('\n').includes('hostname ' + hostname);
  let output: string;
  if (useGerritPort) {
    try {
      output = await query([...options, '-p', '29418', ...command], signal);
    } catch (error) {
      if (!(error instanceof AppError && error.code === 'review-ssh-connect')) throw error;
      signal.throwIfAborted();
      output = await query([...options, ...command], signal);
    }
  } else {
    output = await query([...options, ...command], signal);
  }
  const lines = output.trim().split('\n');
  if (lines.length !== 2) throw invalid();
  const row = object(JSON.parse(lines[0])),
    stats = object(JSON.parse(lines[1]));
  if (
    stats.type !== 'stats' ||
    stats.rowCount !== 1 ||
    stats.moreChanges === true ||
    !sameSshChange(row.url, target) ||
    row.project !== target.project ||
    String(row.number) !== String(target.number)
  )
    throw invalid();
  const revision = object(row.currentPatchSet),
    head = sha(revision.revision),
    state = stateOf(row.status, 'NEW', 'ABANDONED', 'MERGED'),
    facts: Record<string, string> = {};
  if (state !== 'open') return { gerritTransport: 'ssh', head, state, facts };
  const patches = array(row.patchSets).map(object);
  if (!patches.some((p) => p.revision === head && p.number === revision.number)) throw invalid();
  const patch = id(Number(revision.number));
  for (const raw of array(revision.approvals ?? [])) {
    const vote = object(raw),
      label = str(vote.type),
      score = String(vote.value);
    if (!/^-?\d+$/u.test(score)) throw invalid();
    if (Number(score) >= 0) continue;
    const actor = sshReviewer(vote.by, bound);
    put(
      facts,
      'vote:' + label + ':' + actor.identity,
      label + ' ' + score + ' by ' + actor.name + ' on patchset ' + patch,
    );
  }
  // Older SSH formats omit UUIDs. Count identical occurrences without depending on response order.
  const occurrences = new Map<string, number>();
  const addComment = (kind: string, coords: unknown[], body: string, label: string) => {
    const hash = createHash('sha256')
      .update(JSON.stringify([...coords, body]))
      .digest('hex');
    const count = (occurrences.get(hash) ?? 0) + 1;
    occurrences.set(hash, count);
    facts[kind + ':' + hash + ':' + count] = label + '\n' + body;
  };
  for (const raw of array(row.comments ?? [])) {
    const m = object(raw),
      message = str(m.message),
      body = gerritMessageBody(message);
    if (!body || /^Uploaded patch set \d+\.?$/iu.test(body)) continue;
    const header = /^Patch Set (\d+):([^\n]*)/u.exec(message);
    if (
      header &&
      Number(header[1]) < patch &&
      /\bVerified[+-]\d+/u.test(header[2]) &&
      /^Build (?:failed|successful|succeeded|started|aborted)\b/iu.test(body)
    )
      continue;
    const actor = sshReviewer(m.reviewer, bound);
    if (!actor.own)
      addComment(
        'message',
        [actor.identity, id(m.timestamp), header?.[1]],
        body,
        'Gerrit message by ' + actor.name + (header ? ', patchset ' + header[1] : ''),
      );
  }
  for (const p of patches) {
    const n = id(Number(p.number));
    for (const raw of array(p.comments ?? [])) {
      const c = object(raw),
        actor = sshReviewer(c.reviewer, bound),
        file = str(c.file),
        body = str(c.message);
      if (actor.own) continue;
      const label =
        'Gerrit published comment (resolution unknown), ' +
        actor.name +
        ', patchset ' +
        n +
        ' ' +
        file +
        ':' +
        (c.line ?? 'file');
      if (c.id != null) {
        const uuid = str(c.id);
        put(facts, 'comment:' + uuid, label + ' (id ' + uuid + ')\n' + body);
      } else addComment('comment', [n, file, c.line ?? null, actor.identity], body, label);
    }
  }
  const rules: Record<string, string> = {};
  for (const [index, raw] of array(row.submitRecords ?? []).entries()) {
    const record = object(raw),
      status = str(record.status);
    rules['submit record ' + (index + 1)] = status;
    for (const item of array(record.labels ?? [])) {
      const label = object(item);
      rules['record ' + (index + 1) + ' / ' + str(label.label)] = str(label.status);
    }
    for (const item of array(record.requirements ?? [])) {
      const requirement = object(item);
      rules['record ' + (index + 1) + ' / ' + str(requirement.type)] = str(
        requirement.fallbackText,
      );
    }
  }
  return {
    gerritTransport: 'ssh',
    state,
    head,
    facts,
    activityStamp: String(id(row.lastUpdated)),
    ...(Object.keys(rules).length ? { submitRequirements: rules } : {}),
  };
}

export async function readReview(
  target: ReviewTarget,
  config: Config,
  signal: AbortSignal,
  io: { gitlab?: GitLabRequest; request?: typeof fetch; ssh?: typeof runGerritQuery } = {},
): Promise<ReviewSnapshot> {
  const parsed = parseReviewUrl(target.url);
  if (
    parsed.url !== target.url ||
    parsed.origin !== target.origin ||
    parsed.project !== target.project ||
    parsed.provider !== target.provider ||
    parsed.number !== target.number
  )
    throw badUrl();
  signal.throwIfAborted();
  let snapshot: ReviewSnapshot;
  if (target.provider === 'gitlab') {
    const own =
      gitLabObservationOrigin(config.gitLabObserverOrigin) === target.origin
        ? process.env.SUPER_BOT_GITLAB_REVIEW_ACCOUNT_ID
        : undefined;
    const read =
      io.gitlab ??
      (await gitLabReader(
        target.origin,
        config.gitLabObserverOrigin,
        signal,
        gitLabHttp(target.origin, undefined, io.request),
      ));
    snapshot = await gitlabSnapshot(target, signal, read, own);
  } else {
    const bound = gitLabObservationOrigin(config.gerritObserverOrigin) === target.origin;
    if (
      !bound &&
      (config.gerritObserverOrigin || config.gerritSshHost || target.gerritTransport === 'rest')
    )
      throw new AppError(
        'review-origin',
        '此 Gerrit 来源与配置不匹配。专用 SSH 别名或旧 REST 跟进需要绑定对应的 HTTPS 实例。',
      );
    const useSsh = target.gerritTransport
      ? target.gerritTransport === 'ssh'
      : !bound ||
        !!config.gerritSshHost ||
        !(process.env.SUPER_BOT_GERRIT_USER || process.env.SUPER_BOT_GERRIT_TOKEN);
    snapshot = useSsh
      ? await gerritSshSnapshot(target, config.gerritSshHost, bound, signal, io.ssh)
      : await gerritSnapshot(
          target,
          signal,
          io.request ?? fetch,
          process.env.SUPER_BOT_GERRIT_REVIEW_ACCOUNT_ID,
        );
  }
  if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > 100_000)
    throw new AppError('review-size', '评审资料超过单次完整读取上限，请缩小讨论或由本人核对。');
  signal.throwIfAborted();
  return snapshot;
}
