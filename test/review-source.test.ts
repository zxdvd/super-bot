import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError } from '../src/model.ts';
import { parseReviewUrl, readReview, reviewUrlInText } from '../src/review-source.ts';
import { gitLabHttp, type GitLabReply } from '../src/gitlab-client.ts';

const gitlab = parseReviewUrl('https://lab.example/team/sub/app/-/merge_requests/14');
const gerrit = {
  ...parseReviewUrl('https://cr.example/c/team/app/+/37'),
  gerritTransport: 'rest' as const,
};
const config = { gitLabObserverOrigin: gitlab.origin, gerritObserverOrigin: gerrit.origin };
const head = 'a'.repeat(40);
const nextHead = 'b'.repeat(40);
const signal = new AbortController().signal;
const mr = {
  iid: 14,
  project_id: 29,
  web_url: gitlab.url,
  sha: head,
  state: 'opened',
  updated_at: '2026-01-01T00:00:00Z',
  user_notes_count: 5,
};
const change = {
  project: 'team/app',
  _number: 37,
  current_revision: head,
  revisions: { [head]: { _number: 3 } },
  status: 'NEW',
  updated: '2026-01-01 00:00:00.000000000',
  labels: {},
  messages: [],
  submit_requirements: [],
};
const account = { _account_id: 7, name: 'Review Human' };
const gitBase = '/api/v4/projects/team%2Fsub%2Fapp/merge_requests/14';
const json = (data: unknown): GitLabReply => ({ code: 200, data });
const note = (id: number, body: string, extra: Record<string, unknown> = {}) => ({
  id,
  body,
  system: false,
  author: { id: 7, username: 'reviewer' },
  ...extra,
});
const discussion = (id: string, ...notes: unknown[]) => ({ id, notes });
const comment = (id: string, message: string, extra: Record<string, unknown> = {}) => ({
  id,
  message,
  author: account,
  patch_set: 2,
  line: 17,
  updated: '2026-01-01 00:00:00.000000000',
  unresolved: true,
  ...extra,
});

async function gitRead(...replies: GitLabReply[]) {
  return readReview(gitlab, config, signal, {
    gitlab: async (path, _, method = 'GET') => {
      assert.equal(method, 'GET');
      assert.ok(path === gitBase || path.startsWith(gitBase + '/discussions?per_page=100&page='));
      const reply = replies.shift();
      assert.ok(reply, 'unexpected additional request');
      return reply;
    },
  });
}
async function crRead(detail: unknown, comments: unknown, end = detail) {
  const sequence = [detail, comments, end];
  return readReview(gerrit, config, signal, {
    request: async (url, options) => {
      assert.equal(options?.method, 'GET');
      assert.equal(options?.redirect, 'error');
      const p = new URL(String(url));
      assert.equal(p.origin, gerrit.origin);
      const auth = Boolean(process.env.SUPER_BOT_GERRIT_USER);
      assert.equal(
        p.pathname,
        (auth ? '/a' : '') +
          '/changes/team%2Fapp~37/' +
          (sequence.length === 2 ? 'comments' : 'detail'),
      );
      const data = sequence.shift();
      assert.ok(data);
      return new Response(")]}'\n" + JSON.stringify(data));
    },
  });
}
function withEnv(t: { after: (fn: () => void) => unknown }, key: string, v: string) {
  const old = process.env[key];
  process.env[key] = v;
  t.after(() => {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
  });
}

test('exact review URLs canonicalize Markdown, Chinese punctuation, fragments and Gerrit patchset/file links', () => {
  assert.equal(parseReviewUrl(gerrit.url + '/2/src/app.ts#12').url, gerrit.url);
  assert.equal(parseReviewUrl(gitlab.url + '/diffs?view=inline#note_47').url, gitlab.url);
  assert.equal(
    reviewUrlInText(
      '请继续跟进：[' + '代码审查' + '](' + gerrit.url + '/3/x.ts#18)，合并后告诉我。',
      gerrit,
    ),
    true,
  );
  assert.equal(reviewUrlInText('【' + gitlab.url + '】，请继续', gitlab), true);
  for (const raw of [
    'http://evil/redirect?to=' + gerrit.url,
    gerrit.url + '2',
    gerrit.url.replace('team/app', 'other/app'),
    gerrit.url.replace('cr.example', 'cr.example.evil'),
    gerrit.url + '-unrelated',
  ])
    assert.equal(reviewUrlInText(raw, gerrit), false, raw);
  for (const raw of [
    null,
    'http://lab.example/a/b/-/merge_requests/3',
    'https://secret@cr.example/c/team/app/+/37',
    gerrit.url.replace('team/app', 'x/.%2e/team/app'),
    gerrit.url + '/not-a-patch',
    gitlab.url.replace('14', '999999999999999999'),
  ])
    assert.throws(() => parseReviewUrl(raw));
});

