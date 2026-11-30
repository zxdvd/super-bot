/** One task in a drawer: header with the one main action, open questions, result, workdir, definition, session and audit. */
import {
  requiresHumanAcceptance,
  type Attention,
  type RecoveryDirectionStatus,
} from '../../model.ts';
import { ownerLabel, type MirrorDetail, type MirrorEvent } from '../../mirror.ts';
import { useEffect, useRef } from 'react';
import { workUrl, type WorkLink } from '../../work-links.ts';
import { stageConditionText } from '../../work-stage.ts';
import { ConfirmAction, Section, Tag } from '../kit.tsx';
import {
  canReviewResult,
  canStartTask,
  eventTitle,
  resultReviewLabel,
  auditEventMessage,
  runOutcomeLabel,
  reviewLabel,
  stageText,
  stageTone,
  time,
} from './format.ts';
import { ReplyForm, TaskForm } from './forms.tsx';
import { ChildWaitHistory, CurrentChildWaits } from './ChildWaits.tsx';
import { ModelHistory, ModelPreview } from './ModelDetails.tsx';
import { mandateStateLabel } from './ProjectMandates.tsx';
import { RecoveryPanel } from './RecoveryPanel.tsx';
import {
  ResultCard,
  ResultFiles,
  ResultLinks,
  ResultLoadReceipt,
  ResultReport,
  ResultSummary,
} from './ResultCard.tsx';
import { deliveryLabels, ResultDeliveryCheck } from './SystemIssues.tsx';
import { SessionControls } from './SessionControls.tsx';
import { TaskStages } from './TaskStage.tsx';
import type { Detail } from './types.ts';
import type { WorkspaceState } from './useWorkspace.ts';
import { WorkdirCard } from './WorkdirCard.tsx';
import { WorkMarkdown } from './WorkMarkdown.tsx';

const attentionTitles: Record<Attention['kind'], string> = {
  recovery: '需要核对',
  review: '请验收成果',
  approval: '请处理原生审批',
  input: '需要你补充',
};
const inputStates: Record<string, string> = {
  accepted: '已接收',
  enqueued: '已投递',
  entered: '已进入上下文',
  unknown: '送达状态待核对',
  discarded: '已撤回',
};
const directionStatusLabel: Partial<Record<RecoveryDirectionStatus, string>> = {
  recorded: '已记下补充指示。',
  'next-run': '已记下补充指示，将在原任务下一轮处理。',
  queued: '补充指示已排入下一轮，等待 Worker 读取。',
  entered: '补充指示已进入 Worker 上下文。',
  'delivery-unknown': '补充指示的投递状态待核对。',
  discarded: '未送出的补充指示已撤回。',
  revoked: '已撤回待处理的补充指示。',
};

function AttentionBox({
  w,
  detail,
  attention,
}: {
  w: WorkspaceState;
  detail: Detail;
  attention: Attention;
}) {
  const { task, binding } = detail;
  const canReply = detail.pendingQuestions.some((question) => question.id === attention.id);
  return (
    <div className="attention-box" id={`sb-attention-${attention.id}`}>
      <strong>
        {attention.kind === 'review' && !requiresHumanAcceptance(task)
          ? resultReviewLabel(task)
          : attentionTitles[attention.kind]}
      </strong>
      <p className="clamp prose-preview">{attention.question}</p>
      <details className="prose-details">
        <summary>完整说明</summary>
        <WorkMarkdown text={attention.question} />
      </details>
      {attention.kind === 'approval' && binding?.sessionId && (
        <p>
          <button
            disabled={w.locked}
            onClick={() => w.api.botNavigation.openWorker(task, binding.sessionId!)}
          >
            打开会话处理审批
          </button>
        </p>
      )}
      {attention.state === 'responding' && <p>回答已保存，等待投递和进入上下文。</p>}
      {canReply && (
        <ReplyForm
          key={attention.id}
          label="回答"
          busy={w.locked}
          submit={(text, requestId) =>
            w.mutate('attention.respond', {
              requestId,
              id: task.id,
              attentionId: attention.id,
              expectedRowVersion: task.rowVersion,
              text,
            })
          }
        />
      )}
    </div>
  );
}

