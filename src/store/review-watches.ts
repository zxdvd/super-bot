import { isDeepStrictEqual } from 'node:util';
import { AppError, type Run, type WorkReport } from '../model.ts';
import { parseReviewUrl, type ReviewSnapshot, type ReviewTarget } from '../review-source.ts';
import type { Store } from '../store.ts';
import { writeTransaction } from './transactions.ts';

export const DEFAULT_REVIEW_POLL_SECONDS = 300;
export type ReviewPollingPolicy = { reviewPollSeconds?: number; reviewStaleDays?: number };
const DAY_MS = 86_400_000;
const TERMINAL = '@terminal';

type Row = {
  taskId: string;
  url: string;
  snapshot: string | null;
  pending: string;
  claimed: string | null;
  runId: string | null;
  version: number;
  generation: number;
  observedAt: number | null;
  nextCheckAt: number | null;
  failures: number;
  lastActivityAt: number | null;
  staleAt: number | null;
  needsRead: number;
  error: string | null;
  lastDisposition: string | null;
};
type Batch = ReviewSnapshot & {
  url: string;
  version: number;
  ownerInstruction: string;
  observedGeneration: number;
};
export type DueReview = {
  taskId: string;
  target: ReviewTarget;
  generation: number;
  taskRevision: number;
  mandateRevision: number;
  nextCheckAt: number;
};
// Feedback identities differ between SSH and REST. Keep the reader that produced the first complete snapshot.
function watchTarget(url: string, transport: unknown): ReviewTarget {
  const target = parseReviewUrl(url);
  if (target.provider === 'gerrit' && (transport === 'ssh' || transport === 'rest'))
    target.gerritTransport = transport;
  return target;
}
function unpack(row: Row): ReviewSnapshot | null {
  return row.snapshot && JSON.parse(row.snapshot);
}
function pendingVersions(row: Row): Record<string, number> {
  return JSON.parse(row.pending);
}
function matches(batch: Batch, snapshot: ReviewSnapshot) {
  const requirements = Object.entries(batch.submitRequirements ?? {});
  return (
    Object.keys(snapshot.submitRequirements ?? {}).length === requirements.length &&
    requirements.every(([name, state]) => snapshot.submitRequirements?.[name] === state) &&
    batch.head === snapshot.head &&
    batch.state === snapshot.state &&
    batch.commit === snapshot.commit &&
    Object.entries(batch.facts).every(([key, value]) => snapshot.facts[key] === value)
  );
}

