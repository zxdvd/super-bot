import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { readDecision } from '../src/mandate.ts';
import { writeTransaction } from '../src/store/transactions.ts';

const url = 'https://gitlab.example.invalid/group/repo/-/pipelines/42';
const condition = {
  kind: 'gitlab-pipeline',
  sourceOrigin: 'https://gitlab.example.invalid',
  project: 'group/repo',
  number: 42,
};
const charter = {
  goal: '核对两个应用',
  repositories: ['/tmp/a', '/tmp/b'],
  actions: ['read', 'test'],
  boundaries: '保留兼容',
  criteria: ['A', 'B'],
};
const source = (seq: number, text: string) => ({
  messageId: 'owner-' + seq,
  sessionId: 'original-chat',
  seq,
  text,
});
const create = (criteria = ['A'], extra = {}) => ({
  action: 'create_task',
  criteria,
  reason: '验证已授权的应用',
  evidence: [],
  goal: '核对应用',
  acceptance: '保存实际输出',
  repositories: ['/tmp/a'],
  actions: ['test'],
  ...extra,
});
const waitFor = (extra = {}) => ({
  action: 'wait',
  criteria: ['A', 'B'],
  goal: '核对兼容',
  reason: '等待指定流水线',
  condition,
  requireCommit: true,
  evidence: [],
  ...extra,
});
function delivered(store: Store, id: string) {
  // Replay the original native receipt shape, including which message the owner saw.
  store.db
    .prepare(
      "UPDATE outbox SET state='done',payload=json_set(payload,'$.chatDelivery',json(?)) WHERE id=?",
    )
    .run(JSON.stringify({ sessionId: 'original-chat', seq: 1, messageId: 'visible' }), id);
}
function setup(t: TestContext, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mandate-')),
    file = join(dir, 'ledger.sqlite');
  let store = new Store(file);
  const bot = store.createBot('bot', { name: '相同名称', instructions: '跟进开发' }),
    owner = source(1, '只跟进原流水线 ' + url);
  const { id } = store.mandates.create(bot.id, owner, { ...charter, ...extra });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const detail = () => store.mandates.detail(bot.id, id);
  return {
    get store() {
      return store;
    },
    bot,
    id,
    owner,
    detail,
    reopen() {
      store.close();
      store = new Store(file);
    },
    decide(raw: unknown) {
      const fact = store.mandates.pending(bot.id)!;
      return store.mandates.decide(fact, detail().rowVersion, readDecision(raw)).objectId!;
    },
    control(seq: number, op: string, extras = {}, text = '本人操作 ' + seq) {
      return store.mandates.control(bot.id, id, detail().rowVersion, source(seq, text), {
        operation: op,
        ...extras,
      });
    },
  };
}

test('S01/S02/S04 owner receipt, scoped creation, rollback, crash replay and competing snapshots', (t) => {
  const f = setup(t),
    { bot, id, owner } = f,
    request = readDecision(create());
  assert.equal(f.store.mandates.create(bot.id, owner, charter).id, id);
  const other = f.store.createBot('other', { name: bot.name, instructions: '另一个项目' });
  assert.throws(() => f.store.mandates.detail(other.id, id));
  const old = f.store.createTask('ordinary', {
    botId: bot.id,
    goal: '修正拼写',
    scope: '说明',
    acceptance: '回读',
  });
  assert.equal(old.mandateId, null);
  const fact = f.store.mandates.pending(bot.id)!,
    { rowVersion } = f.detail();
  assert.throws(() => f.store.mandates.decide({ ...fact, botId: other.id }, rowVersion, request));
  assert.throws(() => f.decide(create(['A'], { repositories: ['/tmp/other'] })));
  assert.throws(() => f.decide(create(['A'], { actions: ['publish'] })));
  assert.throws(() =>
    writeTransaction(f.store.db, () => {
      f.store.mandates.decide(fact, rowVersion, request);
      throw Error('cut power');
    }),
  );
  f.reopen();
  assert.equal(f.detail().children.length, 0);
  const receipt = f.store.mandates.decide(fact, rowVersion, request);
  f.reopen();
  assert.deepEqual(f.store.mandates.decide(fact, rowVersion, request), receipt);
  assert.throws(() => f.store.mandates.decide(fact, rowVersion, { ...request, goal: 'changed' }));
  assert.equal(f.detail().children.length, 1);
  assert.equal(f.store.latestRun(receipt.objectId!), null);
});

