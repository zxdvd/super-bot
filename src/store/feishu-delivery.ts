import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FeishuBinding, FeishuIdentity } from '../feishu-types.ts';

// The send API guarantees UUID deduplication for one hour.
export const FEISHU_SEND_DEDUP_MS = 60 * 60 * 1000;

export interface FeishuDelivery {
  id: string;
  taskId: string;
  resultId: string;
  bindingId: string;
  botId: string;
  uuid: string;
  attempts: number;
  firstAttemptAt?: number;
  text?: string;
}

export function reserveFeishuDelivery(
  db: DatabaseSync,
  identity: FeishuIdentity,
  binding: FeishuBinding,
  resultId: string,
): void {
  const uuid = createHash('sha256')
    .update(JSON.stringify([identity.appId, binding.id, 'delivery', resultId]))
    .digest('hex')
    .slice(0, 40);
  const payload = { resultId, botId: binding.botId, bindingId: binding.id, uuid };
  db.prepare(`INSERT INTO outbox(id,kind,taskId,payload,createdAt)
    SELECT ?,'feishu.delivery',r.taskId,?,? FROM results r
    JOIN tasks t ON t.id=r.taskId JOIN feishu_group_bindings b ON b.botId=t.botId
    WHERE r.id=? AND b.id=? AND b.appId=? AND b.ownerOpenId=? AND b.chatId=?
    ON CONFLICT(id) DO NOTHING`).run(
    `feishu-delivery:${uuid}`,
    JSON.stringify(payload),
    Date.now(),
    resultId,
    binding.id,
    identity.appId,
    identity.ownerOpenId,
    binding.chatId,
  );
}

export function readyFeishuDeliveries(
  db: DatabaseSync,
  identity: FeishuIdentity,
): FeishuDelivery[] {
  return db
    .prepare(`SELECT f.id,f.taskId,f.payload,f.attempts FROM outbox f
    JOIN feishu_group_bindings b ON b.id=json_extract(f.payload,'$.bindingId')
    JOIN outbox m ON m.id='manager-event:delivery:' || json_extract(f.payload,'$.resultId')
    WHERE f.kind='feishu.delivery' AND f.state IN ('pending','sending')
      AND b.appId=? AND b.ownerOpenId=? AND m.kind='manager.notify' AND m.state='done'
      AND json_extract(m.payload,'$.nativeDelivery')=1
      AND json_extract(m.payload,'$.chatDelivery.messageId') IS NOT NULL
    ORDER BY f.createdAt,f.id`)
    .all(identity.appId, identity.ownerOpenId)
    .map((row) => ({
      ...JSON.parse(String(row.payload)),
      id: String(row.id),
      taskId: String(row.taskId),
      attempts: Number(row.attempts),
    }));
}

export function matchesNativeDeliveryTurn(
  db: DatabaseSync,
  botId: string,
  sessionId: string,
  calls: string[],
  inputs: string[],
): boolean {
  if (!calls.length && !inputs.length) return false;
  return !!db
    .prepare(`SELECT 1 FROM outbox WHERE kind='manager.notify'
      AND json_extract(payload,'$.nativeDelivery')=1 AND json_extract(payload,'$.botId')=?
      AND json_extract(payload,'$.deliveryText') IS NOT NULL
      AND ((json_extract(payload,'$.deliverSessionId')=?
        AND json_extract(payload,'$.deliverCallId') IN (SELECT value FROM json_each(?)))
        OR json_extract(payload,'$.messageId') IN (SELECT value FROM json_each(?))) LIMIT 1`)
    .get(botId, sessionId, JSON.stringify(calls), JSON.stringify(inputs));
}

export function beginFeishuDelivery(
  db: DatabaseSync,
  id: string,
  text: string,
  now: number,
): boolean {
  return (
    db
      .prepare(`UPDATE outbox SET state='sending',attempts=attempts+1,payload=json_set(payload,
      '$.text',coalesce(json_extract(payload,'$.text'),?),
      '$.firstAttemptAt',coalesce(json_extract(payload,'$.firstAttemptAt'),?))
      WHERE id=? AND kind='feishu.delivery' AND state IN ('pending','sending')`)
      .run(text, now, id).changes === 1
  );
}

export function finishFeishuDelivery(
  db: DatabaseSync,
  id: string,
  receipt: { messageId?: string; deliveredAt: number } | { error: string },
): void {
  const settledAt = 'error' in receipt ? Date.now() : receipt.deliveredAt;
  db.prepare(`UPDATE outbox SET state=?,payload=json_patch(payload,json(?))
    WHERE id=? AND kind='feishu.delivery' AND state IN ('pending','sending')`).run(
    'error' in receipt ? 'unknown' : 'done',
    JSON.stringify({ ...receipt, settledAt }),
    id,
  );
}

export function feishuDeliveryIssue(db: DatabaseSync, bindingId: string): string | undefined {
  const row = db
    .prepare(`SELECT state,json_extract(payload,'$.error') AS error FROM outbox
    WHERE kind='feishu.delivery' AND state IN ('done','unknown') AND json_extract(payload,'$.bindingId')=?
    ORDER BY coalesce(json_extract(payload,'$.settledAt'),json_extract(payload,'$.deliveredAt'),createdAt) DESC,
      rowid DESC LIMIT 1`)
    .get(bindingId);
  return row?.state === 'unknown' && typeof row.error === 'string' ? row.error : undefined;
}
