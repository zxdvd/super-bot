import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.ts';
import { readDecision } from '../src/mandate.ts';
import type { ReviewSnapshot } from '../src/review-source.ts';

const mr = 'https://gitlab.example.invalid/team/repo/-/merge_requests/41';
const cr = 'https://gerrit.example.invalid/c/team/repo/+/42';
const head = 'a'.repeat(40),
  head2 = 'b'.repeat(40),
  commit = 'c'.repeat(40);
const stage = {
  kind: 'stage' as const,
  stage: 'Review response',
  summary: 'Replied and verified',
  checks: 'Reread the reply and push',
  evidenceRef: 'reply-1',
};
const ready = {
  kind: 'ready' as const,
  summary: 'Merged result verified',
  checks: 'Observed ' + commit,
  evidence: [{ path: '/tmp/verified', bytes: 1, sha256: 'fixture' }],
};
function bot(store: Store, key: string) {
  const b = store.createBot(key, { name: key, instructions: 'Manage reviews' });
  const manager = store.beginManager(key + '-manager', b.id, '/tmp/manager');
  store.confirmManager(manager.id, manager.requestedSessionId);
  return {
    id: b.id,
    source: {
      sessionId: manager.requestedSessionId,
      messageId: key + '-msg',
      text: 'Track ' + mr + ' and ' + cr,
      seq: 2,
    },
  };
}
function create(
  store: Store,
  owner: ReturnType<typeof bot>,
  id: string,
  url?: string,
  cwd = '/tmp/review-fixture',
) {
  const task = store.createTask(
    id,
    {
      botId: owner.id,
      goal: 'Follow this review',
      scope: 'Review and reply',
      acceptance: 'Verify merge outcome',
    },
    owner.source,
    undefined,
    undefined,
    url,
  );
  const binding = store.beginBinding(id + '-prepare', task.id, task.rowVersion, cwd);
  store.claimBindingCreation(binding.id);
  store.confirmBinding(binding.id, binding.requestedSessionId);
  return task.id;
}
function observe(store: Store, id: string, data: Partial<ReviewSnapshot>) {
  const due = store.reviewWatches.due(Number.MAX_SAFE_INTEGER).find((d) => d.taskId === id);
  assert.ok(due);
  const snapshot = { state: 'open', head, facts: {}, ...data } satisfies ReviewSnapshot;
  store.reviewWatches.observe(due, snapshot);
  return snapshot;
}
function reserve(store: Store, id: string, key: string) {
  return store.reserveRun(key, id, store.getTask(id).rowVersion);
}
function enter(store: Store, id: string, key: string, snapshot: ReviewSnapshot) {
  const run = reserve(store, id, key);
  assert.equal(
    store.reviewWatches.preflight(
      run.id,
      snapshot,
      store.reviewWatches.preflightGeneration(run.id),
    ),
    true,
  );
  store.saveRunMessage(run.id, key + '-msg', '{}');
  assert.equal(store.claimDispatch(run.id), true);
  store.inputEnqueued(run.id);
  store.inputEntered(run.id, key + '-msg', 12);
  return run;
}
function watch(store: Store, id: string) {
  return store.taskDetail(id).reviewWatch!;
}