function Attentions({ w, detail }: { w: WorkspaceState; detail: Detail }) {
  const settledItem = detail.settledBlocker && detail.run ? `run:${detail.run.id}` : undefined;
  return (
    <>
      {detail.attentions
        .filter(
          (a) =>
            a.taskRevision === detail.task.taskRevision &&
            a.id !== detail.recovery?.attentionId &&
            a.id !== settledItem &&
            (a.state === 'open' || a.state === 'responding'),
        )
        .map((attention) => (
          <AttentionBox key={attention.id} w={w} detail={detail} attention={attention} />
        ))}
    </>
  );
}

function PrimaryAction({ w, detail }: { w: WorkspaceState; detail: Detail }) {
  const { task, run } = detail,
    version = { id: task.id, expectedRowVersion: task.rowVersion };
  if (detail.closeRequest) return null;
  if (run && ['running', 'queued', 'cancelling'].includes(run.state))
    return (
      <button
        disabled={w.locked || run.state === 'cancelling'}
        onClick={() =>
          w.mutate('task.stop', { requestId: `stop:${run.id}:${task.rowVersion}`, ...version })
        }
      >
        {run.state === 'cancelling' ? '正在核对停止…' : '停止执行'}
      </button>
    );
  const question = detail.pendingQuestions[0];
  if (question)
    return (
      <button
        className="primary"
        onClick={(event) => {
          const drawer = event.currentTarget.closest('.sb-drawer');
          drawer
            ?.querySelector(`#${CSS.escape(`sb-attention-${question.id}`)}`)
            ?.scrollIntoView({ block: 'start', behavior: 'smooth' });
        }}
      >
        去回答
      </button>
    );
  if (canStartTask(detail))
    return (
      <button
        className="primary"
        disabled={w.locked}
        onClick={() =>
          w.mutate('task.dispatch', {
            requestId: `dispatch:${task.id}:${task.rowVersion}`,
            ...version,
          })
        }
      >
        开始执行
      </button>
    );
  return null;
}

