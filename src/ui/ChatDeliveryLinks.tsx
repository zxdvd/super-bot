import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Lexer, walkTokens } from 'marked';
import type {
  ChatSnapshot,
  ToolCallBlock,
  ToolChatData,
  TurnTailOwnerProps,
} from '@deepseek-ai/dsh-client-ui-chat/client';
import type {
  ConversationSnapshot,
  UseConversation,
} from '@deepseek-ai/dsh-client-ui-conversation/client';
import {
  deliveryArtifactUrl,
  orderedDeliveryLinks,
  primaryDeliveryLink,
} from '../delivery-artifacts.ts';
import { managedSessionId } from '../mirror.ts';
import type { ChatDelivery, DeliveryArtifacts } from '../model.ts';
import { workUrl } from '../work-links.ts';
import type { WorkspaceApi } from './Workspace.tsx';
import type { SessionSource } from './work-navigation.ts';

const visibleLinks = 3;
const linkStyle = {
  color: 'var(--dsw-alias-link, #328375)',
  textDecoration: 'underline',
  overflowWrap: 'anywhere',
} as const;
const listStyle = { display: 'flex', flexWrap: 'wrap', gap: '4px 12px' } as const;

export function DeliveryItems({
  links,
  primaryLink,
  replyLinks,
}: DeliveryArtifacts & { replyLinks: ReadonlySet<string> }) {
  const seen = new Set(replyLinks);
  const items = orderedDeliveryLinks(links, primaryLink).flatMap(([label, candidate]) => {
    if (!deliveryArtifactUrl(candidate)) return [];
    const url = new URL(candidate).href;
    if (seen.has(url)) return [];
    seen.add(url);
    return (
      <a key={label} href={candidate} target="_blank" rel="noopener noreferrer" style={linkStyle}>
        {label}
      </a>
    );
  });
  if (!items.length) return null;
  const primary = primaryLink !== undefined && items[0]?.key === primaryLink ? items[0] : undefined;
  const secondary = primary ? items.slice(1) : items;
  const disclosure = (
    <details>
      <summary style={{ cursor: 'pointer' }}>
        {primary ? '其他交付物（' : '交付物（'}
        {secondary.length}）
      </summary>
      <div style={listStyle}>{secondary}</div>
    </details>
  );
  return (
    <div role="group" aria-label="交付物" style={{ fontSize: '0.875em', marginBlock: 4 }}>
      {items.length <= visibleLinks ? (
        <div style={listStyle}>{items}</div>
      ) : primary ? (
        <>
          <div style={{ fontWeight: 600 }}>{primary}</div>
          {disclosure}
        </>
      ) : (
        disclosure
      )}
    </div>
  );
}

function NativeDeliveryLinks({
  delivery,
  replyLinks,
}: {
  delivery: ChatDelivery;
  replyLinks: ReadonlySet<string>;
}) {
  const { taskId, resultId } = delivery;
  const primary = primaryDeliveryLink(delivery);
  return (
    <div role="group" aria-label="交付入口" style={{ ...listStyle, marginBlock: 4 }}>
      <a href={workUrl({ kind: 'result', taskId, resultId })} style={linkStyle}>
        查看完整交付
      </a>
      {primary && !replyLinks.has(new URL(primary[1]).href) && (
        <a href={primary[1]} target="_blank" rel="noopener noreferrer" style={linkStyle}>
          {primary[0]}
        </a>
      )}
    </div>
  );
}

type DeliveryTarget = { sessionId: string; turn: number; endSeq: number; messageId: string };

function actionArgs(call: ToolCallBlock): { action?: string; resultId?: string } | null {
  if ('kind' in call && call.name === 'super_bot_manage' && !call.isError && call.call) {
    try {
      return JSON.parse(call.call.argsRaw);
    } catch {
      /* Malformed native arguments do not invalidate any delivery. */
    }
  }
  return null;
}

function correctionSequence(
  call: ToolCallBlock,
  deliveries?: readonly { resultId: string }[],
): number {
  const args = actionArgs(call);
  if (
    args?.action === 'update_delivery_links' &&
    deliveries?.some((result) => result.resultId === args.resultId)
  )
    return 'kind' in call ? call.seq : -1;
  return call.subCalls.reduce(
    (seq, child) => Math.max(seq, correctionSequence(child, deliveries)),
    -1,
  );
}

/** The active Turn can revise links only through a settled tool call for the matching result. */
export function deliveryCorrection(
  chat: ChatSnapshot | undefined,
  deliveries?: readonly { resultId: string }[],
): number {
  const latest = chat?.timeline.turnOrder.at(-1);
  if (latest === undefined || !deliveries?.length) return -1;
  const tools: readonly ToolChatData[] =
    chat?.nodes.turnDataSource(latest, 'tool-call').getSnapshot() ?? [];
  return tools.reduce((seq, { root }) => Math.max(seq, correctionSequence(root, deliveries)), -1);
}

