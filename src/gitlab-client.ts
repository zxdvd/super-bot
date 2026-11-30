import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gitLabObservationOrigin } from './work-stage.ts';

export type GitLabReply = { code: number; data?: unknown; nextPage?: string; link?: string };
export type GitLabRequest = (
  path: string,
  signal: AbortSignal,
  method?: 'GET' | 'POST',
) => Promise<GitLabReply>;

const exec = promisify(execFile);
const MAX_BODY = 1024 * 1024;

export async function readJsonBody(response: Response, prefix = ''): Promise<unknown> {
  if (!response.body) return;
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let bytes = 0,
    body = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        body += decoder.decode();
        if (!body.startsWith(prefix)) throw new Error('响应缺少预期的 JSON 前缀。');
        return JSON.parse(body.slice(prefix.length));
      }
      bytes += value.byteLength;
      if (bytes > MAX_BODY) return;
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export function gitLabHttp(
  origin: string,
  token?: string,
  request: typeof fetch = fetch,
): GitLabRequest {
  return async (path, signal, method = 'GET') => {
    if (gitLabObservationOrigin(origin) !== origin || !path.startsWith('/api/v4/projects/'))
      return { code: 0 };
    try {
      const response = await request(new URL(path, origin), {
        method,
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
        headers: { Accept: 'application/json', ...(token ? { 'PRIVATE-TOKEN': token } : {}) },
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return { code: response.status };
      }
      const nextPage = response.headers.get('x-next-page'),
        link = response.headers.get('link');
      return {
        code: response.status,
        data: await readJsonBody(response).catch(() => undefined),
        ...(nextPage !== null ? { nextPage } : {}),
        ...(link ? { link } : {}),
      };
    } catch {
      return { code: 0 };
    }
  };
}

/** Read the existing glab login for this exact host. Send API requests ourselves
 * so credentials cannot follow redirects and a POST is never retried by a CLI. */
export async function glabGitLab(
  origin: string,
  signal: AbortSignal,
): Promise<GitLabRequest | undefined> {
  if (gitLabObservationOrigin(origin) !== origin) return;
  const hostname = new URL(origin).host;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      [
        'PATH',
        'HOME',
        'USER',
        'LOGNAME',
        'XDG_CONFIG_HOME',
        'GLAB_CONFIG_DIR',
        'SYSTEMROOT',
        'DBUS_SESSION_BUS_ADDRESS',
        'XDG_RUNTIME_DIR',
      ].includes(key),
    ),
  );
  try {
    const getToken = async (flags: string[]) => {
      const { stdout } = await exec('glab', ['config', 'get', 'token', ...flags], {
        cwd: '/',
        env,
        signal,
        timeout: 4000,
        maxBuffer: 8192,
        killSignal: 'SIGKILL',
      });
      return stdout.trim();
    };
    const token = await getToken(['--host', hostname]);
    // glab can return a top-level token when the requested host has no login.
    if (/^[A-Za-z0-9_.~-]{12,512}$/.test(token) && token !== (await getToken([])))
      return gitLabHttp(origin, token);
  } catch {
    /* A missing executable or matching login is an unavailable capability. */
  }
}

export async function gitLabReader(
  origin: string,
  configuredOrigin: string | undefined,
  signal: AbortSignal,
  anonymous?: GitLabRequest,
) {
  const bound = gitLabObservationOrigin(configuredOrigin) === origin;
  const token = bound ? process.env.SUPER_BOT_GITLAB_READ_TOKEN : undefined;
  const denied = (reply: GitLabReply) => [401, 403, 404].includes(reply.code);
  const http = bound && (token || !anonymous) ? gitLabHttp(origin, token) : undefined;
  let login: Promise<GitLabRequest | undefined> | undefined;
  // The configured token may have lost access. The second route is read-only
  // even when the already logged-in local user can also play jobs.
  return async (path: string, readSignal: AbortSignal): Promise<GitLabReply> => {
    const primary = await http?.(path, readSignal);
    if (primary && !denied(primary)) return primary;
    if (signal.aborted || readSignal.aborted) return { code: 0 };
    const cli = await (login ??= glabGitLab(origin, readSignal));
    const result = cli ? await cli(path, readSignal) : primary;
    if (!anonymous || (result && !denied(result))) return result ?? { code: -1 };
    if (signal.aborted || readSignal.aborted) return { code: 0 };
    const publicResult = await anonymous(path, readSignal);
    return publicResult.code === 200 ? publicResult : (result ?? publicResult);
  };
}
