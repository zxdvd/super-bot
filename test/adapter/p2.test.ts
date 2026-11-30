/** P2 regressions through the installed management tool and real durable ledger.
 * Only the native host boundary is synthetic; no running host or user data is touched. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { ToolsService } from '@deepseek-ai/dsh-tools';
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { Managers } from '../../src/manager.ts';
import { DshExecution } from '../../src/dsh.ts';
import { Store } from '../../src/store.ts';
import { collectEvidence, readEvidence } from '../../src/evidence.ts';
import { canReviewResult, resultHeading } from '../../src/ui/work/format.ts';

function fixture(
  t: TestContext,
  workspace = false,
  extra: (directory: string) => Record<string, unknown> = () => ({}),
) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const root = realpathSync(process.cwd());
  mkdirSync(join(root, '.runtime'), { recursive: true });
  const directory = mkdtempSync(join(root, '.runtime', 'p2-adapter-')),
    database = join(directory, 'ledger.sqlite');
  const extras = extra(directory);
  let store = new Store(database);
  const bot = store.createBot('bot', { name: 'P2 Bot', instructions: 'Synthetic regression only' });
  const manager = store.beginManager('manager', bot.id, directory);
  store.confirmManager(manager.id, manager.requestedSessionId);
  const listeners = new Map<string, Function[]>(),
    tools = new Map<string, any>(),
    agents = new Map<string, any>();
  // Use the installed DSH registry and native JSON transport, not a hand-written normalizer.
  const toolContext = new Context();
  toolContext.provide('systemPrompt', { tools: () => () => {} });
  const registry = new ToolsService(toolContext),
    executor = new NativeToolExecutor(toolContext),
    registrations: (() => void)[] = [];
  const nativeAgent = { id: manager.requestedSessionId } as Agent;
  const nativeResult = async (callId: string, args: Record<string, unknown>) => {
    const signal = new AbortController().signal;
    const toolSet = await registry.resolve({
      agent: nativeAgent,
      modelSelection: { provider: 'synthetic', model: 'synthetic' },
      signal,
    });
    try {
      return (
        await executor.execute({
          calls: [
            {
              type: 'tool-call',
              id: ToolCallId(callId),
              name: 'super_bot_manage',
              arguments: JSON.stringify(args),
            },
          ],
          agent: nativeAgent,
          toolSet,
          signal,
        })
      ).results[0]!.result;
    } finally {
      toolSet.dispose();
    }
  };
  let delivered: any;
  const workerEvents = new Map<string, any[]>();
  const titles = new Map<any, any>();
  const ctx = {
    permissionPresets: { set: () => {} },
    sessionTitle: {
      get: (session: any) => titles.get(session),
      rename: (session: any, title: string) => {
        const value = { title, source: { kind: 'user' } };
        titles.set(session, value);
        return value;
      },
    },
    sessions: { get: (id: string) => agents.get(id)?.session, flush: async () => true },
    sessionPersistence: {
      open: async (id: string) => ({
        header: { id },
        read: async () => ({ events: structuredClone(workerEvents.get(id) ?? []) }),
        close: async () => {},
      }),
    },
    effect: (callback: () => unknown) => callback(),
    on: (name: string, callback: Function) => {
      const list = listeners.get(name) ?? [];
      list.push(callback);
      listeners.set(name, list);
      return () => {
        list.splice(list.indexOf(callback), 1);
      };
    },
    tools: {
      register: (tool: any, options: any) => {
        tools.set(tool.name, tool);
        const off = registry.register(tool, options);
        registrations.push(off);
        return off;
      },
    },
    agents: { get: (id: string) => agents.get(id), list: () => [], isOwnedBy: () => false },
    jobs: { list: () => [] },
    workingDirectory: { get: (session: any) => session.header.cwd },
    sessionProjections: {
      snapshot: () => ({
        values: { modelSelection: { next: { provider: 'synthetic', model: 'synthetic' } } },
      }),
    },
    workspaceRegistry: {
      create: async (cwd: string) => ({ id: cwd, attachSession: async () => {} }),
    },
    sessionController: {
      create: async ({ workspaceId, sessionId }: { workspaceId: string; sessionId: string }) => {
        let resolveIdle: () => void = () => {},
          idle = Promise.resolve();
        const agent: any = {
          id: sessionId,
          session: {
            id: sessionId,
            header: { cwd: workspaceId },
            get seq() {
              return workerEvents.get(sessionId)?.length ?? 0;
            },
          },
          status: 'idle',
          model: {
            current: () => ({ provider: 'synthetic', model: 'synthetic' }),
            select: () => {},
          },
          inbox: { nextTurn: [], nextStep: [], remove: () => {} },
          ctx: {
            systemPrompt: { section: () => () => {} },
            tools: { restrict: () => () => {}, guard: () => () => {} },
            on: () => () => {},
          },
          messages: [],
          followup: (message: any) => {
            delivered = message;
            agent.messages.push(message);
            agent.status = 'running';
            agent.turn = (agent.turn ?? 0) + 1;
            void emit({ type: 'turn/start', data: { turn: agent.turn } }, sessionId);
            idle = new Promise<void>((resolve) => {
              resolveIdle = resolve;
            });
          },
          whenIdle: () => idle,
          finish: () => {
            const ended = emit(
              { type: 'turn/end', data: { turn: agent.turn, reason: { kind: 'completed' } } },
              sessionId,
            );
            agent.status = 'idle';
            resolveIdle();
            return ended;
          },
          cancel: () => {
            agent.status = 'idle';
            resolveIdle();
          },
        };
        agents.set(sessionId, agent);
        return { sessionId };
      },
      resolveAgent: async (sessionId: string) =>
        agents.has(sessionId)
          ? { agent: agents.get(sessionId) }
          : { error: 'synthetic missing session' },
    },
  } as unknown as Context;
  const options = () => ({
    fullAccess: workspace,
    ...(workspace ? { workspace: directory } : {}),
    ...extras,
  });
  let execution = new DshExecution(ctx, store, directory, options()),
    managers = new Managers(
      ctx,
      store,
      execution,
      directory,
      () => 'https://example.test',
      options(),
    );
  const install = () => {
    execution.install();
    managers.install();
  };
  install();
  const managerSession = { id: manager.requestedSessionId };
  let managerTurn: number | undefined;
  const emit = async (event: any, sessionId = manager.requestedSessionId) => {
    const session =
      agents.get(sessionId)?.session ??
      (sessionId === managerSession.id ? managerSession : { id: sessionId });
    if (sessionId === managerSession.id) {
      if (event.type === 'turn/start') managerTurn = event.data.turn;
      if (event.type === 'turn/end') {
        event = { ...event, data: { turn: managerTurn, ...event.data } };
        managerTurn = undefined;
      }
    }
    if (sessionId !== manager.requestedSessionId || agents.has(sessionId)) {
      const events = workerEvents.get(sessionId) ?? [];
      event = {
        ...event,
        seq: events.length,
        ...(event.type === 'user/message' ? { surfaceOp: 'append' } : {}),
      };
      events.push(event);
      workerEvents.set(sessionId, events);
    }
    for (const listener of listeners.get('session/event') ?? []) await listener(session, event);
  };
  const native = async (id: string, seq: number, text: string) => {
    if (managerTurn === undefined) await emit({ type: 'turn/start', data: { turn: 1 } });
    await emit({
      type: 'user/message',
      surfaceOp: 'append',
      seq,
      data: { id, source: { kind: 'user', rpcId: `rpc:${id}` }, content: [{ type: 'text', text }] },
    });
  };
  return {
    get store() {
      return store;
    },
    get execution() {
      return execution;
    },
    bot,
    manager,
    directory,
    tools,
    emit,
    native,
    nativeResult,
    ctx,
    agents,
    get managers() {
      return managers;
    },
    schemas: () => registry.schemas(),
    nativeCall: async (callId: string, args: Record<string, unknown>) => {
      const result = await nativeResult(callId, args);
      assert.ok(!result.isError, JSON.stringify(result.error));
      return result.value as any;
    },
    delivered: () => delivered,
    finish: async (
      taskId: string,
      files: string[],
      kind: 'ready' | 'waiting' = 'ready',
      text?: { summary: string; checks: string },
    ) => {
      const run = store.latestRun(taskId)!,
        agent = agents.get(run.sessionId);
      await emit({ type: 'user/message', seq: 1, data: agent.messages.at(-1) }, run.sessionId);
      const report = await tools
        .get('super_bot_report')
        .execute(
          {
            kind,
            summary: kind === 'ready' ? '合成成果' : '请补充语言',
            checks: '逐项回读',
            ...text,
            files,
          },
          {
            agent: agents.get(run.sessionId),
            callId: 'ready',
            signal: new AbortController().signal,
            concludeTurn: () => {},
          },
        );
      agents.get(run.sessionId).finish();
      await new Promise<void>((resolve) => setImmediate(resolve));
      return report;
    },
    call: (callId: string, args: Record<string, unknown>, signal = new AbortController().signal) =>
      tools
        .get('super_bot_manage')
        .execute(args, { agent: { id: manager.requestedSessionId }, callId, signal }),
    reload: async () => {
      await managers.dispose();
      await execution.dispose();
      registrations.splice(0).forEach((off) => off());
      listeners.clear();
      store.close();
      store = new Store(database);
      execution = new DshExecution(ctx, store, directory, options());
      managers = new Managers(
        ctx,
        store,
        execution,
        directory,
        () => 'https://example.test',
        options(),
      );
      managerTurn = undefined;
      install();
    },
    close: async () => {
      await managers.dispose();
      await execution.dispose();
      registrations.splice(0).forEach((off) => off());
      store.close();
      assert.equal(realpathSync(directory), directory);
      assert.ok(directory.startsWith(join(root, '.runtime', 'p2-adapter-')));
      rmSync(directory, { recursive: true, force: true });
      t.mock.timers.reset();
    },
  };
}

for (const expectedStage of ['waiting', 'dispatched'] as const)
  test(`native stage advancement and replay return the same ${expectedStage} decision`, async (t) => {
    const origin = 'https://gitlab.example.invalid';
    const f = fixture(t, false, () => ({ gitLabObserverOrigin: origin }));
    try {
      await f.native('request', 1, '写说明，等指定流水线通过后核对产物。');
      const created = await f.nativeCall('create', { action: 'create', goal: '说明' });
      const run = f.store.latestRun(created.task.id)!;
      await f.emit({ type: 'user/message', data: f.delivered() }, run.sessionId);
      f.store.workerReport(run.id, 'checkpoint', {
        kind: 'stage',
        stage: '说明已写',
        evidenceRef: 'pipeline/42',
        summary: '说明已写，流水线结果待查',
        checks: '回读说明',
      });
      await f.agents.get(run.sessionId).finish();
      const before = await f.nativeCall('before', { action: 'detail', taskId: created.task.id });
      assert.equal(before.stage.state, 'awaiting-decision');
      const args = {
        action: 'advance_stage',
        taskId: created.task.id,
        expectedRowVersion: before.task.rowVersion,
        runId: run.id,
        nextStep: '核对流水线产物',
        ...(expectedStage === 'waiting'
          ? {
              condition: {
                kind: 'gitlab-pipeline',
                sourceOrigin: origin,
                project: 'fixture/docs',
                number: 42,
              },
            }
          : {}),
      };
      const first = await f.nativeResult('advance', args);
      const replay = await f.nativeCall('advance', args);
      const after = await f.nativeCall('after', { action: 'detail', taskId: created.task.id });
      assert.equal(replay.stage.state, expectedStage);
      assert.equal(after.result, null);
      assert.equal(after.events.filter((event: any) => event.kind === 'stage.decided').length, 1);
      if (expectedStage === 'waiting') {
        assert.equal(after.runHeld, false);
        assert.deepEqual(replay.stage, after.stage);
      } else {
        assert.equal(after.runHeld, true);
        assert.equal(replay.stage.dispatchedRunId, after.run.id);
        assert.equal(replay.run.id, after.run.id);
        assert.equal(replay.run.sessionId, run.sessionId);
        assert.equal(
          after.events.filter((event: any) => event.kind === 'stage.dispatched').length,
          1,
        );
      }
      assert.ok(!first.isError, JSON.stringify(first.error));
      assert.deepEqual(first.value, replay);
    } finally {
      await f.close();
    }
  });

for (const policy of ['bot', 'human'] as const)
  test(`native chat creates a task for ${policy} acceptance and delivers the reviewed result`, async (t) => {
    const f = fixture(t);
    try {
      await f.native(
        'request',
        1,
        policy === 'human' ? '写一份说明，最后由我亲自验收。' : '写一份说明，完成后把文件给我。',
      );
      const created = await f.nativeCall('create', {
        action: 'create',
        goal: '说明',
        acceptance: '正文包含两项事实',
        ...(policy === 'human' ? { reviewPolicy: 'human' } : {}),
      });
      const taskId = created.task.id;
      assert.equal(created.task.reviewPolicy, policy);
      const file = join(f.store.activeBinding(taskId)!.cwd, 'outline.md');
      writeFileSync(file, '事实一\n事实二\n');
      await f.finish(taskId, [file]);
      const before = await f.nativeCall('detail', { action: 'detail', taskId });
      assert.equal(before.task.lifecycle, 'review');
      assert.equal(before.delivery.botReviewPending, true);
      assert.equal(before.delivery.humanAcceptanceRequired, policy === 'human');
      assert.equal(before.evidenceValidation.status, 'verified');
      assert.match(before.files[0].text, /事实一\n事实二/);
      const resultId = before.result.id;
      const delivery = { action: 'deliver', taskId, resultId, text: '说明已回读，包含两项事实。' };
      if (policy === 'bot') {
        const early = await f.nativeResult('early-delivery', delivery);
        assert.ok(early.isError);
        assert.match(JSON.stringify(early.error), /请先按任务的验收条件/);
      }
      const reviewed = await f.nativeCall('review', {
        action: 'review',
        taskId,
        resultId,
        expectedRowVersion: before.task.rowVersion,
        verdict: 'accept',
        note: '已逐项回读正文中两项事实。',
      });
      assert.equal(reviewed.task.lifecycle, policy === 'bot' ? 'completed' : 'review');
      assert.equal(reviewed.humanAcceptanceRequired, policy === 'human');
      const delivered = (await f.nativeCall('deliver', delivery)).delivery;
      assert.equal(delivered.humanAcceptanceRequired, policy === 'human');
      assert.equal(delivered.nativeDelivery, true);
      assert.equal(delivered.resultId, resultId);
      assert.equal(delivered.text, delivery.text);
      assert.equal(delivered.markdown, undefined);
      await f.emit({ type: 'turn/start', data: { turn: 2 } });
      await f.native('continue', 2, '继续。');
      const noNewDirection = await f.nativeResult('continue', {
        action: 'continue',
        taskId,
        expectedRowVersion: reviewed.task.rowVersion,
        userInstruction: '继续。',
        useLatestDirection: true,
      });
      assert.ok(noNewDirection.isError);
      assert.equal(f.store.getTask(taskId).lifecycle, reviewed.task.lifecycle);
      const result = f.store.resultById(resultId)!;
      assert.equal(result.humanAcceptedAt, null);
      assert.equal(
        f.store.taskDetail(taskId).progress.acceptance?.actor,
        policy === 'bot' ? 'bot' : undefined,
      );
    } finally {
      await f.close();
    }
  });

test('pausing a Bot review preserves optional owner acceptance and resumes Bot review', async (t) => {
  const f = fixture(t);
  try {
    await f.native('request', 1, '写一份说明，完成后把文件给我。');
    const { task } = await f.nativeCall('create', {
      action: 'create',
      goal: '说明',
      acceptance: '回读事实',
    });
    const file = join(f.store.activeBinding(task.id)!.cwd, 'result.md');
    writeFileSync(file, '合成事实');
    await f.finish(task.id, [file]);
    const before = await f.nativeCall('before', { action: 'detail', taskId: task.id });
    assert.equal(canReviewResult(before.task), false);
    await f.native('pause', 2, '先暂停说明任务的自动管理。');
    await f.nativeCall('pause', {
      action: 'pause',
      taskId: task.id,
      expectedRowVersion: before.task.rowVersion,
      userInstruction: '先暂停说明任务的自动管理。',
    });
    const paused = await f.nativeCall('paused', { action: 'detail', taskId: task.id });
    assert.equal(paused.task.controlMode, 'paused');
    assert.equal(paused.task.lifecycle, 'review');
    assert.equal(paused.result.id, before.result.id);
    assert.equal(paused.progress.acceptance, null);
    assert.equal(paused.delivery.humanAcceptanceRequired, false);
    assert.equal(paused.delivery.botReviewPending, true);
    assert.equal(canReviewResult(paused.task), true);
    assert.equal(resultHeading(paused.task), '成果 · Bot 验收已暂停');
    assert.match(
      paused.attentions.find((item: any) => item.kind === 'review')?.question,
      /Bot 验收已暂停/,
    );
    const review = {
      action: 'review',
      taskId: task.id,
      resultId: before.result.id,
      verdict: 'accept',
      note: '已回读合成事实。',
    };
    const early = await f.nativeResult('review-paused', {
      ...review,
      expectedRowVersion: paused.task.rowVersion,
    });
    assert.ok(early.isError);
    await f.native('resume', 3, '恢复说明任务的自动管理。');
    const resumed = await f.nativeCall('resume', {
      action: 'resume',
      taskId: task.id,
      expectedRowVersion: paused.task.rowVersion,
      userInstruction: '恢复说明任务的自动管理。',
    });
    assert.equal(resumed.task.controlMode, 'auto');
    assert.equal(resumed.task.lifecycle, 'review');
    assert.equal(canReviewResult(resumed.task), false);
    const accepted = await f.nativeCall('review-resumed', {
      ...review,
      expectedRowVersion: resumed.task.rowVersion,
    });
    assert.equal(accepted.task.lifecycle, 'completed');
    assert.equal(f.store.taskDetail(task.id).progress.acceptance?.actor, 'bot');
  } finally {
    await f.close();
  }
});

test('replaying an older native create retains its stored human review policy', async (t) => {
  const f = fixture(t);
  try {
    const text = '写一份介绍，稍后补充范围。';
    const source = { sessionId: f.manager.requestedSessionId, messageId: 'old', seq: 1, text };
    const old = f.store.createTask(
      `manager:${f.manager.id}:create-before-upgrade`,
      { botId: f.bot.id, goal: '旧任务', scope: '', acceptance: '', reviewPolicy: 'human' },
      source,
    );
    await f.reload();
    await f.native(source.messageId, source.seq, text);
    const args = { action: 'create', goal: old.goal, dispatch: false };
    for (const callId of ['create-before-upgrade', 'replayed-intent']) {
      const { task } = await f.nativeCall(callId, args);
      assert.equal(task.id, old.id);
      assert.equal(task.reviewPolicy, 'human');
    }
    assert.equal(f.store.listTasks({ botId: f.bot.id }).total, 1);
  } finally {
    await f.close();
  }
});

for (const [label, fields] of Object.entries({
  omitted: {},
  'empty scope': { scope: '' },
  'empty acceptance': { acceptance: '' },
  'both empty': { scope: '', acceptance: '' },
}))
  test(`respond native tool accepts ${label} optional fields for a bound Worker question`, async (t) => {
    const f = fixture(t);
    try {
      const schema = f.schemas().find((tool) => tool.name === 'super_bot_manage')!
        .parameters as any;
      assert.deepEqual(schema.required, ['action']);
      assert.deepEqual(schema.properties.scope, { type: 'string' });
      assert.deepEqual(schema.properties.acceptance, { type: 'string' });
      await f.native('request', 1, '按原范围写介绍。');
      const created = await f.nativeCall('create', {
        action: 'create',
        dispatch: false,
        goal: '介绍',
        scope: '原范围',
        acceptance: '回读',
      });
      const prepared = await f.nativeCall('prepare', {
        action: 'dispatch',
        taskId: created.task.id,
        expectedRowVersion: created.task.rowVersion,
      });
      await f.nativeCall('dispatch', {
        action: 'dispatch',
        taskId: created.task.id,
        expectedRowVersion: prepared.task.rowVersion,
      });
      await f.finish(created.task.id, [], 'waiting');
      const before = await f.nativeCall('detail', { action: 'detail', taskId: created.task.id }),
        attention = before.attentions.find((a: any) => a.kind === 'input' && a.state === 'open');
      assert.ok(before.binding);
      assert.equal(before.task.scope, '原范围');
      assert.equal(before.task.acceptance, '回读');
      await f.emit({ type: 'turn/start', data: { turn: 2 } });
      await f.native('answer', 4, '使用中文。');
      const args = {
        action: 'respond',
        taskId: created.task.id,
        attentionId: attention.id,
        expectedRowVersion: before.task.rowVersion,
      };
      const first = await f.nativeCall('answer', { ...args, ...fields });
      assert.equal(first.input.content, '使用中文。');
      for (const retryFields of [
        {},
        { scope: '' },
        { acceptance: '' },
        { scope: '', acceptance: '' },
      ]) {
        const retry = await f.nativeCall('answer', { ...args, ...retryFields });
        assert.deepEqual(retry, first);
      }
      const after = await f.nativeCall('after', { action: 'detail', taskId: created.task.id });
      assert.equal(after.task.taskRevision, before.task.taskRevision);
      assert.equal(after.task.scope, '原范围');
      assert.equal(after.task.acceptance, '回读');
      assert.equal(after.events.filter((e: any) => e.kind === 'attention.answered').length, 1);
      const detached = await f.execution.endTaskLink(
        'session.detach',
        'detach',
        created.task.id,
        after.task.rowVersion,
      );
      for (const retryFields of [
        {},
        { scope: '' },
        { acceptance: '' },
        { scope: '', acceptance: '' },
      ]) {
        const retry = await f.nativeCall('answer', { ...args, ...retryFields });
        assert.deepEqual(retry.input, first.input);
        assert.equal(retry.task.rowVersion, detached.rowVersion);
      }
      await f.reload();
      await f.native('answer', 4, '使用中文。');
      assert.deepEqual(
        (await f.nativeCall('answer', { ...args, scope: '', acceptance: '' })).input,
        first.input,
      );
      const resumed = f.store.controlTask('resume', created.task.id, detached.rowVersion, 'auto');
      const rebound = await f.nativeCall('rebind', {
        action: 'dispatch',
        taskId: created.task.id,
        expectedRowVersion: resumed.rowVersion,
      });
      assert.equal(rebound.prepared, true);
      assert.deepEqual((await f.nativeCall('answer', args)).input, first.input);
      assert.equal(
        f.store.taskDetail(created.task.id).events.filter((e) => e.kind === 'attention.answered')
          .length,
        1,
      );
    } finally {
      await f.close();
    }
  });

test('respond native tool delivers an empty-field answer to the bound Worker without revising authorization', async (t) => {
  const f = fixture(t);
  try {
    await f.native('request', 1, '按原范围写介绍。');
    const created = await f.nativeCall('create', {
      action: 'create',
      dispatch: false,
      goal: '介绍',
      scope: '原范围',
      acceptance: '回读',
    });
    const prepared = await f.nativeCall('prepare', {
      action: 'dispatch',
      taskId: created.task.id,
      expectedRowVersion: created.task.rowVersion,
    });
    await f.nativeCall('dispatch', {
      action: 'dispatch',
      taskId: created.task.id,
      expectedRowVersion: prepared.task.rowVersion,
    });
    await f.finish(created.task.id, [], 'waiting');
    const before = f.store.taskDetail(created.task.id),
      attention = before.attentions.find((a) => a.kind === 'input' && a.state === 'open')!;
    await f.emit({ type: 'turn/start', data: { turn: 2 } });
    await f.native('answer', 4, '使用中文。');
    const answered = await f.nativeCall('answer', {
      action: 'respond',
      taskId: created.task.id,
      attentionId: attention.id,
      expectedRowVersion: before.task.rowVersion,
      scope: '',
      acceptance: '',
    });
    const continued = await f.nativeCall('continue', {
      action: 'dispatch',
      taskId: created.task.id,
      expectedRowVersion: answered.task.rowVersion,
    });
    assert.equal(continued.run.inputId, answered.input.id);
    assert.equal(continued.run.sessionId, before.binding!.sessionId);
    assert.equal(continued.run.taskRevision, before.task.taskRevision);
    assert.ok(f.delivered().content[0].text.includes('使用中文。'));
    await f.finish(created.task.id, [], 'waiting');
    const after = await f.nativeCall('after', { action: 'detail', taskId: created.task.id });
    assert.equal(after.input.id, answered.input.id);
    assert.equal(after.input.state, 'entered');
    assert.equal(after.attentions.find((a: any) => a.id === attention.id).state, 'resolved');
    assert.equal(after.task.scope, '原范围');
    assert.equal(after.task.acceptance, '回读');
    assert.equal(after.task.taskRevision, before.task.taskRevision);
  } finally {
    await f.close();
  }
});

test('respond native tool keeps source, version, valued-input and invalid-type rejection boundaries', async (t) => {
  const f = fixture(t);
  try {
    await f.native('request', 1, '按原范围写介绍。');
    const created = await f.nativeCall('create', {
      action: 'create',
      dispatch: false,
      goal: '介绍',
      scope: '原范围',
      acceptance: '回读',
    });
    const prepared = await f.nativeCall('prepare', {
      action: 'dispatch',
      taskId: created.task.id,
      expectedRowVersion: created.task.rowVersion,
    });
    await f.nativeCall('dispatch', {
      action: 'dispatch',
      taskId: created.task.id,
      expectedRowVersion: prepared.task.rowVersion,
    });
    await f.finish(created.task.id, [], 'waiting');
    const before = await f.nativeCall('detail', { action: 'detail', taskId: created.task.id }),
      attention = before.attentions.find((a: any) => a.kind === 'input' && a.state === 'open');
    const args = {
      action: 'respond',
      taskId: created.task.id,
      attentionId: attention.id,
      expectedRowVersion: before.task.rowVersion,
      scope: '',
      acceptance: '',
    };
    const rejected = async (callId: string, data: Record<string, unknown>, message: string) => {
      const result = await f.nativeResult(callId, data);
      assert.equal(result.isError, true);
      assert.equal(result.error?.message, message);
    };
    await f.emit({ type: 'turn/start', data: { turn: 2 } });
    for (const source of [
      { kind: 'super-bot-manager', botId: f.bot.id, managerId: f.manager.id, eventId: 'missing' },
      { kind: 'synthetic-automatic', rpcId: 'not-native' },
      { kind: 'user' },
    ]) {
      await f.emit({
        type: 'user/message',
        seq: 2,
        data: {
          id: 'automatic',
          source,
          content: [{ type: 'text', text: '自动通知不能授权回答' }],
        },
      });
      await rejected(
        'automatic',
        args,
        '需要当前对话中的真实用户消息；自动通知不能代替用户提出新工作、回答或返工。',
      );
    }
    await f.emit(
      {
        type: 'user/message',
        seq: 3,
        data: {
          id: 'foreign',
          source: { kind: 'user', rpcId: 'foreign' },
          content: [{ type: 'text', text: '其他对话' }],
        },
      },
      'other-session',
    );
    await rejected(
      'foreign-source',
      args,
      '需要当前对话中的真实用户消息；自动通知不能代替用户提出新工作、回答或返工。',
    );
    await f.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    await f.emit({ type: 'turn/start', data: { turn: 3 } });
    await f.native('answer-last', 6, '保留背景。');
    await f.native('answer-first', 4, '使用中文。');
    await f.native('answer-first', 8, '重复投递不能覆盖原文。');
    for (const [field, label] of [
      ['scope', '任务范围'],
      ['acceptance', '验收条件'],
    ]) {
      for (const [index, value] of [null, false, 0, [], {}, ' \t\n'].entries())
        await rejected(
          `invalid:${field}:${index}`,
          { ...args, scope: undefined, acceptance: undefined, [field]: value },
          `请填写${label}。`,
        );
      await rejected(
        `oversize:${field}`,
        { ...args, scope: undefined, acceptance: undefined, [field]: 'x'.repeat(10001) },
        `${label}不能超过 10000 字符。`,
      );
      await rejected(
        `valued:${field}`,
        { ...args, scope: undefined, acceptance: undefined, [field]: '扩大授权' },
        '执行会话已关联，不能通过补充缺项修改任务范围。',
      );
    }
    await rejected(
      'stale',
      { ...args, expectedRowVersion: before.task.rowVersion - 1 },
      '任务已经更新，请刷新后回答。',
    );
    assert.equal(f.store.getTask(created.task.id).rowVersion, before.task.rowVersion);
    assert.equal(f.store.pendingInput(created.task.id), null);
    const first = await f.nativeCall('answer', args);
    assert.equal(first.input.content, '使用中文。\n\n保留背景。');
    const after = await f.nativeCall('after', { action: 'detail', taskId: created.task.id });
    assert.deepEqual(
      JSON.parse(after.events.find((e: any) => e.kind === 'attention.answered').data).source,
      {
        sessionId: f.manager.requestedSessionId,
        messageId: 'answer-last',
        seq: 6,
        text: '使用中文。\n\n保留背景。',
        messages: [
          { messageId: 'answer-first', seq: 4, text: '使用中文。' },
          { messageId: 'answer-last', seq: 6, text: '保留背景。' },
        ],
      },
    );
    await rejected(
      'answered',
      { ...args, expectedRowVersion: after.task.rowVersion },
      '问题已失效或已有回答。',
    );
    await rejected(
      'answer',
      { ...args, scope: '改变已提交请求', acceptance: undefined },
      '同一请求标识不能用于不同的内容。',
    );
    await f.native('new-source', 9, '新来源不能借用旧回执。');
    await rejected('answer', args, '同一请求标识不能用于不同的内容。');
    await f.emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
    await rejected(
      'answer',
      args,
      '需要当前对话中的真实用户消息；自动通知不能代替用户提出新工作、回答或返工。',
    );
    assert.equal(
      f.store.taskDetail(created.task.id).events.filter((e) => e.kind === 'attention.answered')
        .length,
      1,
    );
  } finally {
    await f.close();
  }
});

test('P2 incomplete unbound task can be completed by a real chat answer and dispatched', async (t) => {
  const f = fixture(t);
  try {
    await f.native('request', 1, '请安排一份介绍，范围和检查稍后补充。');
    const created = await f.nativeCall('create', {
      action: 'create',
      dispatch: false,
      goal: '项目介绍',
    });
    const before = await f.call('before', { action: 'detail', taskId: created.task.id });
    assert.equal(before.binding, null);
    assert.equal(before.task.status, 'needs-input');
    const attention = before.attentions.find((a: any) => a.kind === 'input' && a.state === 'open');
    assert.ok(attention);
    await assert.rejects(
      f.call('early-dispatch', {
        action: 'dispatch',
        taskId: created.task.id,
        expectedRowVersion: before.task.rowVersion,
      }),
      { code: 'not-ready' },
    );
    await f.emit({ type: 'turn/start', data: { turn: 2 } });
    await f.native('scope-answer', 5, '仅在任务目录写介绍；包含背景和结论，并回读检查。');
    const args = {
      action: 'respond',
      taskId: created.task.id,
      attentionId: attention.id,
      expectedRowVersion: before.task.rowVersion,
      scope: '仅在任务目录写介绍',
      acceptance: '包含背景和结论，并回读检查',
    };
    const completed = await f.nativeCall('complete', args);
    assert.equal(completed.task.scope, args.scope);
    assert.equal(completed.task.acceptance, args.acceptance);
    assert.equal(completed.task.taskRevision, 2);
    assert.equal(completed.task.rowVersion, before.task.rowVersion + 1);
    assert.equal(completed.task.status, 'unscheduled');
    assert.equal(completed.task.reviewPolicy, 'bot');
    const after = await f.call('after', { action: 'detail', taskId: created.task.id });
    assert.equal(after.attentions.find((a: any) => a.id === attention.id).state, 'resolved');
    assert.deepEqual(
      JSON.parse(after.events.find((e: any) => e.kind === 'task.revised').data).source,
      {
        sessionId: f.manager.requestedSessionId,
        messageId: 'scope-answer',
        seq: 5,
        text: '仅在任务目录写介绍；包含背景和结论，并回读检查。',
      },
    );
    assert.deepEqual(await f.call('complete', args), completed);
    await assert.rejects(f.call('stale-completion', { ...args, acceptance: '改变验收' }), {
      code: 'version-conflict',
    });
    const prepared = await f.call('prepare', {
      action: 'dispatch',
      taskId: created.task.id,
      expectedRowVersion: completed.task.rowVersion,
    });
    assert.equal(prepared.prepared, true);
    const started = await f.call('start', {
      action: 'dispatch',
      taskId: created.task.id,
      expectedRowVersion: prepared.task.rowVersion,
    });
    assert.equal(started.run.taskRevision, 2);
    const prompt = f.delivered().content[0].text;
    assert.ok(prompt.includes(args.scope));
    assert.ok(prompt.includes(args.acceptance));
    assert.deepEqual(
      await f.call('complete', args),
      completed,
      'committed completion retry remains safe after binding',
    );
  } finally {
    await f.close();
  }
});

async function ownerReviewFixture(
  f: ReturnType<typeof fixture>,
  key = 'owner-review',
  goal = '成果说明',
) {
  const task = f.store.createTask(key, {
    botId: f.bot.id,
    goal,
    scope: '合成文档',
    acceptance: '回读',
    reviewPolicy: 'human',
  });
  const binding = await f.execution.prepareSession(`${key}:prepare`, task.id, task.rowVersion);
  const path = join(binding.cwd, 'result.md');
  writeFileSync(path, key);
  await f.execution.dispatch(`${key}:dispatch`, task.id, f.store.getTask(task.id).rowVersion);
  await f.finish(task.id, [path], 'ready', { summary: key, checks: '已回读' });
  const detail = f.store.taskDetail(task.id);
  return {
    taskId: task.id,
    resultId: detail.result!.id,
    expectedRowVersion: detail.task.rowVersion,
  };
}

async function showOwnerQuestion(
  f: ReturnType<typeof fixture>,
  turn: number,
  seq: number,
  text: string,
) {
  await f.emit({
    type: 'assistant/message',
    seq,
    surfaceOp: 'append',
    data: {
      turn,
      message: { source: { kind: 'model' }, content: [{ type: 'text', text }] },
      stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }],
    },
  });
}

async function askOnOwnerTurn(
  f: ReturnType<typeof fixture>,
  turn: number,
  seq: number,
  text: string,
) {
  await f.emit({ type: 'turn/start', seq, data: { turn } });
  await f.native(`owner-${seq + 1}`, seq + 1, text);
}

function endOwnerTurn(f: ReturnType<typeof fixture>, seq: number) {
  return f.emit({ type: 'turn/end', seq, data: { reason: { kind: 'completed' } } });
}

test('a displayed numbered selection applies only to its exact result and records both owner messages', async (t) => {
  const f = fixture(t);
  try {
    const first = await ownerReviewFixture(f, 'alpha', '同名说明'),
      second = await ownerReviewFixture(f, 'beta', '同名说明');
    const args = (target: typeof first, text: string) => ({
      action: 'accept',
      ...target,
      userInstruction: text,
    });
    const request = '我愿意收下其中一份。';
    await assert.rejects(f.call('notice-cannot-sign', args(first, request)), {
      code: 'human-message-required',
    });
    await askOnOwnerTurn(f, 1, 10, request);
    const options = await f.nativeCall('clarify-results', {
      action: 'clarify',
      followUp: 'accept',
      resultIds: [first.resultId, second.resultId],
    });
    assert.deepEqual(
      options.numberedChoices.map((choice: any) => choice.number),
      [1, 2],
    );
    assert.match(options.numberedChoices[0].label, /alpha/);
    assert.match(options.numberedChoices[1].label, /beta/);
    await showOwnerQuestion(f, 1, 12, options.confirmationText);
    await endOwnerTurn(f, 13);
    const reply = 'Me quedo con beta';
    await askOnOwnerTurn(f, 2, 20, reply);
    await assert.rejects(f.call('wrong-selection', { ...args(first, reply), choice: 2 }), {
      code: 'clarification-selection',
    });
    await assert.rejects(f.call('invalid-option', { ...args(second, reply), choice: 3 }), {
      code: 'clarification-selection',
    });
    const accepted = await f.nativeCall('right-selection', { ...args(second, reply), choice: 2 });
    assert.equal(accepted.task.lifecycle, 'completed');
    assert.equal(accepted.resultId, second.resultId);
    assert.deepEqual(
      await f.nativeCall('duplicate-selection', { ...args(second, reply), choice: 2 }),
      accepted,
    );
    assert.equal(f.store.taskDetail(first.taskId).result?.humanAcceptedAt, null);
    const events = f.store
      .taskDetail(second.taskId)
      .events.filter((event) => event.kind === 'result.accepted');
    assert.equal(events.length, 1);
    assert.deepEqual(
      JSON.parse(events[0]!.data).source.messages.map((entry: any) => entry.text),
      [request, reply],
    );
  } finally {
    await f.close();
  }
});

test('acceptance clarification rejects historical result candidates', async (t) => {
  const f = fixture(t);
  try {
    const historical = await ownerReviewFixture(f, 'previous');
    const rework = f.store.rejectResult(
      'make-new-version',
      historical.taskId,
      historical.expectedRowVersion,
      historical.resultId,
      'Update the document.',
    );
    const binding = f.store.activeBinding(rework.id)!;
    const path = join(binding.cwd, 'result.md');
    writeFileSync(path, 'Current document');
    await f.execution.dispatch('next-version', rework.id, rework.rowVersion);
    await f.finish(rework.id, [path]);
    const current = f.store.taskDetail(rework.id).result!;
    const another = await ownerReviewFixture(f, 'another');
    await askOnOwnerTurn(f, 1, 10, 'I want to accept one of the reports.');
    const clarify = { action: 'clarify', followUp: 'accept' };
    await assert.rejects(
      f.call('historic-option', { ...clarify, resultIds: [historical.resultId, another.resultId] }),
      { code: 'result-stale' },
    );
    const choices = await f.nativeCall('current-options', {
      ...clarify,
      resultIds: [current.id, another.resultId],
    });
    assert.equal(choices.numberedChoices.length, 2);
  } finally {
    await f.close();
  }
});

test('numbered rework applies only to the selected current result', async (t) => {
  const f = fixture(t);
  try {
    const first = await ownerReviewFixture(f, 'research'),
      second = await ownerReviewFixture(f, 'draft');
    const request = 'Please add a short conclusion to the report.',
      reply = 'The draft, number two.';
    await askOnOwnerTurn(f, 1, 10, request);
    const choices = await f.nativeCall('clarify-rework', {
      action: 'clarify',
      followUp: 'rework',
      taskIds: [first.taskId, second.taskId],
    });
    await showOwnerQuestion(f, 1, 12, choices.confirmationText);
    await endOwnerTurn(f, 13);
    await askOnOwnerTurn(f, 2, 20, reply);
    await assert.rejects(
      f.call('wrong-result', { action: 'rework', ...second, resultId: first.resultId, choice: 2 }),
      { code: 'clarification-selection' },
    );
    await f.nativeCall('rework-selected', { action: 'rework', ...second, choice: 2 });
    assert.equal(f.store.pendingInput(first.taskId), null);
    assert.equal(f.store.pendingInput(second.taskId)?.content, `${request}\n\n${reply}`);
    assert.equal(f.store.resultById(second.resultId)?.humanAcceptedAt, null);
  } finally {
    await f.close();
  }
});

test('chat can select which task to close while both have pending results', async (t) => {
  const f = fixture(t);
  try {
    const first = await ownerReviewFixture(f, 'first-to-close'),
      second = await ownerReviewFixture(f, 'second-to-close');
    await askOnOwnerTurn(f, 1, 10, 'Close one of the report tasks.');
    const options = await f.nativeCall('clarify-close', {
      action: 'clarify',
      followUp: 'close',
      taskIds: [first.taskId, second.taskId],
    });
    await showOwnerQuestion(f, 1, 12, options.confirmationText);
    await endOwnerTurn(f, 13);
    const reply = 'The second one.';
    await askOnOwnerTurn(f, 2, 20, reply);
    const closed = await f.nativeCall('close-selected', {
      action: 'close',
      taskId: second.taskId,
      choice: 2,
      expectedRowVersion: second.expectedRowVersion,
      userInstruction: reply,
    });
    assert.equal(closed.task.lifecycle, 'cancelled');
    assert.equal(f.store.getTask(first.taskId).lifecycle, 'review');
  } finally {
    await f.close();
  }
});

for (const action of ['pause', 'resume', 'session-reconcile'] as const) {
  test(`chat can select a task for ${action} while both have pending results`, async (t) => {
    const f = fixture(t);
    try {
      const first = await ownerReviewFixture(f, 'first-for-choice'),
        second = await ownerReviewFixture(f, 'second-for-choice');
      if (action === 'resume') {
        f.store.controlTask('pause-first', first.taskId, first.expectedRowVersion, 'paused');
        f.store.controlTask('pause-second', second.taskId, second.expectedRowVersion, 'paused');
      }
      const request = {
        pause: 'Pause automatic work on one of the reports.',
        resume: 'Resume automatic work on one of the reports.',
        'session-reconcile': 'Check the existing Worker session for one of the reports.',
      }[action];
      await askOnOwnerTurn(f, 1, 10, request);
      const options = await f.nativeCall('clarify-action', {
        action: 'clarify',
        followUp: action,
        taskIds: [first.taskId, second.taskId],
      });
      await showOwnerQuestion(f, 1, 12, options.confirmationText);
      await endOwnerTurn(f, 13);
      const reply = 'The second one.';
      await askOnOwnerTurn(f, 2, 20, reply);
      const selected = await f.nativeCall('selected-action', {
        action,
        taskId: second.taskId,
        choice: 2,
        expectedRowVersion: f.store.getTask(second.taskId).rowVersion,
        userInstruction: reply,
      });
      if (action === 'session-reconcile') {
        assert.equal(selected.binding.taskId, second.taskId);
        assert.equal(selected.binding.state, 'ready');
      } else {
        assert.equal(selected.task.controlMode, action === 'pause' ? 'paused' : 'auto');
        assert.equal(
          f.store.getTask(first.taskId).controlMode,
          action === 'pause' ? 'auto' : 'paused',
        );
      }
      assert.equal(f.store.getTask(second.taskId).lifecycle, 'review');
      assert.equal(f.store.taskDetail(second.taskId).result?.id, second.resultId);
    } finally {
      await f.close();
    }
  });
}

test('clarification excludes unavailable detach, stop, and pause targets', async (t) => {
  const f = fixture(t);
  try {
    const first = await ownerReviewFixture(f, 'first-to-check'),
      second = await ownerReviewFixture(f, 'second-to-check');
    const taskIds = [first.taskId, second.taskId];
    await askOnOwnerTurn(f, 1, 10, 'Could you detach one of the Worker sessions?');
    const detach = await f.nativeResult('clarify-detach', {
      action: 'clarify',
      followUp: 'session-detach',
      taskIds,
    });
    assert.equal(detach.isError, true);
    assert.equal(f.store.activeBinding(first.taskId)?.state, 'ready');
    await f.native('owner-stop', 12, 'Stop the current attempt of one of the reports instead.');
    const stop = await f.nativeResult('clarify-stop', {
      action: 'clarify',
      followUp: 'stop',
      taskIds,
    });
    assert.equal(stop.isError, true);
    await endOwnerTurn(f, 13);
    f.store.cancelTask('end-first', first.taskId, first.expectedRowVersion);
    await askOnOwnerTurn(f, 2, 20, 'Pause one of the reports.');
    const pause = await f.nativeResult('clarify-pause-ended', {
      action: 'clarify',
      followUp: 'pause',
      taskIds,
    });
    assert.equal(pause.isError, true);
    assert.equal(f.store.getTask(second.taskId).controlMode, 'auto');
  } finally {
    await f.close();
  }
});

test('dispatch preparation reports when the binding was released before the Manager replied', async (t) => {
  const f = fixture(t);
  try {
    const task = f.store.createTask('prepare-race', {
      botId: f.bot.id,
      goal: 'Facts',
      scope: 'Own folder',
      acceptance: 'Read back',
      reviewPolicy: 'human',
    });
    const prepare = f.execution.prepareSession.bind(f.execution);
    t.mock.method(f.execution, 'prepareSession', async (...args: Parameters<typeof prepare>) => {
      const binding = await prepare(...args);
      f.store.detachSession('panel-detach', task.id, f.store.getTask(task.id).rowVersion);
      return binding;
    });
    const args = { action: 'dispatch', taskId: task.id, expectedRowVersion: task.rowVersion };
    const prepared = await f.nativeCall('dispatch-prepare-race', args);
    assert.equal(prepared.prepared, false);
    assert.equal(prepared.task.sessionId, null);
    assert.equal(f.store.latestRun(task.id), null);
    assert.deepEqual(await f.nativeCall('dispatch-prepare-race', args), prepared);
  } finally {
    await f.close();
  }
});

test('selection fails for an unshown question or a newer task version', async (t) => {
  const f = fixture(t);
  try {
    const first = await ownerReviewFixture(f, 'first'),
      second = await ownerReviewFixture(f, 'second');
    const request = 'Je souhaite accepter le résultat.';
    const clarify = {
      action: 'clarify',
      followUp: 'accept',
      resultIds: [first.resultId, second.resultId],
    };
    const reply = 'Le deuxième.';
    const choice = { action: 'accept', ...second, userInstruction: reply, choice: 2 };
    await askOnOwnerTurn(f, 1, 10, request);
    await f.nativeCall('unshown', clarify);
    await endOwnerTurn(f, 13);
    await askOnOwnerTurn(f, 2, 20, reply);
    await assert.rejects(f.call('missing-final', choice), { code: 'clarification-stale' });
    await endOwnerTurn(f, 23);
    await askOnOwnerTurn(f, 3, 30, request);
    const shown = await f.nativeCall('shown', clarify);
    await showOwnerQuestion(f, 3, 32, shown.confirmationText);
    await endOwnerTurn(f, 33);
    const changed = f.store.controlTask(
      'touch-version',
      second.taskId,
      second.expectedRowVersion,
      'paused',
    );
    await askOnOwnerTurn(f, 4, 40, reply);
    await assert.rejects(f.call('stale-apply', choice), { code: 'version-conflict' });
    await assert.rejects(
      f.call('stale-choice', { ...choice, expectedRowVersion: changed.rowVersion }),
      { code: 'clarification-stale' },
    );
    assert.equal(f.store.taskDetail(second.taskId).result?.humanAcceptedAt, null);
  } finally {
    await f.close();
  }
});

test('direct acceptance uses the complete current owner message and exact result, without a confirmation round', async (t) => {
  const f = fixture(t);
  try {
    const target = await ownerReviewFixture(f),
      other = await ownerReviewFixture(f, 'other');
    const unrelated = `Mi decisión es el otro resultado. http://example.test/#super-bot-task=${other.taskId}&resultId=${other.resultId}`;
    await askOnOwnerTurn(f, 1, 10, unrelated);
    const args = { action: 'accept', ...target };
    await assert.rejects(f.call('wrong-link', { ...args, userInstruction: unrelated }), {
      code: 'result-stale',
    });
    const text = 'Puedes dar por buena la versión entregada.';
    await f.native('accept-now', 12, text);
    await assert.rejects(f.call('partial', { ...args, userInstruction: 'Puedes dar por buena' }), {
      code: 'control-human-text',
    });
    const accepted = await f.nativeCall('direct', { ...args, userInstruction: text });
    assert.equal(accepted.task.lifecycle, 'completed');
    assert.equal(f.store.taskDetail(other.taskId).result?.humanAcceptedAt, null);
  } finally {
    await f.close();
  }
});

test('an explicit confirmation is bound to the shown action, result and next owner turn', async (t) => {
  const f = fixture(t);
  try {
    const target = await ownerReviewFixture(f);
    const text = '这版成果看着不错。',
      reply = 'D’accord, merci.';
    const args = { action: 'accept', ...target };
    const question = async (call: string) => {
      const result = await f.nativeCall(call, { ...args, decision: 'ask', userInstruction: text });
      assert.equal(result.status, 'confirmation-required');
      assert.ok(result.confirmationText.includes(target.resultId));
      assert.equal(f.store.taskDetail(target.taskId).result?.humanAcceptedAt, null);
      return result.confirmationText as string;
    };
    const confirm = { ...args, decision: 'confirm', userInstruction: reply };
    await askOnOwnerTurn(f, 1, 10, text);
    await question('unshown');
    await endOwnerTurn(f, 13);
    await askOnOwnerTurn(f, 2, 20, reply);
    await assert.rejects(f.call('unshown-short', confirm), { code: 'work-confirmation-stale' });
    await endOwnerTurn(f, 23);
    await askOnOwnerTurn(f, 3, 30, text);
    await showOwnerQuestion(f, 3, 32, await question('shown'));
    await endOwnerTurn(f, 33);
    await askOnOwnerTurn(f, 4, 40, 'I only want an update now.');
    await f.nativeCall('status', { action: 'detail', taskId: target.taskId });
    await endOwnerTurn(f, 43);
    await askOnOwnerTurn(f, 5, 50, reply);
    await assert.rejects(f.call('old-context', confirm), { code: 'work-confirmation-stale' });
    await endOwnerTurn(f, 53);
    await askOnOwnerTurn(f, 6, 60, text);
    await showOwnerQuestion(f, 6, 62, await question('shown-again'));
    await endOwnerTurn(f, 63);
    await f.reload();
    await askOnOwnerTurn(f, 7, 70, reply);
    await assert.rejects(f.call('wrong-result', { ...confirm, resultId: 'wrong-result' }), {
      code: 'work-confirmation-stale',
    });
    await assert.rejects(
      f.call('wrong-version', { ...confirm, expectedRowVersion: target.expectedRowVersion + 1 }),
      { code: 'work-confirmation-stale' },
    );
    const accepted = await f.nativeCall('approved', confirm);
    assert.equal(accepted.resultId, target.resultId);
    const record = f.store
      .taskDetail(target.taskId)
      .events.filter((event) => event.kind === 'result.accepted');
    assert.equal(record.length, 1);
    assert.deepEqual(
      JSON.parse(record[0]!.data).source.messages.map((item: any) => item.text),
      [text, reply],
    );
  } finally {
    await f.close();
  }
});

test('a recovery fact and optional displayed decision cannot be fabricated or applied to a different run or attention', async (t) => {
  const f = fixture(t);
  try {
    const task = f.store.createTask('recovery-confirmation', {
      botId: f.bot.id,
      goal: '待复核旧轮',
      scope: '合成检查',
      acceptance: '回读',
      reviewPolicy: 'human',
    });
    await f.execution.prepareSession('recovery-confirmation:prepare', task.id, task.rowVersion);
    const run = await f.execution.dispatch(
      'recovery-confirmation:prior',
      task.id,
      f.store.getTask(task.id).rowVersion,
    );
    f.agents.get(run.sessionId).cancel();
    f.store.runRecovery(run.id, '上轮外部操作尚待核对');
    const target = {
      action: 'recover-and-continue',
      taskId: task.id,
      runId: run.id,
      attentionId: `run:${run.id}`,
      expectedRowVersion: f.store.getTask(task.id).rowVersion,
    };
    const fact = 'La tâche externe n’a pas démarré.';
    await askOnOwnerTurn(f, 1, 10, fact);
    const base = { ...target, userInstruction: fact, ownerFact: fact };
    await assert.rejects(f.call('invented', { ...base, ownerFact: 'Invented status' }), {
      code: 'recovery-fact',
    });
    await assert.rejects(f.call('wrong-run', { ...base, runId: 'another-run' }), {
      code: 'recovery-stale',
    });
    await assert.rejects(
      f.call('continue-with-fact', { ...base, action: 'continue', useLatestDirection: true }),
      { code: 'recovery-scope' },
    );
    const asked = await f.nativeCall('show-fact', { ...base, decision: 'ask' });
    assert.ok(asked.confirmationText.includes(fact));
    assert.equal(f.store.latestRun(task.id)?.id, run.id);
    await showOwnerQuestion(f, 1, 12, asked.confirmationText);
    await endOwnerTurn(f, 13);
    await askOnOwnerTurn(f, 2, 20, 'Vas-y.');
    const next = { ...target, decision: 'confirm', userInstruction: 'Vas-y.' };
    await assert.rejects(f.call('wrong-attention', { ...next, attentionId: 'wrong' }), {
      code: 'work-confirmation-stale',
    });
    await assert.rejects(f.call('changed-quote', { ...next, ownerFact: 'Vas-y.' }), {
      code: 'recovery-fact',
    });
    const resumed = await f.nativeCall('resume-confirmed', next);
    assert.notEqual(resumed.run.id, run.id);
    const event = f.store
      .taskDetail(task.id)
      .events.find((item) => item.kind === 'run.recovery-confirmed');
    assert.equal(JSON.parse(event!.data).ownerFact, fact);
  } finally {
    await f.close();
  }
});

test('owner chat revises an unbound goal, prepares without running, and keeps recovery fact confirmation distinct', async (t) => {
  const f = fixture(t);
  try {
    const created = f.store.createTask('owner-actions', {
      botId: f.bot.id,
      goal: '旧目标',
      scope: '合成',
      acceptance: '回读',
      reviewPolicy: 'human',
      startPaused: true,
    });
    await f.native('revise-goal', 1, '目标改为简短说明。');
    const revised = await f.nativeCall('revise-goal', {
      action: 'revise',
      taskId: created.id,
      expectedRowVersion: created.rowVersion,
      userInstruction: '目标改为简短说明。',
      goal: '简短说明',
    });
    assert.equal(revised.task.goal, '简短说明');
    assert.equal(revised.task.scope, created.scope);
    await f.native('prepare-session', 2, '先准备执行会话。');
    const prepared = await f.nativeCall('prepare-session', {
      action: 'session-prepare',
      taskId: created.id,
      expectedRowVersion: revised.task.rowVersion,
      userInstruction: '先准备执行会话。',
    });
    assert.equal(prepared.binding.state, 'ready');
    assert.equal(f.store.latestRun(created.id), null);
    const open = f.store.controlTask(
      'resume-for-fixture',
      created.id,
      f.store.getTask(created.id).rowVersion,
      'auto',
    );
    const run = await f.execution.dispatch('fixture-run', created.id, open.rowVersion);
    const agent = f.agents.get(run.sessionId);
    agent.cancel();
    f.store.runRecovery(run.id, '合成旧轮待核对');
    const version = f.store.getTask(created.id).rowVersion;
    const check = {
      action: 'recover',
      taskId: created.id,
      runId: run.id,
      expectedRowVersion: version,
    };
    await f.native('ordinary-continue', 3, '继续');
    await assert.rejects(f.call('no-proof', { ...check, userInstruction: '继续' }), {
      code: 'recovery-fact',
    });
    await f.native('manual-fact', 4, '上次没有触发外部操作，也没有后台作业。');
    const recovered = await f.nativeCall('confirm-recovery', {
      ...check,
      userInstruction: '上次没有触发外部操作，也没有后台作业。',
      ownerFact: '上次没有触发外部操作',
    });
    assert.equal(recovered.task.controlMode, 'paused');
    assert.equal(f.store.latestRun(created.id)?.id, run.id);
    const receipt = f.store
      .taskDetail(created.id)
      .events.find((event) => event.kind === 'run.recovery-confirmed');
    assert.equal(JSON.parse(receipt!.data).source.messageId, 'manual-fact');
  } finally {
    await f.close();
  }
});

test('owner chat resolves only the named task notification and cleans only an ended task directory', async (t) => {
  const f = fixture(t, true);
  try {
    const task = (key: string) =>
      f.store.createTask(key, {
        botId: f.bot.id,
        goal: key,
        scope: '合成',
        acceptance: '回读',
        reviewPolicy: 'human',
        startPaused: true,
        workdir: { mode: 'isolated', name: key },
      });
    const first = task('owned-workdir'),
      other = task('separate-workdir');
    const binding = await f.execution.prepareSession('clean-prepare', first.id, first.rowVersion);
    const otherBinding = await f.execution.prepareSession(
      'other-prepare',
      other.id,
      other.rowVersion,
    );
    const notify = (taskId: string, key: string) => {
      f.store.enqueueManager(f.bot.id, key, '合成送达情况待核对', taskId);
      const id = `manager-event:${key}`;
      f.store.claimManagerEvent(id, `message-${key}`, '{}');
      f.store.managerEventUnknown(id);
      return id;
    };
    const ownNotice = notify(first.id, 'current-notice'),
      foreignNotice = notify(other.id, 'other-notice');
    await f.native('retry-unknown', 1, '重试这条通知。');
    const args = () => ({
      action: 'notification-resolve',
      taskId: first.id,
      notificationId: ownNotice,
      expectedRowVersion: f.store.getTask(first.id).rowVersion,
    });
    await assert.rejects(
      f.call('retry-unknown', {
        ...args(),
        notificationResolution: 'retry-unsent',
        userInstruction: '重试这条通知。',
      }),
      { code: 'notification-uncertain' },
    );
    await f.native('handled-fact', 2, '我已查过送达记录，把这条通知标记为已处理。');
    const resolution = {
      ...args(),
      notificationResolution: 'handled',
      userInstruction: '我已查过送达记录，把这条通知标记为已处理。',
    };
    await assert.rejects(
      f.call('foreign-notice', { ...resolution, notificationId: foreignNotice }),
      { code: 'not-found' },
    );
    assert.equal((await f.nativeCall('handle-notification', resolution)).notification, 'handled');
    assert.equal(f.store.managerEvent(foreignNotice)?.state, 'unknown');
    const prior = f.store.getTask(first.id);
    const cleanup = {
      action: 'workdir-cleanup',
      taskId: first.id,
      expectedRowVersion: prior.rowVersion,
      userInstruction: '清理这个任务的工作目录。',
    };
    await f.native('cleanup-active', 3, cleanup.userInstruction);
    await assert.rejects(f.call('cleanup-while-open', cleanup), { code: 'task-active' });
    const cancelled = f.store.cancelTask('cancelled-fixture', first.id, prior.rowVersion);
    await f.native('cleanup-ended', 4, cleanup.userInstruction);
    const cleaned = await f.nativeCall('cleanup-stopped', {
      ...cleanup,
      expectedRowVersion: cancelled.rowVersion,
    });
    assert.equal(cleaned.binding.workdir.state, 'removed');
    assert.equal(existsSync(binding.cwd), false);
    assert.equal(existsSync(otherBinding.cwd), true);
  } finally {
    await f.close();
  }
});

test('P2 completion keeps real multi-message sources, versions, existing scope and paused control across reopen', async (t) => {
  const f = fixture(t);
  try {
    await f.native('request', 1, '请写介绍，仅在已有范围内；验收要求稍后补充。');
    const created = await f.call('create', {
      action: 'create',
      dispatch: false,
      goal: '固定目标',
      scope: '已有范围',
    });
    const before = f.store.taskDetail(created.task.id),
      attention = before.attentions[0]!;
    const args = {
      action: 'respond',
      taskId: created.task.id,
      attentionId: attention.id,
      expectedRowVersion: before.task.rowVersion,
      acceptance: '回读并含结论',
    };
    await f.emit({ type: 'turn/start', data: { turn: 2 } });
    await f.emit({
      type: 'user/message',
      seq: 2,
      data: {
        id: 'automatic',
        source: {
          kind: 'super-bot-manager',
          botId: f.bot.id,
          managerId: f.manager.id,
          eventId: 'missing',
        },
        content: [{ type: 'text', text: '自动通知不能授权补充' }],
      },
    });
    await assert.rejects(f.call('automatic', args), { code: 'human-message-required' });
    assert.equal(f.store.getTask(created.task.id).rowVersion, before.task.rowVersion);
    await f.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    await f.emit({ type: 'turn/start', data: { turn: 3 } });
    await f.native('answer-first', 3, '保持既有范围。');
    await f.native('answer-last', 4, '回读并含结论。');
    const paused = f.store.controlTask('pause', created.task.id, before.task.rowVersion, 'paused');
    await assert.rejects(f.call('stale', args), { code: 'version-conflict' });
    const current = { ...args, expectedRowVersion: paused.rowVersion };
    await assert.rejects(f.call('expanded', { ...current, scope: '扩展到其他项目' }), {
      code: 'scope-change',
    });
    assert.equal(f.store.getTask(created.task.id).rowVersion, paused.rowVersion);
    const completed = await f.call('complete', current);
    assert.equal(completed.task.goal, '固定目标');
    assert.equal(completed.task.scope, '已有范围');
    assert.equal(completed.task.controlMode, 'paused');
    assert.equal(completed.task.status, 'paused');
    assert.equal(completed.task.taskRevision, 2);
    const revised = f.store
      .taskDetail(created.task.id)
      .events.find((e) => e.kind === 'task.revised')!;
    assert.deepEqual(JSON.parse(revised.data).source, {
      sessionId: f.manager.requestedSessionId,
      messageId: 'answer-last',
      seq: 4,
      text: '保持既有范围。\n\n回读并含结论。',
      messages: [
        { messageId: 'answer-first', seq: 3, text: '保持既有范围。' },
        { messageId: 'answer-last', seq: 4, text: '回读并含结论。' },
      ],
    });
    await assert.rejects(
      f.call('old-attention', { ...current, expectedRowVersion: completed.task.rowVersion }),
      { code: 'attention-stale' },
    );
    await assert.rejects(f.call('complete', { ...current, acceptance: '另一要求' }), {
      code: 'idempotency-conflict',
    });
    await assert.rejects(
      f.call('paused-dispatch', {
        action: 'dispatch',
        taskId: created.task.id,
        expectedRowVersion: completed.task.rowVersion,
      }),
      { code: 'manager-stale' },
    );
    await f.reload();
    await f.native('answer-first', 3, '保持既有范围。');
    await f.native('answer-last', 4, '回读并含结论。');
    assert.deepEqual(await f.call('complete', current), completed);
    assert.equal(
      f.store.taskDetail(created.task.id).events.filter((e) => e.kind === 'task.revised').length,
      1,
    );
  } finally {
    await f.close();
  }
});

test('P2 partial completion leaves a current question and cannot erase existing acceptance', async (t) => {
  const f = fixture(t);
  try {
    await f.native('request', 1, '范围和验收分两次补充。');
    const created = await f.nativeCall('create', {
        action: 'create',
        dispatch: false,
        goal: '分次补充',
      }),
      before = f.store.taskDetail(created.task.id);
    await f.emit({ type: 'turn/start', data: { turn: 2 } });
    await f.native('acceptance', 2, '先补验收：回读内容。');
    const firstArgs = {
      action: 'respond',
      taskId: created.task.id,
      attentionId: before.attentions[0]!.id,
      expectedRowVersion: before.task.rowVersion,
      acceptance: '回读内容',
    };
    const first = await f.nativeCall('acceptance', firstArgs);
    assert.equal(first.task.status, 'needs-input');
    assert.equal(first.task.scope, '');
    assert.equal(first.task.taskRevision, 2);
    const partial = f.store.taskDetail(created.task.id),
      next = partial.attentions.find((a) => a.state === 'open')!;
    assert.equal(next.taskRevision, 2);
    await f.emit({ type: 'turn/start', data: { turn: 3 } });
    await f.native('scope', 3, '仅写任务目录。');
    const args = {
      action: 'respond',
      taskId: created.task.id,
      attentionId: next.id,
      expectedRowVersion: first.task.rowVersion,
      scope: '仅写任务目录',
    };
    await assert.rejects(f.call('erase', { ...args, acceptance: '' }), { code: 'invalid-input' });
    const overwrite = await f.nativeResult('overwrite', { ...args, acceptance: '替换已有验收' });
    assert.equal(overwrite.isError, true);
    assert.equal(overwrite.error?.message, '补充缺项不能覆盖已有范围或验收条件。');
    const complete = await f.nativeCall('scope', args);
    assert.equal(complete.task.status, 'unscheduled');
    assert.equal(complete.task.acceptance, '回读内容');
    assert.equal(complete.task.taskRevision, 3);
    assert.deepEqual(await f.nativeCall('scope', args), complete);
    await f.emit({ type: 'turn/start', data: { turn: 4 } });
    await f.native('acceptance', 2, '先补验收：回读内容。');
    assert.deepEqual(await f.nativeCall('acceptance', firstArgs), first);
    await f.emit({ type: 'turn/start', data: { turn: 5 } });
    await f.native('scope', 3, '仅写任务目录。');
    const prepared = await f.nativeCall('prepare', {
      action: 'dispatch',
      taskId: created.task.id,
      expectedRowVersion: complete.task.rowVersion,
    });
    assert.equal(prepared.prepared, true);
    assert.deepEqual(
      await f.nativeCall('scope', args),
      complete,
      'completion receipt survives a new execution binding',
    );
    assert.equal(f.store.pendingInput(created.task.id), null);
    assert.equal(
      f.store.taskDetail(created.task.id).events.filter((e) => e.kind === 'task.revised').length,
      2,
    );
    const other = f.store.createBot('other-bot', { name: 'Other', instructions: 'Synthetic' }),
      foreign = f.store.createTask('other-task', {
        botId: other.id,
        goal: '其他 Bot',
        scope: '',
        acceptance: '',
        reviewPolicy: 'human',
      });
    await assert.rejects(f.call('foreign-task', { ...args, taskId: foreign.id }), {
      code: 'manager-scope',
    });
    await assert.rejects(
      f.call('foreign-attention', {
        ...args,
        attentionId: f.store.taskDetail(foreign.id).attentions[0]!.id,
      }),
      { code: 'manager-scope' },
    );
  } finally {
    await f.close();
  }
});

for (const damage of ['modified', 'deleted'] as const)
  test(`P2 ${damage} evidence keeps manager detail readable but cannot be accepted or downloaded`, async (t) => {
    const f = fixture(t);
    try {
      await f.native('request', 1, '写两份合成文档并回读，等我确认。');
      const created = await f.call('create', {
        action: 'create',
        dispatch: false,
        goal: '两份文档',
        scope: '任务目录',
        acceptance: '回读两份文档',
      });
      const prepared = await f.call('prepare', {
        action: 'dispatch',
        taskId: created.task.id,
        expectedRowVersion: created.task.rowVersion,
      });
      await f.call('dispatch', {
        action: 'dispatch',
        taskId: created.task.id,
        expectedRowVersion: prepared.task.rowVersion,
      });
      const binding = f.store.activeBinding(created.task.id)!,
        first = join(binding.cwd, 'first.md'),
        second = join(binding.cwd, 'second.md');
      writeFileSync(first, '原始第一份');
      writeFileSync(second, '原始第二份');
      const report = await f.finish(created.task.id, [first, second]);
      const before = await f.call('detail-before', { action: 'detail', taskId: created.task.id });
      assert.equal(before.task.lifecycle, 'review');
      assert.equal(before.files.length, 2);
      assert.equal(
        (await readEvidence(binding.cwd, before.result.evidence[1])).toString(),
        '原始第二份',
      );
      if (damage === 'modified') writeFileSync(second, '已改变且不应预览或下载的内容');
      else {
        assert.equal(realpathSync(second), join(binding.cwd, 'second.md'));
        unlinkSync(second);
      }
      const after = await f.call('detail-after', { action: 'detail', taskId: created.task.id });
      assert.deepEqual(after.task, before.task);
      assert.deepEqual(after.result, before.result);
      assert.deepEqual(after.attentions, before.attentions);
      assert.deepEqual(after.run, before.run);
      assert.deepEqual(after.events, before.events);
      assert.equal(after.evidenceValidation.status, 'failed');
      assert.equal(
        after.evidenceValidation.code,
        damage === 'modified' ? 'evidence-changed' : 'evidence-unavailable',
      );
      assert.ok(after.evidenceValidation.message);
      assert.deepEqual(after.files, [], 'no partially verified batch or changed bytes may escape');
      assert.equal(
        after.delivery.workUrl,
        `/#super-bot-task=${created.task.id}&resultId=${report.resultId}`,
      );
      const expected = {
        code: damage === 'modified' ? 'evidence-changed' : 'evidence-unavailable',
      };
      await assert.rejects(
        f.execution.accept(
          'accept-damaged',
          created.task.id,
          after.task.rowVersion,
          report.resultId,
        ),
        expected,
      );
      await assert.rejects(
        f.call('manager-accept', {
          action: 'review',
          taskId: created.task.id,
          expectedRowVersion: after.task.rowVersion,
          resultId: report.resultId,
          verdict: 'accept',
          note: '不能忽略校验失败',
        }),
        expected,
      );
      await assert.rejects(readEvidence(binding.cwd, after.result.evidence[1]), expected);
      assert.equal(f.store.resultById(report.resultId)?.humanAcceptedAt, null);
      assert.equal(f.store.getTask(created.task.id).lifecycle, 'review');
      const rework = {
        action: 'rework',
        taskId: created.task.id,
        expectedRowVersion: after.task.rowVersion,
        resultId: report.resultId,
      };
      await f.emit({ type: 'turn/start', data: { turn: 2 } });
      await assert.rejects(f.call('automatic-rework', rework), { code: 'human-message-required' });
      await f.native('real-rework', 10, '证据失效，请按原范围重新生成并重新回读。');
      const revised = await f.call('real-rework', rework);
      assert.equal(revised.task.lifecycle, 'open');
      assert.equal(
        f.store.pendingInput(created.task.id)?.content,
        '证据失效，请按原范围重新生成并重新回读。',
      );
      assert.equal(f.store.resultById(report.resultId)?.humanAcceptedAt, null);
    } finally {
      await f.close();
    }
  });

test('P2 same native message and normalized task intent is durable across different management call IDs', async (t) => {
  const f = fixture(t);
  try {
    await f.native('human-request', 7, '写一份介绍；另一个不同范围的任务也可以单独安排。');
    const args = {
      action: 'create',
      dispatch: false,
      goal: '项目介绍',
      scope: '任务目录',
      acceptance: '包含背景与结论',
    };
    const first = await f.call('create-first', args);
    const duplicate = await f.call('create-another-call', {
      ...args,
      goal: '  项目介绍\n',
      scope: ' 任务目录 ',
      acceptance: '包含背景与结论\n',
    });
    assert.deepEqual(duplicate, first);
    assert.equal((await f.call('list', { action: 'list' })).total, 1);
    assert.equal(
      f.store.taskDetail(first.task.id).events.filter((e) => e.kind === 'task.created').length,
      1,
    );
    assert.equal(
      f.store.pendingManagerEvents(f.bot.id).filter((e) => e.taskId === first.task.id).length,
      1,
    );
    await f.reload();
    await f.native('human-request', 7, '写一份介绍；另一个不同范围的任务也可以单独安排。');
    assert.deepEqual(await f.call('after-reopen', args), first);
    assert.equal((await f.call('list-after-reopen', { action: 'list' })).total, 1);
    const differentScope = await f.call('different-scope', { ...args, scope: '另一个任务目录' });
    assert.notEqual(differentScope.task.id, first.task.id);
    const differentCriteria = await f.call('different-criteria', {
      ...args,
      acceptance: '只含结论',
    });
    assert.notEqual(differentCriteria.task.id, first.task.id);
    const differentGoal = await f.call('different-goal', { ...args, goal: '另一个目标' });
    assert.notEqual(differentGoal.task.id, first.task.id);
    await assert.rejects(f.call('create-first', { ...args, goal: '同调用改参数仍是冲突' }), {
      code: 'idempotency-conflict',
    });
    await f.emit({ type: 'turn/start', data: { turn: 2 } });
    await f.native('different-real-message', 10, '请再写一份相同介绍。');
    const another = await f.call('new-message', args);
    assert.notEqual(another.task.id, first.task.id);
    assert.equal((await f.call('list-final', { action: 'list' })).total, 5);
    await f.emit({ type: 'turn/start', data: { turn: 3 } });
    await assert.rejects(f.call('automatic-cannot-reuse', args), {
      code: 'human-message-required',
    });
  } finally {
    await f.close();
  }
});

test('P2 creation intent uses the full ordered native message identity and canonical empty fields', async (t) => {
  const f = fixture(t);
  try {
    await f.native('last', 3, '稍后补充范围和验收。');
    await f.native('first', 1, '请写介绍。');
    const args = { action: 'create', dispatch: false, goal: '介绍' },
      first = await f.call('first', args);
    assert.deepEqual(
      await f.call('canonical-empty', { ...args, goal: ' 介绍 ', scope: '', acceptance: '' }),
      first,
    );
    await f.reload();
    await f.native('first', 1, '请写介绍。');
    await f.native('last', 3, '稍后补充范围和验收。');
    assert.deepEqual(await f.call('reordered-native-replay', args), first);
    const origin = f.store.taskDetail(first.task.id).events.find((e) => e.kind === 'task.created')!;
    assert.deepEqual(JSON.parse(origin.data).source.messages, [
      { messageId: 'first', seq: 1, text: '请写介绍。' },
      { messageId: 'last', seq: 3, text: '稍后补充范围和验收。' },
    ]);
    await f.native('new-human-steer', 4, '另一个真实补充。');
    assert.notEqual((await f.call('new-message-set', args)).task.id, first.task.id);
    await f.emit({ type: 'turn/start', data: { turn: 2 } });
    await f.native('new-message-same-text', 5, '请写介绍。');
    assert.notEqual((await f.call('identical-text-not-identity', args)).task.id, first.task.id);
    assert.equal((await f.call('list', { action: 'list' })).total, 3);
  } finally {
    await f.close();
  }
});

test('P2 task intent receipt rolls back with a failed outer command receipt', async (t) => {
  const f = fixture(t);
  try {
    await f.native('request', 1, '请写介绍，范围稍后补充。');
    const args = { action: 'create', dispatch: false, goal: '介绍' };
    f.store.db.exec(
      "CREATE TRIGGER p2_fail_receipt BEFORE INSERT ON requests WHEN NEW.id LIKE 'manager:%:fault' BEGIN SELECT RAISE(ABORT,'synthetic command receipt failure'); END",
    );
    await assert.rejects(f.call('fault', args), /synthetic command receipt failure/);
    assert.equal((await f.call('list-after-fault', { action: 'list' })).total, 0);
    assert.equal(f.store.pendingManagerEvents(f.bot.id).length, 0);
    f.store.db.exec('DROP TRIGGER p2_fail_receipt');
    const created = await f.call('after-fault', args);
    assert.ok(created.task.id);
    assert.equal((await f.call('retry-different-id', args)).task.id, created.task.id);
    assert.equal((await f.call('list-final', { action: 'list' })).total, 1);
    assert.equal(
      f.store.taskDetail(created.task.id).events.filter((e) => e.kind === 'task.created').length,
      1,
    );
  } finally {
    await f.close();
  }
});

test('P2 committed Worker answer retry keeps its original command kind after the binding is detached', async (t) => {
  const f = fixture(t);
  try {
    await f.native('request', 1, '按原范围写介绍。');
    const created = await f.call('create', {
      action: 'create',
      dispatch: false,
      goal: '介绍',
      scope: '原范围',
      acceptance: '回读',
    });
    const prepared = await f.call('prepare', {
      action: 'dispatch',
      taskId: created.task.id,
      expectedRowVersion: created.task.rowVersion,
    });
    await f.call('dispatch', {
      action: 'dispatch',
      taskId: created.task.id,
      expectedRowVersion: prepared.task.rowVersion,
    });
    await f.finish(created.task.id, [], 'waiting');
    const before = f.store.taskDetail(created.task.id),
      attention = before.attentions.find((a) => a.kind === 'input' && a.state === 'open')!;
    await f.emit({ type: 'turn/start', data: { turn: 2 } });
    await f.native('answer', 4, '使用中文。');
    const args = {
      action: 'respond',
      taskId: created.task.id,
      attentionId: attention.id,
      expectedRowVersion: before.task.rowVersion,
    };
    const first = await f.call('answer', args);
    assert.equal(first.input.content, '使用中文。');
    const detached = await f.execution.endTaskLink(
      'session.detach',
      'detach',
      created.task.id,
      first.task.rowVersion,
    );
    assert.equal(f.store.activeBinding(created.task.id), null);
    const retry = await f.call('answer', args);
    assert.deepEqual(retry.input, first.input);
    assert.equal(retry.task.rowVersion, detached.rowVersion);
    assert.equal(
      f.store.taskDetail(created.task.id).events.filter((e) => e.kind === 'attention.answered')
        .length,
      1,
    );
    assert.equal(f.store.pendingInput(created.task.id), null);
  } finally {
    await f.close();
  }
});

for (const change of ['aborted', 'replaced'] as const)
  test(`P2 evidence failure fallback still rejects ${change} authority after asynchronous preview`, async (t) => {
    const f = fixture(t);
    try {
      await f.native('request', 1, '写一份合成文档。');
      const created = await f.call('create', {
        action: 'create',
        dispatch: false,
        goal: '介绍',
        scope: '任务目录',
        acceptance: '回读',
      });
      const prepared = await f.call('prepare', {
        action: 'dispatch',
        taskId: created.task.id,
        expectedRowVersion: created.task.rowVersion,
      });
      await f.call('dispatch', {
        action: 'dispatch',
        taskId: created.task.id,
        expectedRowVersion: prepared.task.rowVersion,
      });
      const file = join(f.store.activeBinding(created.task.id)!.cwd, 'result.md');
      writeFileSync(file, '原始文档');
      await f.finish(created.task.id, [file]);
      const before = f.store.taskDetail(created.task.id);
      assert.equal(before.task.activity, 'working');
      writeFileSync(file, '已修改');
      const abort = new AbortController(),
        pending = f.call('preview', { action: 'detail', taskId: created.task.id }, abort.signal);
      if (change === 'aborted') abort.abort(new Error('synthetic detail abort'));
      else f.store.releaseManager('replace', f.bot.id, f.manager.generation);
      await assert.rejects(
        pending,
        change === 'aborted' ? { message: 'synthetic detail abort' } : { code: 'manager-scope' },
      );
      const after = f.store.taskDetail(created.task.id);
      assert.deepEqual(after.task, {
        ...before.task,
        activity: change === 'replaced' ? null : 'working',
      });
      assert.deepEqual(after.result, before.result);
    } finally {
      await f.close();
    }
  });

test('configured workspace dispatches two tasks into independent directories', async (t) => {
  const f = fixture(t, true);
  try {
    const tasks = [1, 2].map((n) =>
      f.store.createTask(`parallel-${n}`, {
        botId: f.bot.id,
        goal: `Task ${n}`,
        scope: 'Own files',
        acceptance: 'Read files',
        reviewPolicy: 'human',
      }),
    );
    for (const task of tasks) {
      const prepared = await f.call(`prepare-${task.id}`, {
        action: 'dispatch',
        taskId: task.id,
        expectedRowVersion: task.rowVersion,
      });
      const started = await f.call(`start-${task.id}`, {
        action: 'dispatch',
        taskId: task.id,
        expectedRowVersion: prepared.task.rowVersion,
      });
      assert.ok(started.run);
    }
    assert.equal(f.store.heldRuns().length, 2);
    const directories = tasks.map((task) => f.store.activeBinding(task.id)!.cwd);
    assert.notEqual(directories[0], directories[1]);
    assert.ok(
      directories.every((cwd) => cwd.startsWith(join(f.directory, '.super-bot-workspaces'))),
    );
  } finally {
    await f.close();
  }
});

test('legacy bindings in the same directory defer only while capacity is full', async (t) => {
  const f = fixture(t);
  try {
    f.store.setBotCapacity('one-slot', f.bot.id, null, 1);
    const tasks = [1, 2].map((n) =>
      f.store.createTask(`legacy-${n}`, {
        botId: f.bot.id,
        goal: `Legacy ${n}`,
        scope: 'Own files',
        acceptance: 'Read files',
        reviewPolicy: 'human',
      }),
    );
    for (const task of tasks) {
      const binding = f.store.beginBinding(
        `binding-${task.id}`,
        task.id,
        task.rowVersion,
        f.directory,
      );
      await f.ctx.sessionController.create({
        workspaceId: f.directory as any,
        sessionId: binding.requestedSessionId as any,
      });
      f.store.confirmBinding(binding.id, binding.requestedSessionId);
    }
    const first = await f.call('first', {
      action: 'dispatch',
      taskId: tasks[0].id,
      expectedRowVersion: f.store.getTask(tasks[0].id).rowVersion,
    });
    const deferred = await f.call('second', {
      action: 'dispatch',
      taskId: tasks[1].id,
      expectedRowVersion: f.store.getTask(tasks[1].id).rowVersion,
    });
    assert.equal(deferred.reason, 'capacity');
    assert.equal(deferred.capacityScope, 'bot');
    assert.equal(f.store.latestRun(tasks[1].id), null);
    f.store.db.exec(
      "UPDATE outbox SET state='done' WHERE kind='manager.notify' AND id NOT LIKE 'manager-event:capacity:%'",
    );
    assert.ok(f.store.pendingManagerEvents(f.bot.id)[0].id.startsWith('manager-event:capacity:'));
    await f.ctx.sessionController.create({
      workspaceId: f.directory as any,
      sessionId: f.manager.requestedSessionId as any,
    });
    await (f.managers as any).pump();
    assert.equal(f.agents.get(f.manager.requestedSessionId).status, 'idle');
    const input = f.store.getRunInput(first.run.id);
    await f.emit(
      { type: 'user/message', seq: 1, data: JSON.parse(input.messageJson!) },
      first.run.sessionId,
    );
    f.store.workerReport(first.run.id, 'failed', { kind: 'failed', summary: 'Synthetic stop' });
    f.agents.get(first.run.sessionId).finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(f.store.dispatchBlocker(tasks[1].id), null);
    await (f.managers as any).pump();
    assert.equal(f.agents.get(f.manager.requestedSessionId).status, 'running');
    f.agents.get(f.manager.requestedSessionId).finish();
  } finally {
    await f.close();
  }
});

test('create dispatches in one step with inferred fields and retries reuse the same run', async (t) => {
  const f = fixture(t);
  try {
    await f.native('request', 1, '写一份简短介绍。');
    const created = await f.call('create-one-step', { action: 'create', goal: '简短介绍' });
    assert.ok(created.run, JSON.stringify(created));
    assert.equal(created.run.taskId, created.task.id);
    assert.ok(created.task.scope && created.task.acceptance);
    assert.equal(
      f.store.taskDetail(created.task.id).attentions.filter((a: any) => a.state === 'open').length,
      0,
    );
    assert.equal(
      f.store.db
        .prepare('SELECT state FROM outbox WHERE id=?')
        .get(`manager-event:created:${created.task.id}`)?.state,
      'done',
    );
    const retry = await f.call('create-one-step', { action: 'create', goal: '简短介绍' });
    assert.equal(retry.run.id, created.run.id);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM runs').get()?.n, 1);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM tasks').get()?.n, 1);
  } finally {
    await f.close();
  }
});

for (const boundary of [
  'ended',
  'missing-end',
  'synthetic-end',
  'recorded-end',
  'active-job',
  'pending-approval',
  'unknown-write',
] as const)
  test(`saved owner directions recover an orphaned Run with ${boundary} native evidence`, async (t) => {
    const f = fixture(t, true);
    try {
      f.store.setBotCapacity('one-slot', f.bot.id, null, 1);
      await f.native('orphan-owner', 1, '查看测试目录中的资料。');
      const { task, run } = await f.nativeCall('orphan-create', {
        action: 'create',
        goal: '查看测试资料',
      });
      const worker = f.agents.get(run.sessionId);
      const restrict = t.mock.method(worker.ctx.tools, 'restrict');
      await f.emit({ type: 'user/message', data: worker.messages[0] }, worker.id);
      await endOwnerTurn(f, 2);

      const directions =
        boundary === 'unknown-write'
          ? ['先读取现有的样例。', '然后仅回报是否有缺项。']
          : ['先整理已有的样例。', '然后汇总缺失的条目。'];
      for (const [i, direction] of directions.entries()) {
        await askOnOwnerTurn(f, i + 2, i + 3, direction);
        const saved = await f.nativeCall(`orphan-direction-${i}`, {
          action: 'continue',
          taskId: task.id,
          expectedRowVersion: f.store.getTask(task.id).rowVersion,
          userInstruction: direction,
          continuationMode: boundary === 'unknown-write' ? 'read-only' : 'authorized-work',
        });
        assert.equal(saved.status, 'waiting');
        await endOwnerTurn(f, i + 4);
      }
      const olderWaiter =
        boundary === 'unknown-write'
          ? f.store.createTask('older-capacity-waiter', {
              botId: f.bot.id,
              goal: '先排队的独立任务',
              scope: '测试目录',
              acceptance: '回读',
              reviewPolicy: 'human',
            })
          : null;
      if (olderWaiter) {
        const binding = f.store.beginBinding(
          'older-binding',
          olderWaiter.id,
          olderWaiter.rowVersion,
          f.directory,
        );
        f.store.confirmBinding(binding.id, binding.requestedSessionId);
        f.store.recordCapacityWait(
          'older-wait',
          olderWaiter.id,
          f.store.getTask(olderWaiter.id).rowVersion,
        );
      }
      const job = {
        jobId: 'fixture-job',
        owner: worker.id,
        startedAt: 1,
        kind: 'shell',
        label: 'Example job',
      };
      if (boundary === 'active-job' || boundary === 'ended' || boundary === 'recorded-end')
        await f.emit({ type: 'job/registered', data: job }, worker.id);
      if (boundary === 'pending-approval')
        await f.emit(
          { type: 'approval/asked', data: { id: 'pending', toolName: 'bash' } },
          worker.id,
        );
      if (boundary === 'unknown-write')
        await f.emit(
          {
            type: 'tool/call',
            data: { turn: 1, step: 1, callId: 'missing-result', name: 'bash', arguments: '{}' },
          },
          worker.id,
        );
      const ledgerEnd = boundary === 'recorded-end' ? worker.session.seq : null;
      if (ledgerEnd !== null) f.store.observeRunEnd(run.id, ledgerEnd, 'completed', false);
      // Preserve the native log while simulating loss of the plugin's turn/end observation.
      await f.execution.dispose();
      if (boundary === 'synthetic-end')
        await f.emit(
          { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
          worker.id,
        );
      else if (boundary !== 'missing-end') await worker.finish();
      const workerSupplement = '保留 Worker 会话里的这条补充。';
      if (boundary === 'ended' || boundary === 'recorded-end') {
        await f.emit(
          { type: 'job/settled', data: { ...job, status: 'completed', producerReported: true } },
          worker.id,
        );
        await f.emit(
          { type: 'model/selection', data: { provider: 'synthetic', model: 'synthetic' } },
          worker.id,
        );
        worker.turn++;
        await f.emit({ type: 'turn/start', data: { turn: worker.turn } }, worker.id);
        await f.emit(
          {
            type: 'user/message',
            data: {
              id: 'worker-owner-supplement',
              source: { kind: 'user', rpcId: 'fixture-owner' },
              content: [{ type: 'text', text: workerSupplement }],
            },
          },
          worker.id,
        );
        await worker.finish();
      }
      assert.equal(f.store.runTurn(run.id)?.endSeq, ledgerEnd);
      assert.equal(f.store.heldRuns()[0]?.id, run.id);

      await f.ctx.sessionController.create({
        workspaceId: f.directory as any,
        sessionId: f.manager.requestedSessionId as any,
      });
      const pump = () => (f.managers as unknown as { pump(): Promise<void> }).pump();
      await f.reload();
      await pump();

      if (olderWaiter) {
        assert.equal(f.store.latestRun(task.id)?.id, run.id);
        assert.deepEqual(f.store.heldRuns(), []);
        assert.equal(f.store.dispatchWait(task.id)?.holderTaskId, olderWaiter.id);
        await f.reload();
        assert.match(f.store.verifiedEndUncertainty(run.id) ?? '', /bash/);
        f.store.controlTask(
          'pause-waiter',
          olderWaiter.id,
          f.store.getTask(olderWaiter.id).rowVersion,
          'paused',
        );
        await pump();
      }

      const starts = ['ended', 'recorded-end', 'unknown-write'].includes(boundary);
      const next = f.store.latestRun(task.id)!;
      if (starts) {
        assert.notEqual(next.id, run.id);
        assert.equal(next.sessionId, run.sessionId);
        assert.deepEqual(
          f.store.heldRuns().map(({ id }) => id),
          [next.id],
        );
        assert.equal(f.store.recoveryInstruction(task.id)?.runId, next.id);
        assert.equal(f.store.getRun(run.id).state, 'interrupted');
        assert.equal(f.store.runTurn(run.id)?.endSeq, ledgerEnd);
        if (boundary === 'recorded-end') assert.equal(f.store.runTurn(run.id)?.quiet, 0);
        assert.equal(f.store.getTask(task.id).controlMode, 'auto');
        if (boundary === 'ended' || boundary === 'recorded-end') {
          assert.deepEqual(
            f.store.workerSupplements(run).map(({ text }) => text),
            [workerSupplement],
          );
        } else if (boundary === 'unknown-write') {
          const work = f.store.recoveryWorkPlan(next.id)?.context;
          assert.equal(work?.effectUncertain, true);
          assert.match(work?.priorEffectUncertainty ?? '', /bash/);
          assert.deepEqual(restrict.mock.calls.at(-1)?.arguments[0], {
            allow: ['read', 'super_bot_report', 'super_bot_query'],
          });
        }
        assert.equal(worker.messages.length, 2);
        const text = worker.messages[1].content[0].text;
        assert.ok(text.indexOf(directions[0]) < text.indexOf(directions[1]));
        for (const direction of directions) assert.equal(text.split(direction).length, 2);
        await f.emit({ type: 'user/message', data: worker.messages[1] }, worker.id);
        assert.equal(f.store.getRunInput(next.id).state, 'entered');
      } else {
        assert.equal(next.id, run.id);
        assert.equal(f.store.heldRuns()[0]?.id, run.id);
        assert.equal(f.store.recoveryInstruction(task.id)?.runId, undefined);
      }

      await f.reload();
      await pump();
      assert.equal(f.store.latestRun(task.id)?.id, next.id);
      assert.equal(worker.messages.length, starts ? 2 : 1);
      if (boundary === 'active-job') {
        const managerAgent = f.agents.get(f.manager.requestedSessionId);
        managerAgent.cancel();
        await f.emit(
          { type: 'job/settled', data: { ...job, status: 'completed', producerReported: true } },
          worker.id,
        );
        await pump();
        const resumed = f.store.latestRun(task.id)!;
        assert.notEqual(resumed.id, run.id);
        assert.equal(resumed.sessionId, run.sessionId);
        assert.equal(f.store.recoveryInstruction(task.id)?.runId, resumed.id);
        assert.equal(worker.messages.length, 2);
      }
    } finally {
      await f.close();
    }
  });

test('one-step create keeps explicit Bot fields and queues instead of failing when capacity is full', async (t) => {
  const f = fixture(t, true);
  try {
    f.store.setBotCapacity('two-slots', f.bot.id, null, 2);
    await f.native('request', 1, '并行写三份介绍。');
    const results: any[] = [];
    for (const n of [1, 2, 3])
      results.push(
        await f.call(`create-${n}`, {
          action: 'create',
          goal: `介绍 ${n}`,
          scope: `只写 doc-${n}.md`,
          acceptance: '回读',
        }),
      );
    assert.ok(results[0].run && results[1].run);
    assert.equal(results[2].deferred, true);
    assert.equal(results[2].task.scope, '只写 doc-3.md');
    assert.equal(results[2].capacityScope, 'bot');
    assert.equal(results[2].task.acceptance, '回读');
    assert.equal(f.store.latestRun(results[2].task.id), null);
    assert.ok(
      f.store
        .pendingManagerEvents(f.bot.id)
        .some((e: any) => e.id.startsWith(`manager-event:capacity:${results[2].task.id}`)),
    );
  } finally {
    await f.close();
  }
});

const work = (directory: string) => {
  const path = join(directory, 'work');
  mkdirSync(path, { recursive: true });
  return path;
};

async function parallelFixture(t: TestContext, botLimit = 2) {
  const f = fixture(t, false, (directory) => ({ allowedRoots: [work(directory)] }));
  t.after(() => f.close());
  f.store.setBotCapacity('initial-limit', f.bot.id, null, botLimit);
  const root = work(f.directory);
  const dir = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const create = (name: string, path: string) =>
    f.call(`parallel-create:${name}`, {
      action: 'create',
      goal: name,
      workdir: { mode: 'existing', path },
    });
  const dispatch = (name: string, taskId: string) =>
    f.call(name, {
      action: 'dispatch',
      taskId,
      expectedRowVersion: f.store.getTask(taskId).rowVersion,
    });
  const pump = () => (f.managers as unknown as { pump(): Promise<void> }).pump();
  const notice = (id: string) =>
    f.store.managerNotifications(f.bot.id).find((event) => event.id === id);
  const openManager = async () => {
    await f.ctx.sessionController.create({
      workspaceId: f.directory as any,
      sessionId: f.manager.requestedSessionId as any,
    });
    return f.agents.get(f.manager.requestedSessionId);
  };
  const endManager = async (agent: any, text: string) => {
    await f.emit(
      {
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          turn: agent.turn,
          message: {
            id: `reply-${agent.turn}`,
            source: { kind: 'model' },
            content: [{ type: 'text', text }],
          },
          stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }],
        },
      },
      agent.id,
    );
    await agent.finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const enterManager = (agent: any) =>
    f.emit({ type: 'user/message', data: agent.messages.at(-1) }, agent.id);
  await f.native('parallel-request', 1, '合成并行任务');
  return { f, root, dir, create, dispatch, pump, notice, openManager, enterManager, endManager };
}

test('ordinary capacity wake can dispatch a new answer after a previous recovery instruction was consumed', async (t) => {
  const { f, root, create, dispatch, pump, openManager, enterManager, endManager } =
    await parallelFixture(t);
  const holder = await create('Holder', root),
    work = await create('Work with a newer question', root);
  f.store.setBotCapacity('one-slot', f.bot.id, 2, 1);
  await f.finish(work.task.id, [], 'waiting');
  f.store.settleManagerEvent(`manager-event:settled:${work.run.id}`);
  const question = f.store.taskDetail(work.task.id).pendingQuestions[0]!;
  const answer = f.store.respondAttention(
    'new-answer',
    question.id,
    f.store.getTask(work.task.id).rowVersion,
    '用中文',
  );
  f.store.settleManagerEvent(`manager-event:answer:${answer.id}`);
  f.store.set(
    `recovery-instruction:${work.task.id}`,
    JSON.stringify({
      id: 'consumed',
      runId: work.run.id,
      taskRevision: work.run.taskRevision,
      priorRunId: 'earlier-run',
      source: { sessionId: f.manager.sessionId, messageId: 'earlier', seq: 0, text: 'Old request' },
    }),
  );
  assert.equal((await dispatch('queued-answer', work.task.id)).deferred, true);
  await f.finish(holder.task.id, [], 'waiting');
  f.store.settleManagerEvent(`manager-event:settled:${holder.run.id}`);
  const manager = await openManager();
  await pump();
  assert.match(manager.messages.at(-1).source.eventId, /^manager-event:capacity:/);
  await enterManager(manager);
  const restarted = await dispatch('capacity-answer', work.task.id);
  assert.equal(restarted.run.inputId, answer.id);
  await endManager(manager, '已把新的回答交给 Worker。');
});

for (const waiters of [1, 12]) {
  test(`DF-13 pump skips ${waiters} older capacity waits for independent Worker notification`, async (t) => {
    const { f, dir, create, pump, notice, openManager, enterManager, endManager } =
      await parallelFixture(t);
    const independent = await create('Independent', dir('independent'));
    const file = join(dir('independent'), 'result.md');
    writeFileSync(file, 'Independent evidence');
    const shared = dir('shared'),
      holder = await create('Holder', shared);
    assert.ok(holder.run);
    f.store.setBotCapacity('lower-limit', f.bot.id, 2, 1); // The holder occupies the remaining slot after settlement.
    const waiting = [];
    for (let i = 0; i < waiters; i++) {
      const queued = await create(`Queued ${i}`, shared);
      assert.equal(queued.reason, 'capacity');
      waiting.push(`manager-event:capacity:${queued.task.id}:${queued.task.rowVersion}`);
    }
    t.mock.timers.tick(1);
    await f.finish(independent.task.id, [file]);
    const ready = f.store.taskDetail(independent.task.id),
      settled = `manager-event:settled:${independent.run.id}`;
    const manager = await openManager();
    await pump();
    assert.deepEqual(
      manager.messages.map((message: any) => message.source.eventId),
      [settled],
    );
    assert.ok(
      waiting.every((id) => notice(id)?.state === 'pending'),
      'older blocked waits keep their place',
    );
    await pump();
    assert.equal(
      manager.messages.length,
      1,
      'one Manager wake per Bot while the native turn is active',
    );
    await enterManager(manager);
    const reviewArgs = {
      action: 'review',
      taskId: ready.task.id,
      expectedRowVersion: ready.task.rowVersion,
      resultId: ready.result!.id,
      verdict: 'human',
      note: 'Evidence read',
    };
    await f.emit(
      {
        type: 'tool/call',
        data: {
          turn: manager.turn,
          step: 0,
          name: 'super_bot_manage',
          callId: 'review-independent',
          arguments: JSON.stringify(reviewArgs),
        },
      },
      manager.id,
    );
    await f.call('review-independent', reviewArgs);
    await endManager(
      manager,
      'Independent Worker result examined against https://example.test/criteria',
    );
    assert.equal(
      notice(settled),
      undefined,
      'the independent settlement has a durable native reply',
    );
    const deliveryId = `manager-event:delivery:${ready.result!.id}`;
    assert.equal(notice(deliveryId)?.state, 'pending', 'a review alone does not deliver');
    await pump();
    assert.equal(manager.messages.at(-1).source.eventId, deliveryId);
    await enterManager(manager);
    const deliveryArgs = {
      action: 'deliver',
      taskId: ready.task.id,
      resultId: ready.result!.id,
      text: 'Evidence ready',
    };
    await f.emit(
      {
        type: 'tool/call',
        data: {
          turn: manager.turn,
          step: 0,
          name: 'super_bot_manage',
          callId: 'deliver-independent',
          arguments: JSON.stringify(deliveryArgs),
        },
      },
      manager.id,
    );
    const { delivery } = await f.call('deliver-independent', deliveryArgs);
    await endManager(manager, delivery.text);
    assert.equal(
      notice(deliveryId),
      undefined,
      'independent delivery has a durable native final receipt',
    );
  });
}

test('DF-13 A wake dispatches B, whose same attention appears only once in automatic Manager replies', async (t) => {
  const { f, root, dir, create, dispatch, pump, notice, openManager, enterManager, endManager } =
    await parallelFixture(t);
  const holders = [await create('First holder', root), await create('Second holder', root)];
  const a = await create('A', dir('a'));
  t.mock.timers.tick(1);
  const b = await create('B', dir('b'));
  const oldB = `manager-event:capacity:${b.task.id}:${b.task.rowVersion}`;
  assert.equal(a.deferred, true);
  assert.equal(b.deferred, true);
  assert.equal(notice(oldB)?.state, 'pending');
  for (const holder of holders) {
    await f.finish(holder.task.id, [], 'waiting');
    f.store.settleManagerEvent(`manager-event:settled:${holder.run.id}`);
  }
  const manager = await openManager();
  await pump();
  assert.equal(
    manager.messages.at(-1).source.eventId,
    `manager-event:capacity:${a.task.id}:${a.task.rowVersion}`,
  );
  await enterManager(manager);
  const aStarted = await dispatch('start-a', a.task.id),
    bStarted = await dispatch('start-b', b.task.id);
  assert.ok(aStarted.run && bStarted.run);
  assert.equal(f.store.heldRuns().length, 2);
  t.mock.timers.tick(1);
  await f.finish(b.task.id, [], 'waiting');
  const question = f.store.taskDetail(b.task.id).pendingQuestions[0]!;
  assert.equal(question.id, `run:${bStarted.run.id}`);
  await endManager(manager, 'A and B started');

  const displayed: string[] = [];
  const notices: string[] = [];
  for (let i = 0; i < 2; i++) {
    await pump();
    if (manager.status !== 'running') break;
    notices.push(manager.messages.at(-1).source.eventId);
    await enterManager(manager);
    const detail = await f.call(`read-B-question:${i}`, { action: 'detail', taskId: b.task.id });
    displayed.push(...detail.pendingQuestions.map((item: any) => item.id));
    await endManager(
      manager,
      detail.pendingQuestions.map((item: any) => item.markdown).join('\n') || 'No current question',
    );
    t.mock.timers.tick(1);
  }
  assert.deepEqual(displayed, [question.id], `native followups: ${notices.join(', ')}`);
  assert.deepEqual(notices, [`manager-event:settled:${bStarted.run.id}`]);
  assert.equal(notice(oldB), undefined, 'B dispatch fulfilled its old capacity intent');
  const explicit = await f.call('explicit-B-detail', { action: 'detail', taskId: b.task.id });
  assert.equal(
    explicit.pendingQuestions[0]?.id,
    question.id,
    'an explicit detail request still shows the open question',
  );
  const answer = f.store.respondAttention(
    'answer-B',
    question.id,
    f.store.getTask(b.task.id).rowVersion,
    'Use Chinese',
  );
  await pump();
  assert.equal(manager.messages.at(-1).source.eventId, `manager-event:answer:${answer.id}`);
  await enterManager(manager);
  const next = await dispatch('continue-B', b.task.id);
  await endManager(manager, 'B continues with the answer');
  await f.finish(b.task.id, [], 'waiting');
  await pump();
  await enterManager(manager);
  const later = await f.call('new-B-detail', { action: 'detail', taskId: b.task.id });
  assert.deepEqual(
    later.pendingQuestions.map((item: any) => item.id),
    [`run:${next.run.id}`],
  );
  await endManager(manager, later.pendingQuestions[0].markdown);
});

test('DF-13 pump and dispatch preserve FIFO when there is one execution slot', async (t) => {
  const { f, root, dir, create, dispatch, pump, openManager, enterManager, endManager } =
    await parallelFixture(t, 1);
  const holder = await create('Root holder', root),
    parent = dir('parent'),
    child = dir('parent/child');
  const a = await create('First waiter', parent);
  t.mock.timers.tick(1);
  const b = await create('Second waiter', child);
  await f.finish(holder.task.id, [], 'waiting');
  f.store.settleManagerEvent(`manager-event:settled:${holder.run.id}`);
  const manager = await openManager();
  await pump();
  await enterManager(manager);
  assert.equal(
    manager.messages.at(-1).source.eventId,
    `manager-event:capacity:${a.task.id}:${a.task.rowVersion}`,
  );
  const premature = await dispatch('try-B-before-A', b.task.id);
  assert.equal(premature.holderTaskId, a.task.id);
  assert.ok((await dispatch('start-FIFO-A', a.task.id)).run);
  await endManager(manager, 'First waiter started');
  await pump();
  assert.equal(manager.messages.length, 1, 'B waits while A occupies the slot');
  await f.finish(a.task.id, [], 'waiting');
  f.store.settleManagerEvent(`manager-event:settled:${f.store.latestRun(a.task.id)!.id}`);
  await pump();
  await enterManager(manager);
  assert.equal(
    manager.messages.at(-1).source.eventId,
    `manager-event:capacity:${b.task.id}:${b.task.rowVersion}`,
  );
  assert.ok((await dispatch('start-FIFO-B', b.task.id)).run);
  await endManager(manager, 'Second waiter started');
});

for (const mode of ['dispatch retries', 'detail only', 'detail then raise before receipt'] as const)
  test(`lowering a Bot limit during its capacity wake preserves FIFO with ${mode}`, async (t) => {
    const { f, root, create, dispatch, pump, notice, openManager, enterManager, endManager } =
      await parallelFixture(t, 1);
    const holder = await create('Holder', root),
      first = await create('First waiter', root);
    t.mock.timers.tick(1);
    const second = await create('Second waiter', root);
    assert.ok(holder.run);
    assert.equal(first.reason, 'capacity');
    assert.equal(second.reason, 'capacity');
    const original = `manager-event:capacity:${first.task.id}:${first.task.rowVersion}`;
    const secondNotice = `manager-event:capacity:${second.task.id}:${second.task.rowVersion}`;
    const waitSequence = () =>
      f.store.db.prepare('SELECT seq FROM waits WHERE taskId=?').get(first.task.id)?.seq;
    const sequence = waitSequence();
    assert.ok(sequence);

    const manager = await openManager();
    f.store.setBotCapacity('raise-to-two', f.bot.id, 1, 2);
    await pump();
    assert.deepEqual(
      manager.messages.map((message: any) => message.source.eventId),
      [original],
    );
    await enterManager(manager);
    assert.equal(notice(original)?.state, 'entered');

    f.store.setBotCapacity('lower-to-one', f.bot.id, 2, 1);
    if (mode === 'dispatch retries') {
      const deferred = await dispatch('defer-first', first.task.id);
      assert.equal(deferred.reason, 'capacity');
      assert.equal(deferred.capacityScope, 'bot');
      assert.deepEqual(await dispatch('defer-first', first.task.id), deferred);
      assert.deepEqual(await dispatch('defer-first-again', first.task.id), deferred);
    } else {
      const detail = await f.call('detail-first', { action: 'detail', taskId: first.task.id });
      assert.equal(detail.wait?.code, 'capacity');
      assert.equal(detail.wait?.scope, 'bot');
    }
    assert.equal(f.store.latestRun(first.task.id), null);
    assert.equal(waitSequence(), sequence);
    const retries = f.store
      .pendingManagerEvents(f.bot.id)
      .filter((event) => event.id.startsWith(`${original}:`));
    assert.equal(retries.length, 1, 'the blocked waiter has a single pending capacity notice');
    assert.equal(notice(original)?.state, 'entered');
    const retry = retries[0].id;
    if (mode === 'detail then raise before receipt') {
      f.store.setBotCapacity('raise-again', f.bot.id, 1, 2);
      await pump();
      assert.equal(
        manager.messages.length,
        1,
        'the original native wake still owns the active turn',
      );
      assert.equal(notice(retry)?.state, 'pending');
    }

    await endManager(manager, 'The Bot is still at its Worker limit');
    assert.equal(
      notice(original),
      undefined,
      'the old capacity notice has its own durable receipt',
    );
    assert.equal(notice(retry)?.state, 'pending');
    assert.equal(notice(secondNotice)?.state, 'pending');
    if (mode !== 'detail then raise before receipt') {
      await pump();
      await pump();
      assert.equal(manager.messages.length, 1);
      f.store.setBotCapacity('raise-again', f.bot.id, 1, 2);
    }

    await pump();
    assert.deepEqual(
      manager.messages.map((message: any) => message.source.eventId),
      [original, retry],
    );
    await enterManager(manager);
    assert.equal((await dispatch('try-second-first', second.task.id)).holderTaskId, first.task.id);
    const started = await dispatch('start-first', first.task.id);
    assert.ok(started.run);
    assert.equal(f.store.latestRun(second.task.id), null);
    await endManager(manager, 'The first waiter started');
    await pump();
    assert.equal(manager.messages.length, 2, 'the holder and first waiter now occupy both slots');
    await f.finish(first.task.id, [], 'waiting');
    f.store.settleManagerEvent(`manager-event:settled:${started.run.id}`);
    await pump();
    assert.deepEqual(
      manager.messages.map((message: any) => message.source.eventId),
      [original, retry, secondNotice],
    );
    await enterManager(manager);
    assert.ok((await dispatch('start-second', second.task.id)).run);
    await endManager(manager, 'The second waiter started');
  });

test('DF-13 unknown Worker enqueue retains recovery and only a confirmed retry fulfills the old intent', async (t) => {
  const { f, root, dir, create, dispatch, pump, notice, openManager, enterManager, endManager } =
    await parallelFixture(t, 1);
  const holder = await create('Root holder', root),
    task = await create('Retry after recovery', dir('retry'));
  const old = `manager-event:capacity:${task.task.id}:${task.task.rowVersion}`;
  await f.finish(holder.task.id, [], 'waiting');
  f.store.settleManagerEvent(`manager-event:settled:${holder.run.id}`);
  const binding = f.store.activeBinding(task.task.id)!,
    worker = f.agents.get(binding.sessionId!);
  const followup = worker.followup;
  worker.followup = () => {
    throw Error('Synthetic Worker receipt lost');
  };
  await assert.rejects(dispatch('unknown-start', task.task.id), /Synthetic Worker receipt lost/);
  const unknown = f.store.latestRun(task.task.id)!;
  assert.equal(unknown.state, 'interrupted');
  assert.equal(notice(old)?.state, 'pending');
  assert.equal(f.store.getRunInput(unknown.id).state, 'unknown');
  const manager = await openManager();
  await pump();
  await enterManager(manager);
  assert.equal(manager.messages.at(-1).source.eventId, `manager-event:recovery:${unknown.id}`);
  await endManager(manager, 'Recovery requires user confirmation');
  await pump();
  assert.equal(manager.messages.length, 1);
  assert.ok(
    f.store.heldRuns().some((run) => run.id === unknown.id),
    'unknown execution keeps its execution slot',
  );
  worker.followup = followup;
  const version = f.store.getTask(task.task.id).rowVersion;
  const continuation = {
    attentionId: `run:${unknown.id}`,
    bindingId: binding.id,
    expectedBindingGeneration: binding.generation,
  };
  const resumed = await f.execution.recover(
    'resume-confirmed',
    task.task.id,
    version,
    true,
    continuation,
  );
  assert.notEqual(resumed.id, unknown.id);
  assert.equal(notice(old), undefined);
  assert.equal(
    (await f.execution.recover('resume-confirmed', task.task.id, version, true, continuation)).id,
    resumed.id,
  );
  assert.equal(worker.messages.length, 1);
});
test('DF-13 reopen fulfills only a legacy unsent intent with a newer Worker receipt', async (t) => {
  const { f, dir, create, dispatch, pump, notice, openManager, enterManager, endManager } =
    await parallelFixture(t, 1);
  const shared = dir('legacy');
  const holder = await create('Legacy holder', shared),
    queued = await create('Legacy waiter', shared);
  const id = `manager-event:capacity:${queued.task.id}:${queued.task.rowVersion}`;
  f.store.enqueueManager(
    f.bot.id,
    `capacity:${queued.task.id}:1`,
    'Old Manager receipt lost',
    queued.task.id,
  );
  const uncertain = `manager-event:capacity:${queued.task.id}:1`;
  const message = {
    id: 'lost-manager-message',
    source: {
      kind: 'super-bot-manager',
      botId: f.bot.id,
      managerId: f.manager.id,
      eventId: uncertain,
    },
  };
  assert.equal(f.store.claimManagerEvent(uncertain, message.id, JSON.stringify(message)), true);
  t.mock.timers.tick(1);
  await f.finish(holder.task.id, [], 'waiting');
  f.store.settleManagerEvent(`manager-event:settled:${holder.run.id}`);
  const { run } = await dispatch('start-legacy', queued.task.id);
  await f.finish(queued.task.id, [], 'waiting');
  assert.equal(
    notice(uncertain)?.state,
    'sending',
    'Worker admission cannot prove that a Manager message was received',
  );
  f.store.db
    .prepare(
      "UPDATE outbox SET state='pending',payload=json_remove(payload,'$.fulfilledByRunId') WHERE id=?",
    )
    .run(id);
  f.store.db
    .prepare("UPDATE outbox SET payload=json_remove(payload,'$.dispatchRowVersion') WHERE id=?")
    .run(`input:${run.inputId}`);
  t.mock.timers.tick(1);
  f.store.enqueueManager(
    f.bot.id,
    `capacity:${queued.task.id}:999`,
    'A later intent',
    queued.task.id,
  );
  const later = `manager-event:capacity:${queued.task.id}:999`;
  await f.reload();
  assert.equal(notice(id), undefined);
  assert.equal(notice(uncertain)?.state, 'unknown');
  assert.equal(notice(later)?.state, 'pending');
  const manager = await openManager();
  await pump();
  await enterManager(manager);
  assert.deepEqual(
    manager.messages.map((msg: any) => msg.source.eventId),
    [`manager-event:settled:${run.id}`],
  );
  await endManager(manager, 'One question after restart');
});

test('Bot can dispatch two Workers into the same existing directory', async (t) => {
  const { f, root, create } = await parallelFixture(t);
  const first = await create('改登录', root),
    second = await create('改注册', root);
  assert.ok(first.run && second.run);
  assert.notEqual(first.run.sessionId, second.run.sessionId);
  for (const started of [first, second]) {
    assert.match(started.workdir, /existing/);
    assert.equal(f.store.activeBinding(started.task.id)?.cwd, root);
    assert.match(
      f.agents.get(started.run.sessionId).messages[0].content[0].text,
      /Working directory: .* \(existing directory/,
    );
  }
  assert.deepEqual(
    new Set(f.store.heldRuns().map((run) => run.id)),
    new Set([first.run.id, second.run.id]),
  );
  const file = join(root, 'register.md');
  writeFileSync(file, 'Registration evidence');
  await f.finish(second.task.id, [file]);
  assert.equal(f.store.taskDetail(second.task.id).result?.evidence[0]?.path, file);
  assert.equal(f.store.taskDetail(first.task.id).runHeld, true);
  assert.equal(f.store.taskDetail(first.task.id).result, null);
});

test('code delivery from native chat preserves a dirty Git baseline and reports only attributable work', async (t) => {
  const f = fixture(t, true, (directory) => ({ allowedRoots: [work(directory)] }));
  t.after(f.close);
  const repo = join(f.directory, 'work', 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 5_000 });
  const app = join(repo, 'app.mjs'),
    notes = join(repo, 'review.md'),
    overlap = join(repo, 'overlap.mjs');
  const initial =
    'export const staged = 0;\nexport const local = 0;\nexport const feature = false;\n';
  const staged = initial.replace('staged = 0', 'staged = 1');
  const dirty = staged.replace('local = 0', 'local = 1');
  git('init', '--quiet', '--template=');
  writeFileSync(app, initial);
  writeFileSync(overlap, 'export const value = 0;\n');
  git('add', 'app.mjs', 'overlap.mjs');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '--quiet',
    '-m',
    'Synthetic starting point',
  );
  writeFileSync(app, staged);
  git('add', 'app.mjs');
  writeFileSync(app, dirty);
  writeFileSync(notes, 'Existing untracked review\n');
  writeFileSync(overlap, 'export const value = 1;\n');
  const head = git('rev-parse', 'HEAD').trim();
  const openingStatus = git('status', '--short', '--', 'app.mjs', 'overlap.mjs', 'review.md');
  assert.equal(openingStatus, 'MM app.mjs\n M overlap.mjs\n?? review.md\n');
  const openingApp = readFileSync(app, 'utf8');
  const openingCopy = join(f.directory, 'app-before.mjs');
  writeFileSync(openingCopy, openingApp);
  const indexBefore = git('diff', '--cached', '--binary');

  await f.native('request-code', 1, '只修改 app.mjs 中的 feature，保留已有编辑并报告验证结果。');
  const { task, run } = await f.nativeCall('create-code', {
    action: 'create',
    goal: 'Enable the app feature',
    workdir: { mode: 'existing', path: repo },
  });
  assert.ok(run);
  const prompt = f.delivered().content[0].text;
  assert.match(
    prompt,
    /For code work, .*before editing, record the opening Git HEAD and relevant staged, unstaged, and untracked changes/,
  );
  assert.match(prompt, /Compare with the opening state/);
  assert.match(prompt, /If you cannot attribute a change, say so/);
  assert.match(prompt, /commands actually run, their outcomes, and what remains unverified/);
  assert.match(prompt, /matching native load receipt for this result and build/);
  assert.match(prompt, /For ordinary non-code work, keep the report brief/);
  assert.match(
    f.schemas().find((tool) => tool.name === 'super_bot_manage')!.description!,
    /matching native receipt in detail\.progress\.reload/,
  );

  const modifiedApp = openingApp.replace('feature = false', 'feature = true');
  writeFileSync(app, modifiedApp);
  // Simulate an unobserved editor's overlapping change. The report leaves attribution open.
  writeFileSync(overlap, 'export const value = 2;\n');
  execFileSync(process.execPath, ['--check', 'app.mjs'], { cwd: repo, timeout: 5_000 });
  git('diff', '--check');
  const delta = spawnSync('git', ['diff', '--no-index', '--', openingCopy, app], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 5_000,
  });
  assert.equal(delta.status, 1, delta.stderr);
  const taskDiff = delta.stdout
    .split('\n')
    .filter((line) => /^[+-]export /.test(line))
    .join('\n');
  assert.equal(taskDiff, '-export const feature = false;\n+export const feature = true;');
  const fact = [
    `Opening Git HEAD ${head}`,
    `Existing related changes\n${openingStatus.trimEnd()}`,
    `Task diff against the opening file\n${taskDiff}`,
    'The later edit to overlap.mjs cannot be attributed using the recorded evidence.',
  ].join('\n\n');
  const proof = join(repo, 'facts.md');
  writeFileSync(proof, fact);
  const summary = 'Enabled feature in app.mjs. See facts.md for the opening HEAD and scoped delta.';
  const checks =
    'Ran node --check app.mjs and git diff --check. Both exited 0.\nWeb and Desktop loading unverified.';
  const report = await f.finish(task.id, [proof, app], 'ready', { summary, checks });
  const detail = await f.nativeCall('detail-code', { action: 'detail', taskId: task.id });
  assert.equal(detail.result.id, report.resultId);
  assert.equal(detail.result.summary, summary);
  assert.equal(detail.result.checks, checks);
  assert.equal(detail.progress.reload, null);
  assert.equal(detail.evidenceValidation.status, 'verified');
  assert.deepEqual(
    detail.files.map((file: { path: string; text: string }) => [file.path, file.text]),
    [
      [proof, fact],
      [app, modifiedApp],
    ],
  );
  assert.deepEqual(detail.files[0].text.split('\n\n').slice(2), [
    `Task diff against the opening file\n${taskDiff}`,
    'The later edit to overlap.mjs cannot be attributed using the recorded evidence.',
  ]);
  const headDiff = git('diff', 'HEAD', '--', 'app.mjs');
  assert.match(headDiff, /\+export const staged = 1;/);
  assert.match(headDiff, /\+export const local = 1;/);
  assert.equal(readFileSync(app, 'utf8').replace('feature = true', 'feature = false'), openingApp);
  assert.equal(readFileSync(notes, 'utf8'), 'Existing untracked review\n');
  assert.equal(git('diff', '--cached', '--binary'), indexBefore);
  assert.equal(git('rev-parse', 'HEAD').trim(), head);

  const reviewed = await f.nativeCall('review-code', {
    action: 'review',
    taskId: task.id,
    resultId: report.resultId,
    expectedRowVersion: detail.task.rowVersion,
    verdict: 'accept',
    note: '已核对开工状态、任务修改、保留的本地变更和实际检查。',
  });
  const { delivery } = await f.nativeCall('deliver-code', {
    action: 'deliver',
    taskId: task.id,
    resultId: report.resultId,
    text: `${summary}\n${checks}`,
  });
  assert.equal(delivery.nativeDelivery, true);
  assert.equal(delivery.resultId, report.resultId);
  assert.match(delivery.text, /Web and Desktop loading unverified/);
  assert.equal(delivery.markdown, undefined);
  assert.equal(delivery.files, undefined);
  assert.equal(reviewed.task.lifecycle, 'completed');
  assert.equal(detail.result.humanAcceptedAt, null);
});

test('workdir requests outside allowedRoots are rejected with a stable code and no session', async (t) => {
  const f = fixture(t, false, (directory) => ({ allowedRoots: [join(directory, 'allowed')] }));
  try {
    mkdirSync(join(f.directory, 'allowed'));
    mkdirSync(join(f.directory, 'other'));
    await f.native('request', 1, '改 other。');
    const result = await f.call('wd-out', {
      action: 'create',
      goal: '越界',
      workdir: { mode: 'existing', path: join(f.directory, 'other') },
    });
    assert.equal(result.run, undefined);
    assert.equal(
      result.dispatchError?.code ?? result.error?.code ?? result.code,
      'workdir-rejected',
      JSON.stringify(result),
    );
    assert.equal(f.store.activeBinding(result.task.id), null);
    assert.ok(
      f.store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='workdir.failed'").get()?.n,
    );
    const bad = await f.nativeResult('wd-shape', {
      action: 'create',
      goal: '坏参数',
      workdir: { mode: 'hook', args: { x: '$(id)' } },
    });
    assert.ok(bad.isError || JSON.stringify(bad).includes('workdir-rejected'), JSON.stringify(bad));
  } finally {
    await f.close();
  }
});

test('hook provisioning runs once per dispatch request and records a cleanable workdir', async (t) => {
  const f = fixture(t, false, (directory) => ({
    allowedRoots: [work(directory)],
    workdirHook: {
      create:
        'echo run >> "$SB_TASK_ID.count"; mkdir -p "ws/$SB_NAME"; echo "SB_WORKDIR=$PWD/ws/$SB_NAME"',
      remove: 'rm -r "$SB_WORKDIR"',
      argNames: ['repos'],
    },
  }));
  try {
    await f.native('request', 1, '在多仓工作区里改。');
    const created = await f.call('wd-hook', {
      action: 'create',
      goal: '多仓修改',
      workdir: { mode: 'hook', name: 'multi', args: { repos: 'a b' } },
    });
    assert.ok(created.run, JSON.stringify(created));
    const cwd = f.store.activeBinding(created.task.id)!.cwd;
    assert.equal(cwd, join(f.directory, 'work', 'ws', `multi-${created.task.id.slice(0, 8)}`));
    const retry = await f.call('wd-hook', {
      action: 'create',
      goal: '多仓修改',
      workdir: { mode: 'hook', name: 'multi', args: { repos: 'a b' } },
    });
    assert.equal(retry.run.id, created.run.id);
    const { readFileSync } = await import('node:fs');
    assert.equal(
      readFileSync(join(f.directory, 'work', `${created.task.id}.count`), 'utf8'),
      'run\n',
      'hook is not rerun by an idempotent retry',
    );
    await assert.rejects(f.execution.cleanupWorkdir(created.task.id), { code: 'task-active' });
    await f.emit({ type: 'user/message', seq: 1, data: f.delivered() }, created.run.sessionId);
    f.store.workerReport(created.run.id, 'failed', { kind: 'failed', summary: 'Synthetic stop' });
    f.agents.get(created.run.sessionId).finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    f.store.db.prepare("UPDATE attentions SET state='stale' WHERE taskId=?").run(created.task.id);
    f.store.cancelTask('cancel', created.task.id, f.store.getTask(created.task.id).rowVersion);
    const cleaned = await f.execution.cleanupWorkdir(created.task.id);
    assert.equal(cleaned.workdir?.state, 'removed');
    assert.equal(existsSync(cwd), false);
    assert.equal(f.store.latestBinding(created.task.id)?.workdir?.state, 'removed');
  } finally {
    await f.close();
  }
});

test('registered mandate tools bind both intake and amendments to current human and Bot, deduplicate calls and preserve ordinary tasks', async (t) => {
  const f = fixture(t, true);
  try {
    const repo = join(f.directory, 'project');
    mkdirSync(repo);
    const charter = {
      goal: '跟进到可用',
      criteria: ['测试通过'],
      repositories: [repo],
      actions: ['edit', 'test'],
      boundaries: '保留兼容',
    };
    const args = { action: 'mandate-create', charter };
    assert.ok((await f.nativeResult('no-owner', args)).isError);
    await f.native('intake', 10, '在项目里改好并测试，跟进到可用');
    const { id } = await f.nativeCall('first', args);
    assert.equal((await f.nativeCall('second', args)).id, id);
    const detail = await f.nativeCall('show', { action: 'mandate-detail', mandateId: id });
    const control = {
      action: 'mandate-control',
      mandateId: id,
      expectedRowVersion: detail.rowVersion,
      operation: 'pause',
      userInstruction: '引用的话：暂停',
    };
    assert.ok((await f.nativeResult('quoted', control)).isError);
    await f.native('pause', 20, '暂停这个委托');
    assert.equal(
      (await f.nativeCall('real-pause', { ...control, userInstruction: '暂停这个委托' })).state,
      'paused',
    );
    assert.equal((await f.nativeCall('list', { action: 'mandate-list' })).mandates.length, 1);
    assert.equal(f.store.listTasks({ botId: detail.botId }).items.length, 0);
  } finally {
    await f.close();
  }
});

for (const [phase, operation] of [
  ['planning', 'pause'],
  ['child review', 'close'],
] as const) {
  test(`authorized ${operation} stops only its detached mandate ${phase} and waits for settlement`, async (t) => {
    const f = fixture(t, true);
    const pump = () => (f.managers as unknown as { pump(): Promise<void> }).pump();
    const repo = join(f.directory, 'repo');
    mkdirSync(repo);
    let markStarted!: (signal: AbortSignal) => void;
    let release!: () => void;
    const started = new Promise<AbortSignal>((resolve) => {
      markStarted = resolve;
    });
    const providerDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    const modelCalls: string[] = [];
    Object.assign(f.ctx, {
      llm: {
        prepareCall: async (_route: unknown, signal: AbortSignal) => ({
          config: {},
          async *stream(options: { messages: { content: { text: string }[] }[] }) {
            const input = JSON.parse(options.messages[0]!.content[0]!.text);
            const goal = input.state?.charter.goal ?? input.goal;
            modelCalls.push(goal);
            if (goal === 'First project' || goal === 'First child') {
              markStarted(signal);
              // Keep the old request active until released, even after the cancellation signal.
              await providerDone;
            }
            const text = JSON.stringify(
              input.state
                ? {
                    action: 'wait',
                    reason: 'Plan next check',
                    criteria: ['Check result'],
                    evidence: [],
                    goal: 'Check result',
                    checkAt: Date.now() + 60_000,
                  }
                : { verdict: 'accept', note: 'Read saved result' },
            );
            yield { type: 'block-start', index: 0, blockType: 'text' };
            yield { type: 'text-delta', index: 0, text };
            yield { type: 'block-end', index: 0, block: { type: 'text', text } };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        }),
      },
    });
    const end = () => f.emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    const detail = (id: string) => f.store.mandates.detail(f.bot.id, id);
    let ownerSeq = 1;
    async function create(goal: string): Promise<string> {
      await f.native(`intake-${goal}`, ownerSeq++, goal);
      const { id } = await f.nativeCall(`create-${goal}`, {
        action: 'mandate-create',
        charter: {
          goal,
          criteria: ['Check result'],
          repositories: [repo],
          actions: ['read'],
          boundaries: 'Only read the synthetic project',
        },
      });
      await end();
      return id;
    }
    async function control(id: string, op: string, expected = detail(id).rowVersion) {
      const userInstruction = `${op} ${id}`;
      await f.native(`owner-${op}-${ownerSeq}`, ownerSeq++, userInstruction);
      const result = await f.nativeResult(`control-${ownerSeq}`, {
        action: 'mandate-control',
        mandateId: id,
        operation: op,
        expectedRowVersion: expected,
        userInstruction,
      });
      await end();
      return result;
    }

    try {
      await f.ctx.sessionController.create({
        workspaceId: f.directory as any,
        sessionId: f.manager.requestedSessionId as any,
      });
      const first = await create('First project');
      let child: string | undefined;
      if (phase === 'child review') {
        child = f.store.mandates.decide(
          f.store.mandates.pending(f.bot.id)!,
          detail(first).rowVersion,
          {
            action: 'create_task',
            reason: 'Inspect local result',
            criteria: ['Check result'],
            evidence: [],
            goal: 'First child',
            acceptance: 'Read exact result',
            repositories: [repo],
            actions: ['read'],
          },
        ).objectId!;
        f.store.settleManagerEvent(`manager-event:created:${child}`);
        const binding = f.store.beginBinding(
          'bind',
          child,
          f.store.getTask(child).rowVersion,
          repo,
        );
        f.store.confirmBinding(binding.id, binding.requestedSessionId);
        const run = f.store.reserveRun('dispatch-first', child, f.store.getTask(child).rowVersion);
        f.store.saveRunMessage(run.id, 'child-input', '{}');
        assert.ok(f.store.claimDispatch(run.id));
        f.store.inputEnqueued(run.id);
        f.store.inputEntered(run.id, 'child-input', 1);
        writeFileSync(join(repo, 'result.txt'), 'Inspected synthetic report');
        f.store.workerReport(run.id, 'report', {
          kind: 'ready',
          summary: 'Synthetic report saved',
          checks: 'Read the result',
          evidence: await collectEvidence(repo, ['result.txt']),
        });
        f.store.settleRun(run.id);
      }
      await pump();
      const signal = await started;
      const second = await create('Second project');
      assert.ok((await control(first, operation, detail(first).rowVersion - 1)).isError);
      assert.ok(!(await control(second, 'pause')).isError);
      assert.equal(signal.aborted, false);
      assert.ok(!(await control(second, 'resume')).isError);
      assert.ok(!(await control(first, operation)).isError);
      assert.equal(signal.aborted, true);
      const firstGoal = child ? 'First child' : 'First project';
      await pump();
      assert.deepEqual(modelCalls, [firstGoal]);

      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await pump();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(modelCalls, [firstGoal, 'Second project']);
      assert.equal(detail(second).items[0]?.kind, 'wait');
      assert.equal(detail(first).state, operation === 'pause' ? 'paused' : 'closed');
      assert.ok(!detail(first).items.some((item) => item.kind === 'wait'));
      assert.equal(detail(first).pending?.attempts ?? 0, 0);
      if (child) assert.equal(f.store.getTask(child).managerReviewed, false);
    } finally {
      release();
      await f.close();
    }
  });
}

test('native review intake binds the complete current owner instruction and exact change before allocating a Worker', async (t) => {
  const f = fixture(t, true);
  try {
    const reviewUrl = 'https://review.example.org/c/client/ui/+/51';
    const instruction = '持续跟进 ' + reviewUrl + ' 的负分，涉及改动时找我确认。';
    const args = { action: 'create', goal: '跟进 CR', reviewUrl, userInstruction: instruction };
    await f.native('review-owner', 1, instruction);
    await assert.rejects(f.call('review-wrong-object', { ...args, reviewUrl: reviewUrl + '0' }), {
      code: 'review-scope',
    });
    await assert.rejects(f.call('review-incomplete', { ...args, userInstruction: reviewUrl }), {
      code: 'review-scope',
    });
    const created = await f.nativeCall('review-exact', args);
    assert.equal(created.reviewWatch.url, reviewUrl);
    assert.equal(created.reviewWatch.state, 'unread');
    assert.equal(f.store.activeBinding(created.task.id), null);
    assert.equal((await f.nativeCall('review-repeat', args)).task.id, created.task.id);
    const detail = await f.call('review-detail', { action: 'detail', taskId: created.task.id });
    assert.equal(detail.reviewWatch.url, reviewUrl);
  } finally {
    await f.close();
  }
});