test('v16 upgrade leaves ordinary Tasks usable; exact owner registration and claimed batches survive restart', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review-v16-')),
    file = join(dir, 'ledger.sqlite');
  let store = new Store(file);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const owner = bot(store, 'dev');
  const legacy = create(store, owner, 'legacy');
  store.close();
  const old = new DatabaseSync(file);
  old.exec('DROP TABLE review_watches; PRAGMA user_version=16');
  old.close();
  store = new Store(file);
  assert.equal(store.taskDetail(legacy).reviewWatch, null);
  assert.ok(store.reviewWatches.canStart(legacy));
  const other = bot(store, 'other');
  assert.throws(() => create(store, { ...owner, source: other.source }, 'foreign', mr), {
    code: 'review-scope',
  });
  assert.throws(
    () => create(store, { ...owner, source: { ...owner.source, text: mr + '7' } }, 'prefix', mr),
    { code: 'review-scope' },
  );
  const id = create(store, owner, 'watch', mr);
  assert.throws(() => create(store, other, 'duplicate', mr), { code: 'review-owner' });
  assert.throws(() => reserve(store, id, 'silent'), { code: 'review-idle' });
  observe(store, id, {});
  assert.equal(store.reviewWatches.canStart(id), false);
  const first = observe(store, id, { facts: { a: 'check line 3' } });
  const r1 = enter(store, id, 'r1', first);
  assert.equal(JSON.parse(store.reviewWatches.input(r1.id)!).ownerInstruction, owner.source.text);
  store.close();
  store = new Store(file);
  const second = observe(store, id, { facts: { a: 'edited line 4', b: '-1 no body' } });
  assert.deepEqual(JSON.parse(store.reviewWatches.input(r1.id)!).facts, first.facts);
  assert.throws(() => store.workerReport(r1.id, 'missing', stage), { code: 'review-disposition' });
  assert.throws(() => store.workerReport(r1.id, 'empty', { ...stage, reviewHandled: [] }), {
    code: 'review-disposition',
  });
  assert.throws(() => store.workerReport(r1.id, 'other', { ...stage, reviewHandled: ['b'] }), {
    code: 'review-disposition',
  });
  store.workerReport(r1.id, 'first', { ...stage, reviewHandled: ['a'] });
  assert.equal(watch(store, id).pendingCount, 2);
  store.settleRun(r1.id);
  assert.equal(watch(store, id).pendingCount, 2);
  assert.equal(store.getTask(id).status, 'unscheduled');
  const r2 = enter(store, id, 'r2', second);
  assert.equal(r2.sessionId, r1.sessionId);
  assert.deepEqual(JSON.parse(store.reviewWatches.input(r2.id)!).facts, second.facts);
  assert.throws(() => store.workerReport(r2.id, 'premature', ready), { code: 'review-terminal' });
  store.workerReport(r2.id, 'second', { ...stage, reviewHandled: ['a'] });
  store.settleRun(r2.id);
  store.settleRun(r2.id);
  observe(store, id, second);
  assert.equal(watch(store, id).pendingCount, 1);
  const rest = enter(store, id, 'r2-rest', second);
  assert.deepEqual(JSON.parse(store.reviewWatches.input(rest.id)!).facts, { b: '-1 no body' });
  store.workerReport(rest.id, 'rest', { ...stage, reviewHandled: ['b'] });
  store.settleRun(rest.id);
  assert.equal(store.reviewWatches.canStart(id), false);
  assert.equal(watch(store, id).pendingCount, 0);
  assert.equal(watch(store, id).lastDisposition, stage.summary);
  const third = observe(store, id, { facts: { ...second.facts, c: 'verify final nit' } });
  const r3 = enter(store, id, 'r3', third);
  assert.deepEqual(JSON.parse(store.reviewWatches.input(r3.id)!).facts, { c: 'verify final nit' });
  const merged = observe(store, id, { state: 'merged', head: head2, commit });
  store.workerReport(r3.id, 'third', { ...stage, reviewHandled: ['c'] });
  store.settleRun(r3.id);
  assert.equal(watch(store, id).pendingCount, 1);
  assert.deepEqual(store.reviewWatches.due(Number.MAX_SAFE_INTEGER), []);
  const r4 = enter(store, id, 'r4', merged);
  assert.throws(() => store.workerReport(r4.id, 'no-commit', { ...ready, checks: 'looked good' }), {
    code: 'review-terminal',
  });
  store.workerReport(r4.id, 'merged', ready);
  store.settleRun(r4.id);
  assert.equal(watch(store, id).pendingCount, 0);
  assert.equal(store.getTask(id).lifecycle, 'review');
});