function hasDeliveryCall(call: ToolCallBlock): boolean {
  return actionArgs(call)?.action === 'deliver' || call.subCalls.some(hasDeliveryCall);
}

function mayHaveNativeDelivery(chat: ChatSnapshot | undefined, turn: number): boolean {
  if (!chat) return false;
  const tools: readonly ToolChatData[] = chat.nodes.turnDataSource(turn, 'tool-call').getSnapshot();
  if (tools.some(({ root }) => hasDeliveryCall(root))) return true;
  return (['turn-trigger', 'context'] as const).some((kind) =>
    chat.nodes
      .turnDataSource(turn, kind)
      .getSnapshot()
      .some(
        ({ source }: { source: unknown }) =>
          !!source &&
          typeof source === 'object' &&
          'kind' in source &&
          source.kind === 'super-bot-manager' &&
          'eventId' in source &&
          typeof source.eventId === 'string' &&
          source.eventId.startsWith('manager-event:delivery:'),
      ),
  );
}

function DeliveryLinks({
  target,
  api,
  source,
  useConversation,
  replyBlocks,
}: {
  target: DeliveryTarget;
  api: WorkspaceApi;
  source: SessionSource;
  useConversation: UseConversation;
  replyBlocks: string[];
}) {
  const { sessionId, turn, endSeq, messageId } = target;
  const current = useSyncExternalStore(
    (listener) => source.subscribe(listener),
    () => source.getSnapshot(),
  );
  const [deliveries, setDeliveries] = useState<ChatDelivery[]>();
  const lastCorrection = useRef(-1);
  const correction = useConversation((snapshot: ConversationSnapshot) =>
    deliveryCorrection(snapshot.views.get('chat'), deliveries),
  );
  const revision = Math.max(lastCorrection.current, correction);
  useEffect(() => {
    if (current !== sessionId) return;
    lastCorrection.current = revision;
    const request = new AbortController();
    void api
      .call<{ deliveries: ChatDelivery[] }>(
        'chat.delivery',
        { sessionId, turn, endSeq, messageId },
        request.signal,
      )
      .then((value) => {
        if (!request.signal.aborted && source.getSnapshot() === sessionId)
          setDeliveries(value.deliveries);
      })
      .catch(() => {
        if (!request.signal.aborted) setDeliveries(undefined);
      });
    return () => request.abort();
  }, [api, source, current, sessionId, turn, endSeq, messageId, revision]);
  if (current !== sessionId || !deliveries?.length) return null;
  const alreadyInReply = new Set<string>();
  for (const block of replyBlocks) {
    walkTokens(Lexer.lex(block), (token) => {
      if (token.type !== 'link') return;
      const href = deliveryArtifactUrl(token.href.replaceAll('&amp;', '&'));
      if (href) alreadyInReply.add(new URL(href).href);
    });
  }
  return (
    <>
      {deliveries.map((delivery) =>
        delivery.nativeDelivery ? (
          <NativeDeliveryLinks
            key={delivery.resultId}
            delivery={delivery}
            replyLinks={alreadyInReply}
          />
        ) : (
          <DeliveryItems key={delivery.resultId} {...delivery} replyLinks={alreadyInReply} />
        ),
      )}
    </>
  );
}

export type ChatDeliverySlot = TurnTailOwnerProps & {
  sessionId: string;
  useConversation: UseConversation;
};

export function ChatDeliveryLinks({
  api,
  source,
  sessionId,
  turn,
  useConversation,
}: ChatDeliverySlot & { api: WorkspaceApi; source: SessionSource }) {
  const nativeDelivery = useConversation((snapshot: ConversationSnapshot) =>
    mayHaveNativeDelivery(snapshot.views.get('chat'), turn.turn),
  );
  if (!managedSessionId.test(sessionId) || turn.end?.data.reason.kind !== 'completed') return null;
  const final = turn.data.get('turn-tail')?.closing?.finalNode;
  const replyBlocks =
    final?.blocks.flatMap((block) => (block.kind === 'text' ? [block.text] : [])) ?? [];
  // Authority comes from the receipt. The native text only avoids requests for unrelated turns.
  if (
    !final?.messageId ||
    (!nativeDelivery &&
      !replyBlocks.some((text) => text.includes('super-bot-task=') && text.includes('resultId=')))
  )
    return null;
  const target = { sessionId, turn: turn.turn, endSeq: turn.end.seq, messageId: final.messageId };
  return (
    <DeliveryLinks
      key={`${sessionId}:${target.turn}:${target.endSeq}`}
      {...{ api, source, target, useConversation, replyBlocks }}
    />
  );
}