export class ReviewWatches {
  private readonly interval: number;
  private readonly staleAfter: number;
  constructor(
    private store: Store,
    {
      reviewPollSeconds = DEFAULT_REVIEW_POLL_SECONDS,
      reviewStaleDays = 14,
    }: ReviewPollingPolicy = {},
  ) {
    if (
      !Number.isInteger(reviewPollSeconds) ||
      reviewPollSeconds < 5 ||
      reviewPollSeconds > 86400 ||
      !Number.isInteger(reviewStaleDays) ||
      reviewStaleDays < 0 ||
      reviewStaleDays > 3650
    )
      throw new AppError('review-config', '请核对评审轮询秒数和闲置天数。');
    this.interval = reviewPollSeconds * 1000;
    this.staleAfter = reviewStaleDays * DAY_MS;
    // Ledgers predating this setting used a fixed one-minute interval.
    const previous = Number(this.store.get('review-poll-seconds') ?? 60);
    if (previous !== reviewPollSeconds)
      writeTransaction(this.db, () => {
        this.db
          .prepare(`UPDATE review_watches SET nextCheckAt=observedAt+?,generation=generation+1
        WHERE observedAt IS NOT NULL AND nextCheckAt>? AND needsRead=0 AND error IS NULL`)
          .run(this.interval, Date.now());
        this.store.set('review-poll-seconds', String(reviewPollSeconds));
      });
  }
  private get db() {
    return this.store.db;
  }
  private row(taskId: string) {
    return this.db.prepare('SELECT * FROM review_watches WHERE taskId=?').get(taskId) as unknown as
      | Row
      | undefined;
  }
  attach(taskId: string, url: string): void {
    const target = parseReviewUrl(url);
    writeTransaction(this.db, () => {
      const existing = this.row(taskId);
      if (existing?.url === target.url) return;
      if (
        existing ||
        this.db
          .prepare(`SELECT 1 FROM review_watches w JOIN tasks t ON t.id=w.taskId
        JOIN bots b ON b.id=t.botId WHERE w.url=? AND t.lifecycle IN ('open','review') AND b.deletedAt IS NULL`)
          .get(target.url)
      )
        throw new AppError('review-owner', '该评审已有持续跟进任务，或本任务已绑定其他评审。');
      this.db
        .prepare('INSERT INTO review_watches(taskId,url,nextCheckAt) VALUES (?,?,?)')
        .run(taskId, target.url, Date.now());
      this.store.settleManagerEvent('manager-event:created:' + taskId);
      this.store.note('review.attached', taskId, { url: target.url });
    });
  }
  detail(taskId: string) {
    const row = this.row(taskId);
    if (!row) return null;
    const snapshot = unpack(row);
    return {
      url: row.url,
      head: snapshot?.head ?? null,
      state: snapshot?.state ?? ('unread' as const),
      pendingCount: Object.keys(pendingVersions(row)).length,
      version: row.version,
      observedAt: row.observedAt,
      lastActivityAt: row.lastActivityAt,
      staleAt: row.staleAt,
      nextCheckAt: row.nextCheckAt !== null && this.allowed(taskId) ? row.nextCheckAt : null,
      error: row.error,
      lastDisposition: row.lastDisposition,
    };
  }
  followUp(
    taskId: string,
  ): 'reading' | 'waiting' | 'pending' | 'unavailable' | 'stale' | undefined {
    const state = this.db
      .prepare(`SELECT CASE WHEN staleAt IS NOT NULL THEN 'stale' WHEN error IS NOT NULL THEN 'unavailable' WHEN observedAt IS NULL OR needsRead=1 THEN 'reading'
      WHEN pending!='{}' THEN 'pending' ELSE 'waiting' END AS state FROM review_watches WHERE taskId=?`)
      .get(taskId);
    return state?.state as 'reading' | 'waiting' | 'pending' | 'unavailable' | 'stale' | undefined;
  }
  private allowed(taskId: string) {
    const task = this.store.getTask(taskId);
    return (
      task.controlMode === 'auto' &&
      task.lifecycle === 'open' &&
      !this.store.isBotDeleted(task.botId) &&
      !this.store.taskClose(taskId) &&
      this.store.mandates.dispatchable(task)
    );
  }
  private mandateRevision(taskId: string) {
    return Number(
      this.db
        .prepare('SELECT m.revision FROM mandates m JOIN tasks t ON t.mandateId=m.id WHERE t.id=?')
        .get(taskId)?.revision ?? 0,
    );
  }
  due(now = Date.now()): DueReview[] {
    return this.db
      .prepare(`SELECT w.taskId,w.url,w.generation,w.nextCheckAt,CASE WHEN w.snapshot IS NOT NULL THEN coalesce(json_extract(w.snapshot,'$.gerritTransport'),'rest') END AS transport,t.taskRevision,coalesce(m.revision,0) AS mandateRevision
      FROM review_watches w JOIN tasks t ON t.id=w.taskId JOIN bots b ON b.id=t.botId
      LEFT JOIN mandates m ON m.id=t.mandateId WHERE w.nextCheckAt<=? AND t.lifecycle='open' AND t.controlMode='auto'
      AND b.deletedAt IS NULL AND (m.state IS NULL OR m.state='active') ORDER BY w.nextCheckAt,w.taskId`)
      .all(now)
      .filter((r) => this.allowed(String(r.taskId)))
      .map((r) => ({
        taskId: String(r.taskId),
        target: watchTarget(String(r.url), r.transport),
        generation: Number(r.generation),
        nextCheckAt: Number(r.nextCheckAt),
        taskRevision: Number(r.taskRevision),
        mandateRevision: Number(r.mandateRevision),
      }));
  }
  private owned(due: DueReview) {
    const row = this.row(due.taskId);
    return row &&
      row.generation === due.generation &&
      this.allowed(row.taskId) &&
      this.store.getTask(row.taskId).taskRevision === due.taskRevision &&
      this.mandateRevision(row.taskId) === due.mandateRevision
      ? row
      : undefined;
  }
  observe(due: DueReview, snapshot: ReviewSnapshot, now = Date.now()): void {
    writeTransaction(this.db, () => {
      const row = this.owned(due);
      if (row) this.save(row, snapshot, now);
    });
  }
  failure(due: DueReview, reason: string, now = Date.now()): void {
    writeTransaction(this.db, () => {
      const row = this.owned(due);
      if (row) this.backoff(row, reason, now);
    });
  }
  private backoff(row: Row, reason: string, now: number) {
    this.db
      .prepare(
        'UPDATE review_watches SET failures=failures+1,error=?,generation=generation+1,nextCheckAt=? WHERE taskId=?',
      )
      .run(
        reason.slice(0, 500),
        now +
          Math.min(
            Math.max(this.interval, 30 * 60_000),
            this.interval * 2 ** Math.min(row.failures, 12),
          ),
        row.taskId,
      );
  }
  private save(row: Row, snapshot: ReviewSnapshot, now: number) {
    const prior = unpack(row);
    const pending = pendingVersions(row);
    if (snapshot.state === 'open') {
      for (const key of Object.keys(pending))
        if (!Object.hasOwn(snapshot.facts, key)) delete pending[key];
      for (const [key, value] of Object.entries(snapshot.facts))
        if (prior?.state !== snapshot.state || prior.facts[key] !== value)
          pending[key] = row.generation + 1;
    } else {
      // After closure only the terminal outcome is actionable.
      for (const key of Object.keys(pending)) if (key !== TERMINAL) delete pending[key];
      if (
        prior?.state !== snapshot.state ||
        prior.head !== snapshot.head ||
        prior.commit !== snapshot.commit
      )
        pending[TERMINAL] = row.generation + 1;
    }
    const activityAt =
      row.lastActivityAt === null || !isDeepStrictEqual(prior, snapshot) ? now : row.lastActivityAt;
    const encoded = JSON.stringify(pending);
    const changed =
      prior?.head !== snapshot.head ||
      prior?.state !== snapshot.state ||
      prior?.commit !== snapshot.commit ||
      encoded !== row.pending ||
      row.error !== null ||
      row.needsRead === 1;
    this.db
      .prepare(`UPDATE review_watches SET snapshot=?,pending=?,observedAt=?,lastActivityAt=?,nextCheckAt=?,error=NULL,failures=0,needsRead=0,
      version=version+?,generation=generation+1 WHERE taskId=?`)
      .run(
        JSON.stringify(snapshot),
        encoded,
        now,
        activityAt,
        snapshot.state === 'open' ? now + this.interval : null,
        Number(changed),
        row.taskId,
      );
    if (
      this.staleAfter &&
      now - activityAt >= this.staleAfter &&
      snapshot.state === 'open' &&
      encoded === '{}'
    ) {
      const task = this.store.getTask(row.taskId);
      if (
        task.status === 'unscheduled' &&
        !this.store.pendingInput(task.id) &&
        !this.deferredOwnerWork(task.id) &&
        !this.db.prepare("SELECT 1 FROM attentions WHERE taskId=? AND state='open'").get(task.id) &&
        !this.db
          .prepare('SELECT 1 FROM resources h JOIN runs r ON r.id=h.runId WHERE r.taskId=?')
          .get(task.id)
      ) {
        this.store.controlTask(
          'review-stale:' + task.id + ':' + task.rowVersion,
          task.id,
          task.rowVersion,
          'paused',
        );
        this.db
          .prepare(
            'UPDATE review_watches SET staleAt=?,lastActivityAt=?,nextCheckAt=NULL WHERE taskId=?',
          )
          .run(now, activityAt, task.id);
        this.store.note('review.stale', task.id, { lastActivityAt: activityAt });
        return;
      }
    }
    this.wake(row.taskId);
  }
  controlChanged(taskId: string) {
    const row = this.row(taskId);
    if (!row || (row.staleAt !== null && !this.allowed(taskId))) return;
    if (row.runId) {
      const run = this.store.getRun(row.runId);
      if (this.store.isUnsentDispatch(run)) this.retireUnsent(run);
    }
    this.db
      .prepare(`UPDATE review_watches SET generation=generation+1,version=version+1,needsRead=1,nextCheckAt=?,lastActivityAt=NULL,staleAt=NULL
      WHERE taskId=? AND (staleAt IS NOT NULL OR nextCheckAt IS NOT NULL OR pending!='{}')`)
      .run(Date.now(), taskId);
  }
  mandateChanged(id: string) {
    for (const row of this.db
      .prepare(
        'SELECT w.taskId FROM review_watches w JOIN tasks t ON w.taskId=t.id WHERE t.mandateId=?',
      )
      .all(id))
      this.controlChanged(String(row.taskId));
  }
  canStart(taskId: string): boolean {
    const row = this.row(taskId);
    if (!row) return true;
    if (!row.snapshot || row.error || row.needsRead || !this.allowed(taskId)) return false;
    if (
      this.db
        .prepare('SELECT 1 FROM runs r JOIN resources h ON h.runId=r.id WHERE r.taskId=?')
        .get(taskId)
    )
      return false;
    if (this.store.pendingInput(taskId)) return true;
    const task = this.store.getTask(taskId);
    return (
      (Object.keys(pendingVersions(row)).length > 0 || !!this.deferredOwnerWork(taskId)) &&
      task.status === 'unscheduled' &&
      !this.db.prepare("SELECT 1 FROM attentions WHERE taskId=? AND state='open'").get(taskId)
    );
  }
  /** Only an unsent, superseded attempt can carry its scoped recovery authority to a replacement. */
  deferredOwnerWork(taskId: string) {
    const previous = this.store.latestRun(taskId);
    if (previous?.state !== 'cancelled' || !this.store.get('review-unsent:' + previous.id))
      return undefined;
    const task = this.store.getTask(taskId);
    if (
      task.taskRevision !== previous.taskRevision ||
      this.store.activeBinding(taskId)?.id !== previous.bindingId
    )
      return undefined;
    const direction = this.store.recoveryInstruction(taskId);
    const instruction = direction?.runId === previous.id ? direction : undefined;
    const owner = this.store.ownerRecoveryForRun(previous.id);
    if (!instruction && !owner && !this.store.recoveryWorkPlan(previous.id)) return undefined;
    return { instruction, owner };
  }
  private wake(taskId: string) {
    const row = this.row(taskId);
    if (!row || !this.canStart(taskId)) return;
    const key = 'review-ready:' + taskId + ':';
    if (this.store.managerEvent('manager-event:' + key + row.version)?.state === 'done') {
      this.db.prepare('UPDATE review_watches SET version=version+1 WHERE taskId=?').run(taskId);
      row.version++;
    }
    this.store.enqueueManager(
      this.store.getTask(taskId).botId,
      key + row.version,
      '评审有待处理变化，请接续原任务。',
      taskId,
      5,
    );
  }
  workdirHolder(taskId: string) {
    const row = this.db
      .prepare(`SELECT t.id,t.goal FROM bindings own JOIN bindings b ON b.cwd=own.cwd
      JOIN runs r ON r.bindingId=b.id JOIN resources h ON h.runId=r.id JOIN tasks t ON t.id=r.taskId
      WHERE own.taskId=? AND own.state!='released' AND t.id!=own.taskId AND
      EXISTS (SELECT 1 FROM review_watches w WHERE w.taskId IN (own.taskId,t.id)) LIMIT 1`)
      .get(taskId);
    return row ? { holderTaskId: String(row.id), holderGoal: String(row.goal) } : null;
  }
  claim(taskId: string, runId: string, responding: boolean) {
    const row = this.row(taskId);
    if (!row) return;
    const snapshot = unpack(row);
    const pending = pendingVersions(row);
    if (!snapshot || row.error || row.needsRead || (!responding && !Object.keys(pending).length))
      throw new AppError('review-idle', '正在等待完整的评审反馈。');
    delete pending[TERMINAL];
    const task = this.store.getTask(taskId);
    const event = this.db
      .prepare(`SELECT json_extract(data,'$.source.text') AS text, json_extract(data,'$.source.sessionId') AS sessionId
      FROM events WHERE taskId=? AND kind=? AND json_extract(data,'$.taskRevision')=? ORDER BY id DESC LIMIT 1`)
      .get(task.id, task.taskRevision === 1 ? 'task.created' : 'task.revised', task.taskRevision);
    const source = task.mandateId
      ? this.store.mandates.sources(task.botId, task.mandateId)[0]?.text
      : event?.sessionId && this.store.botForSession(String(event.sessionId))?.id === task.botId
        ? String(event.text)
        : '';
    const batch: Batch = {
      ...snapshot,
      facts: Object.fromEntries(Object.keys(pending).map((key) => [key, snapshot.facts[key]])),
      observedGeneration: row.generation,
      url: row.url,
      version: row.version,
      ownerInstruction: String(source ?? ''),
    };
    this.db
      .prepare('UPDATE review_watches SET runId=?,claimed=? WHERE taskId=?')
      .run(runId, JSON.stringify(batch), taskId);
    this.store.note('review.claimed', taskId, { runId, batch });
    this.store.settleManagerEvent('manager-event:review-ready:' + taskId + ':' + row.version);
  }
  private forRun(runId: string) {
    return this.db.prepare('SELECT * FROM review_watches WHERE runId=?').get(runId) as unknown as
      | Row
      | undefined;
  }
  input(runId: string): string | undefined {
    const row = this.forRun(runId);
    if (!row?.claimed) return undefined;
    return row.claimed;
  }
  targetForRun(runId: string): ReviewTarget | undefined {
    const row = this.forRun(runId);
    return row && watchTarget(row.url, unpack(row)?.gerritTransport ?? 'rest');
  }
  currentBatch(runId: string) {
    const row = this.forRun(runId);
    if (!row) return true;
    const snapshot = unpack(row);
    if (!snapshot || row.error || row.needsRead || !row.claimed) return false;
    const batch: Batch = JSON.parse(row.claimed),
      pending = pendingVersions(row);
    return (
      matches(batch, snapshot) &&
      (batch.state === 'open' ||
        !(TERMINAL in pending) ||
        pending[TERMINAL] <= batch.observedGeneration) &&
      Object.keys(batch.facts).every((key) => pending[key] <= batch.observedGeneration)
    );
  }
  verifyBeforeSending(run: Run): void {
    if (this.currentBatch(run.id)) return;
    writeTransaction(this.db, () => {
      if (this.store.isUnsentDispatch(run)) {
        this.retireUnsent(run);
        this.wake(run.taskId);
      }
    });
    throw new AppError('review-stale', '评审批次已更新，请重新核对。');
  }
  preflightGeneration(runId: string) {
    return this.forRun(runId)?.generation;
  }
  preflight(runId: string, snapshot: ReviewSnapshot, generation?: number): boolean {
    return writeTransaction(this.db, () => {
      const row = this.forRun(runId);
      if (!row?.claimed) return false;
      const run = this.store.getRun(runId);
      if (!this.store.isUnsentDispatch(run)) return false;
      if (!this.allowed(run.taskId)) {
        this.retireUnsent(run);
        return false;
      }
      const batch: Batch = JSON.parse(row.claimed);
      // A concurrent poll or change of authority invalidates this read.
      const fresh =
        generation === undefined ? row.version === batch.version : row.generation === generation;
      if (fresh) {
        this.save(row, snapshot, Date.now());
        if (this.currentBatch(runId)) return true;
      }
      this.retireUnsent(run);
      this.wake(run.taskId);
      return false;
    });
  }
  preflightFailure(runId: string, reason: string, generation?: number): void {
    writeTransaction(this.db, () => {
      const row = this.forRun(runId);
      if (!row) return;
      const run = this.store.getRun(runId);
      if (!this.store.isUnsentDispatch(run)) return;
      if (!this.allowed(run.taskId)) {
        this.retireUnsent(run);
        return;
      }
      if (generation === undefined || row.generation === generation)
        this.backoff(row, reason, Date.now());
      this.retireUnsent(run);
      this.wake(run.taskId);
    });
  }
  private retireUnsent(run: Run) {
    const now = Date.now();
    this.db
      .prepare(
        "UPDATE runs SET state='cancelled',finishedAt=?,note='评审派发前需重新核对' WHERE id=?",
      )
      .run(now, run.id);
    this.db.prepare('DELETE FROM resources WHERE runId=?').run(run.id);
    const input = this.store.getRunInput(run.id);
    this.db
      .prepare("DELETE FROM outbox WHERE id=? AND state='pending' AND attempts=0")
      .run('input:' + run.inputId);
    // Owner answers/rework stay queued for the fresh batch; the adapter regenerates their envelope.
    this.db
      .prepare(`UPDATE inputs SET state=CASE WHEN kind IN ('answer','rework') THEN 'accepted' ELSE 'discarded' END,
        messageId=NULL,messageJson=NULL WHERE id=?`)
      .run(input.id);
    this.db
      .prepare('UPDATE review_watches SET runId=NULL,claimed=NULL,version=version+1 WHERE taskId=?')
      .run(run.taskId);
    this.db
      .prepare('UPDATE tasks SET rowVersion=rowVersion+1,updatedAt=? WHERE id=?')
      .run(now, run.taskId);
    this.store.set('review-unsent:' + run.id, '1');
    this.store.note('run.cancelled', run.taskId, { runId: run.id, unsent: true });
  }
  validateReport(run: Run, report: WorkReport) {
    const row = this.forRun(run.id);
    if (!row?.claimed) {
      if (report.reviewHandled !== undefined)
        throw new AppError(
          'review-disposition',
          '只有持续跟进评审的本轮阶段报告可以登记反馈处置。',
        );
      return;
    }
    const batch: Batch = JSON.parse(row.claimed);
    if (report.kind === 'ready') {
      const checks = report.checks ?? '';
      const verified =
        parseReviewUrl(row.url).provider === 'gerrit'
          ? checks.split(/[^\w=]+/u).includes('submittedRevision=' + batch.head)
          : batch.commit && checks.split(/[^0-9a-f]+/iu).includes(batch.commit);
      if (batch.state !== 'merged' || !verified || !this.currentBatch(run.id))
        throw new AppError(
          'review-terminal',
          '提交最终成果需要已合并状态；GitLab 验证合并提交，Gerrit 验证 submittedRevision 对应已提交的补丁版本。',
        );
    }
    if (report.kind === 'stage' && batch.state !== 'open')
      throw new AppError('review-terminal', '请按评审终态报告确切结果。');
    if (
      report.kind === 'stage' &&
      (!report.reviewHandled ||
        (!report.reviewHandled.length && Object.keys(batch.facts).length > 0) ||
        report.reviewHandled.some((key) => !Object.hasOwn(batch.facts, key)))
    )
      throw new AppError('review-disposition', '请列出本轮实际处置且属于本批次的反馈标识。');
  }
  settle(run: Run, report: WorkReport) {
    const row = this.forRun(run.id);
    if (!row?.claimed) return false;
    const batch: Batch = JSON.parse(row.claimed);
    const closed =
      report.kind === 'blocked' && batch.state === 'closed' && this.currentBatch(run.id);
    if (report.kind !== 'stage' && report.kind !== 'ready' && !closed) return true;
    this.validateReport(run, report);
    const pending = pendingVersions(row);
    const current = unpack(row)!;
    // A stale head cannot acknowledge comments still actionable on the newer revision.
    if (batch.head === current.head && batch.state === current.state) {
      for (const key of report.reviewHandled ?? [])
        if (pending[key] <= batch.observedGeneration) delete pending[key];
      if (report.kind === 'ready' || closed) delete pending[TERMINAL];
    }
    this.db
      .prepare(
        'UPDATE review_watches SET pending=?,lastDisposition=?,version=version+1 WHERE taskId=?',
      )
      .run(JSON.stringify(pending), report.summary, run.taskId);
    this.store.note('review.disposed', run.taskId, {
      runId: run.id,
      version: batch.version,
      kind: report.kind,
      summary: report.summary,
      checks: report.checks,
      evidenceRef: report.evidenceRef,
      reviewHandled: report.reviewHandled,
    });
    if (report.kind === 'stage') {
      this.db
        .prepare('UPDATE tasks SET rowVersion=rowVersion+1,updatedAt=? WHERE id=?')
        .run(Date.now(), run.taskId);
      this.wake(run.taskId);
    }
    return true;
  }
}