test('S05/S06/S07/S12 exact observation, errors, deadline, restarts, stale plans, retry and revoke queued successor', (t) => {
  const f = setup(t);
  const item = f.decide(waitFor({ checkAt: Date.now() + 2000 }));
  const ledger = () => f.store.mandates;
  let w = ledger().dueWaits()[0]!;
  assert.ok(w);
  assert.equal(f.store.heldRuns().length, 0);
  assert.deepEqual(ledger().overview(f.bot.id, true)[0]?.wait, { condition, checkAt: w.checkAt });
  for (const state of ['pending', 'transient', 'unavailable', 'unavailable'] as const) {
    ledger().observe(w, { state, detail: state }, w.checkAt + 2500);
    assert.equal(ledger().pending(f.bot.id), undefined);
    assert.ok(f.detail().items[0]!.nextCheckAt! > w.checkAt);
    w = ledger().dueWaits(f.detail().items[0]!.nextCheckAt!)[0]!;
  }
  assert.equal(f.detail().notices.length, 1);
  f.control(2, 'append');
  f.decide({
    action: 'keep',
    targetId: item,
    reason: '保留原流水线',
    criteria: ['A'],
    evidence: [],
  });
  f.control(3, 'pause');
  f.reopen();
  assert.equal(ledger().dueWaits(Infinity).length, 0);
  assert.deepEqual(ledger().overview(f.bot.id, true), []);
  assert.equal(ledger().overview(f.bot.id, false)[0]?.state, 'paused');
  f.control(4, 'resume');
  f.decide({
    action: 'keep',
    targetId: item,
    reason: '重新读取原对象',
    criteria: ['A'],
    evidence: [],
  });
  ledger().observe(w, { state: 'satisfied', detail: 'late', commit: 'a'.repeat(40) });
  assert.equal(f.detail().items[0]!.state, 'open');
  assert.deepEqual(ledger().overview(f.bot.id, true)[0]?.wait, {
    condition,
    checkAt: f.detail().items[0]!.nextCheckAt,
  });
  w = ledger().dueWaits()[0]!;
  ledger().observe(w, { state: 'satisfied', detail: 'missing SHA' }, w.checkAt);
  assert.equal(f.detail().items[0]!.state, 'open');
  w = ledger().dueWaits(f.detail().items[0]!.nextCheckAt!)[0]!;
  const sha = 'a'.repeat(40);
  ledger().observe(w, { state: 'satisfied', detail: 'original pipeline', commit: sha }, w.checkAt);
  assert.equal(ledger().overview(f.bot.id, true)[0]?.wait, null);
  ledger().observe(w, { state: 'satisfied', detail: 'duplicate', commit: sha }, w.checkAt);
  const fact = ledger().pending(f.bot.id)!;
  ledger().retry(fact.id, '模型路由暂不可用', Date.now() + 30000);
  assert.equal(ledger().pending(f.bot.id), undefined);
  f.reopen();
  const retry = ledger().pending(f.bot.id, Date.now() + 40000)!;
  assert.equal(retry.id, fact.id);
  assert.throws(() => ledger().decide(retry, f.detail().rowVersion, readDecision(create())));
  const taskId = ledger().decide(
    retry,
    f.detail().rowVersion,
    readDecision(create(['A'], { evidence: [item] })),
  ).objectId!;
  assert.ok(f.store.getTask(taskId).scope.includes(sha));
  f.control(5, 'revoke', { itemId: item });
  assert.throws(() => ledger().canDispatch(f.store.getTask(taskId)));
  assert.ok(f.store.taskClose(taskId));
});

