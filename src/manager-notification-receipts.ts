import type { Context } from '@deepseek-ai/cordis';
import { lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm';
import type { Session, SessionEvent, SessionStore } from '@deepseek-ai/dsh-session';
import { SessionId } from '@deepseek-ai/dsh-session/types';
import { finalAssistantText } from './dsh-chat-events.ts';
import { AppError } from './model.ts';

const RECEIPT_READ_PAGE = 4096;

export function isReceiptSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function visibleModelText(event: SessionEvent<'assistant/message'>): boolean {
  return (
    event.surfaceOp === 'append' &&
    event.data.message.source.kind === 'model' &&
    event.data.message.content.some((block) => block.type === 'text' && Boolean(block.text.trim()))
  );
}

function canBeHandoff(event: SessionEvent<'assistant/message'>): boolean {
  const { message, stream, interrupted } = event.data;
  return (
    interrupted === true ||
    lastAssistantStreamChunk(stream, 'finish')?.reason.kind !== 'tool-calls' ||
    !message.content.some((block) => block.type === 'tool-call')
  );
}

/** Keep a single contiguous native turn, retaining only fields used by receipt reconciliation. */
export class NotificationReceiptTurn {
  private events: SessionEvent[] = [];
  private assistant?: SessionEvent<'assistant/message'>;
  private visible?: SessionEvent<'assistant/message'>;
  private possibleHandoff?: SessionEvent<'assistant/message'>;
  private next: number;
  private started = false;
  private invalid = false;
  closed = false;

  constructor(start: number) {
    this.next = start;
  }

  observe(event: SessionEvent): void {
    if (this.closed) return;
    if (event.seq !== this.next++ || (this.started && event.type === 'turn/start')) {
      this.invalid = this.closed = true;
      return;
    }
    if (event.type === 'turn/start') this.started = true;
    if (!this.started) return;
    if (event.type === 'assistant/message') {
      this.assistant = event;
      if (visibleModelText(event)) {
        this.visible = event;
        if (canBeHandoff(event)) this.possibleHandoff = event;
      }
    } else if (
      event.type === 'turn/start' ||
      event.type === 'turn/end' ||
      (event.type === 'tool/call' && event.data.name === 'super_bot_manage') ||
      event.type === 'user/message'
    )
      this.events.push(event);
    if (event.type === 'turn/end') this.closed = true;
  }

  evidence(): readonly SessionEvent[] | undefined {
    if (this.invalid) return undefined;
    const events = [...this.events];
    for (const assistant of new Set([this.assistant, this.visible, this.possibleHandoff]))
      if (assistant) events.push(assistant);
    return events.sort((left, right) => left.seq - right.seq);
  }
}

export async function flushNotificationReceipts(ctx: Context, session: Session): Promise<void> {
  // Context.sessions is also augmented by the client. This is the Host durability barrier.
  if (!(await (ctx.sessions as unknown as SessionStore).flush(session)))
    throw new AppError('delivery-unconfirmed', '原生会话没有持久化确认。');
}

/** Prefix reads are retained for older receipts that predate exact sequence anchors. */
export async function readNotificationReceipts(
  ctx: Context,
  sessionId: string,
  offsets: ReadonlySet<number | undefined>,
): Promise<Map<number | undefined, readonly SessionEvent[]>> {
  const signal = AbortSignal.timeout(5000);
  const id = SessionId(sessionId);
  const snapshot = offsets.has(undefined)
    ? await ctx.sessionPersistence.stat?.(id, { signal })
    : undefined;
  const canReadLegacy =
    (snapshot?.sizeBytes ?? 0) <= 32 * 1024 * 1024 && (snapshot?.eventCount ?? 0) <= 100_000;
  const windows = new Map<number | undefined, readonly SessionEvent[]>();
  if ([...offsets].every((offset) => offset === undefined && !canReadLegacy)) return windows;

  const handle = await ctx.sessionPersistence.open(id, 'read', { signal });
  try {
    if (handle.header && handle.header.id !== id)
      throw new AppError('delivery-unconfirmed', '持久会话身份不符。');
    for (const offset of offsets) {
      if (offset === undefined) {
        if (!canReadLegacy) continue;
        const { events } = await handle.read(0, 100_001, { signal });
        signal.throwIfAborted();
        if (events.length <= 100_000 && events.every((event, index) => event.seq === index))
          windows.set(offset, events);
        continue;
      }
      const turn = new NotificationReceiptTurn(offset);
      let next = offset;
      while (!turn.closed) {
        const { events } = await handle.read(next, RECEIPT_READ_PAGE, { signal });
        signal.throwIfAborted();
        for (const event of events) {
          turn.observe(event);
          if (turn.closed) break;
        }
        if (events.length < RECEIPT_READ_PAGE) break;
        next += events.length;
      }
      const evidence = turn.evidence();
      if (evidence) windows.set(offset, evidence);
    }
  } finally {
    await handle.close();
  }
  return windows;
}

/** Only current Manager inputs and naturally stopped, append-visible replies can establish receipts. */
export function indexNotificationReceipts(
  events: readonly SessionEvent[],
  manager: { id: string; botId: string },
) {
  const inputs = new Map<string, { turn: number; seq: number; messageId: string }[]>();
  const calls = new Map<string, { turn: number; seq: number }>();
  const duplicateCalls = new Set<string>();
  const finals = new Map<number, SessionEvent<'assistant/message'>>();
  const visible = new Map<number, number>();
  const possibleHandoff = new Map<number, number>();
  const ends = new Map<number, SessionEvent<'turn/end'>>();
  const starts = new Map<number, number>();
  const invalid = new Set<number>();
  let turn: number | undefined;
  for (const event of events) {
    if (event.type === 'turn/start') {
      if (turn !== undefined) invalid.add(turn);
      if (starts.has(event.data.turn)) invalid.add(event.data.turn);
      starts.set(event.data.turn, event.seq);
      turn = event.data.turn;
    }
    if (
      event.type === 'user/message' &&
      event.surfaceOp === 'append' &&
      turn !== undefined &&
      event.data.source.kind === 'super-bot-manager'
    ) {
      const source = event.data.source;
      if (source.botId === manager.botId && source.managerId === manager.id) {
        const key = `${source.eventId}:${event.data.id}`;
        const matches = inputs.get(key) ?? [];
        matches.push({ turn, seq: event.seq, messageId: event.data.id });
        inputs.set(key, matches);
      }
    }
    if (
      event.type === 'tool/call' &&
      event.data.name === 'super_bot_manage' &&
      turn === event.data.turn
    ) {
      if (calls.has(event.data.callId)) duplicateCalls.add(event.data.callId);
      calls.set(event.data.callId, { turn, seq: event.seq });
    }
    if (event.type === 'assistant/message') {
      const data = event.data;
      if (turn === data.turn && visibleModelText(event)) {
        visible.set(data.turn, event.seq);
        if (canBeHandoff(event)) possibleHandoff.set(data.turn, event.seq);
      }
      if (turn === data.turn && finalAssistantText(event)) finals.set(data.turn, event);
      else finals.delete(data.turn);
    }
    if (event.type === 'turn/end') {
      if (turn === event.data.turn) ends.set(event.data.turn, event);
      else {
        invalid.add(event.data.turn);
        if (turn !== undefined) invalid.add(turn);
      }
      turn = undefined;
    }
  }
  for (const id of invalid) {
    ends.delete(id);
    finals.delete(id);
  }
  for (const id of duplicateCalls) calls.delete(id);
  for (const [id, call] of calls) if (invalid.has(call.turn)) calls.delete(id);
  return { inputs, calls, finals, ends, starts, visible, possibleHandoff };
}