test('stale observations, paused and closed work, bounded retry and unsent dispatch', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const id = create(store, bot(store, 'dev'), 'watch', cr);
  const original = observe(store, id, { facts: { vote: '-1' } });
  const due = store.reviewWatches.due(Number.MAX_SAFE_INTEGER)[0]!;
  const paused = store.controlTask('pause', id, store.getTask(id).rowVersion, 'paused');
  store.reviewWatches.observe(due, { ...original, state: 'merged', commit });
  assert.deepEqual(store.reviewWatches.due(Number.MAX_SAFE_INTEGER), []);
  store.controlTask('resume', id, paused.rowVersion, 'auto');
  store.reviewWatches.failure(due, 'old request denied');
  assert.equal(watch(store, id).error, null);
  assert.equal(store.reviewWatches.canStart(id), false);
  observe(store, id, original);
  const outdated = reserve(store, id, 'outdated');
  const newer = { ...original, head: head2, facts: { vote: '-2' } };
  assert.equal(store.reviewWatches.preflight(outdated.id, newer), false);
  assert.equal(store.getRun(outdated.id).state, 'cancelled');
  assert.equal(store.taskDetail(id).runHeld, false);
  const retry = reserve(store, id, 'retry');
  store.reviewWatches.preflightFailure(retry.id, 'forbidden');
  assert.equal(watch(store, id).pendingCount, 1);
  assert.equal(watch(store, id).error, 'forbidden');
  assert.equal(store.reviewWatches.canStart(id), false);
  observe(store, id, newer);
  assert.ok(store.reviewWatches.canStart(id));
  const run = enter(store, id, 'entered', newer);
  const ended = observe(store, id, { state: 'closed', head: head2 });
  store.workerReport(run.id, 'open', { ...stage, reviewHandled: ['vote'] });
  store.settleRun(run.id);
  const closed = enter(store, id, 'closed', ended);
  assert.throws(() => store.workerReport(closed.id, 'success', ready), { code: 'review-terminal' });
  assert.throws(() => store.workerReport(closed.id, 'repeat', stage), { code: 'review-terminal' });
  store.workerReport(closed.id, 'abandoned', {
    kind: 'blocked',
    summary: 'Change abandoned by owner',
  });
  store.settleRun(closed.id);
  assert.equal(watch(store, id).lastDisposition, 'Change abandoned by owner');
  assert.equal(watch(store, id).pendingCount, 0);
  assert.equal(watch(store, id).nextCheckAt, null);
  assert.equal(store.getTask(id).status, 'blocked');
});

test('waiting and failed keep feedback; answering continues the same Worker with the current terminal state', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const owner = bot(store, 'dev');
  const id = create(store, owner, 'watch', mr);
  const original = observe(store, id, { facts: { a: 'Which fix?' } });
  const run = enter(store, id, 'r1', original);
  store.workerReport(run.id, 'ask', { kind: 'waiting', summary: 'Which fix do you want?' });
  store.settleRun(run.id);
  assert.equal(store.getTask(id).status, 'needs-input');
  assert.equal(watch(store, id).pendingCount, 1);
  const merged = observe(store, id, { state: 'merged', commit });
  assert.equal(store.reviewWatches.canStart(id), false);
  store.respondAttention(
    'answer',
    'run:' + run.id,
    store.getTask(id).rowVersion,
    'Verify the merged version.',
    owner.source,
  );
  const next = enter(store, id, 'answer-run', merged);
  assert.equal(next.sessionId, run.sessionId);
  assert.equal(store.getRunInput(next.id).kind, 'answer');
  store.workerReport(next.id, 'failed', { kind: 'failed', summary: 'Could not verify commit' });
  store.settleRun(next.id);
  assert.equal(watch(store, id).pendingCount, 1);
  assert.equal(store.reviewWatches.canStart(id), false);
});

test('same-directory reviews, including across Bots and regular Tasks, serialize only their shared cwd', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const one = bot(store, 'one'),
    two = bot(store, 'two');
  const id = create(store, one, 'one-watch', mr),
    competing = create(store, two, 'two-watch', cr);
  const plain = create(store, one, 'ordinary');
  const elsewhere = create(store, two, 'elsewhere', undefined, '/tmp/independent');
  const snapshot = observe(store, id, { facts: { a: 'review' } });
  observe(store, competing, { facts: { b: 'review' } });
  const run = enter(store, id, 'occupy', snapshot);
  assert.equal(store.dispatchWait(competing)?.holderTaskId, id);
  assert.throws(() => reserve(store, competing, 'clash'), { code: 'capacity' });
  assert.throws(() => reserve(store, plain, 'clash-ordinary'), { code: 'capacity' });
  assert.equal(store.dispatchWait(elsewhere), null);
  store.workerReport(run.id, 'reported', { ...stage, reviewHandled: ['a'] });
  store.settleRun(run.id);
  const ordinary = reserve(store, plain, 'ordinary-held');
  assert.equal(store.dispatchWait(competing)?.holderTaskId, ordinary.taskId);
});

test('Gerrit merge proof names the submitted patchset; closure never implies a destination SHA', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const id = create(store, bot(store, 'developer'), 'change', cr);
  const merged = observe(store, id, { state: 'merged' });
  const run = enter(store, id, 'confirm', merged);
  for (const checks of [head, 'submittedRevision=' + head + '0', 'submittedRevision=' + head2])
    assert.throws(() => store.workerReport(run.id, 'reject:' + checks, { ...ready, checks }), {
      code: 'review-terminal',
    });
  store.workerReport(run.id, 'verify', {
    ...ready,
    checks: 'Gerrit returned submittedRevision=' + head,
  });
  store.settleRun(run.id);
  assert.equal(store.getTask(id).lifecycle, 'review');
  assert.equal(watch(store, id).pendingCount, 0);
});