export function TaskDetailHeader({
  w,
  detail,
  close,
  controls = true,
  onReturn,
  recoveryPanel = false,
}: {
  w: WorkspaceState;
  detail: Detail;
  close: () => void;
  controls?: boolean;
  onReturn?: () => void;
  recoveryPanel?: boolean;
}) {
  const { task, binding, wait, autoDispatchPending, mandate } = detail;
  const queued = wait || autoDispatchPending;
  const blocker = wait?.holderGoal || wait?.holderTaskId;
  return (
    <header className="drawer-head">
      <div className="drawer-title">
        <Tag tone={stageTone(task)}>{stageText(task)}</Tag>
        {task.controlMode === 'paused' && task.status !== 'paused' && <Tag>自动管理已暂停</Tag>}
        {task.controlMode === 'manual' && task.status !== 'manual' && <Tag>人工接管</Tag>}
        <span className="spacer" />
        {onReturn && (
          <button className="small" onClick={onReturn}>
            ← 返回聊天
          </button>
        )}
        <button className="icon" aria-label="关闭任务详情" title="关闭（Esc）" onClick={close}>
          ✕
        </button>
      </div>
      <h2 className="detail-goal clamp">{task.goal}</h2>
      <p className="caption">
        {w.bot?.name} · 创建 {time(task.createdAt)} · 更新 {time(task.updatedAt)} ·{' '}
        {reviewLabel(task)}
      </p>
      {detail.reviewWatch && (
        <div className="notice">
          <strong>
            <a href={detail.reviewWatch.url} target="_blank" rel="noreferrer">
              持续跟进评审 ↗
            </a>
          </strong>
          <div>
            {
              { unread: '等待读取', open: '评审中', merged: '已合并', closed: '已关闭或放弃' }[
                detail.reviewWatch.state
              ]
            }{' '}
            · 待处理 {detail.reviewWatch.pendingCount} 项
            {detail.reviewWatch.head && (
              <>
                {' '}
                · <code>{detail.reviewWatch.head.slice(0, 12)}</code>
              </>
            )}
          </div>
          {detail.reviewWatch.staleAt && (
            <div>
              评审长期无变化，已于 {time(detail.reviewWatch.staleAt)}{' '}
              暂停轮询。恢复自动管理后会立即重新检查。
            </div>
          )}
          {detail.reviewWatch.observedAt && (
            <div>最近读回 · {time(detail.reviewWatch.observedAt)}</div>
          )}
          {detail.reviewWatch.lastDisposition && (
            <div>最近处置 · {detail.reviewWatch.lastDisposition}</div>
          )}
          {detail.reviewWatch.error && <div>读回待核对 · {detail.reviewWatch.error}</div>}
          {detail.reviewWatch.nextCheckAt && (
            <div>下次检查 · {time(detail.reviewWatch.nextCheckAt)}</div>
          )}
        </div>
      )}
      {mandate && (
        <Section title="所属项目委托" aside={<Tag>{mandateStateLabel[mandate.state]}</Tag>}>
          <p className="full-text">{mandate.goal}</p>
          {mandate.progress && <p className="muted">{mandate.progress}</p>}
          {mandate.state === 'active' && (
            <>
              {mandate.next && <p>下一步 · {mandate.next}</p>}
              {mandate.condition && (
                <p className="muted">等待条件 · {stageConditionText(mandate.condition)}</p>
              )}
              {mandate.checkAt && <p className="muted">下次检查 · {time(mandate.checkAt)}</p>}
            </>
          )}
          <button className="small" type="button" onClick={() => w.selectMandate(mandate.id)}>
            查看项目委托
          </button>
        </Section>
      )}
      {detail.closeRequest && (
        <p className="notice" role="status">
          {detail.closeRequest.blocker
            ? `关闭请求已保存。${detail.closeRequest.blocker.message}`
            : '已请求关闭任务，正在核对 Worker 是否已停止及外部效果。'}
        </p>
      )}
      {controls &&
        task.lifecycle === 'open' &&
        detail.directionStatus &&
        directionStatusLabel[detail.directionStatus] && (
          <p className="caption" role="status">
            {directionStatusLabel[detail.directionStatus]}
          </p>
        )}
      {controls && detail.model && (
        <ModelPreview
          model={detail.model}
          showExpected={task.lifecycle === 'open'}
          canStartManually={canStartTask(detail)}
        />
      )}
      {controls && queued && (
        <p className="notice" role="status">
          {wait && (
            <>
              等待当前 Bot 的执行名额
              {blocker && <>，排在「{blocker.slice(0, 80)}」之后</>}。
            </>
          )}
          {autoDispatchPending
            ? wait
              ? '资源就绪且管理会话可用时，Bot 会继续安排。'
              : '资源已就绪，等管理会话可用后由 Bot 继续安排。'
            : '资源就绪后可手动开始。'}
        </p>
      )}
      {controls && (
        <div className="actions">
          <PrimaryAction w={w} detail={detail} />
          {binding?.sessionId && !recoveryPanel && (
            <button onClick={() => w.api.botNavigation.openWorker(task, binding.sessionId!)}>
              打开 Worker 会话
            </button>
          )}
        </div>
      )}
    </header>
  );
}

export function TaskDefinition({
  w,
  detail,
}: {
  w: WorkspaceState;
  detail: Pick<Detail, 'task'> & Partial<Pick<Detail, 'binding' | 'closeRequest'>>;
}) {
  const { task } = detail,
    editable = !w.mirror && !detail.binding && !detail.closeRequest && task.lifecycle === 'open';
  return (
    <Section
      title="目标、范围与验收"
      aside={
        editable && (
          <button className="small" disabled={w.locked} onClick={() => w.setForm('edit')}>
            修改
          </button>
        )
      }
    >
      {task.goal.length > 120 && (
        <details>
          <summary className="muted">完整目标</summary>
          <p className="full-text">{task.goal}</p>
        </details>
      )}
      <dl>
        <dt>任务范围</dt>
        <dd>{task.scope ? <WorkMarkdown text={task.scope} /> : '尚未填写'}</dd>
        <dt>验收条件</dt>
        <dd>{task.acceptance ? <WorkMarkdown text={task.acceptance} /> : '尚未填写'}</dd>
        <dt>最终验收</dt>
        <dd>
          {w.mirror
            ? task.reviewPolicy === 'human'
              ? '在创建端由用户确认'
              : '已授权 Bot 验收'
            : reviewLabel(task, true)}
        </dd>
      </dl>
    </Section>
  );
}