test('GitLab takes every page, preserves discussion/revision/line and excludes resolved, own and system traffic', async (t) => {
  withEnv(t, 'SUPER_BOT_GITLAB_REVIEW_ACCOUNT_ID', '9');
  const first = {
    ...mr,
    head_pipeline: { id: 36, sha: head, status: 'failed' },
    detailed_merge_status: 'requested_changes',
  };
  const page1 = json([
    discussion(
      't1',
      note(1, 'check the edge', {
        resolvable: true,
        resolved: false,
        position: { new_path: 'src/app.ts', new_line: 15, head_sha: head },
      }),
      note(2, 'on it', { author: { id: 9 } }),
    ),
    discussion('t2', note(3, 'resolved', { resolvable: true, resolved: true })),
    discussion('t3', note(4, 'added a commit', { system: true })),
  ]);
  const page2 = json([
    discussion(
      't4',
      note(5, 'second page', { author: { id: 12, bot: true, username: 'lint-review' } }),
    ),
  ]);
  const res = await gitRead(
    json(first),
    {
      ...page1,
      nextPage: '2',
      link:
        '<' +
        gitlab.origin +
        '/api/v4/projects/29/merge_requests/14/discussions?page=2>; rel="next"',
    },
    { ...page2, nextPage: '' },
    json(first),
  );
  assert.deepEqual(Object.keys(res.facts).sort(), [
    'mr:requested-changes',
    'note:1',
    'note:5',
    'pipeline:36',
  ]);
  assert.match(res.facts['note:1'], /t1.*reviewer.*src\/app\.ts:15.*\ncheck the edge/);
  assert.ok(res.facts['note:1'].includes(head));
  assert.equal(res.head, head);
});

test('GitLab fails the whole read on an incomplete page, wrong identity, or concurrent update', async () => {
  const first = json(mr);
  const page = json([discussion('t1', note(1, 'first'))]);
  for (const replies of [
    [first, { ...page, nextPage: '2' }, { code: 403 }],
    [first, { ...page, nextPage: '3' }],
    [first, { ...page, link: '<https://another.example/x?page=2>; rel="next"' }],
    [first, { ...page, nextPage: '2' }, page],
    [first, json([{ id: 't1' }])],
    [first, page, json({ ...mr, sha: nextHead })],
    [first, page, json({ ...mr, updated_at: 'later' })],
    [json({ ...mr, web_url: gitlab.url + '5' })],
  ])
    await assert.rejects(gitRead(...replies));
  const stalePipeline = { ...mr, head_pipeline: { sha: nextHead, id: 4, status: 'failed' } };
  assert.deepEqual((await gitRead(json(stalePipeline), json([]), json(stalePipeline))).facts, {});
  assert.deepEqual(await gitRead(json({ ...mr, state: 'merged', squash_commit_sha: nextHead })), {
    head,
    state: 'merged',
    commit: nextHead,
    facts: {},
  });
  await assert.rejects(gitRead(json({ ...mr, state: 'merged' })));
});

