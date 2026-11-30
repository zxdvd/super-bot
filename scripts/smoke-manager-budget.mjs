/** Real bounded Manager turns; no Worker execution or external effects. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { hostClient } from './host-client.mjs';
const mode = process.argv[2] ?? 'steps';
assert.ok(['steps', 'hourly'].includes(mode));
const client = await hostClient(),
  prefix = `manager-budget:${randomUUID()}`;
async function call(action, payload = {}) {
  const response = await client.post('/api/super-bot', {
    type: 'client-request',
    rpcId: randomUUID(),
    method: 'super-bot',
    payload: { action, ...payload },
  });
  assert.equal(response.status, 200);
  const result = (await response.json()).result;
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.value;
}
async function probe(action, sessionId) {
  const response = await client.post('/api/super-bot-probe', { action, sessionId });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.ok, true);
  return result;
}
async function waitFor(check, limit = 400) {
  for (let n = 0; n < limit; n++) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  assert.fail('Timed out waiting for Manager budget');
}
const { id: botId } = await call('bot.create', {
  requestId: prefix + ':bot',
  name: `管理预算探针 ${mode}`,
  instructions: '只查询合成账本，不安排执行。',
});
const { sessionId } = await call('manager.prepare', { requestId: prefix + ':manager', botId });
await probe('select-test-model', sessionId);
await waitFor(async () => {
  const info = await call('manager.status', { botId });
  const native = await probe('inspect-session', sessionId);
  return info.pending === 0 && native.status === 'idle';
});
if (mode === 'hourly') {
  for (let n = 0; n < 25; n++)
    await call('task.create', {
      requestId: prefix + ':task-' + n,
      botId,
      goal: `只观察已暂停任务 ${n}`,
      scope: '无执行',
      acceptance: '保持暂停',
      reviewPolicy: 'human',
      startPaused: true,
    });
  const limited = await waitFor(async () => {
    const info = await call('manager.status', { botId });
    return info.hourlyWakes === 20 ? info : false;
  });
  assert.ok(limited.pending >= 6);
  await waitFor(async () => (await probe('inspect-session', sessionId)).status === 'idle');
  const before = await probe('inspect-session', sessionId);
  await delay(2200);
  const unchanged = await call('manager.status', { botId });
  assert.equal(unchanged.hourlyWakes, 20);
  assert.equal(unchanged.pending, limited.pending);
  assert.equal((await probe('inspect-session', sessionId)).modelSteps, before.modelSteps);
  const replacement = await call('manager.replace', {
    requestId: prefix + ':replace',
    botId,
    expectedGeneration: unchanged.binding.generation,
  });
  await delay(2200);
  const after = await call('manager.status', { botId });
  assert.equal(after.hourlyWakes, 20);
  assert.ok(after.pending > unchanged.pending);
  assert.equal((await probe('inspect-session', replacement.sessionId)).modelSteps, 0);
  console.log(
    JSON.stringify(
      {
        ok: true,
        mode,
        botId,
        sessionId: replacement.sessionId,
        pending: after.pending,
        checks: [
          'exactly twenty automatic wakes in the hour',
          'additional work stays pending without model calls',
          'Manager replacement cannot reset hourly quota',
        ],
      },
      null,
      2,
    ),
  );
} else {
  const before = await probe('inspect-session', sessionId);
  const task = await call('task.create', {
    requestId: prefix + ':task',
    botId,
    goal: 'MANAGER_STEP_PROBE',
    scope: '只读账本，不执行',
    acceptance: '预算耗尽停止',
    reviewPolicy: 'human',
    startPaused: true,
  });
  await waitFor(async () =>
    (await call('manager.status', { botId })).problem?.message.includes('12 步'),
  );
  const native = await waitFor(async () => {
    const current = await probe('inspect-session', sessionId);
    return current.status === 'idle' ? current : false;
  });
  assert.equal(native.modelSteps - before.modelSteps, 12);
  assert.equal((await call('task.detail', { id: task.id })).run, null);
  console.log(
    JSON.stringify(
      {
        ok: true,
        mode,
        botId,
        sessionId,
        modelSteps: native.modelSteps - before.modelSteps,
        checks: [
          'exactly twelve Manager model steps',
          'budget reason visible on dashboard',
          'no Worker Run created',
        ],
      },
      null,
      2,
    ),
  );
}