function MoreActions({ w, detail }: { w: WorkspaceState; detail: Detail }) {
  const { task, closeRequest, recovery } = detail;
  const version = { id: task.id, expectedRowVersion: task.rowVersion };
  const toggle = () =>
    w.mutate('task.control', {
      requestId: crypto.randomUUID(),
      ...version,
      mode: task.controlMode === 'auto' ? 'paused' : 'auto',
    });
  const closeTask = () =>
    w.mutate('task.close', { requestId: `close:${task.id}:${task.rowVersion}`, ...version });
  if (['completed', 'cancelled'].includes(task.lifecycle)) return null;
  if (closeRequest)
    return closeRequest.blocker && !recovery?.attentionId ? (
      <div className="actions">
        <button disabled={w.locked} onClick={closeTask}>
          重新核对关闭
        </button>
      </div>
    ) : null;
  return (
    <details className="advanced">
      <summary>更多操作</summary>
      <div className="actions">
        <button disabled={w.locked} onClick={toggle}>
          {task.controlMode === 'auto' ? '暂停自动管理' : '恢复自动管理'}
        </button>
      </div>
      <ConfirmAction
        key={`close:${task.id}:${task.rowVersion}`}
        label="关闭任务"
        disabled={w.locked}
        submit={closeTask}
        explanation="永久结束任务。系统会停止正在执行的 Worker 并核对状态。会话、成果和文件会保留。"
      />
    </details>
  );
}

function InputState({ detail }: { detail: Detail }) {
  const { task, run, input } = detail;
  if (!input) return null;
  const historic =
    run && (run.taskRevision !== task.taskRevision || run.bindingId !== detail.binding?.id);
  return (
    <p className="muted">
      {historic ? '历史输入' : '任务输入'}（目标版本 {run?.taskRevision ?? task.taskRevision}）：
      {inputStates[input.state] ?? input.state}
    </p>
  );
}

const reportLabels: Record<string, string> = {
  progress: '进度',
  waiting: '等待',
  ready: '成果已报告',
  blocked: '受阻',
  failed: '执行失败',
};

function Audit({
  detail,
  readOnly = false,
}: {
  detail: Pick<Detail, 'task'> & { events: MirrorEvent[] };
  readOnly?: boolean;
}) {
  const { task } = detail;
  return (
    <details className="advanced">
      <summary>执行与审计记录</summary>
      <dl>
        <dt>{readOnly ? '最近 50 条关键事件' : '关键事件'}</dt>
        <dd>
          {detail.events.map((e) => {
            const summary = e.report?.summary ?? (!readOnly ? auditEventMessage(e) : undefined);
            return (
              <div className="event" key={e.id}>
                {time(e.createdAt)} ·{' '}
                {e.report ? (reportLabels[e.report.kind] ?? eventTitle(e)) : eventTitle(e)}
                {summary && <p className="full-text">{summary}</p>}
              </div>
            );
          })}
        </dd>
      </dl>
      <div className="muted caption">
        目标版本 {task.taskRevision} · 创建时 Bot 配置 {task.botConfigRevision} · 修改{' '}
        {task.rowVersion}
      </div>
    </details>
  );
}

function RecoveryFinding({ detail }: { detail: Detail }) {
  const { task, recoveryCheck } = detail;
  const message = recoveryCheck?.resolution?.message;
  if (!message && task.status === 'blocked' && detail.settledBlocker && detail.run?.note) {
    return (
      <section className="attention-box">
        <strong>
          {detail.run.outcome ? runOutcomeLabel(detail.run.outcome) : '上轮已结束，任务受阻'}
        </strong>
        <p className="full-text">{detail.run.note}</p>
      </section>
    );
  }
  if (!message || !['blocked', 'recovery'].includes(task.status)) return null;
  return (
    <section className="attention-box" aria-label="只读核对结果">
      <strong>
        {task.status === 'blocked' && !task.waitingForPrerequisite
          ? 'Bot 已确认前提未满足'
          : 'Bot 已记录核对结果'}
      </strong>
      <p className="full-text">{message}</p>
    </section>
  );
}

