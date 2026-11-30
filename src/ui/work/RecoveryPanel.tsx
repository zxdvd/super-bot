import { useState } from 'react';
import type { RecoveryDetail, RecoveryInput, RecoveryInputKind } from '../../model.ts';
import type { Detail } from './types.ts';
import type { WorkspaceState } from './useWorkspace.ts';
import { WorkMarkdown } from './WorkMarkdown.tsx';

const inputLabel: Record<RecoveryInputKind, string> = {
  human: '用户消息',
  task: 'Super Bot 任务输入',
  'job-result': '后台作业结果',
  'child-result': '子 Agent 结果',
  other: '其他原生输入',
};
const statuses: Record<string, string> = {
  idle: '空闲',
  running: '运行中',
  stopping: '停止中',
  completed: '已完成',
  failed: '失败',
  killed: '已停止',
};
type RecoveryJob = NonNullable<RecoveryDetail['jobs']>[number];
const activeJob = (job: RecoveryJob) => job.status === 'running' || job.status === 'stopping';
const isResult = (input: RecoveryInput) =>
  input.kind === 'job-result' || input.kind === 'child-result';

function CurrentRecovery({
  detail,
  recovery,
  jobs,
  pendingResults,
}: {
  detail: Detail;
  recovery: RecoveryDetail;
  jobs: RecoveryJob[];
  pendingResults: RecoveryInput[];
}) {
  const { worker, subtree } = recovery;
  const late = detail.lateJobRecovery;
  const otherInputs = worker?.inputs?.filter((input) => !isResult(input)) ?? [];
  let title: string, status: string;
  if (jobs.length) {
    title = '等待后台 Job 结束';
    status = '宿主等待下列作业收尾，暂缓向原 Worker 派发这项任务。';
  } else if (subtree.state === 'active') {
    title = '等待子 Agent 收尾';
    status = '宿主等待下列子会话或子树清理结束，再核对原 Worker。';
  } else if (
    pendingResults.some((input) => input.queue === 'next-turn') ||
    (late?.state === 'waiting' && late.terminalObserved)
  ) {
    title = '等待原生会话读取结果';
    status = '宿主等待原 Worker 读取结果并留下回执，再核对能否接续。';
  } else if (otherInputs.length) {
    title = '等待原 Worker 处理队列中的输入';
    status = '宿主会先核对已有输入的消费回执，再向原会话派发这项任务。';
  } else if (pendingResults.length) {
    title = '结果待原 Worker 读取';
    status =
      detail.task.controlMode === 'auto'
        ? '结果已排入原生会话。宿主继续核对派发条件，原 Worker 可在接续时读取结果。'
        : '结果已排入原生会话，原 Worker 可在后续执行中读取。';
  } else if (late?.state === 'ready') {
    title = detail.task.controlMode === 'paused' ? '后台接续已暂停' : '准备接续原任务';
    status =
      detail.task.controlMode === 'paused'
        ? '后台结果回执已核对。恢复自动管理后，宿主才会派发。'
        : '后台结果回执已核对，宿主将按当前授权派发。';
  } else if (late?.state === 'blocked') {
    title = '后台回执待核对';
    status = late.reason;
  } else if (late?.state === 'waiting') {
    title = '等待核对 Job 结束回执';
    status = '宿主在核对下列作业的原生结束记录。';
  } else if (worker?.status && worker.status !== 'idle') {
    title = '等待原 Worker 会话空闲';
    status = '原生会话正在活动。宿主会在会话空闲后再核对本任务。';
  } else {
    title = '原轮状态待核对';
    status =
      detail.task.controlMode === 'auto'
        ? '宿主需核对原轮结束、输入与后台活动回执。'
        : '可请 Bot 核对原轮回执，也可在原 Worker 核实后确认。';
  }
  const showTrackedJobs = !jobs.length && late?.state === 'waiting' && subtree.state !== 'active';
  return (
    <>
      <strong>{title}</strong>
      <p>{status}</p>
      {(jobs.length > 0 ||
        subtree.state === 'active' ||
        pendingResults.length > 0 ||
        showTrackedJobs ||
        otherInputs.length > 0) && (
        <dl>
          {jobs.length > 0 && (
            <>
              <dt>当前后台 Job</dt>
              <dd>
                <JobRows jobs={jobs} />
              </dd>
            </>
          )}
          {subtree.state === 'active' && (
            <>
              <dt>当前子树活动</dt>
              <dd>
                {subtree.children.length
                  ? subtree.children.map((child) => (
                      <div key={child.sessionId}>
                        {statuses[child.status] ?? child.status} · <code>{child.sessionId}</code>
                      </div>
                    ))
                  : '原 Worker 的子树仍在清理'}
              </dd>
            </>
          )}
          {pendingResults.length > 0 && (
            <>
              <dt>结果待读取</dt>
              <dd>
                <InputRows inputs={pendingResults} />
              </dd>
            </>
          )}
          {showTrackedJobs && (
            <>
              <dt>跟进中的 Job</dt>
              <dd>
                {late.ids.map((id) => (
                  <div key={id}>
                    <code>{id}</code>
                  </div>
                ))}
              </dd>
            </>
          )}
          {otherInputs.length > 0 && (
            <>
              <dt>已有输入</dt>
              <dd>
                <InputRows inputs={otherInputs} />
              </dd>
            </>
          )}
        </dl>
      )}
    </>
  );
}