test('S06/S07 replaced or closed waits ignore late success; terminal failure and time-only wake each once', (t) => {
  const f = setup(t);
  assert.throws(() => f.decide(waitFor({ condition: { ...condition, number: 99 } })));
  f.decide(waitFor());
  const old = f.store.mandates.dueWaits()[0]!;
  f.control(2, 'revise', { charter });
  f.store.mandates.observe(old, { state: 'satisfied', detail: 'late' });
  const item = f.decide(waitFor());
  const w = f.store.mandates.dueWaits()[0]!;
  f.store.mandates.observe(w, { state: 'unsatisfied', detail: 'failed' });
  assert.equal(f.detail().items.find((i) => i.id === item)?.state, 'unsatisfied');
  const checkAt = Date.now() + 500;
  f.decide(waitFor({ checkAt, condition: undefined, requireCommit: false, evidence: [item] }));
  f.reopen();
  const due = f.store.mandates.dueWaits(checkAt)[0]!;
  f.store.mandates.observe(due, { state: 'satisfied', detail: '约定时间已到' }, checkAt);
  assert.equal(f.store.mandates.dueWaits(checkAt + 1).length, 0);
  f.control(3, 'close');
  assert.equal(f.store.mandates.pending(f.bot.id), undefined);
});

test('S09/S11 displayed owner question binds to its current version, independent work proceeds, other Bot and vague answers fail', (t) => {
  const f = setup(t);
  const q = f.decide({
    action: 'ask_owner',
    reason: 'B 旧格式是否保留？建议保留，仅 B 暂缓。',
    criteria: ['B'],
    evidence: [],
  });
  f.decide(create(['A']));
  assert.equal(f.store.mandates.overview(f.bot.id, true)[0]?.needsOwner, true);
  const event = 'manager-event:mandate-message:' + f.id + ':' + q;
  assert.throws(() => f.control(2, 'answer', { itemId: q }, '保留兼容'));
  delivered(f.store, event);
  assert.throws(() => f.control(3, 'answer', { itemId: q }, '继续'));
  const version = f.detail().rowVersion;
  f.control(4, 'answer', { itemId: q }, '保留兼容');
  assert.equal(f.detail().items.find((i) => i.id === q)?.state, 'answered');
  assert.equal(f.store.mandates.overview(f.bot.id, true)[0]?.needsOwner, false);
  assert.throws(() =>
    f.store.mandates.control(f.bot.id, f.id, version, source(5, '放弃兼容'), {
      operation: 'answer',
      itemId: q,
    }),
  );
  assert.equal(f.detail().notices.length, 1);
  const child = f.store.getTask(f.detail().children[0]!.id);
  f.store.controlTask('manual', child.id, child.rowVersion, 'manual');
  assert.throws(() => f.decide(create(['A'])));
  assert.equal(f.detail().children.length, 1);
});