export function LinkedTaskContent({
  w,
  detail,
  link,
  close,
  onReturn,
}: {
  w: WorkspaceState;
  detail: Detail;
  link: Exclude<WorkLink, { kind: 'task' }>;
  close: () => void;
  onReturn?: () => void;
}) {
  const { task, result, deliveredResult } = detail;
  if (link.kind === 'question') {
    const question = detail.attentions.find(
      (a) => a.id === link.attentionId && a.taskId === task.id && a.kind === 'input',
    );
    const current =
      task.id === link.taskId && question?.taskRevision === task.taskRevision
        ? question
        : undefined;
    return (
      <>
        <TaskDetailHeader
          w={w}
          detail={detail}
          close={close}
          controls={false}
          onReturn={onReturn}
        />
        {current &&
        (current.state === 'responding' ||
          detail.pendingQuestions.some((a) => a.id === current.id)) ? (
          <AttentionBox w={w} detail={detail} attention={current} />
        ) : (
          <p role="status">
            {current?.state === 'resolved'
              ? '这个问题已回答。'
              : '这个问题链接已失效或不属于此任务。'}
          </p>
        )}
      </>
    );
  }
  const linked =
    detail.linkedResult?.id === link.resultId &&
    detail.linkedResult.taskId === link.taskId &&
    task.id === link.taskId
      ? detail.linkedResult
      : undefined;
  const current = !!linked && result?.id === linked.id;
  const newer =
    linked &&
    deliveredResult &&
    deliveredResult.id !== linked.id &&
    deliveredResult.createdAt >= linked.createdAt
      ? deliveredResult
      : undefined;
  return (
    <>
      <TaskDetailHeader
        w={w}
        detail={detail}
        close={close}
        controls={current && task.lifecycle === 'review'}
        onReturn={onReturn}
      />
      {current ? (
        <ResultCard w={w} detail={detail} onReturn={onReturn} view="exact" />
      ) : linked ? (
        <div className="attention-box result">
          <h3>历史成果 · 只读</h3>
          <p role="status">{newer ? '这份成果已被新版替代。' : '这份成果当前不可验收。'}</p>
          <ResultSummary result={linked} />
          <ResultLinks links={linked.links} primaryLink={linked.primaryLink} />
          <ResultReport summary={linked.summary} checks={linked.checks} />
          <ResultFiles result={linked} sessionId={w.sessionId} />
          {newer && (
            <a href={workUrl({ kind: 'result', taskId: task.id, resultId: newer.id })}>
              查看当前交付
            </a>
          )}
          <ResultDeliveryCheck
            w={w}
            result={linked}
            status={detail.linkedChatDelivery}
            onReturn={onReturn}
            historical
          />
        </div>
      ) : (
        <p role="status">这个成果链接无效或不属于此任务。</p>
      )}
      {current && <Progress detail={detail} />}
      {current && detail.model && (
        <ModelHistory
          key={`${w.sessionId}:${task.id}:${result.runId}`}
          api={w.api}
          sessionId={w.sessionId}
          taskId={task.id}
          runId={result.runId}
        />
      )}
      {current && <ChildWaitHistory detail={detail} api={w.api} runId={result.runId} />}
    </>
  );
}

const runLabels: Record<string, string> = {
  queued: '待投递',
  running: '执行中',
  settled: '已收敛',
  failed: '失败',
  cancelling: '正在停止',
  cancelled: '已取消',
  interrupted: '中断',
};
function Progress({ detail }: { detail: Detail | MirrorDetail }) {
  const { task, run, result } = detail,
    progress = detail.progress;
  if (!run && !progress?.worker) return null;
  const currentRun = progress && progress.runId !== run?.id ? null : run;
  const events: MirrorEvent[] = detail.events;
  const legacy = !progress
    ? events.find((e) => e.report?.kind === 'progress' && e.report.runId === run?.id)
    : undefined;
  const worker =
    progress?.worker ??
    (legacy?.report
      ? { summary: legacy.report.summary, at: legacy.createdAt, runId: run?.id }
      : null);
  const accepted =
    progress?.acceptance ??
    (result?.humanAcceptedAt ? { actor: 'user', at: result.humanAcceptedAt } : null);
  return (
    <Section title="任务进度">
      <p className="muted">
        Worker 报告
        {worker && (
          <>
            {' '}
            · {time(worker.at)}
            {worker.runId !== currentRun?.id && ' · 先前执行'}
          </>
        )}
      </p>
      {worker ? (
        <p className="full-text">{worker.summary}</p>
      ) : (
        <p className="muted">当前目标暂无进度报告。</p>
      )}
      {currentRun && (
        <dl>
          <dt>程序记录 · 执行</dt>
          <dd>
            已安排 {time(currentRun.createdAt)}
            {progress?.inputEnteredAt && ` · 输入进入模型 ${time(progress.inputEnteredAt)}`}
            {' · '}
            {currentRun.outcome
              ? runOutcomeLabel(currentRun.outcome)
              : (runLabels[currentRun.state] ?? currentRun.state)}
            {currentRun.finishedAt && ` ${time(currentRun.finishedAt)}`}
          </dd>
          {result && (
            <>
              <dt>程序记录 · 交付</dt>
              <dd>
                {task.deliveredAt !== undefined
                  ? `原聊天链接已确认 ${time(task.deliveredAt)}`
                  : '尚无原聊天交付回执'}
              </dd>
            </>
          )}
          {result && (
            <>
              <dt>程序记录 · 验收</dt>
              <dd>
                {accepted
                  ? `${accepted.actor === 'user' ? '用户' : 'Bot'}接受 ${time(accepted.at)}`
                  : task.lifecycle === 'review'
                    ? resultReviewLabel(task)
                    : '暂无验收记录'}
              </dd>
            </>
          )}
        </dl>
      )}
    </Section>
  );
}