test('Gerrit distinguishes vote-only negatives, change messages and unresolved feedback across patchsets', async (t) => {
  withEnv(t, 'SUPER_BOT_GERRIT_REVIEW_ACCOUNT_ID', '9');
  const person = (id: string, message: string, extra: Record<string, unknown> = {}) => ({
    id,
    message,
    author: account,
    _revision_number: 3,
    ...extra,
  });
  const detail = {
    ...change,
    labels: {
      'Code-Review': {
        all: [
          { ...account, value: -1 },
          { _account_id: 8, value: 1 },
        ],
      },
    },
    submit_requirements: [{ name: 'Code-Review', status: 'UNSATISFIED' }],
    messages: [
      person('v', 'Patch Set 3: Code-Review-1'),
      person('p', 'Patch Set 3: Code-Review+1'),
      person('old-ci', 'Patch Set 2: Verified-1\n\nBuild failed.', {
        _revision_number: 2,
        author: { ...account, tags: ['SERVICE_USER'] },
      }),
      person('n', 'Patch Set 3:\n\n(1 comment)'),
      person('automation', 'Check static analysis results.', {
        author: { ...account, tags: ['SERVICE_USER'] },
        tag: 'autogenerated:lint:report',
      }),
      person('q', 'Patch Set 3: Code-Review-1\n\nExplain the concurrency boundary.'),
      person('self', 'Done.', { author: { _account_id: 9 } }),
      person('meta', 'Uploaded patch set.', { tag: 'autogenerated:gerrit:newPatchSet' }),
    ],
  };
  const comments = {
    'src/old.ts': [
      comment('open', 'check old code'),
      comment('own', 'working', {
        in_reply_to: 'open',
        patch_set: 3,
        author: { _account_id: 9 },
        updated: '2026-01-02 00:00:00.000000000',
      }),
      comment('done', 'already fixed'),
      comment('resolved', 'resolved', {
        in_reply_to: 'done',
        patch_set: 3,
        unresolved: false,
        updated: '2026-01-02 00:00:00.000000000',
      }),
    ],
  };
  const res = await crRead(detail, comments);
  assert.deepEqual(Object.keys(res.facts).sort(), [
    'comment:open',
    'message:automation',
    'message:q',
    'vote:Code-Review:7',
  ]);
  assert.match(
    res.facts['comment:open'],
    /thread open.*patchset 2 src\/old\.ts:17\ncheck old code/,
  );
  assert.match(res.facts['vote:Code-Review:7'], /Code-Review -1.*patchset 3.*UNSATISFIED/);
  const quiet = {
    ...detail,
    submit_requirements: [...detail.submit_requirements, { name: 'Other', status: 'SATISFIED' }],
    messages: [...detail.messages, person('plus', 'Patch Set 3: Verified+1')],
  };
  assert.deepEqual((await crRead(quiet, comments)).facts, res.facts);
  const projectRule = await crRead(
    { ...detail, submit_requirements: [{ name: 'Ready-To-Submit', status: 'UNSATISFIED' }] },
    comments,
  );
  assert.deepEqual(projectRule.submitRequirements, { 'Ready-To-Submit': 'UNSATISFIED' });
  assert.deepEqual(Object.keys(projectRule.facts), Object.keys(res.facts));
  const edited = await crRead(detail, { 'src/old.ts': [comment('open', 'revised')] });
  assert.notEqual(edited.facts['comment:open'], res.facts['comment:open']);
  assert.deepEqual(await crRead({ ...change, status: 'MERGED' }, {}), {
    state: 'merged',
    head,
    facts: {},
  });
  assert.deepEqual(await crRead({ ...change, status: 'ABANDONED' }, {}), {
    state: 'closed',
    head,
    facts: {},
  });
});

test('Gerrit refuses malformed thread chains, inconsistent/oversized/incomplete snapshots and wrong origins', async () => {
  for (const [detail, comments, end] of [
    [change, { f: [comment('a', 'broken', { in_reply_to: 'missing' })] }, change],
    [change, { f: [comment('a', 'cycle', { in_reply_to: 'a' })] }, change],
    [change, {}, { ...change, updated: 'later' }],
    [
      change,
      {},
      { ...change, current_revision: nextHead, revisions: { [nextHead]: { _number: 4 } } },
    ],
    [change, {}, { ...change, labels: { Verified: { rejected: account } } }],
    [change, { f: [comment('a', 'n'.repeat(100_001))] }, change],
  ]) {
    await assert.rejects(crRead(detail, comments, end));
  }
  let calls = 0;
  const request = async () => {
    calls++;
    return new Response('[]');
  };
  await assert.rejects(
    readReview(gerrit, { gerritObserverOrigin: 'https://other.example' }, signal, { request }),
  );
  await assert.rejects(
    readReview({ ...gerrit, project: 'other/app' }, config, signal, { request }),
  );
  assert.equal(calls, 0);
  await assert.rejects(readReview(gerrit, config, signal, { request }));
  assert.equal(calls, 1);
});
test('readers use read-only bounded requests and expose GitLab pagination headers', async (t) => {
  withEnv(t, 'SUPER_BOT_GERRIT_USER', 'review-account');
  withEnv(t, 'SUPER_BOT_GERRIT_TOKEN', 'fixture-token');
  await assert.rejects(
    readReview(gerrit, config, signal, {
      request: async (url, opts) => {
        assert.ok(String(url).startsWith(gerrit.origin + '/a/changes/'));
        assert.equal(opts?.redirect, 'error');
        assert.equal(opts?.method, 'GET');
        assert.equal(
          new Headers(opts?.headers).get('authorization'),
          'Basic ' + Buffer.from('review-account:fixture-token').toString('base64'),
        );
        return new Response('', { status: 401 });
      },
    }),
    /401/,
  );
  const read = gitLabHttp(gitlab.origin, 'test-token', async (_, options) => {
    assert.equal(options?.method, 'GET');
    assert.equal(options?.redirect, 'error');
    return new Response('[]', { headers: { 'x-next-page': '2', link: '<more>; rel="next"' } });
  });
  assert.deepEqual(await read(gitBase + '/discussions', signal), {
    code: 200,
    data: [],
    nextPage: '2',
    link: '<more>; rel="next"',
  });
});