test('paused Task and mandate release proven-unsent runs, ignore late reads and reacquire from fresh state', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const owner = bot(store, 'team');
  const task = create(store, owner, 'direct', cr);
  const first = observe(store, task, { facts: { a: '-1' } });
  const run = reserve(store, task, 'registered');
  const epoch = store.reviewWatches.preflightGeneration(run.id);
  store.controlTask('pause-task', task, store.getTask(task).rowVersion, 'paused');
  assert.equal(store.taskDetail(task).runHeld, false);
  store.reviewWatches.preflightFailure(run.id, 'old read error', epoch);
  store.controlTask('resume-task', task, store.getTask(task).rowVersion, 'auto');
  assert.equal(store.reviewWatches.preflight(run.id, first, epoch), false);
  assert.equal(store.reviewWatches.canStart(task), false);
  observe(store, task, first);
  assert.equal(store.reviewWatches.canStart(task), true);

  const charter = {
    goal: 'Follow submitted change',
    repositories: ['/tmp/review-fixture'],
    actions: ['read'],
    boundaries: 'read only',
    criteria: ['review'],
  };
  const mandate = store.mandates.create(owner.id, owner.source, charter);
  const detail = () => store.mandates.detail(owner.id, mandate.id);
  const fact = store.mandates.pending(owner.id)!;
  const child = store.mandates.decide(
    fact,
    detail().rowVersion,
    readDecision({
      action: 'create_task',
      goal: 'Verify release',
      criteria: charter.criteria,
      reason: 'track review',
      evidence: [],
      repositories: charter.repositories,
      actions: charter.actions,
      acceptance: 'merge verified',
      reviewUrl: mr,
    }),
  ).objectId!;
  const binding = store.beginBinding(
    'prepare child',
    child,
    store.getTask(child).rowVersion,
    charter.repositories[0],
  );
  store.claimBindingCreation(binding.id);
  store.confirmBinding(binding.id, binding.requestedSessionId);
  const merged = observe(store, child, { state: 'merged', commit });
  const terminal = reserve(store, child, 'terminal');
  assert.equal(watch(store, child).nextCheckAt, null);
  const control = (action: 'pause' | 'resume', seq: number) =>
    store.mandates.control(
      owner.id,
      mandate.id,
      detail().rowVersion,
      { ...owner.source, seq, messageId: action, text: action },
      { operation: action },
    );
  control('pause', 3);
  assert.equal(store.taskDetail(child).runHeld, false);
  store.reviewWatches.preflightFailure(terminal.id, 'must not be saved');
  assert.equal(watch(store, child).error, null);
  control('resume', 4);
  assert.equal(store.reviewWatches.canStart(child), false);
  assert.equal(store.reviewWatches.preflight(terminal.id, merged), false);
  observe(store, child, merged);
  const next = enter(store, child, 'fresh', merged);
  assert.equal(JSON.parse(store.reviewWatches.input(next.id)!).ownerInstruction, owner.source.text);
});

test('revised scope uses only the matching owner revision, and reopened identical feedback requires a new receipt', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const owner = bot(store, 'scope');
  const task = store.createTask(
    'create',
    { botId: owner.id, goal: 'follow up', scope: 'reply and push', acceptance: 'merge' },
    owner.source,
    undefined,
    undefined,
    mr,
  );
  const revised = store.reviseTask(
    'revise',
    task.id,
    task.rowVersion,
    { goal: task.goal, scope: 'read only', acceptance: task.acceptance },
    { ...owner.source, text: 'Please only read the latest review now', messageId: 'rev', seq: 3 },
  );
  const binding = store.beginBinding('prepare', task.id, revised.rowVersion, '/tmp/review-fixture');
  store.claimBindingCreation(binding.id);
  store.confirmBinding(binding.id, binding.requestedSessionId);
  const snapshot = observe(store, task.id, { facts: { a: 'Identical vote' } });
  const run = enter(store, task.id, 'vote', snapshot);
  assert.equal(
    JSON.parse(store.reviewWatches.input(run.id)!).ownerInstruction,
    'Please only read the latest review now',
  );
  observe(store, task.id, { facts: {} });
  observe(store, task.id, snapshot);
  store.workerReport(run.id, 'before-reopen', { ...stage, reviewHandled: ['a'] });
  store.settleRun(run.id);
  assert.equal(watch(store, task.id).pendingCount, 1);
});