function MirrorTaskContent({
  w,
  detail,
  owner,
  close,
}: {
  w: WorkspaceState;
  detail: MirrorDetail;
  owner: keyof typeof ownerLabel;
  close: () => void;
}) {
  const { task, deliveredResult, chatDelivery } = detail;
  const result = deliveredResult ?? detail.result;
  const reworking =
    !!deliveredResult &&
    task.lifecycle !== 'cancelled' &&
    (deliveredResult.id !== detail.result?.id || task.lifecycle === 'open');
  const heading = reworking
    ? '交付 · 返工中'
    : task.lifecycle === 'review'
      ? requiresHumanAcceptance(task)
        ? '成果 · 待来源端验收'
        : `成果 · ${resultReviewLabel(task)}`
      : task.lifecycle === 'completed'
        ? '成果 · 已接受'
        : '成果记录';
  return (
    <>
      <header className="drawer-head">
        <div className="drawer-title">
          <Tag tone={stageTone(task)}>{stageText(task, true)}</Tag>
          <span className="spacer" />
          <button className="icon" aria-label="关闭任务详情" onClick={close}>
            ✕
          </button>
        </div>
        <h2 className="detail-goal clamp">{task.goal}</h2>
        <p className="caption">
          {ownerLabel[owner]} 创建 · 只读 · 更新 {time(task.updatedAt)}
        </p>
      </header>
      <Progress detail={detail} />
      {result && (
        <div className="attention-box result">
          <h3>{heading}</h3>
          <ResultSummary result={result} />
          <ResultLinks links={deliveredResult?.links} primaryLink={deliveredResult?.primaryLink} />
          {!reworking && result.id === detail.result?.id && chatDelivery && (
            <p className="muted">{deliveryLabels[chatDelivery]}</p>
          )}
          <ResultReport summary={result.summary} checks={result.checks} />
          {result.humanAcceptedAt !== null && (
            <p className="muted">人工接受于 {time(result.humanAcceptedAt)}</p>
          )}
          {result.fileCount > 0 && (
            <p className="muted">已报告 {result.fileCount} 份文件，请在创建端打开或下载附件。</p>
          )}
          {result.id === detail.result?.id && detail.progress?.reload && (
            <ResultLoadReceipt
              host={`创建端 ${ownerLabel[owner]}`}
              resultId={result.id}
              receipt={detail.progress.reload}
            />
          )}
        </div>
      )}
      <TaskDefinition w={w} detail={detail} />
      <Audit detail={detail} readOnly />
    </>
  );
}

