import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

const textOf = (event) => event.data.content.map((block) => block.text ?? '').join('');
const inputsOf = (native, kind) =>
  native.events.filter((event) => event.type === 'user/message' && event.data.source.kind === kind);
const ledgerEvents = (state, kind) =>
  state.events.filter((event) => event.kind === kind).map((event) => JSON.parse(event.data));

export async function smokeRecordedEnd({
  base,
  configure,
  launch,
  stop,
  call,
  makeBot,
  probe,
  wait,
  ledger,
}) {
  const selection = process.env.SUPER_BOT_TEST_RECORDED_END;
  assert.ok(['1', 'hot', 'restart', 'quiet'].includes(selection));
  const role = 'web';
  await configure(role, {
    hmr: false,
    fullAccess: true,
    ...(selection === 'quiet' && { jobCompletionDelivery: 'quiet' }),
  });
  let host = await launch(role, 'recorded-end-first');
  const prior = (id) => {
    const db = new DatabaseSync(ledger(role), { readOnly: true });
    try {
      const row = db
        .prepare(`SELECT r.state,t.endSeq,t.endKind,t.quiet,
        EXISTS(SELECT 1 FROM resources WHERE runId=r.id) AS held
        FROM runs r JOIN run_turns t ON t.runId=r.id WHERE r.id=?`)
        .get(id);
      assert.ok(row);
      return { ...row };
    } finally {
      db.close();
    }
  };

  for (const mode of selection === '1' ? ['hot', 'restart'] : [selection]) {
    const holdManager = mode !== 'hot';
    const goal = `LATE_JOB_RESEARCH_RECORDED_END_${mode.toUpperCase()}`;
    const bot = await makeBot(host, `Recorded end ${mode}`);
    await call(host, 'bot.capacity.set', {
      botId: bot.id,
      requestId: randomUUID(),
      expectedMaxRunningTasks: null,
      maxRunningTasks: 1,
    });
    const say = (text) => probe(host, 'native-prompt', bot.managerId, text);
    const list = () => call(host, 'task.list', { botId: bot.id });
    const manager = () => probe(host, 'inspect-session', bot.managerId);
    await probe(host, 'select-test-model', bot.managerId);
    await say(goal);
    const task = await wait(
      async () => (await list()).items.find((item) => item.goal === goal),
      'original task',
    );
    const detail = () => call(host, 'task.detail', { id: task.id, sessionId: bot.managerId });
    const first = await wait(async () => {
      const state = await detail();
      if (!state.runHeld || !state.binding?.sessionId) return;
      const native = await probe(host, 'late-job-events', state.binding.sessionId);
      if (native.stalled && native.events.some((event) => event.type === 'job/registered'))
        return state;
    }, 'original Worker started an actual native Shell Job');
    const session = first.binding.sessionId;
    const worker = () => probe(host, 'late-job-events', session);
    const marker = join(first.binding.cwd, 'job-marker.txt');
    const report = join(first.binding.cwd, 'result.md');
    await wait(
      async () =>
        readFile(join(first.binding.cwd, 'job-active.txt'), 'utf8').catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        }),
      'old Shell process actually began writing in the task directory',
    );

    // A real direction while the run is active changes the row version. The old run therefore
    // uses the general recovery path when it later ends with an unsettled native Job.
    const firstDirection = `RECORDED_END_DIRECTION ${task.id} RECORDED_END_FIRST_DIRECTION 请保留原资料和原 Job 写入。`;
    await say(firstDirection);
    const active = await detail();
    assert.equal(active.directionStatus, 'next-run');
    assert.equal(active.recoveryInstruction.source.text, firstDirection);
    assert.equal(active.run.id, first.run.id);
    await probe(host, 'late-job-abort', session);
    const old = await wait(async () => {
      const state = await detail();
      return state.run?.state === 'interrupted' && state;
    }, 'old Worker was interrupted with an already recorded native end');
    assert.equal(old.task.controlMode, 'auto');
    assert.equal(old.run.id, first.run.id);
    assert.equal(old.runHeld, true);
    assert.equal(old.result, null);
    assert.equal(old.lateJobRecovery ?? null, null);
    assert.equal(old.runTurn.endKind, 'aborted');
    assert.equal(old.runTurn.quiet, 0);
    assert.ok(Number.isSafeInteger(old.runTurn.endSeq));
    const oldRow = {
      state: old.run.state,
      endSeq: old.runTurn.endSeq,
      endKind: old.runTurn.endKind,
      quiet: old.runTurn.quiet,
      held: Number(old.runHeld),
    };
    const before = await worker();
    const original = inputsOf(before, 'super-bot');
    assert.equal(original.length, 1);
    assert.equal(original[0].data.source.runId, old.run.id);
    assert.ok(
      before.events.some((event) => event.type === 'turn/end' && event.seq === old.runTurn.endSeq),
    );
    const registered = before.events.filter((event) => event.type === 'job/registered');
    assert.equal(registered.length, 1);

    const secondDirection = `RECORDED_END_DIRECTION ${task.id} RECORDED_END_SECOND_DIRECTION 请在读取旧作业记录后另写报告。${holdManager ? ' RECORDED_END_CHECKPOINT' : ''}`;
    const prompt = say(secondDirection).then(
      () => null,
      (error) => error,
    );
    const saved = await wait(async () => {
      const state = await detail();
      return state.recoveryInstruction?.source.text === secondDirection && state;
    }, 'new owner instruction durably saved while old Job is still running');
    assert.equal(saved.recoveryInstruction.runId ?? null, null);
    assert.equal(saved.run.id, old.run.id);
    assert.equal(saved.runHeld, true);
    assert.deepEqual(
      saved.recovery.jobs.map(({ id, status }) => ({ id, status })),
      [{ id: registered[0].data.jobId, status: 'running' }],
    );
    assert.deepEqual(
      saved.recoveryInstruction.directions.map((direction) => direction.source.text),
      [firstDirection, secondDirection],
    );
    if (holdManager)
      await wait(
        async () => (await manager()).stalled,
        'Manager finishing the original owner response',
      );
    else assert.equal(await prompt, null);
    assert.equal(inputsOf(await worker(), 'super-bot').length, 1);
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
    await assert.rejects(readFile(report), { code: 'ENOENT' });

    const observePanel =
      mode === 'quiet' && process.env.SUPER_BOT_TEST_RECOVERY_PANEL === '1'
        ? (await import('./smoke-recovery-panel.mjs')).observeRecoveryPanel
        : null;
    const panel = await observePanel?.({ host, bot, goal });
    const jobId = registered[0].data.jobId;
    let pending;
    try {
      await panel?.check({ activeJobId: jobId, terminalJobIds: [], pendingResult: false });
      await writeFile(join(old.binding.cwd, 'release-late-job'), 'release\n', { flag: 'wx' });
      pending = await wait(async () => {
        const native = await worker();
        if (mode === 'quiet') {
          const { pendingItems } = await probe(host, 'inspect-session', session);
          return (
            native.status === 'idle' &&
            pendingItems.length === 1 &&
            pendingItems[0].target === 'next-step' &&
            native
          );
        }
        return native.stalled && inputsOf(native, 'tool-jobs').length === 1 && native;
      }, 'native Job completion yields a separate result to consume');
      await panel?.check({ activeJobId: null, terminalJobIds: [jobId], pendingResult: true });
    } finally {
      await panel?.close();
    }
    const terminal = pending.events.filter((event) => event.type === 'job/settled');
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0].data.jobId, registered[0].data.jobId);
    assert.equal(terminal[0].data.status, 'completed');
    assert.equal(terminal[0].data.producerReported, true);
    assert.ok(terminal[0].seq > old.runTurn.endSeq);
    assert.equal(await readFile(marker, 'utf8'), 'JOB_EFFECT_ONCE\n');
    assert.equal((await detail()).runHeld, true);
    assert.equal(inputsOf(pending, 'super-bot').length, 1);
    const notice = inputsOf(pending, 'tool-jobs')[0];
    let consumed;
    if (mode === 'quiet') assert.equal(notice, undefined);
    else {
      await probe(host, 'release-stalled-model', session);
      consumed = await wait(async () => {
        const native = await worker();
        return native.events.find((event) => event.type === 'turn/end' && event.seq > notice.seq);
      }, 'actual native Job result notice finished');
      assert.equal(consumed.data.reason.kind, 'completed');
    }
    await probe(host, 'checkpoint-session', session);
    await writeFile(
      join(base, `${mode}-before-continuation.json`),
      JSON.stringify(
        {
          taskId: task.id,
          workerSessionId: session,
          oldRunId: old.run.id,
          old: oldRow,
          directionIds: saved.recoveryInstruction.directions.map((direction) => direction.id),
          terminalJobSeq: terminal[0].seq,
          resultInputSeq: notice?.seq ?? null,
          resultTurnEndSeq: consumed?.seq ?? null,
          resultPendingInNativeInbox: mode === 'quiet',
        },
        null,
        2,
      ),
    );

    if (mode === 'restart') {
      assert.equal((await detail()).recoveryInstruction.runId ?? null, null);
      await probe(host, 'checkpoint-session', bot.managerId);
      const stopped = await stop(role, true);
      assert.equal(stopped.signal, 'SIGKILL');
      await prompt;
      assert.deepEqual(prior(old.run.id), oldRow);
      host = await launch(role, 'recorded-end-restarted');
    } else if (mode === 'quiet') {
      await probe(host, 'release-stalled-model', bot.managerId);
      assert.equal(await prompt, null);
    }

    const done = await wait(
      async () => {
        const state = await detail();
        return (
          state.directionStatus === 'entered' && state.chatDelivery?.state === 'delivered' && state
        );
      },
      `saved directions entered the original Worker and the report was delivered (${mode})`,
      185,
    );
    const verify = async () => {
      const state = await detail();
      const native = await worker();
      const inputs = inputsOf(native, 'super-bot');
      assert.equal(native.status, 'idle');
      assert.equal(state.task.id, task.id);
      assert.equal(state.binding.sessionId, session);
      assert.equal(state.binding.generation, old.binding.generation);
      assert.equal(state.run.id, done.run.id);
      assert.notEqual(state.run.id, old.run.id);
      assert.equal(state.runHeld, false);
      assert.equal(
        state.recoveryInstruction.source.messageId,
        saved.recoveryInstruction.source.messageId,
      );
      assert.equal(state.recoveryInstruction.runId, done.run.id);
      assert.equal(ledgerEvents(state, 'run.queued').length, 2);
      assert.deepEqual(
        ledgerEvents(state, 'run.settled').map((event) => event.runId),
        [done.run.id],
      );
      assert.equal(inputs.length, 2);
      assert.equal(inputs[0].data.id, original[0].data.id);
      assert.equal(inputs[0].data.source.runId, old.run.id);
      assert.equal(inputs[1].data.source.runId, done.run.id);
      assert.equal(inputs[1].data.source.taskId, task.id);
      const results = inputsOf(native, 'tool-jobs');
      assert.equal(results.length, 1);
      assert.match(textOf(results[0]), /BASELINE_NATIVE_RESULT/);
      if (mode === 'quiet') {
        assert.ok(results[0].seq > state.runTurn.startSeq && results[0].seq < state.runTurn.endSeq);
      } else assert.ok(inputs[1].seq > consumed.seq);
      for (const direction of [firstDirection, secondDirection])
        assert.equal(textOf(inputs[1]).split(direction).length - 1, 1);
      assert.equal(native.events.filter((event) => event.type === 'job/registered').length, 1);
      assert.equal(
        native.events.filter((event) => event.type === 'tool/call' && event.data.name === 'bash')
          .length,
        1,
      );
      assert.equal(await readFile(marker, 'utf8'), 'JOB_EFFECT_ONCE\n');
      assert.equal(await readFile(report, 'utf8'), 'Independent report after readback.\n');
      assert.equal((await list()).total, 1);
      const chat = await manager();
      assert.deepEqual(inputsOf(chat, 'user').map(textOf), [goal, firstDirection, secondDirection]);
      const deliveries = chat.toolResults
        .flatMap(({ message }) => message.content)
        .filter(
          (block) =>
            block.type === 'text' &&
            block.text.includes(`"delivery":{"taskId":"${task.id}","resultId":"${done.result.id}"`),
        );
      assert.equal(deliveries.length, 1);
      assert.equal(
        ledgerEvents(state, 'manager.delivered').filter(
          (event) => event.resultId === done.result.id,
        ).length,
        1,
      );
      return {
        originalInputs: 1,
        continuationInputs: 1,
        userMessages: 3,
        originalEffectWrites: 1,
        nextRunId: done.run.id,
        nextInputSeq: inputs[1].seq,
        resultInputSeq: results[0].seq,
        resultId: done.result.id,
      };
    };
    await verify();
    if (observePanel) {
      const completedPanel = await observePanel({ host, bot, goal });
      try {
        await completedPanel.checkRecovered();
      } finally {
        await completedPanel.close();
      }
    }
    await delay(2500);
    await verify();
    await stop(role);
    assert.deepEqual(prior(old.run.id), { ...oldRow, held: 0 });
    host = await launch(role, `recorded-end-${mode}-reopened`);
    await probe(host, 'inspect-session', session);
    const verified = await verify();
    await writeFile(join(base, `${mode}-proof.json`), JSON.stringify(verified, null, 2));
    console.log(
      `PASS recorded end (${mode}): one original input and one continuation, one prior effect, verified after reopening (${base})`,
    );
  }
}
