/** Deterministic model on the real host: validates wiring, not language quality. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { hostClient } from './host-client.mjs';
const client = await hostClient(process.argv[2]),
  prefix = `chat:${randomUUID()}`;
async function rpc(action, payload) {
  const r = await (
    await client.post('/api/super-bot', {
      type: 'client-request',
      rpcId: randomUUID(),
      method: 'super-bot',
      payload: { action, ...payload },
    })
  ).json();
  return r.result;
}
async function call(action, payload = {}) {
  const result = await rpc(action, payload);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.value;
}
async function probe(body) {
  const r = await (await client.post('/api/super-bot-probe', body)).json();
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
}
async function wait(test, label) {
  for (let n = 0; n < 250; n++) {
    const value = await test();
    if (value) return value;
    await delay(100);
  }
  assert.fail(`Timed out: ${label}`);
}
const bot = await call('bot.create', {
  requestId: prefix,
  name: '聊天交付试用',
  instructions: '接收文档工作并在原对话交付。',
});
const manager = await call('manager.prepare', { requestId: prefix + ':chat', botId: bot.id });
await probe({ action: 'select-test-model', sessionId: manager.sessionId });
const say = (text) => probe({ action: 'native-prompt', sessionId: manager.sessionId, text });
const inspect = () => probe({ action: 'inspect-session', sessionId: manager.sessionId });
const page = () => call('task.list', { botId: bot.id });
async function checkDelivery(taskId, resultId, label) {
  const { current, session } = await wait(async () => {
    const session = await inspect();
    const current = await call('task.detail', { id: taskId, sessionId: manager.sessionId });
    return (
      session.status === 'idle' &&
      !session.pending &&
      current.chatDelivery?.state === 'delivered' &&
      current.deliveredResult?.id === resultId && { current, session }
    );
  }, label);
  const records = current.events.filter(
    (event) => event.kind === 'manager.delivered' && JSON.parse(event.data).resultId === resultId,
  );
  assert.equal(records.length, 1);
  const { sessionId, turn, endSeq, messageId } = JSON.parse(records[0].data);
  assert.equal(sessionId, manager.sessionId);
  assert.ok(
    session.events.some(
      (event) =>
        event.seq === endSeq && event.type === 'turn/end' && event.data.reason.kind === 'completed',
    ),
  );
  const { deliveries } = await call('chat.delivery', { sessionId, turn, endSeq, messageId });
  assert.equal(deliveries.length, 1);
  const [entry] = deliveries;
  assert.equal(entry.taskId, taskId);
  assert.equal(entry.resultId, resultId);
  assert.equal(entry.nativeDelivery, true);
  assert.equal(entry.deliveryText, current.deliveredResult.deliveryText);
  assert.ok(
    session.assistantTexts.some(
      (text) => text.includes(entry.deliveryText) && !text.includes('/api/super-bot-file?'),
    ),
  );
  return entry;
}
await say('你好，请简短介绍职责。');
assert.equal((await page()).total, 0);
await say('请用 Shell 做一次只读查询，直接告诉我结果，不创建任务。');
const querySession = await inspect();
assert.equal((await page()).total, 0);
assert.ok(querySession.modelTools.includes('bash'));
assert.ok(querySession.modelTools.includes('super_bot_manage'));
assert.deepEqual(querySession.executedTools, ['bash']);
assert.ok(
  querySession.toolResults.every((result) => !result.message.isError),
  JSON.stringify(querySession.toolResults),
);
assert.ok(querySession.assistantTexts.some((text) => text.includes('BOT_QUERY_OK')));
await say('BOT_NOWAIT_PROBE');
const blockedSession = await inspect();
assert.equal((await page()).total, 0);
assert.deepEqual(blockedSession.executedTools, ['bash', 'bash']);
assert.ok(
  blockedSession.toolResults.some(
    (result) => result.message.isError && JSON.stringify(result).includes('Do not sleep or poll'),
  ),
  JSON.stringify(blockedSession.toolResults),
);
const request = '请写一份简短的说明，包含两项事实，完成后给我文件。';
await say(request);
const task = await wait(async () => {
  const p = await page();
  assert.ok(p.total <= 1);
  return p.items.find((t) => t.lifecycle === 'completed' && t.managerReviewed);
}, 'chat creates and completes one task');
let detail = await call('task.detail', { id: task.id });
const source = JSON.parse(detail.events.find((e) => e.kind === 'task.created').data).source;
assert.equal(source.text, request);
assert.equal(source.sessionId, manager.sessionId);
const download = `/api/super-bot-file?resultId=${detail.result.id}&index=0`;
const entry = await checkDelivery(task.id, detail.result.id, 'versioned delivery in original chat');
assert.match(entry.deliveryText, /已按验收条件完成/);
assert.equal(detail.result.humanAcceptedAt, null);
assert.equal(detail.progress.acceptance.actor, 'bot');
assert.equal(task.reviewPolicy, 'bot');
const file = await client.get(download);
assert.equal(file.status, 200);
const original = await file.text();
assert.match(original, /事实一/);
assert.equal((await client.get(download.replace('index=0', 'index=99'))).status, 404);
const unauthenticated = await fetch(client.base + download, { redirect: 'manual' });
assert.notEqual(unauthenticated.status, 200);
const oldResult = detail.result.id;
await say('再加一句结论。');
detail = await wait(async () => {
  const d = await call('task.detail', { id: task.id });
  return (
    d.result?.id !== oldResult && d.task.lifecycle === 'completed' && d.task.managerReviewed && d
  );
}, 'chat direction continues the completed task and returns a new result');
assert.equal((await page()).total, 1);
assert.equal(detail.result.humanAcceptedAt, null);
assert.equal(detail.progress.acceptance.actor, 'bot');
assert.equal(detail.input.content, '再加一句结论。');
await checkDelivery(task.id, detail.result.id, 'versioned delivery after rework');
const linkedOld = await call('task.detail', {
  id: task.id,
  sessionId: manager.sessionId,
  resultId: oldResult,
});
const linkedNew = await call('task.detail', {
  id: task.id,
  sessionId: manager.sessionId,
  resultId: detail.result.id,
});
assert.equal(linkedOld.linkedResultBelongs, true);
assert.equal(linkedNew.linkedResultBelongs, true);
assert.notEqual(linkedOld.result.id, oldResult);
const staleAccept = await rpc('result.accept', {
  requestId: prefix + ':old-accept',
  sessionId: manager.sessionId,
  id: task.id,
  expectedRowVersion: detail.task.rowVersion,
  resultId: oldResult,
});
assert.equal(staleAccept.error?.code, 'result-stale');
const oldDownload = await client.get(download);
assert.equal(oldDownload.status, 200);
assert.equal(await oldDownload.text(), original, 'old file URL retains the original bytes');
const newFile = await client.get(`/api/super-bot-file?resultId=${detail.result.id}&index=0`);
assert.equal(newFile.status, 200);
assert.match(await newFile.text(), /已按返工要求补充说明/);
assert.ok(detail.events.some((event) => event.kind === 'run.continued'));
assert.ok(
  detail.events.every((event) => !['result.accepted', 'result.rejected'].includes(event.kind)),
);
await say('请写一份说明，先确认读者。');
const questionTask = await wait(async () => {
  const p = await page();
  return p.items.find((t) => t.status === 'needs-input');
}, 'worker question');
const waiting = await call('task.detail', { id: questionTask.id, sessionId: manager.sessionId });
const question = waiting.pendingQuestions[0];
assert.equal(question.taskId, questionTask.id);
const wrongRead = await rpc('task.detail', {
  id: questionTask.id,
  sessionId: waiting.binding.sessionId,
});
assert.equal(wrongRead.error?.code, 'not-found', 'a Worker session has no Bot work scope');
const wrongWrite = await rpc('attention.respond', {
  requestId: prefix + ':wrong-question',
  id: task.id,
  sessionId: manager.sessionId,
  attentionId: question.id,
  expectedRowVersion: waiting.task.rowVersion,
  text: '错误任务的回答',
});
assert.equal(wrongWrite.error?.code, 'not-found');
const questionLink = `[回答](${client.base}/#super-bot-task=${questionTask.id}&attentionId=${encodeURIComponent(question.id)})`;
await wait(async () => {
  const s = await inspect();
  return (
    s.status === 'idle' &&
    s.assistantTexts.some((t) => t.includes('请说明文档面向谁') && t.includes(questionLink))
  );
}, 'exact question in Bot chat');
await say('读者是新同事，保持简短。');
const answered = await wait(async () => {
  const d = await call('task.detail', { id: questionTask.id });
  return d.task.lifecycle === 'completed' && d.task.managerReviewed && d;
}, 'chat answer continues execution');
assert.equal(answered.input.content, '读者是新同事，保持简短。');
assert.equal(answered.input.attentionId, question.id);
assert.deepEqual(answered.pendingQuestions, []);
assert.equal((await page()).total, 2);
const wrongResult = await call('task.detail', {
  id: questionTask.id,
  sessionId: manager.sessionId,
  resultId: oldResult,
});
assert.equal(wrongResult.linkedResultBelongs, false);
// File-changing commands still belong to a Task/Worker; no external CLI/service dependency.
await wait(async () => {
  const s = await inspect();
  return s.status === 'idle' && !s.pending;
}, 'manager idle before CLI request');
await say('请用 Shell 运行本机命令，把合成检查结果保存成文件。');
const cliTask = await wait(async () => {
  const p = await page();
  return p.items.find(
    (t) => t.goal === 'LOCAL_CLI_PROBE' && t.lifecycle === 'completed' && t.managerReviewed,
  );
}, 'CLI request delegates to Worker');
const cliDetail = await call('task.detail', { id: cliTask.id });
const worker = await probe({ action: 'inspect-session', sessionId: cliDetail.binding.sessionId });
assert.ok(
  worker.toolResults.every((result) => !result.message.isError),
  JSON.stringify(worker.toolResults),
);
assert.ok(worker.executedTools.includes('bash'));
assert.ok(worker.modelTools.includes('bash'));
assert.ok(
  (await inspect()).executedTools.every((name) => name === 'super_bot_manage' || name === 'bash'),
);
assert.deepEqual(
  (await inspect()).modelTools.slice().sort(),
  querySession.modelTools.slice().sort(),
);
assert.equal(
  await (await client.get(`/api/super-bot-file?resultId=${cliDetail.result.id}&index=0`)).text(),
  'LOCAL_CLI_OK\n',
);
await checkDelivery(
  cliTask.id,
  cliDetail.result.id,
  'CLI result is reconciled in the original chat',
);
assert.equal(cliDetail.result.humanAcceptedAt, null);
assert.equal((await page()).total, 3);
const result = {
  ok: true,
  model: 'deterministic fixture; no real-model quality claim',
  botId: bot.id,
  sessionId: manager.sessionId,
  taskId: questionTask.id,
  resultId: answered.result.id,
  checks: [
    'Bot receives Bash and management tool declarations',
    'read-only Bot Bash returns real output with zero Tasks',
    'native executor rejects Bot sleep with zero Tasks',
    'file-changing CLI request creates Task and executes native Bash in Worker',
    'ordinary chat creates no task',
    'native message provenance',
    'chat request automatically dispatches',
    'readable delivery and verified download in same chat',
    'unauthenticated file access denied',
    'a new chat direction reuses the completed task and delivers a new version',
    'ordinary results are reviewed and completed by the Bot',
    'Worker question and human answer stay in Bot chat with the exact attentionId',
    'CLI result uses the same versioned chat receipt',
  ],
};
await writeFile('.runtime/chat-smoke.json', JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