function JobRows({ jobs }: { jobs: RecoveryJob[] }) {
  return jobs.map((job) => (
    <div key={`${job.sessionId}:${job.id}`}>
      {statuses[job.status] ?? job.status} · {job.label && <>{job.label} · </>}
      <code>{job.id}</code>
    </div>
  ));
}

function InputRows({ inputs }: { inputs: RecoveryInput[] }) {
  return inputs.map((input) => (
    <div key={`${input.queue}:${input.kind}`}>
      {input.queue === 'next-step' ? '下一步' : '下一轮'} · {inputLabel[input.kind]}（{input.count}
      ）
    </div>
  ));
}
export function RecoveryPanel({
  w,
  detail,
  recovery,
}: {
  w: WorkspaceState;
  detail: Detail;
  recovery: RecoveryDetail;
}) {
  const { attentions, lateJobRecovery: late } = detail;
  const { attentionId, worker, jobs, subtree } = recovery;
  const recoveryItem = attentions.find((item) => item.id === attentionId);
  const automatic = late?.state === 'waiting' || late?.state === 'ready';
  const runningJobs = jobs?.filter(activeJob) ?? [];
  const endedJobs = jobs?.filter((job) => !activeJob(job)) ?? [];
  return (
    <section className="attention-box" aria-label="恢复核对">
      <CurrentRecovery
        detail={detail}
        recovery={recovery}
        jobs={runningJobs}
        pendingResults={worker?.inputs?.filter(isResult) ?? []}
      />
      <details className="advanced">
        <summary>原生状态与历史记录</summary>
        <dl>
          <dt>Worker 会话状态</dt>
          <dd>
            {worker?.status
              ? (statuses[worker.status] ?? worker.status)
              : worker
                ? '当前未加载，状态待确认'
                : '无可确认的当前 Worker'}
          </dd>
          <dt>已结束的 Job</dt>
          <dd>
            {jobs == null ? '状态待确认' : endedJobs.length ? <JobRows jobs={endedJobs} /> : '无'}
          </dd>
          <dt>原生子树</dt>
          <dd>
            {subtree.state === 'unknown'
              ? '完整状态待确认'
              : subtree.state === 'clear'
                ? '未发现活动'
                : '有活动或清理'}
          </dd>
          {recoveryItem && (
            <>
              <dt>恢复记录</dt>
              <dd>
                <WorkMarkdown text={recoveryItem.question} />
              </dd>
            </>
          )}
        </dl>
      </details>
      {worker && (
        <div className="actions">
          <button onClick={() => w.api.botNavigation.openWorker(detail.task, worker.sessionId)}>
            查看原 Worker 会话
          </button>
        </div>
      )}
      {!automatic && attentionId && (
        <ManualRecoveryActions
          w={w}
          detail={detail}
          recovery={recovery}
          attentionId={attentionId}
        />
      )}
    </section>
  );
}

function ManualRecoveryActions({
  w,
  detail,
  recovery,
  attentionId,
}: {
  w: WorkspaceState;
  detail: Detail;
  recovery: RecoveryDetail;
  attentionId: string;
}) {
  const [checked, setChecked] = useState(false);
  const { task, binding, lateJobRecovery: late } = detail;
  const { worker, jobs, subtree } = recovery;
  const busy = Boolean(
    (worker?.status && worker.status !== 'idle') ||
      worker?.inputs?.length ||
      jobs?.some(activeJob) ||
      subtree.state === 'active',
  );
  const disabled = w.locked || !checked || busy;
  const version = { id: task.id, expectedRowVersion: task.rowVersion, acknowledged: true };
  return (
    <>
      <p>
        {late?.state === 'blocked'
          ? '可在原聊天请 Bot 核对缺少的回执。已有可核实的事实时，也可用下方入口。'
          : '如需人工确认，请在原 Worker 核实文件与外部操作回执。宿主会在确认时再次核对当前活动。'}
      </p>
      <label className="check">
        <input
          disabled={w.locked}
          type="checkbox"
          checked={checked}
          onChange={(event) => setChecked(event.target.checked)}
        />
        我已检查，确认可以结束本次尝试
      </label>
      <div className="actions">
        {recovery.canContinue && binding && (
          <button
            className="primary"
            disabled={disabled}
            onClick={() =>
              w.mutate('run.recover-and-continue', {
                ...version,
                requestId: `continue:${task.id}:${task.rowVersion}`,
                attentionId,
                bindingId: binding.id,
                expectedBindingGeneration: binding.generation,
              })
            }
          >
            核对并继续
          </button>
        )}
        <button
          disabled={disabled}
          onClick={() =>
            w.mutate('run.recover', {
              ...version,
              requestId: `recover:${task.id}:${task.rowVersion}`,
            })
          }
        >
          {detail.closeRequest ? '确认核对并关闭任务' : '仅核对并保持暂停'}
        </button>
      </div>
    </>
  );
}
