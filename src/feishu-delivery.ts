import { Lexer, walkTokens } from 'marked';
import { deliveryArtifactUrl, orderedDeliveryLinks } from './delivery-artifacts.ts';
import type { DeliveryArtifacts } from './model.ts';
import { parseWorkLink, RESULT_FILE_PATH, workUrl } from './work-links.ts';

type Delivered = { taskId: string; resultId: string } & DeliveryArtifacts;

function loopback(url: URL): boolean {
  const host = url.hostname.replace(/\.$/, '');
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^127\.\d+\.\d+\.\d+$/.test(host) ||
    host === '0.0.0.0' ||
    host === '[::1]' ||
    host === '[::]' ||
    /^\[::ffff:7f[0-9a-f]{2}:/.test(host)
  );
}

function groupArtifactUrl(candidate: string): string | undefined {
  const href = deliveryArtifactUrl(candidate);
  if (!href) return;
  const url = new URL(href);
  if (!loopback(url) && url.pathname !== RESULT_FILE_PATH && !parseWorkLink(url.hash))
    return url.href;
}

/** Outcome and shortcuts are read from the registered, locally confirmed Result. */
export function feishuRegisteredDeliveryText(
  delivery: Delivered & { text: string },
  webOrigin: string,
  fits: (text: string) => boolean,
): string {
  const { taskId, resultId, text, links, primaryLink } = delivery;
  const origin = deliveryArtifactUrl(webOrigin) ? new URL(webOrigin) : undefined;
  const label = origin && loopback(origin) ? '在运行 Bot 的电脑上查看完整交付' : '查看完整交付';
  const full = origin
    ? `${label}：${new URL(workUrl({ kind: 'result', taskId, resultId }), origin).href}`
    : '完整成果请在原 Bot 对话中查看。';
  for (const [name, candidate] of orderedDeliveryLinks(links, primaryLink)) {
    const url = groupArtifactUrl(candidate);
    if (!url) continue;
    const formatted = `${text}\n\n${name.replace(/\s+/g, ' ').trim()}：${url}\n${full}`;
    if (fits(formatted)) return formatted;
  }
  return `${text}\n\n${full}`;
}

/** The forwarded text is backed by this exact native reply's durable delivery receipt. */
export function feishuDeliveryText(
  text: string,
  deliveries: readonly Delivered[],
  webOrigin: string,
  fits: (text: string) => boolean,
): string {
  if (!deliveries.length) return text;
  const origin = deliveryArtifactUrl(webOrigin) ? new URL(webOrigin) : undefined;
  const byResult = new Map(deliveries.map((item) => [item.resultId, item]));
  const tasks = new Set(deliveries.map((item) => item.taskId));
  const managedLinks = new Set<string>(),
    visibleUrls = new Set<string>();
  walkTokens(Lexer.lex(text), (token) => {
    if (token.type !== 'link') return;
    const href = deliveryArtifactUrl(token.href.replaceAll('&amp;', '&'));
    if (!href) return;
    const url = new URL(href);
    if (url.origin === origin?.origin) {
      const work = url.pathname === '/' && !url.search ? parseWorkLink(url.hash) : undefined;
      const ownResult =
        work?.kind === 'result' && byResult.get(work.resultId)?.taskId === work.taskId;
      const ownTask = work?.kind === 'task' && tasks.has(work.taskId);
      const ownFile =
        url.pathname === RESULT_FILE_PATH && byResult.has(url.searchParams.get('resultId') ?? '');
      if (ownResult || ownTask || ownFile) {
        managedLinks.add(token.raw);
        return;
      }
    }
    visibleUrls.add(url.href);
  });
  let prose = text;
  for (const link of managedLinks) {
    const escaped = link.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const standalone = new RegExp(
      `^[ \\t]*(?:[-*+] |\\d+[.)] )?${escaped}[ \\t]*(?:\\r?\\n|$)`,
      'gm',
    );
    prose = prose.replace(standalone, '').replaceAll(link, '');
  }
  const local = !origin || loopback(origin);
  const resultLinks = origin
    ? deliveries.map(({ taskId, resultId }) => {
        const url = new URL(workUrl({ kind: 'result', taskId, resultId }), origin);
        const label = local ? '在运行 Bot 的电脑上查看完整交付' : '查看完整交付';
        return `${label}：${url.href}`;
      })
    : ['完整成果请在原 Bot 对话中查看。'];

  const shortcuts: string[] = [],
    primaryShortcuts: string[] = [];
  const entries = deliveries.flatMap(({ links, primaryLink }) =>
    orderedDeliveryLinks(links, primaryLink).map(([name, href]) => ({
      name,
      href,
      primary: name === primaryLink,
    })),
  );
  for (const { name, href: candidate, primary } of [
    ...entries.filter((item) => item.primary),
    ...entries.filter((item) => !item.primary),
  ]) {
    const href = deliveryArtifactUrl(candidate);
    if (!href) continue;
    const url = new URL(href);
    if (
      loopback(url) ||
      url.pathname === RESULT_FILE_PATH ||
      parseWorkLink(url.hash) ||
      visibleUrls.has(url.href)
    )
      continue;
    (primary ? primaryShortcuts : shortcuts).push(`${name.replace(/\s+/g, ' ').trim()}：${href}`);
    visibleUrls.add(url.href);
  }
  const format = (lines: string[]) =>
    [prose.trim(), [...resultLinks, ...lines].join('\n')].filter(Boolean).join('\n\n');
  const whole = format([]);
  if (!fits(whole)) return text;
  const direct: string[] = [];
  for (const shortcut of primaryShortcuts) {
    if (fits(format([...direct, shortcut]))) direct.push(shortcut);
  }
  if (local || shortcuts.length + primaryShortcuts.length <= 2) {
    for (const shortcut of shortcuts) {
      if (direct.length >= 2) break;
      if (fits(format([...direct, shortcut]))) direct.push(shortcut);
    }
  }
  const remaining = shortcuts.length + primaryShortcuts.length - direct.length;
  if (remaining) {
    const withCount = format([...direct, `另有 ${remaining} 项交付物见完整成果。`]);
    if (fits(withCount)) return withCount;
  }
  return format(direct);
}