test('Gerrit requirement order is immaterial; changed requirements refresh an unsent batch without creating standalone work', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const id = create(store, bot(store, 'requirements'), 'watch', cr);
  const rules = { Approved: 'UNSATISFIED', Verified: 'SATISFIED' };
  const initial = observe(store, id, { submitRequirements: rules });
  observe(store, id, { ...initial, submitRequirements: { Approved: 'SATISFIED' } });
  assert.equal(store.reviewWatches.canStart(id), false);
  const snapshot = observe(store, id, { ...initial, facts: { vote: '-1' } });
  const run = reserve(store, id, 'first');
  assert.equal(
    store.reviewWatches.preflight(run.id, {
      ...snapshot,
      submitRequirements: { Verified: 'SATISFIED', Approved: 'UNSATISFIED' },
    }),
    true,
  );
  assert.equal(
    store.reviewWatches.preflight(run.id, {
      ...snapshot,
      submitRequirements: { Approved: 'SATISFIED' },
    }),
    false,
  );
  assert.equal(store.getRun(run.id).state, 'cancelled');
  const fresh = reserve(store, id, 'next');
  assert.deepEqual(JSON.parse(store.reviewWatches.input(fresh.id)!).submitRequirements, {
    Approved: 'SATISFIED',
  });
});

test('an owner reply may conclude withdrawn feedback; explicit cancellation retires old observations and releases the URL', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const owner = bot(store, 'old'),
    id = create(store, owner, 'watch', mr);
  const original = observe(store, id, { facts: { thread: 'Decision needed' } });
  const run = enter(store, id, 'question', original);
  store.workerReport(run.id, 'ask', { kind: 'waiting', summary: 'Which option do you prefer?' });
  store.settleRun(run.id);
  const empty = observe(store, id, {});
  store.respondAttention(
    'answer',
    'run:' + run.id,
    store.getTask(id).rowVersion,
    'The reviewer withdrew the request.',
    owner.source,
  );
  const answer = enter(store, id, 'answer-run', empty);
  assert.deepEqual(JSON.parse(store.reviewWatches.input(answer.id)!).facts, {});
  store.workerReport(answer.id, 'no-action', { ...stage, reviewHandled: [] });
  store.settleRun(answer.id);
  const due = store.reviewWatches.due(Number.MAX_SAFE_INTEGER)[0]!;
  store.cancelTask('owner-close', id, store.getTask(id).rowVersion);
  store.reviewWatches.observe(due, { ...empty, state: 'merged', commit });
  assert.deepEqual(store.reviewWatches.due(Number.MAX_SAFE_INTEGER), []);
  assert.equal(watch(store, id).state, 'open');
  assert.equal(watch(store, id).nextCheckAt, null);
  const next = create(store, bot(store, 'new'), 'new-watch', mr);
  assert.deepEqual(
    store.reviewWatches.due(Number.MAX_SAFE_INTEGER).map((row) => row.taskId),
    [next],
  );
});