for (const changed of [false, true])
  test(`S03/S08/S10 sign-off requires displayed current evidence (hash changed=${changed})`, (t) => {
    const f = setup(t, { criteria: ['A'], humanReview: true }),
      task = f.decide(create());
    const bind = f.store.beginBinding('prepare', task, f.store.getTask(task).rowVersion, '/tmp/a');
    f.store.claimBindingCreation(bind.id);
    f.store.confirmBinding(bind.id, bind.requestedSessionId);
    const run = f.store.reserveRun('dispatch', task, f.store.getTask(task).rowVersion);
    f.store.saveRunMessage(run.id, 'input', '{}');
    assert.ok(f.store.claimDispatch(run.id));
    f.store.inputEnqueued(run.id);
    f.store.inputEntered(run.id, 'input', 2);
    f.control(2, 'append');
    assert.equal(f.store.heldRuns().length, 1);
    f.store.workerReport(run.id, 'progress', { kind: 'progress', summary: '检查中' });
    assert.throws(() => f.decide(create()));
    f.reopen();
    assert.equal(f.store.heldRuns().length, 1);
    const { resultId } = f.store.workerReport(run.id, 'ready', {
      kind: 'ready',
      summary: '已检查',
      checks: 'A pass',
      evidence: [{ path: '/tmp/a/out', sha256: 'fake', bytes: 5 }],
    });
    const finish = {
      action: 'finish',
      criteria: ['A'],
      reason: 'A 已通过',
      evidence: [resultId],
      conclusions: [{ criterion: 'A', resultId, finding: 'A pass' }],
    };
    assert.throws(() => f.decide(finish));
    f.store.settleRun(run.id);
    assert.throws(() => f.decide(finish));
    f.store.managerReview(
      'review',
      f.bot.id,
      task,
      f.store.getTask(task).rowVersion,
      resultId!,
      'accept',
      '已核对',
    );
    f.decide(finish);
    assert.ok(f.detail().conclusion);
    assert.equal(f.detail().state, 'active');
    assert.throws(() => f.control(3, 'accept'));
    delivered(f.store, String(f.detail().notices[0]!.id));
    if (changed) {
      f.store.mandates.invalidateResult(
        f.bot.id,
        f.id,
        f.detail().rowVersion,
        resultId!,
        '文件哈希已变化',
      );
      assert.equal(f.detail().conclusion, null);
      assert.throws(() => f.control(4, 'accept'));
      assert.throws(() => f.decide(finish));
      return;
    }
    f.control(4, 'accept');
    assert.equal(f.detail().state, 'completed');
    assert.equal(f.store.managerEvent('manager-event:delivery:' + resultId), undefined);
  });

test('S05 continue_task commits a versioned stage decision on its original Worker, replay keeps one stage', (t) => {
  const f = setup(t),
    id = f.decide(create()),
    b = f.store.beginBinding('prepare', id, f.store.getTask(id).rowVersion, '/tmp/a');
  f.store.claimBindingCreation(b.id);
  f.store.confirmBinding(b.id, b.requestedSessionId);
  const run = f.store.reserveRun('dispatch', id, f.store.getTask(id).rowVersion);
  f.store.saveRunMessage(run.id, 'input', '{}');
  f.store.claimDispatch(run.id);
  f.store.inputEnqueued(run.id);
  f.store.inputEntered(run.id, 'input', 2);
  f.store.workerReport(run.id, 'stage', {
    kind: 'stage',
    stage: '检查基线',
    evidenceRef: 'base/1',
    summary: '基线已保存',
    checks: '已回读',
  });
  f.store.settleRun(run.id);
  f.control(2, 'append', {}, '请继续检查这个应用');
  const stage = {
    action: 'continue_task',
    stageRunId: run.id,
    targetId: id,
    expectedTaskVersion: f.store.getTask(id).rowVersion,
    goal: '核对应用',
    reason: '原 Task 尚欠检查',
    criteria: ['A'],
    evidence: [],
  };
  assert.throws(() => f.decide({ ...stage, expectedTaskVersion: 0 }));
  const fact = f.store.mandates.pending(f.bot.id)!,
    version = f.detail().rowVersion;
  assert.equal(f.decide(stage), id);
  assert.deepEqual(f.store.mandates.decide(fact, version, readDecision(stage)), { objectId: id });
  assert.equal(f.detail().children.length, 1);
  assert.equal(f.store.taskDetail(id).stage?.state, 'ready');
});

test('S07/S12 a queued dependent keeps its identity after pause when readback matches; a changed receipt retires it', (t) => {
  const f = setup(t),
    id = f.decide(waitFor()),
    ledger = f.store.mandates;
  const first = { state: 'satisfied' as const, detail: '原对象', commit: 'a'.repeat(40) };
  ledger.observe(ledger.dueWaits()[0]!, first);
  const child = f.decide(create(['A'], { evidence: [id] }));
  const dispatchable = () => ledger.dispatchable(f.store.getTask(child));
  f.control(2, 'pause');
  assert.equal(dispatchable(), false);
  f.control(3, 'resume');
  assert.equal(dispatchable(), false);
  ledger.observe(ledger.dueWaits()[0]!, first);
  assert.equal(dispatchable(), true);
  f.control(4, 'pause');
  f.control(5, 'resume');
  ledger.observe(ledger.dueWaits()[0]!, { ...first, commit: 'b'.repeat(40) });
  assert.equal(dispatchable(), false);
  assert.ok(f.store.taskClose(child));
});