/** Task detail as a drawer over the work list; Esc or the backdrop closes it. */
export function TaskDrawer({
  w,
  compact,
  onReturn,
}: {
  w: WorkspaceState;
  compact: boolean;
  onReturn?: () => void;
}) {
  const detail = w.detail,
    close = () => {
      w.deselect();
      w.setForm(null);
      w.setError('');
    };
  const linked = w.link?.kind === 'task' ? undefined : w.link;
  const separateReview =
    !!detail?.deliveredResult && detail.deliveredResult.id !== detail.result?.id;
  const resultBeforeProgress = !!detail?.result && !separateReview && canReviewResult(detail.task);
  const linkedContent = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (linked && detail) linkedContent.current?.focus({ preventScroll: true });
  }, [linked, detail?.task.id]);
  useEffect(() => {
    if (!w.selected) return;
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) close();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [w.selected]);
  if (!w.selected) return null;
  return (
    <>
      {!compact && <div className="sb-backdrop" onClick={close} aria-hidden />}
      <aside
        className={`sb sb-drawer ${compact ? 'sb-compact' : ''}`}
        aria-label="任务详情"
        role="dialog"
      >
        {w.mirrorDetail && w.mirror ? (
          <div className="drawer-body task-detail">
            <MirrorTaskContent w={w} detail={w.mirrorDetail} owner={w.mirror.owner} close={close} />
          </div>
        ) : !detail ? (
          <div className="drawer-body">
            <div className="drawer-title">
              <span className="spacer" />
              {onReturn && (
                <button className="small" onClick={onReturn}>
                  ← 返回聊天
                </button>
              )}
              <button className="icon" aria-label="关闭任务详情" onClick={close}>
                ✕
              </button>
            </div>
            {w.missingLink ? (
              <p role="alert">链接中的任务不属于当前 Bot 或已不可用。</p>
            ) : w.connectionError ? (
              <p role="alert">{w.connectionError}</p>
            ) : (
              <>
                <div className="skeleton" />
                <div className="skeleton" />
              </>
            )}
          </div>
        ) : (
          <div className="drawer-body task-detail">
            {w.error && (
              <p role="alert" className="notice error">
                {w.error}
              </p>
            )}
            {linked ? (
              <div ref={linkedContent} tabIndex={-1}>
                <LinkedTaskContent
                  w={w}
                  detail={detail}
                  link={linked}
                  close={close}
                  onReturn={onReturn}
                />
              </div>
            ) : (
              <>
                <TaskDetailHeader
                  w={w}
                  detail={detail}
                  close={close}
                  onReturn={onReturn}
                  recoveryPanel={!!detail.recovery?.worker}
                />
                {detail.recovery && (
                  <RecoveryPanel
                    w={w}
                    detail={detail}
                    recovery={detail.recovery}
                    key={`${detail.task.id}:${detail.task.rowVersion}:${detail.recovery.attentionId}:${detail.binding?.generation}`}
                  />
                )}
                {detail.lateJobPriorEffects && (
                  <p className="notice">{detail.lateJobPriorEffects}</p>
                )}
                {!detail.stage && <RecoveryFinding detail={detail} />}
                <TaskStages
                  task={detail.task}
                  current={detail.stage}
                  history={detail.stages ?? []}
                  release={detail.gitLabRelease}
                />
                <Attentions w={w} detail={detail} />
                <CurrentChildWaits detail={detail} api={w.api} online={w.online} />
                {!resultBeforeProgress && <Progress detail={detail} />}
                <ResultCard w={w} detail={detail} onReturn={onReturn} />
                {resultBeforeProgress && <Progress detail={detail} />}
                {separateReview && (
                  <ResultCard w={w} detail={detail} onReturn={onReturn} view="pending-review" />
                )}
                <ChildWaitHistory detail={detail} api={w.api} />
                {detail.model && detail.run && (
                  <ModelHistory
                    key={`${w.sessionId}:${detail.task.id}:${detail.run.id}`}
                    api={w.api}
                    sessionId={w.sessionId}
                    taskId={detail.task.id}
                    runId={detail.run.id}
                  />
                )}
                <WorkdirCard w={w} detail={detail} />
                {w.form === 'edit' ? (
                  <TaskForm
                    key={detail.task.id}
                    task={detail.task}
                    busy={w.locked}
                    cancel={() => w.setForm(null)}
                    submit={(data) =>
                      w.mutate('task.revise', { ...data, id: detail.task.id }, () =>
                        w.setForm(null),
                      )
                    }
                  />
                ) : (
                  <TaskDefinition w={w} detail={detail} />
                )}
                <InputState detail={detail} />
                <SessionControls w={w} detail={detail} />
                <MoreActions w={w} detail={detail} />
                <Audit detail={detail} />
              </>
            )}
          </div>
        )}
      </aside>
    </>
  );
}
