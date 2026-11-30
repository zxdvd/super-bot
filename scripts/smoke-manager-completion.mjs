import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import {
  completionGoal,
  completionReceipt,
  completionText,
} from '../test/manager-completion-fixture.ts';

export async function smokeManagerCompletion({
  base,
  ledger,
  configure,
  launch,
  stop,
  call,
  makeBot,
  probe,
  wait,
}) {
  const mode = process.env.SUPER_BOT_TEST_MANAGER_COMPLETION;
  assert.ok(['all', 'wall-clock', 'restarts', 'isolation', 'capacity'].includes(mode));
  const requests = new Map();
  const server = createServer((req, res) => {
    const label = /^\/publication\/([a-z-]+)$/.exec(req.url)?.[1];
    const seen = requests.get(label);
    if (!seen || !['POST', 'GET'].includes(req.method)) return res.writeHead(404).end();
    seen.push(req.method);
    if (req.method === 'POST') return res.writeHead(201).end();
    const published = seen.includes('POST');
    res.writeHead(published ? 200 : 404).end(published ? completionReceipt(label) + '\n' : '');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const proof = {};
  const proofPath = join(base, 'manager-completion-proof.json');
  async function record(label, evidence) {
    proof[label] = evidence;
    await writeFile(proofPath, JSON.stringify(proof, null, 2));
    console.log('PASS', label, JSON.stringify(evidence));
  }
  let host;

  async function begin(label, checkpoint) {
    requests.set(label, []);
    const bot = await makeBot(host, `隔离验收 ${label}`);
    const inspect = () => probe(host, 'inspect-session', bot.managerId);
    await probe(host, 'select-test-model', bot.managerId);
    await wait(async () => {
      const status = await call(host, 'manager.status', { botId: bot.id });
      return status.pending === 0 && (await inspect()).status === 'idle';
    }, 'manager initialized');
    if (checkpoint) await probe(host, 'arm-completion-checkpoint', bot.managerId, checkpoint);
    const goal = completionGoal(label, port);
    await probe(host, 'native-prompt', bot.managerId, goal);
    const task = await wait(async () => {
      const { items } = await call(host, 'task.list', { botId: bot.id });
      return items.find((item) => item.goal === goal);
    }, 'original chat delegated the task');
    const detail = () => call(host, 'task.detail', { id: task.id, sessionId: bot.managerId });
    const saved = await wait(async () => {
      const current = await detail();
      return current.result && (!checkpoint || (await inspect()).stalled) && current;
    }, `${label}: original result saved`);
    assert.deepEqual(requests.get(label), ['POST', 'GET']);
    assert.equal(saved.result.checks, completionReceipt(label));
    const work = { label, bot, task, saved, inspect, detail };
    if (!checkpoint) return work;
    assert.equal(saved.task.managerReviewed, checkpoint === 'review');
    assert.equal(saved.deliveredResult, null);
    const session = await inspect();
    assert.equal(session.status, 'running');
    const notice = session.events.findLast(
      (e) =>
        e.type === 'user/message' &&
        e.data.source?.kind === 'super-bot-manager' &&
        e.data.source.eventId === `manager-event:settled:${saved.result.runId}`,
    );
    assert.ok(notice);
    const start = session.events.findLast((e) => e.type === 'turn/start' && e.seq < notice.seq);
    assert.ok(start);
    return { ...work, turn: start.data.turn };
  }

  async function verify(work, attempts = 450) {
    const { label, bot, task, saved, inspect, detail } = work;
    const done = await wait(
      async () => {
        const state = await detail();
        return state.chatDelivery?.state === 'delivered' && state;
      },
      `${label}: exact result delivered to the original chat`,
      attempts,
    );
    assert.equal(done.task.lifecycle, 'completed');
    assert.equal(done.run.id, saved.run.id);
    assert.equal(done.run.sessionId, saved.run.sessionId);
    assert.equal(done.deliveredResult.id, saved.result.id);
    assert.equal(done.result.id, saved.result.id);
    assert.equal(done.events.filter((event) => event.kind === 'run.queued').length, 1);
    assert.equal((await call(host, 'task.list', { botId: bot.id })).total, 1);
    assert.deepEqual(requests.get(label), ['POST', 'GET']);
    const ledgerEvents = (kind) =>
      done.events.filter(
        (event) => event.kind === kind && JSON.parse(event.data).resultId === saved.result.id,
      );
    assert.equal(ledgerEvents('manager.reviewed').length, 1);
    const receipts = ledgerEvents('manager.delivered');
    assert.equal(receipts.length, 1);
    const { turn, endSeq, messageId } = JSON.parse(receipts[0].data);
    const { deliveries } = await call(host, 'chat.delivery', {
      sessionId: bot.managerId,
      turn,
      endSeq,
      messageId,
    });
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].resultId, saved.result.id);
    assert.equal(deliveries[0].taskId, task.id);
    const session = await inspect();
    assert.equal(session.assistantTexts.filter((text) => text === completionText(label)).length, 1);
    const worker = await probe(host, 'inspect-session', saved.run.sessionId);
    const workerInputs = worker.events.filter(
      (e) =>
        e.type === 'user/message' &&
        e.data.source?.kind === 'super-bot' &&
        e.data.source.taskId === task.id,
    );
    assert.deepEqual(
      workerInputs.map((e) => e.data.source.runId),
      [saved.run.id],
    );
    return {
      taskId: task.id,
      managerSessionId: bot.managerId,
      runId: saved.run.id,
      resultId: saved.result.id,
      messageId,
      externalWrites: 1,
      nativeReplies: 1,
    };
  }

  async function concurrentReviews() {
    const held = await begin('healthy-review', 'detail');
    const stopped = await begin('stopped-review', 'detail');
    const independent = await begin('independent-review');
    if (mode === 'capacity') {
      await delay(2200);
      assert.equal((await independent.detail()).task.managerReviewed, false);
      assert.equal(
        (await independent.inspect()).events.some(
          (e) =>
            e.type === 'user/message' &&
            e.data.source?.eventId === `manager-event:settled:${independent.saved.run.id}`,
        ),
        false,
      );
    } else {
      await record(independent.label, await verify(independent, 100));
      assert.equal((await stopped.inspect()).stalled, true);
    }

    await probe(host, 'native-cancel', stopped.bot.managerId);
    const nativeEnd = (await stopped.inspect()).events.findLast(
      (e) => e.type === 'turn/end' && e.data.turn === stopped.turn,
    );
    assert.deepEqual(nativeEnd?.data.reason, { kind: 'aborted', reason: { kind: 'user' } });
    if (mode === 'capacity') await record(independent.label, await verify(independent));
    assert.equal((await held.inspect()).stalled, true);
    assert.equal((await held.inspect()).stalledAborted, false);
    await probe(host, 'release-stalled-model', held.bot.managerId);
    const delivered = await verify(held);
    assert.equal(
      (await held.inspect()).events.findLast(
        (e) => e.type === 'turn/end' && e.data.turn === held.turn,
      )?.data.reason.kind,
      'completed',
    );
    await record(held.label, { ...delivered, turn: held.turn });

    const current = await stopped.detail();
    assert.equal(current.task.managerReviewed, false);
    assert.equal(current.deliveredResult, null);
    assert.equal(current.run.id, stopped.saved.run.id);
    assert.equal(current.result.id, stopped.saved.result.id);
    assert.deepEqual(requests.get(stopped.label), ['POST', 'GET']);
    await record(stopped.label, {
      turn: stopped.turn,
      reason: nativeEnd.data.reason,
      externalWrites: 1,
    });
  }

  try {
    await configure('web', {
      hmr: false,
      fullAccess: true,
      ...(mode === 'capacity' ? { managerConcurrentWakes: 2 } : {}),
    });
    host = await launch('web', 'initial');
    if (mode === 'all' || mode === 'isolation' || mode === 'capacity') await concurrentReviews();
    if (mode === 'isolation' || mode === 'capacity') {
      console.log('Proof', proofPath);
      return;
    }
    if (mode !== 'restarts') {
      const work = await begin('long-review', 'detail');
      const startedAt = performance.now();
      console.log('Holding the original automatic review for 305 seconds in', base);
      while (performance.now() - startedAt < 305_000) {
        const current = await work.inspect();
        assert.equal(current.stalled, true);
        assert.equal(current.stalledAborted, false);
        assert.equal(current.status, 'running');
        await delay(2500);
      }
      const elapsedMs = Math.floor(performance.now() - startedAt);
      const held = await work.inspect();
      assert.equal(held.stalledAborted, false);
      assert.equal(held.status, 'running');
      await probe(host, 'release-stalled-model', work.bot.managerId);
      const result = await verify(work);
      const end = (await work.inspect()).events.findLast(
        (e) => e.type === 'turn/end' && e.data.turn === work.turn,
      );
      assert.equal(end?.data.reason.kind, 'completed');
      await record(work.label, { ...result, elapsedMs, turn: work.turn });
    }
    if (mode !== 'wall-clock') {
      for (const [label, checkpoint, abrupt] of [
        ['before-decision', 'detail', true],
        ['after-decision', 'review', true],
        ['orderly-restart', 'detail', false],
      ]) {
        const work = await begin(label, checkpoint);
        await probe(host, 'checkpoint-session', work.bot.managerId);
        assert.deepEqual(
          await stop('web', abrupt),
          abrupt ? { code: null, signal: 'SIGKILL' } : { code: 0, signal: null },
        );
        host = await launch('web', label);
        const result = await verify(work);
        const restored = await work.inspect();
        const previousEnd = restored.events.findLast(
          (event) => event.type === 'turn/end' && event.data.turn === work.turn,
        );
        const plans = restored.managerAttempts.filter((action) => action.taskId === work.task.id);
        const reviews = plans.filter((action) => action.action === 'review').length;
        const deliveries = plans.filter((action) => action.action === 'deliver').length;
        assert.equal(reviews, checkpoint === 'detail' ? 1 : 0);
        assert.equal(deliveries, 1);
        if (!abrupt)
          assert.deepEqual(previousEnd?.data.reason, {
            kind: 'aborted',
            reason: { kind: 'disposed' },
          });
        await record(label, {
          ...result,
          previousEnd: previousEnd?.data.reason,
          reviewActionsAfterRestart: reviews,
          deliveryActionsAfterRestart: deliveries,
        });
      }

      const durable = await begin('reply-durable', 'review');
      await probe(host, 'arm-crash', durable.bot.managerId, 'end-durable');
      await probe(host, 'release-stalled-model', durable.bot.managerId);
      const persisted = await wait(async () => {
        const state = await probe(host, 'crash-inspect', durable.bot.managerId);
        return state.held && state.end?.data.turn === durable.turn && state.end;
      }, 'native final reply persisted while the ledger confirmation is held');
      assert.equal(persisted.data.reason.kind, 'completed');
      assert.equal((await durable.detail()).deliveredResult, null);
      assert.equal(
        (await durable.inspect()).assistantTexts.filter(
          (text) => text === completionText(durable.label),
        ).length,
        1,
      );
      await stop('web', true);
      host = await launch('web', 'reply-durable');
      const durableProof = await verify(durable);
      assert.equal((await durable.inspect()).modelSteps, 0);
      await record(durable.label, {
        ...durableProof,
        durableEnd: persisted.seq,
        replayedModelSteps: 0,
      });

      const cancelled = await begin('explicit-stop', 'detail');
      await probe(host, 'native-cancel', cancelled.bot.managerId);
      const { events } = await cancelled.inspect();
      const cancelledTurn = events.findLast((event) => event.type === 'turn/end');
      assert.equal(cancelledTurn.data.reason.kind, 'aborted');
      assert.equal(cancelledTurn.data.reason.reason?.kind, 'user');
      assert.equal((await cancelled.detail()).task.managerReviewed, false);

      const withdrawn = await begin('withdrawn', 'detail');
      await call(host, 'task.cancel', {
        requestId: randomUUID(),
        id: withdrawn.task.id,
        expectedRowVersion: withdrawn.saved.task.rowVersion,
      });
      assert.equal((await withdrawn.detail()).task.lifecycle, 'cancelled');

      const historical = await begin('historical', 'detail');
      await probe(host, 'checkpoint-session', historical.bot.managerId);
      await probe(host, 'checkpoint-session', withdrawn.bot.managerId);
      await stop('web', true);
      const db = new DatabaseSync(ledger('web'));
      try {
        // Pre-upgrade ready notices did not carry an exact resumable result marker.
        assert.equal(
          db
            .prepare(
              "UPDATE outbox SET payload=json_remove(payload, '$.reviewResultId') WHERE id=?",
            )
            .run(`manager-event:settled:${historical.saved.run.id}`).changes,
          1,
        );
      } finally {
        db.close();
      }
      host = await launch('web', 'controls-and-history');
      // Observe through at least one full automatic retry delay.
      await delay(33_000);
      for (const work of [cancelled, withdrawn, historical]) {
        const current = await work.detail();
        assert.equal(current.task.managerReviewed, false);
        assert.equal(current.run.id, work.saved.run.id);
        assert.equal(current.result.id, work.saved.result.id);
        assert.equal(current.deliveredResult, null);
        assert.equal((await work.inspect()).modelSteps, 0);
        assert.deepEqual(requests.get(work.label), ['POST', 'GET']);
        await record(work.label, {
          taskId: work.task.id,
          managerSessionId: work.bot.managerId,
          runId: current.run.id,
          resultId: current.result.id,
          externalWrites: 1,
          nativeReplies: 0,
          replayedModelSteps: 0,
        });
      }
    }
    console.log('Proof', proofPath);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