test('S06 exact project, pipeline ID and commit come together from the trusted object', async () => {
  const { observeGitLabStage } = await import('../src/gitlab-observer.ts');
  const sha = 'd'.repeat(40);
  const read = (payload: unknown) =>
    observeGitLabStage(
      condition.sourceOrigin,
      { ...condition, kind: 'gitlab-pipeline' },
      new AbortController().signal,
      undefined,
      async (request) => {
        assert.ok(String(request).endsWith('/api/v4/projects/group%2Frepo/pipelines/42'));
        return Response.json(payload);
      },
      true,
    );
  assert.equal(
    (await read({ id: 42, status: 'success', sha, web_url: url.replace('/group/', '/else/') }))
      .state,
    'unavailable',
  );
  assert.equal((await read({ id: 43, status: 'success', sha })).state, 'unavailable');
  assert.equal((await read({ id: 42, status: 'success', sha, web_url: url })).commit, sha);
  assert.equal((await read({ id: 42, status: 'failed', sha, web_url: url })).state, 'unsatisfied');
});

test('a mandate takes the review URL from its accepted MR result and continues from the verified merge', (t) => {
  const f = setup(t),
    mergeUrl = 'https://gitlab.example.invalid/group/a/-/merge_requests/17';
  const task = f.decide(create());
  const enter = (id: string, label: string) => {
    const b = f.store.beginBinding(
      label + '-prepare',
      id,
      f.store.getTask(id).rowVersion,
      '/tmp/a',
    );
    f.store.claimBindingCreation(b.id);
    f.store.confirmBinding(b.id, b.requestedSessionId);
    const run = f.store.reserveRun(label + '-dispatch', id, f.store.getTask(id).rowVersion);
    f.store.saveRunMessage(run.id, label, '{}');
    assert.ok(f.store.claimDispatch(run.id));
    f.store.inputEnqueued(run.id);
    f.store.inputEntered(run.id, label, 2);
    return run;
  };
  const accept = (id: string, runId: string, label: string, checks: string) => {
    const { resultId } = f.store.workerReport(runId, label + '-report', {
      kind: 'ready',
      summary: label,
      checks,
      evidence: [{ path: '/tmp/a/out', sha256: 'd'.repeat(64), bytes: 8 }],
      links: { MR: mergeUrl },
    });
    f.store.settleRun(runId);
    f.store.managerReview(
      label + '-review',
      f.bot.id,
      id,
      f.store.getTask(id).rowVersion,
      resultId!,
      'accept',
      checks,
    );
    return resultId!;
  };
  const first = enter(task, 'open'),
    opened = accept(task, first.id, 'opened', 'MR exists');
  const request = (reviewUrl: string) =>
    create(['A'], { reviewUrl, evidence: [opened], goal: '跟进评审直到合并' });
  assert.throws(() => f.decide(request(mergeUrl + '0')));
  const follow = f.decide(request(mergeUrl));
  f.reopen();
  const [due] = f.store.reviewWatches.due();
  assert.equal(due!.taskId, follow);
  assert.equal(f.store.heldRuns().length, 0);
  const commit = 'e'.repeat(40);
  f.store.reviewWatches.observe(due!, { head: 'a'.repeat(40), state: 'merged', commit, facts: {} });
  const merged = enter(follow, 'merged');
  const accepted = accept(follow, merged.id, 'merged', commit);
  const next = f.decide(create(['B'], { evidence: [accepted], goal: '在下游验证合入版本' }));
  assert.equal(f.store.getTask(next).mandateId, f.id);
  assert.ok(f.store.getTask(next).scope.includes(commit));
  assert.equal(f.detail().children.length, 3);
});