test('SSH uses one scoped noninteractive query; handles votes, old published comments and missing resolution', async (t) => {
  withEnv(t, 'SUPER_BOT_GERRIT_REVIEW_USERNAME', 'worker');
  const target = parseReviewUrl(gerrit.url);
  const reviewer = { username: 'dev', accountId: 12 },
    changeMessage = { reviewer, message: 'Patch Set 3: Code-Review-1', timestamp: 20 };
  const inline = { file: 'api.md', line: 4, reviewer, message: 'document the flag' };
  const row = {
    number: 37,
    url: target.url,
    project: target.project,
    status: 'NEW',
    lastUpdated: 90,
    currentPatchSet: {
      number: 3,
      revision: head,
      approvals: [{ type: 'Code-Review', value: '-1', by: reviewer }],
    },
    patchSets: [
      { number: 3, revision: head },
      {
        number: 2,
        revision: nextHead,
        comments: [inline, { ...inline, reviewer: { username: 'worker' } }],
      },
    ],
    comments: [changeMessage, { ...changeMessage, message: 'One more check' }],
    submitRecords: [{ status: 'NOT_READY', labels: [{ label: 'Code-Review', status: 'REJECT' }] }],
  };
  const stats = { type: 'stats', rowCount: 1, moreChanges: false };
  const read = (record: unknown, trail: unknown = stats, alias = 'review-work') =>
    readReview(target, { ...config, gerritSshHost: alias }, signal, {
      ssh: async (args) => {
        assert.ok(args.includes('BatchMode=yes') && args.includes('StrictHostKeyChecking=yes'));
        assert.deepEqual(args.slice(args.indexOf(alias)), [
          alias,
          'gerrit',
          'query',
          '--format=JSON',
          '--current-patch-set',
          '--patch-sets',
          '--comments',
          '--submit-records',
          '--',
          'change:37',
        ]);
        return [record, trail].map((x) => JSON.stringify(x)).join('\n') + '\n';
      },
    });
  const baseline = await read(row);
  assert.equal(baseline.gerritTransport, 'ssh');
  assert.equal(baseline.activityStamp, '90');
  assert.equal(Object.keys(baseline.facts).length, 3);
  assert.match(baseline.facts['vote:Code-Review:12'], /Code-Review -1/);
  assert.match(Object.values(baseline.facts).join('\n'), /resolution unknown.*patchset 2 api.md:4/);
  assert.equal(baseline.submitRequirements?.['record 1 / Code-Review'], 'REJECT');
  assert.deepEqual(await read({ ...row, patchSets: [...row.patchSets].reverse() }), baseline);
  assert.equal((await read({ ...row, status: 'MERGED' })).state, 'merged');
  assert.deepEqual(await read({ ...row, url: target.origin + '/37' }), baseline);
  await assert.rejects(read({ ...row, url: 'https://wrong.invalid/37' }));
  await assert.rejects(read({ ...row, url: undefined, status: 'MERGED' }));
  const notes = [
    { ...inline, id: 'first-uuid' },
    { ...inline, id: 'another-uuid' },
  ];
  const distinct = await read({
    ...row,
    patchSets: [row.patchSets[0], { ...row.patchSets[1], comments: notes }],
  });
  assert.ok(distinct.facts['comment:first-uuid'] && distinct.facts['comment:another-uuid']);
  assert.deepEqual(
    await read({
      ...row,
      comments: [
        ...row.comments,
        { ...changeMessage, message: 'Uploaded patch set 3.' },
        { ...changeMessage, message: 'Patch Set 1: Verified-1\n\nBuild Failed for patchset 1' },
      ],
    }),
    baseline,
  );
  await assert.rejects(read({ ...row, project: 'other/project' }));
  await assert.rejects(read(row, { ...stats, moreChanges: true }));
  await assert.rejects(read({ ...row, patchSets: [] }));
  await assert.rejects(read(row, stats, '-oProxyCommand=bogus'), { code: 'review-ssh-host' });
  let called = false;
  await assert.rejects(
    readReview(target, { ...config, gerritObserverOrigin: 'https://other.example' }, signal, {
      ssh: async () => {
        called = true;
        return '';
      },
    }),
  );
  assert.equal(called, false);
});

