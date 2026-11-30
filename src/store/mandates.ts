import { parseReviewUrl, reviewUrlInText } from '../review-source.ts';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { Store } from '../store.ts';
import { AppError, requiredText, type ChatSource, type Task } from '../model.ts';
import {
  invalidMandate,
  objectValue,
  readCharter,
  type Decision,
  type MandateListItem,
  type MandateState,
  type MandateWait,
  type MandateObservation,
} from '../mandate.ts';
import type { StageCondition } from '../work-stage.ts';
import { runCommand, writeTransaction } from './transactions.ts';
import { workUrl } from '../work-links.ts';

type Row = {
  id: string;
  botId: string;
  charter: string;
  source: string;
  revision: number;
  rowVersion: number;
  state: MandateState;
  conclusion: string | null;
};
type Item = {
  id: string;
  kind: string;
  state: string;
  data: string;
  observation: string | null;
  nextCheckAt: number | null;
  planVersion: number;
};
type Child = {
  task: Task;
  criteria: string[];
  decision: Decision;
  result: ReturnType<Store['resultById']>;
  links: Record<string, string>;
};
export type MandateFact = {
  id: string;
  mandateId: string;
  botId: string;
  cause: string;
  attempts: number;
};
const key = (value: string) => createHash('sha256').update(value).digest('hex');
const stale = () => new AppError('mandate-stale', '委托或其依据已改变，请重新查看。');