test('global review cadence and idle expiry survive restart, preserve pending feedback and resume in place', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review-expiry-')),
    file = join(dir, 'db');
  let store = new Store(file, undefined, { reviewPollSeconds: 300, reviewStaleDays: 2 });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const owner = bot(store, 'stale'),
    id = create(store, owner, 'tracked', mr),
    day = 86400_000,
    start = Date.now();
  const empty: ReviewSnapshot = { head, state: 'open', facts: {}, activityStamp: 'initial' };
  const due = () => store.reviewWatches.due(Number.MAX_SAFE_INTEGER).find((d) => d.taskId === id)!;
  const observeAt = (now: number, s: ReviewSnapshot) => store.reviewWatches.observe(due(), s, now);
  observeAt(start, empty);
  assert.equal(watch(store, id).nextCheckAt, start + 300000);
  store.close();
  store = new Store(file, undefined, { reviewPollSeconds: 30, reviewStaleDays: 2 });
  assert.equal(watch(store, id).nextCheckAt, start + 30000);
  observeAt(start + day, { ...empty, activityStamp: 'updated' });
  observeAt(start + 2 * day, { ...empty, activityStamp: 'updated' });
  assert.equal(watch(store, id).lastActivityAt, start + day);
  store.reviewWatches.failure(due(), 'offline', start + 3 * day);
  assert.equal(watch(store, id).staleAt, null);
  const feedback = { ...empty, facts: { a: 'new note' } };
  observeAt(start + 3 * day, feedback);
  observeAt(start + 6 * day, feedback);
  assert.equal(watch(store, id).pendingCount, 1);
  assert.equal(watch(store, id).staleAt, null);
  observeAt(start + 7 * day, empty);
  const old = due();
  observeAt(start + 9 * day, empty);
  assert.equal(watch(store, id).staleAt, start + 9 * day);
  assert.equal(watch(store, id).lastActivityAt, start + 7 * day);
  assert.equal(watch(store, id).nextCheckAt, null);
  assert.equal(store.getTask(id).controlMode, 'paused');
  assert.equal(store.getTask(id).reviewFollowUp, 'stale');
  assert.equal(due(), undefined);
  store.reviewWatches.observe(old, feedback, start + 10 * day);
  assert.equal(watch(store, id).pendingCount, 0);
  store.close();
  store = new Store(file, undefined, { reviewPollSeconds: 30, reviewStaleDays: 0 });
  assert.equal(due(), undefined);
  store.controlTask('reactivate', id, store.getTask(id).rowVersion, 'auto');
  observeAt(start + 11 * day, empty);
  observeAt(start + 50 * day, empty);
  assert.equal(watch(store, id).lastActivityAt, start + 11 * day);
  assert.equal(watch(store, id).staleAt, null);
  assert.equal(store.getTask(id).controlMode, 'auto');
});

test('v17 Gerrit feedback keeps its reader and pending identities after migration; new SSH watches stay on SSH', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review-v17-')),
    file = join(dir, 'db');
  let store = new Store(file);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const owner = bot(store, 'legacy-cr'),
    id = create(store, owner, 'watch-rest', cr);
  observe(store, id, { facts: { 'comment:old-id': 'existing REST feedback' } });
  store.close();
  const legacy = new DatabaseSync(file);
  legacy.exec(
    'ALTER TABLE review_watches DROP COLUMN lastActivityAt; ALTER TABLE review_watches DROP COLUMN staleAt; PRAGMA user_version=17',
  );
  legacy.close();
  store = new Store(file);
  const due = store.reviewWatches.due(Number.MAX_SAFE_INTEGER).find((d) => d.taskId === id)!;
  assert.equal(due.target.gerritTransport, 'rest');
  assert.equal(watch(store, id).pendingCount, 1);
  const run = reserve(store, id, 'existing-work');
  assert.equal(store.reviewWatches.targetForRun(run.id)?.gerritTransport, 'rest');
  assert.match(store.reviewWatches.input(run.id)!, /old-id/);
  const url = cr + '7';
  const fresh = create(
    store,
    { ...owner, source: { ...owner.source, text: 'Track ' + url } },
    'watch-ssh',
    url,
  );
  const first = store.reviewWatches.due(Number.MAX_SAFE_INTEGER).find((d) => d.taskId === fresh)!;
  assert.equal(first.target.gerritTransport, undefined);
  store.reviewWatches.observe(first, {
    state: 'open',
    head,
    gerritTransport: 'ssh',
    facts: { a: 'new SSH feedback' },
  });
  assert.equal(
    store.reviewWatches.due(Number.MAX_SAFE_INTEGER).find((d) => d.taskId === fresh)?.target
      .gerritTransport,
    'ssh',
  );
});

test('a one-minute legacy ledger adopts the five-minute default while an explicit minute survives restart', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review-default-'));
  const file = join(dir, 'ledger');
  let store = new Store(file, undefined, { reviewPollSeconds: 60 });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const owner = bot(store, 'legacy-default');
  const id = create(store, owner, 'watch', mr);
  const start = Date.now();
  const empty = { state: 'open' as const, head, facts: {} };
  const due = () => store.reviewWatches.due(Number.MAX_SAFE_INTEGER).find((d) => d.taskId === id)!;
  store.reviewWatches.observe(due(), empty, start);
  assert.equal(store.get('review-poll-seconds'), null);
  store.close();
  store = new Store(file, undefined, { reviewPollSeconds: 60 });
  assert.equal(watch(store, id).nextCheckAt, start + 60_000);
  store.close();
  store = new Store(file);
  assert.equal(watch(store, id).nextCheckAt, start + 300_000);
  store.reviewWatches.observe(due(), empty, start + 300_000);
  assert.equal(watch(store, id).nextCheckAt, start + 600_000);
});