test('unconfigured Gerrit uses only the CR host, native SSH routing and scoped identities', async (t) => {
  withEnv(t, 'SUPER_BOT_GERRIT_USER', 'legacy');
  withEnv(t, 'SUPER_BOT_GERRIT_TOKEN', 'legacy-secret');
  withEnv(t, 'SUPER_BOT_GERRIT_REVIEW_USERNAME', 'reviewer');
  const target = parseReviewUrl(gerrit.url.replace('cr.example', 'cr.example:8443'));
  const row = {
    url: target.url,
    project: target.project,
    number: target.number,
    lastUpdated: 30,
    status: 'NEW',
    currentPatchSet: { number: 1, revision: head },
    patchSets: [{ number: 1, revision: head }],
    comments: [{ reviewer: { username: 'reviewer' }, message: 'Check this', timestamp: 5 }],
  };
  async function read(effective: string, expectedPorts: string[], errorCode?: string) {
    const ports: string[] = [];
    try {
      return await readReview(target, {}, signal, {
        request: async () => assert.fail('unexpected HTTP request'),
        ssh: async (args) => {
          assert.equal(args[args.indexOf('--') + 1], 'cr.example');
          if (args[0] === '-G') return effective;
          assert.equal(args.at(-1), 'change:37');
          ports.push(args.includes('-p') ? args[args.indexOf('-p') + 1] : 'native');
          if (errorCode && ports.length === 1) throw new AppError(errorCode, 'fixture');
          return [row, { type: 'stats', rowCount: 1 }].map((r) => JSON.stringify(r)).join('\n');
        },
      });
    } finally {
      assert.deepEqual(ports, expectedPorts);
    }
  }
  const ordinary = 'hostname cr.example\nport 22\n';
  assert.match(Object.values((await read(ordinary, ['29418'])).facts).join(), /Check this/);
  await read('hostname cr.example\nport 2202\n', ['native']);
  await read('hostname route.example\nport 22\n', ['native']);
  await read(ordinary, ['29418', 'native'], 'review-ssh-connect');
  await assert.rejects(read(ordinary, ['29418'], 'review-ssh'), { code: 'review-ssh' });
  for (const [candidate, options] of [
    [gerrit, {}],
    [target, { gerritSshHost: 'alias-without-origin' }],
    [target, { gerritObserverOrigin: 'invalid' }],
  ] as const) {
    await assert.rejects(
      readReview(candidate, options, signal, {
        request: async () => assert.fail('unexpected HTTP request'),
        ssh: async () => assert.fail('unexpected SSH command'),
      }),
      { code: 'review-origin' },
    );
  }
});

test('unconfigured GitLab uses the exact host login and reads public MRs anonymously', async (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'review-glab-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  // Simulate glab with a host login and a top-level token fallback for other hosts.
  writeFileSync(
    join(bin, 'glab'),
    `#!/bin/sh
case "$*" in
  'config get token --host lab.example') echo host-login-for-fixture ;;
  'config get token'*) echo global-for-other-hosts ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  withEnv(t, 'PATH', bin);
  withEnv(t, 'SUPER_BOT_GITLAB_READ_TOKEN', 'explicit-token-for-other-host');
  const publicMr = parseReviewUrl(gitlab.url.replace('lab.example', 'public.example'));
  let expired = false;
  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    const target = url.origin === publicMr.origin ? publicMr : gitlab;
    assert.equal(url.origin, target.origin);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    const token = new Headers(options.headers).get('PRIVATE-TOKEN');
    if (token) {
      assert.equal(target, gitlab);
      assert.equal(token, 'host-login-for-fixture');
    }
    seen.push(token ? 'scoped' : 'anonymous');
    if (expired && token) return new Response(null, { status: 401 });
    return Response.json({ ...mr, state: 'closed', web_url: target.url });
  });
  for (const target of [gitlab, publicMr])
    assert.equal((await readReview(target, {}, signal)).state, 'closed');
  expired = true;
  assert.equal((await readReview(gitlab, {}, signal)).state, 'closed');
  assert.deepEqual(seen, ['scoped', 'anonymous', 'scoped', 'anonymous']);
});