export class Mandates {
  constructor(private readonly store: Store) {}
  private get db() {
    return this.store.db;
  }
  private row(botId: string, id: string): Row {
    this.store.getBot(botId);
    const row = this.db
      .prepare('SELECT * FROM mandates WHERE botId=? AND id=?')
      .get(botId, id) as unknown as Row;
    if (!row) throw new AppError('not-found', '当前 Bot 没有这项委托。');
    return row;
  }
  closingChildren(botId: string) {
    return this.db
      .prepare(
        "SELECT t.id FROM tasks t JOIN mandate_items i ON i.id=t.id AND i.kind='retired-task' WHERE t.botId=? AND t.lifecycle IN ('open','review') AND t.controlMode!='manual'",
      )
      .all(botId)
      .map((r) => String(r.id));
  }
  sources(botId: string, id: string): ChatSource[] {
    const original = JSON.parse(this.row(botId, id).source) as ChatSource;
    return [
      original,
      ...this.db
        .prepare(
          "SELECT json_extract(data,'$.source') AS source FROM events WHERE kind='mandate.owner' AND json_extract(data,'$.id')=? ORDER BY events.id",
        )
        .all(id)
        .map((r) => JSON.parse(String(r.source)) as ChatSource),
    ];
  }
  private displayedBefore(notice: string, source: ChatSource) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM outbox WHERE id=? AND state='done' AND json_extract(payload,'$.chatDelivery.sessionId')=? AND json_extract(payload,'$.chatDelivery.seq')<?",
      )
      .get(notice, source.sessionId, source.seq);
  }
  list(botId: string) {
    return this.db
      .prepare(
        "SELECT id,state,revision,rowVersion,json_extract(charter,'$.goal') AS goal FROM mandates WHERE botId=? ORDER BY rowid DESC",
      )
      .all(botId);
  }
  overview(botId: string, onlyActive: boolean): MandateListItem[] {
    return this.db
      .prepare(
        `WITH owned AS (
          SELECT rowid AS position,id,state,revision,rowVersion,charter,conclusion
          FROM mandates WHERE botId=? AND (?=0 OR state='active')
        ),
        current_items AS (
          SELECT i.mandateId,i.kind,i.data,i.nextCheckAt,
            row_number() OVER (PARTITION BY i.mandateId,i.kind ORDER BY i.nextCheckAt NULLS LAST,i.rowid) AS priority
          FROM mandate_items i JOIN owned m ON m.id=i.mandateId
          WHERE m.state='active' AND i.state='open' AND i.kind IN ('wait','question')
        )
        SELECT m.id,m.state,m.revision,m.rowVersion,json_extract(m.charter,'$.goal') AS goal,
          (q.mandateId IS NOT NULL OR (m.state='active' AND m.conclusion IS NOT NULL
            AND json_extract(m.charter,'$.humanReview') IS TRUE)) AS needsOwner,
          w.mandateId IS NOT NULL AS waiting,json_extract(w.data,'$.condition') AS condition,
          w.nextCheckAt AS checkAt
        FROM owned m
        LEFT JOIN current_items w ON w.mandateId=m.id AND w.kind='wait' AND w.priority=1
        LEFT JOIN current_items q ON q.mandateId=m.id AND q.kind='question' AND q.priority=1
        ORDER BY m.position DESC`,
      )
      .all(botId, Number(onlyActive))
      .map(({ needsOwner, waiting, condition, checkAt, ...row }) => ({
        ...(row as Omit<MandateListItem, 'needsOwner' | 'wait'>),
        needsOwner: !!needsOwner,
        wait: waiting
          ? {
              condition: condition ? (JSON.parse(String(condition)) as StageCondition) : undefined,
              checkAt: checkAt as number | null,
            }
          : null,
      }));
  }
  private items(id: string): Item[] {
    return this.db
      .prepare('SELECT * FROM mandate_items WHERE mandateId=? ORDER BY rowid')
      .all(id) as unknown as Item[];
  }
  private children(id: string): Child[] {
    return this.db
      .prepare(`SELECT t.id,d.decision FROM tasks t JOIN mandate_decisions d ON d.objectId=t.id
      WHERE t.mandateId=? AND json_extract(d.decision,'$.action')='create_task' ORDER BY d.rowid`)
      .all(id)
      .map((r) => {
        const task = this.store.getTask(String(r.id)),
          run = this.store.latestRun(task.id);
        const candidate = run && this.store.runResult(run.id);
        const result = candidate && candidate.taskRevision === task.taskRevision ? candidate : null;
        const links = result
          ? (this.store.reportedDeliveryArtifacts(result.runId).links ?? {})
          : {};
        const decision = JSON.parse(String(r.decision)) as Decision;
        return { task, criteria: decision.criteria, decision, result, links };
      });
  }
  detail(botId: string, id: string) {
    const r = this.row(botId, id);
    const children = this.children(id).map(({ task, criteria, result, links }) => ({
      id: task.id,
      goal: task.goal,
      status: task.status,
      control: task.controlMode,
      lifecycle: task.lifecycle,
      reviewWatch: this.store.reviewWatches.detail(task.id),
      rowVersion: task.rowVersion,
      stage: this.store.taskStage(task),
      criteria,
      result,
      links,
      resultUrl: result ? workUrl({ kind: 'result', taskId: task.id, resultId: result.id }) : null,
    }));
    const items = this.items(id).map((i) => ({
      ...i,
      data: JSON.parse(i.data) as Decision,
      observation: i.observation ? (JSON.parse(i.observation) as MandateObservation) : null,
    }));
    const decisions = this.db
      .prepare(
        'SELECT factId,revision,decision,objectId,createdAt FROM mandate_decisions WHERE mandateId=? ORDER BY rowid DESC LIMIT 25',
      )
      .all(id)
      .map((d) => ({ ...d, decision: JSON.parse(String(d.decision)) as Decision }));
    const notices = this.db
      .prepare(
        "SELECT id,state,json_extract(payload,'$.chatDelivery.messageId') AS messageId,json_extract(payload,'$.chatDelivery.seq') AS messageSeq,json_extract(payload,'$.chatDelivery.at') AS deliveredAt FROM outbox WHERE id LIKE ? ORDER BY rowid DESC LIMIT 12",
      )
      .all('manager-event:mandate-message:' + id + ':%');
    const pending =
      (this.db
        .prepare(
          "SELECT id,attempts,json_extract(payload,'$.cause') AS cause,json_extract(payload,'$.error') AS issue,json_extract(payload,'$.retryAt') AS retryAt FROM outbox WHERE kind='mandate.evaluate' AND json_extract(payload,'$.mandateId')=? AND state='pending' ORDER BY rowid DESC LIMIT 1",
        )
        .get(id) as
        | {
            id: string;
            attempts: number;
            cause: string;
            issue: string | null;
            retryAt: number | null;
          }
        | undefined) ?? null;
    return {
      id,
      botId,
      source: (JSON.parse(r.source) as ChatSource).text,
      state: r.state,
      revision: r.revision,
      rowVersion: r.rowVersion,
      charter: readCharter(JSON.parse(r.charter)),
      children,
      items,
      decisions,
      notices,
      pending,
      conclusion: r.conclusion ? (JSON.parse(r.conclusion) as Decision) : null,
    };
  }
  create(botId: string, source: ChatSource, raw: unknown) {
    const c = readCharter(raw);
    if (!c.repositories.every(isAbsolute)) return invalidMandate('请使用已解析的仓库绝对路径。');
    const ownerKey = key(
      JSON.stringify([
        botId,
        source.sessionId,
        (source.messages ?? [source]).map((m) => m.messageId),
      ]),
    );
    return runCommand(
      this.db,
      'mandate-create:' + ownerKey,
      'mandate.create',
      { botId, source },
      () => {
        this.store.getBot(botId);
        const id = randomUUID();
        this.db
          .prepare('INSERT INTO mandates(id,botId,charter,source,ownerKey) VALUES(?,?,?,?,?)')
          .run(id, botId, JSON.stringify(c), JSON.stringify(source), ownerKey);
        this.signal(id, 'owner:' + ownerKey);
        return { id };
      },
    );
  }
  /** Call inside the same transaction as the authoritative fact. Only the latest snapshot needs evaluation. */
  signal(id: string, cause: string) {
    const r = this.db.prepare('SELECT botId,state,revision FROM mandates WHERE id=?').get(id);
    if (!r || r.state !== 'active') return;
    const fact = 'mandate-fact:' + id + ':' + key(JSON.stringify([r.revision, cause]));
    if (this.db.prepare('SELECT 1 FROM outbox WHERE id=?').get(fact)) return;
    this.db
      .prepare(
        "UPDATE outbox SET state='superseded' WHERE kind='mandate.evaluate' AND state='pending' AND json_extract(payload,'$.mandateId')=?",
      )
      .run(id);
    this.db.prepare('UPDATE mandates SET rowVersion=rowVersion+1 WHERE id=?').run(id);
    this.db
      .prepare("INSERT INTO outbox(id,kind,payload,createdAt) VALUES(?,'mandate.evaluate',?,?)")
      .run(fact, JSON.stringify({ botId: r.botId, mandateId: id, cause }), Date.now());
  }
  childChanged(taskId: string, cause: string) {
    const r = this.db.prepare('SELECT mandateId FROM tasks WHERE id=?').get(taskId);
    if (!r?.mandateId) return;
    const id = String(r.mandateId);
    if (
      !this.db.prepare("SELECT 1 FROM mandates WHERE id=? AND state IN ('active','paused')").get(id)
    )
      return;
    this.db
      .prepare("UPDATE mandates SET conclusion=NULL WHERE id=? AND state IN ('active','paused')")
      .run(id);
    this.db
      .prepare("UPDATE outbox SET state='superseded' WHERE id LIKE ? AND state='pending'")
      .run('manager-event:mandate-message:' + id + ':final:%');
    this.signal(id, cause);
  }
  canDispatch(task: Task) {
    if (!task.mandateId) return;
    if (!this.dispatchable(task)) throw stale();
  }
  dispatchable(task: Task, allowCompleted = false) {
    if (!task.mandateId) return true;
    const r = this.row(task.botId, task.mandateId);
    return (
      (r.state === 'active' || (allowCompleted && r.state === 'completed')) &&
      !this.db
        .prepare(
          "SELECT 1 FROM mandate_decisions d JOIN json_each(d.decision,'$.evidence') e JOIN mandate_items i ON i.id=e.value WHERE d.objectId=? AND i.kind='wait' AND i.state IN ('open','superseded')",
        )
        .get(task.id) &&
      !this.db
        .prepare("SELECT 1 FROM mandate_items WHERE id=? AND kind='retired-task'")
        .get(task.id)
    );
  }
  deliverEach(task: Task) {
    return (
      !!task.mandateId &&
      readCharter(JSON.parse(this.row(task.botId, task.mandateId).charter)).deliverEach
    );
  }
  pending(botId: string, now = Date.now()): MandateFact | undefined {
    return this.db
      .prepare(`SELECT o.id,m.id AS mandateId,m.botId,o.attempts,json_extract(o.payload,'$.cause') AS cause FROM outbox o JOIN mandates m ON m.id=json_extract(o.payload,'$.mandateId')
    WHERE o.kind='mandate.evaluate' AND o.state='pending' AND m.state='active' AND m.botId=? AND coalesce(json_extract(o.payload,'$.retryAt'),0)<=? ORDER BY o.createdAt,o.rowid LIMIT 1`)
      .get(botId, now) as unknown as MandateFact | undefined;
  }
  reportInvalidPlan(fact: MandateFact, version: number, detail: string) {
    writeTransaction(this.db, () => {
      const r = this.row(fact.botId, fact.mandateId);
      if (
        r.state !== 'active' ||
        r.rowVersion !== version ||
        !this.db.prepare("SELECT 1 FROM outbox WHERE id=? AND state='pending'").get(fact.id)
      )
        return;
      const criteria = readCharter(JSON.parse(r.charter)).criteria;
      const decision: Decision = {
        action: 'ask_owner',
        criteria,
        evidence: [],
        reason: '暂时无法安排下一步：' + detail + ' 请补充具体对象或验收依据，也可以暂停委托。',
      };
      const id = randomUUID();
      this.db
        .prepare(
          "INSERT INTO mandate_items(id,mandateId,kind,state,data) VALUES(?,?,'question','open',?)",
        )
        .run(id, r.id, JSON.stringify(decision));
      this.db
        .prepare('INSERT INTO mandate_decisions VALUES(?,?,?,?,?,?)')
        .run(fact.id, r.id, r.revision, JSON.stringify(decision), id, Date.now());
      this.db.prepare("UPDATE outbox SET state='done' WHERE id=?").run(fact.id);
      this.db.prepare('UPDATE mandates SET rowVersion=rowVersion+1 WHERE id=?').run(r.id);
      this.message(r, id, decision.reason);
    });
  }
  retry(id: string, reason: string, when: number) {
    this.db
      .prepare(
        "UPDATE outbox SET attempts=attempts+1,payload=json_set(payload,'$.error',?,'$.retryAt',?) WHERE id=? AND state='pending'",
      )
      .run(reason, when, id);
  }
  private message(r: Row, suffix: string, text: string) {
    this.store.enqueueManager(r.botId, 'mandate-message:' + r.id + ':' + suffix, text, null, 7);
  }
  decide(fact: MandateFact, version: number, d: Decision) {
    return writeTransaction(this.db, () => {
      const prior = this.db
        .prepare('SELECT decision,objectId FROM mandate_decisions WHERE factId=? AND mandateId=?')
        .get(fact.id, fact.mandateId);
      const r = this.row(fact.botId, fact.mandateId);
      if (prior) {
        if (prior.decision !== JSON.stringify(d)) throw stale();
        return { objectId: prior.objectId as string | null };
      }
      const row = this.db
        .prepare(
          "SELECT 1 FROM outbox WHERE id=? AND kind='mandate.evaluate' AND state='pending' AND json_extract(payload,'$.mandateId')=?",
        )
        .get(fact.id, r.id);
      if (!row || r.rowVersion !== version || r.state !== 'active') throw stale();
      const charter = readCharter(JSON.parse(r.charter)),
        children = this.children(r.id),
        items = this.items(r.id);
      const open = items.filter((i) => i.state === 'open');
      const accepted = children.filter(
        (c) =>
          c.task.lifecycle === 'completed' &&
          c.result &&
          !items.some((i) => i.kind === 'invalid-result' && i.id === c.result!.id),
      );
      const observed = items.filter(
        (i) => i.kind === 'wait' && ['satisfied', 'unsatisfied'].includes(i.state),
      );
      const checkedVersion = (child: Child) =>
        observed.every((i) => {
          const w = JSON.parse(i.data) as Decision,
            obs = JSON.parse(i.observation!) as MandateObservation;
          if (!w.requireCommit || !obs.commit || !child.decision.evidence.includes(i.id))
            return true;
          if (!(child.result!.checks + ' ' + child.result!.summary).includes(obs.commit))
            return false;
          const sourceRepo = accepted.find(
            (c) =>
              w.evidence.includes(c.result!.id) &&
              obs.url &&
              Object.values(c.links).includes(obs.url),
          )?.decision.repositories?.[0];
          if (!sourceRepo) return true;
          // A later correction in the shared checkout requires fresh downstream validation.
          return !accepted
            .slice(accepted.indexOf(child) + 1)
            .some(
              (c) =>
                c.decision.actions?.includes('edit') &&
                c.decision.repositories?.includes(sourceRepo),
            );
        });
      const refs = new Set([...accepted.map((c) => c.result!.id), ...observed.map((i) => i.id)]);
      if (
        !d.criteria.every((c) => charter.criteria.includes(c)) ||
        !d.evidence.every((e) => refs.has(e))
      )
        throw stale();
      const unsettledRetirement = children.some(
        (c) =>
          items.some((i) => i.id === c.task.id && i.kind === 'retired-task') &&
          (this.store.taskClose(c.task.id) ||
            (c.task.lifecycle === 'open' && this.store.latestRun(c.task.id))),
      );
      const current = children.filter(
        (c) =>
          !['completed', 'cancelled'].includes(c.task.lifecycle) &&
          !items.some((i) => i.id === c.task.id && i.kind === 'retired-task'),
      );
      let objectId: string | null = null;
      if (d.action === 'create_task') {
        if (
          unsettledRetirement ||
          this.store.heldRuns().some((run) => children.some((c) => c.task.id === run.taskId))
        )
          return invalidMandate('请等原 Worker 及其在途效果收敛。');
        if (current.length || (accepted.length && !d.evidence.length))
          return invalidMandate('已有未收敛 Task 或缺少下一步依据。');
        if (
          !d.repositories!.every((p) => charter.repositories.includes(p)) ||
          !d.actions!.every((a) => charter.actions.includes(a))
        )
          return invalidMandate('派工超出委托的仓库或动作授权。');
        if (
          open.some((i) =>
            (JSON.parse(i.data) as Decision).criteria.some((c) => d.criteria.includes(c)),
          )
        )
          return invalidMandate('本项判据仍在等待。');
        const priorAttempts = accepted.filter(
          (c) =>
            c.criteria.length === d.criteria.length &&
            c.criteria.every((x) => d.criteria.includes(x)),
        );
        const last = priorAttempts.at(-1),
          prior = priorAttempts.at(-2);
        if (
          last &&
          prior &&
          last.result!.checks === prior.result!.checks &&
          JSON.stringify(last.result!.evidence.map((f) => f.sha256)) ===
            JSON.stringify(prior.result!.evidence.map((f) => f.sha256)) &&
          !observed.some((i) => d.evidence.includes(i.id) && !last.decision.evidence.includes(i.id))
        )
          return invalidMandate('同一判据已重复得到相同证据。请核对原任务或向本人提问。');
        const previous = children.at(-1);
        if (
          previous &&
          d.criteria.every((c) => previous.criteria.includes(c)) &&
          !d.evidence.includes(previous.result?.id ?? '') &&
          !observed.some((i) => d.evidence.includes(i.id))
        )
          return invalidMandate('重复派工缺少新的验收依据。');
        if (
          d.actions!.some((a) => a !== 'read' && a !== 'test') &&
          accepted.some((c) => d.evidence.includes(c.result!.id) && !checkedVersion(c))
        )
          return invalidMandate('验收记录缺少前置观察所指的确切提交，须先补齐验证。');
        const applicable = observed.filter(
          (i) =>
            !children.some((c) => c.decision.evidence.includes(i.id)) &&
            (JSON.parse(i.data) as Decision).criteria.some((c) => d.criteria.includes(c)),
        );
        if (applicable.some((i) => !d.evidence.includes(i.id)))
          return invalidMandate('请引用当前外部终态和确切版本。');
        if (
          applicable.some(
            (i) =>
              i.state === 'unsatisfied' &&
              (!d.failureResponse || d.goal === (JSON.parse(i.data) as Decision).goal),
          )
        )
          return invalidMandate('外部终态未通过。请说明不同的诊断或纠正动作。');
        const commits = observed
          .filter((i) => d.evidence.includes(i.id))
          .map((i) => ({
            id: i.id,
            condition: (JSON.parse(i.data) as Decision).condition,
            receipt: JSON.parse(i.observation!),
          }));
        const scope = JSON.stringify({
          repositories: d.repositories,
          actions: d.actions,
          boundaries: charter.boundaries,
          criteria: d.criteria,
          evidence: d.evidence,
          observations: commits,
          priorResults: accepted
            .filter((c) => d.evidence.includes(c.result!.id))
            .map((c) => ({
              taskId: c.task.id,
              id: c.result!.id,
              checks: c.result!.checks,
              summary: c.result!.summary,
              files: c.result!.evidence,
              links: c.links,
            })),
          ownerDirections: this.ownerNotes(r.id).map((n) => n.text),

          reason: d.reason,
        });
        if (d.reviewUrl) {
          const target = parseReviewUrl(d.reviewUrl);
          const fromOwner = [
            JSON.parse(r.source).text,
            ...this.ownerNotes(r.id).map((n) => n.text),
          ].some((text) => reviewUrlInText(text, target));
          const fromResult = accepted.some(
            (c) =>
              d.evidence.includes(c.result!.id) &&
              Object.values(c.links).some((url) => {
                try {
                  return parseReviewUrl(url).url === target.url;
                } catch {
                  return false;
                }
              }),
          );
          if (!fromOwner && !fromResult)
            return invalidMandate('评审跟踪需要本人提供的链接或所引验收成果中的同一对象。');
        }
        objectId = this.store.insertTask(
          {
            botId: r.botId,
            goal: d.goal!,
            scope,
            acceptance: d.acceptance!,
            reviewPolicy: 'bot',
            workdir: { mode: 'existing', path: d.repositories![0] },
          },
          undefined,
          undefined,
          undefined,
          r.id,
        ).id;
        if (d.reviewUrl) this.store.reviewWatches.attach(objectId, d.reviewUrl);
      } else if (d.action === 'wait' || d.action === 'ask_owner') {
        if (
          open.some((i) =>
            (JSON.parse(i.data) as Decision).criteria.some((c) => d.criteria.includes(c)),
          )
        )
          return invalidMandate('该判据已有等待或问题。');
        if (d.condition) {
          if (
            items.some(
              (i) =>
                i.kind === 'wait' &&
                i.state !== 'superseded' &&
                JSON.stringify((JSON.parse(i.data) as Decision).condition) ===
                  JSON.stringify(d.condition),
            )
          )
            return invalidMandate('原对象已有观察记录，请复用当前事实。');
          const suffix = d.condition.kind === 'gitlab-merge' ? 'merge_requests' : 'pipelines';
          const url =
            d.condition.sourceOrigin +
            '/' +
            d.condition.project +
            '/-/' +
            suffix +
            '/' +
            d.condition.number;
          const supplied = accepted
            .filter((c) => d.evidence.includes(c.result!.id))
            .flatMap((c) => Object.values(c.links));
          const owner = JSON.parse(r.source) as ChatSource;
          const messages = [owner.text, ...this.ownerNotes(r.id).map((n) => String(n.text))];
          if (
            !supplied.includes(url) &&
            !messages.some((text) => text.split(/[\s<>（）【】]+/u).some((word) => word === url))
          )
            return invalidMandate('等待对象需要本人引用或已验收成果中的精确链接。');
          if (
            current.some(
              (c) =>
                JSON.stringify(this.store.taskStage(c.task)?.condition) ===
                JSON.stringify(d.condition),
            )
          )
            return invalidMandate('原 Task 已经跟踪该条件。');
        } else if (d.action === 'wait' && (!d.checkAt || d.checkAt <= Date.now()))
          return invalidMandate('复查时间应在将来。');
        objectId = randomUUID();
        this.db
          .prepare(
            "INSERT INTO mandate_items(id,mandateId,kind,state,data,nextCheckAt) VALUES(?,?,?,'open',?,?)",
          )
          .run(
            objectId,
            r.id,
            d.action === 'wait' ? 'wait' : 'question',
            JSON.stringify(d),
            d.action === 'wait' ? (d.condition ? Date.now() : d.checkAt!) : null,
          );
        if (d.action === 'ask_owner') this.message(r, objectId, d.reason);
      } else if (d.action === 'finish') {
        if (
          current.length ||
          unsettledRetirement ||
          this.store.heldRuns().some((run) => children.some((c) => c.task.id === run.taskId)) ||
          open.length ||
          accepted.some((c) => d.evidence.includes(c.result!.id) && !checkedVersion(c)) ||
          !charter.criteria.every((c) =>
            d.conclusions?.some(
              (x) =>
                x.criterion === c &&
                d.evidence.includes(x.resultId) &&
                accepted.findLast((ch) => ch.criteria.includes(c))?.result?.id === x.resultId,
            ),
          )
        )
          return invalidMandate('仍有未结事项，或完成条件缺少对应的当前成果。');
        this.db
          .prepare('UPDATE mandates SET conclusion=?,state=? WHERE id=?')
          .run(JSON.stringify(d), charter.humanReview ? 'active' : 'completed', r.id);
        const outcomes = d.conclusions!.map((x) => {
          const child = accepted.find((c) => c.result!.id === x.resultId)!;
          return (
            x.criterion +
            '：' +
            x.finding +
            ' ' +
            workUrl({ kind: 'result', taskId: child.task.id, resultId: x.resultId })
          );
        });
        this.message(
          r,
          'final:' + key(fact.id),
          [charter.humanReview ? '请本人验收本版委托结论。' : '项目委托已完成。', ...outcomes].join(
            '\n',
          ),
        );
        const resultRefs = accepted
          .filter((c) => d.conclusions!.some((x) => x.resultId === c.result!.id))
          .map((c) => ({ taskId: c.task.id, resultId: c.result!.id }));
        this.db
          .prepare(
            "UPDATE outbox SET payload=json_set(payload,'$.mandateResults',json(?)) WHERE id=?",
          )
          .run(
            JSON.stringify(resultRefs),
            'manager-event:mandate-message:' + r.id + ':final:' + key(fact.id),
          );
      } else {
        if (
          !current.some((c) => c.task.id === d.targetId) &&
          !open.some((i) => i.id === d.targetId)
        )
          return invalidMandate('请引用仍有效的安排。');
        objectId = d.targetId!;
        if (d.action === 'continue_task') {
          const child = current.find(
            (c) => c.task.id === objectId && c.task.controlMode === 'auto',
          );
          if (!child || !d.criteria.every((c) => child.criteria.includes(c)))
            return invalidMandate('原 Task 当前不能自动接续。');
          this.store.advanceStage(
            'mandate-stage:' + fact.id,
            r.botId,
            child.task.id,
            d.expectedTaskVersion!,
            d.stageRunId!,
            d.goal,
            undefined,
            null,
          );
        }
      }
      this.db
        .prepare('INSERT INTO mandate_decisions VALUES(?,?,?,?,?,?)')
        .run(fact.id, r.id, r.revision, JSON.stringify(d), objectId, Date.now());
      this.db.prepare("UPDATE outbox SET state='done' WHERE id=?").run(fact.id);
      this.db.prepare('UPDATE mandates SET rowVersion=rowVersion+1 WHERE id=?').run(r.id);
      if (
        (d.action === 'wait' || d.action === 'ask_owner') &&
        !current.length &&
        charter.criteria.some(
          (c) =>
            !d.criteria.includes(c) &&
            !open.some((i) => (JSON.parse(i.data) as Decision).criteria.includes(c)) &&
            !accepted.some((x) => x.criteria.includes(c)),
        )
      )
        this.signal(r.id, 'independent:' + objectId);
      return { objectId };
    });
  }
  control(botId: string, id: string, expected: number, source: ChatSource, raw: unknown) {
    const v = objectValue(raw),
      op = requiredText(v.operation, '操作');
    const payload = { botId, id, expected, source, ...v };
    return runCommand(
      this.db,
      'mandate-control:' + key(JSON.stringify([id, source.sessionId, source.messageId])),
      'mandate.control',
      payload,
      () => {
        const r = this.row(botId, id);
        if (r.rowVersion !== expected || ['completed', 'closed'].includes(r.state)) throw stale();
        let state = r.state;
        let conclusion = r.conclusion;
        const retired = new Set<string>();
        if (op === 'pause') {
          state = 'paused';
          conclusion = null;
          for (const child of this.children(id)) {
            const run = this.store.latestRun(child.task.id);
            if (child.task.lifecycle !== 'open' || (run && !this.store.isUnsentDispatch(run)))
              continue;
            for (const ref of child.decision.evidence)
              this.db
                .prepare(
                  "UPDATE mandate_items SET state='open' WHERE id=? AND mandateId=? AND kind='wait' AND state IN ('satisfied','unsatisfied') AND json_type(data,'$.condition')='object'",
                )
                .run(ref, id);
          }
          this.db
            .prepare(
              "UPDATE mandate_items SET planVersion=planVersion+1 WHERE mandateId=? AND state='open' AND kind='wait'",
            )
            .run(id);
        } else if (op === 'resume') {
          state = 'active';
          this.db
            .prepare(
              "UPDATE mandate_items SET nextCheckAt=? WHERE mandateId=? AND state='open' AND kind='wait' AND json_type(data,'$.condition')='object'",
            )
            .run(Date.now(), id);
        } else if (op === 'close') state = 'closed';
        else if (op === 'accept') {
          const notice = this.db
            .prepare('SELECT id FROM outbox WHERE id LIKE ? ORDER BY rowid DESC LIMIT 1')
            .get('manager-event:mandate-message:' + id + ':final:%');
          if (
            !r.conclusion ||
            !readCharter(JSON.parse(r.charter)).humanReview ||
            !notice ||
            !this.displayedBefore(String(notice.id), source)
          )
            throw stale();
          state = 'completed';
        } else if (op === 'answer') {
          const item = this.db
            .prepare(
              "SELECT * FROM mandate_items WHERE id=? AND mandateId=? AND state='open' AND kind='question'",
            )
            .get(requiredText(v.itemId, '问题编号'), id);
          if (/^(?:继续|可以|好的?|嗯|go ahead|continue)[。.!！ ]*$/iu.test(source.text.trim()))
            return invalidMandate('请明确回答此问题的具体选项。');
          if (
            !item ||
            !this.displayedBefore('manager-event:mandate-message:' + id + ':' + item.id, source)
          )
            throw stale();
          this.db
            .prepare("UPDATE mandate_items SET state='answered',observation=? WHERE id=?")
            .run(JSON.stringify({ answer: source.text }), item.id!);
          conclusion = null;
        } else if (op === 'revise' || op === 'revoke' || op === 'append') {
          conclusion = null;
          if (op === 'revise') {
            this.db
              .prepare('UPDATE mandates SET charter=? WHERE id=?')
              .run(JSON.stringify(readCharter(v.charter)), id);
            this.db
              .prepare(
                "UPDATE mandate_items SET state='superseded',planVersion=planVersion+1 WHERE mandateId=? AND state='open'",
              )
              .run(id);
          } else if (op === 'revoke') {
            const target = requiredText(v.itemId, '安排编号');
            const changed = this.db
              .prepare(
                "UPDATE mandate_items SET state='superseded',planVersion=planVersion+1 WHERE mandateId=? AND id=? AND state IN ('open','satisfied','unsatisfied')",
              )
              .run(id, target).changes;
            for (const child of this.children(id)) {
              if (child.task.id === target || child.decision.evidence.includes(target))
                retired.add(child.task.id);
            }
            if (!changed && !retired.size) throw stale();
            this.db
              .prepare("UPDATE outbox SET state='superseded' WHERE id=? AND state='pending'")
              .run('manager-event:mandate-message:' + id + ':' + target);
          }
        } else return invalidMandate('未知委托操作。');
        for (const { task } of this.children(id)) {
          if (
            !['open', 'review'].includes(task.lifecycle) ||
            (!retired.has(task.id) && op !== 'revise' && op !== 'close')
          )
            continue;
          this.db
            .prepare(
              "INSERT OR IGNORE INTO mandate_items(id,mandateId,kind,state,data) VALUES(?,?,'retired-task','retired','{}')",
            )
            .run(task.id, id);
          if (
            op === 'close' ||
            !this.store.latestRun(task.id) ||
            this.store.latestRun(task.id)?.finishedAt != null
          ) {
            this.store.requestTaskClose(
              'mandate-close:' + id + ':' + task.id,
              task.id,
              task.rowVersion,
            );
          }
        }
        if (op === 'close')
          this.db
            .prepare(
              "UPDATE mandate_items SET state='superseded',planVersion=planVersion+1 WHERE mandateId=? AND state='open'",
            )
            .run(id);
        if (op === 'close' || op === 'revise')
          this.db
            .prepare("UPDATE outbox SET state='superseded' WHERE id LIKE ? AND state='pending'")
            .run('manager-event:mandate-message:' + id + ':%');
        if (op !== 'accept') {
          this.db
            .prepare("UPDATE outbox SET state='superseded' WHERE id LIKE ? AND state='pending'")
            .run('manager-event:mandate-message:' + id + ':final:%');
        }
        this.db
          .prepare(
            'UPDATE mandates SET state=?,conclusion=?,revision=revision+1,rowVersion=rowVersion+1 WHERE id=?',
          )
          .run(state, conclusion, id);
        if (state !== r.state || op === 'revise') this.store.reviewWatches.mandateChanged(id);
        this.db
          .prepare("INSERT INTO events(kind,data,createdAt) VALUES('mandate.owner',?,?)")
          .run(JSON.stringify({ id, op, source }), Date.now());
        if (state === 'active' && !conclusion) this.signal(id, 'owner:' + source.messageId);
        return { id, state };
      },
    );
  }
  invalidateResult(botId: string, id: string, version: number, resultId: string, detail: string) {
    writeTransaction(this.db, () => {
      const r = this.row(botId, id);
      if (r.rowVersion !== version || r.state !== 'active') return;
      const inserted = this.db
        .prepare(
          "INSERT OR IGNORE INTO mandate_items(id,mandateId,kind,state,data,observation) VALUES(?,?,'invalid-result','invalid','{}',?)",
        )
        .run(resultId, id, JSON.stringify({ detail }));
      if (!inserted.changes) return;
      this.db.prepare('UPDATE mandates SET conclusion=NULL WHERE id=?').run(id);
      this.db
        .prepare("UPDATE outbox SET state='superseded' WHERE id LIKE ? AND state='pending'")
        .run('manager-event:mandate-message:' + id + ':final:%');
      this.signal(id, 'invalid-result:' + resultId);
    });
  }
  summary(botId: string, id: string) {
    const d = this.detail(botId, id);
    const wait = d.items.find((i) => i.kind === 'wait' && i.state === 'open');
    const question = d.items.find((i) => i.kind === 'question' && i.state === 'open');
    return {
      id,
      goal: d.charter.goal,
      state: d.state,
      progress: d.decisions[0]?.decision.reason,
      next:
        (d.state === 'active' && d.conclusion && d.charter.humanReview
          ? '等待本人在原聊天签收本版结论'
          : null) ??
        question?.data.reason ??
        wait?.data.goal ??
        d.children.find((c) => c.lifecycle === 'open')?.goal ??
        d.pending?.issue,
      checkAt: wait?.nextCheckAt,
      condition: wait?.data.condition,
    };
  }
  ownerNotes(id: string) {
    return this.db
      .prepare(
        "SELECT json_extract(data,'$.source.text') AS text,json_extract(data,'$.op') AS operation FROM events WHERE kind='mandate.owner' AND json_extract(data,'$.id')=? ORDER BY events.id",
      )
      .all(id);
  }
  dueWaits(now = Date.now()): MandateWait[] {
    return this.db
      .prepare(`SELECT i.id,i.mandateId,i.planVersion,i.nextCheckAt AS checkAt,i.data,i.failures
      FROM mandate_items i JOIN mandates m ON m.id=i.mandateId JOIN bots b ON b.id=m.botId
      WHERE b.deletedAt IS NULL AND m.state='active' AND i.kind='wait' AND i.state='open' AND i.nextCheckAt<=? ORDER BY i.nextCheckAt,i.rowid LIMIT 4`)
      .all(now)
      .map((x) => ({ ...x, data: JSON.parse(String(x.data)) }) as MandateWait);
  }
  observe(w: MandateWait, observation: MandateObservation, now = Date.now()) {
    writeTransaction(this.db, () => {
      const item = this.db
        .prepare(`SELECT i.*,m.botId FROM mandate_items i JOIN mandates m ON m.id=i.mandateId
        JOIN bots b ON b.id=m.botId WHERE i.id=? AND i.mandateId=? AND i.state='open' AND m.state='active' AND b.deletedAt IS NULL AND i.planVersion=? AND nextCheckAt=?`)
        .get(w.id, w.mandateId, w.planVersion, w.checkAt);
      if (!item) return;
      const d = JSON.parse(String(item.data)) as Decision;
      if (d.requireCommit && observation.state === 'satisfied' && !observation.commit)
        observation = { state: 'unavailable', detail: '已读到状态，仍缺该对象确切的提交。' };
      const terminal = observation.state === 'satisfied' || observation.state === 'unsatisfied';
      const failures = ['transient', 'unavailable'].includes(observation.state)
        ? Number(item.failures) + 1
        : 0;
      const overdue = !!d.checkAt && now >= d.checkAt;
      const delay = overdue ? 3600000 : Math.min(900000, 30000 * 2 ** Math.min(failures, 5));
      const next = terminal
        ? null
        : !overdue && d.checkAt
          ? Math.min(d.checkAt, now + delay)
          : now + delay;
      this.db
        .prepare(
          'UPDATE mandate_items SET state=?,observation=?,failures=?,nextCheckAt=? WHERE id=?',
        )
        .run(
          terminal ? observation.state : 'open',
          JSON.stringify({ ...observation, at: now }),
          failures,
          next,
          w.id,
        );
      if (terminal) {
        for (const child of this.children(w.mandateId)) {
          if (child.task.lifecycle !== 'open' || !child.decision.evidence.includes(w.id)) continue;
          const run = this.store.latestRun(child.task.id);
          if (run && !this.store.isUnsentDispatch(run)) continue;
          const scope = JSON.parse(child.task.scope);
          const prior = scope.observations?.find((o: { id: string }) => o.id === w.id)?.receipt;
          if (!prior || (prior.state === observation.state && prior.commit === observation.commit))
            continue;
          this.db
            .prepare(
              "INSERT OR IGNORE INTO mandate_items(id,mandateId,kind,state,data) VALUES(?,?,'retired-task','retired','{}')",
            )
            .run(child.task.id, w.mandateId);
          this.store.requestTaskClose(
            'mandate-retire:' + child.task.id,
            child.task.id,
            child.task.rowVersion,
          );
        }
      }
      if (terminal) this.signal(w.mandateId, 'observation:' + w.id + ':' + w.planVersion);
      else if (observation.state === 'unavailable' || overdue || failures === 5)
        this.message(
          this.row(String(item.botId), w.mandateId),
          'check:' + w.id + ':' + w.planVersion,
          observation.detail + ' 宿主继续核对原对象。',
        );
    });
  }
}
