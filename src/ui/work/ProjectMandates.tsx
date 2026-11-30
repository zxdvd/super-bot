import type { MandateState } from '../../mandate.ts';
import { stageConditionText } from '../../work-stage.ts';
import { Section, Tag } from '../kit.tsx';
import { time } from './format.ts';
import type { WorkspaceState } from './useWorkspace.ts';

export const mandateStateLabel: Record<MandateState, string> = {
  active: '进行中',
  paused: '已暂停',
  completed: '已完成',
  closed: '已关闭',
};

function MandateList({ w, inbox }: { w: WorkspaceState; inbox?: boolean }) {
  const { items: data, error } = w.mandates ?? {};
  const active = data?.filter((mandate) => mandate.state === 'active') ?? [];
  const items = inbox ? active : [...active, ...(data?.filter((m) => m.state !== 'active') ?? [])];
  if (inbox && !items.length && !error) return null;
  const title = inbox ? '进行中的项目委托' : '项目委托';
  return (
    <section className="card" aria-label={title}>
      <header className="group-head">
        <h3>{title}</h3>
        {data && <span className="count">{items.length}</span>}
      </header>
      {error && (
        <p className="group-empty muted" role="status">
          暂时无法读取项目委托 · {error}
        </p>
      )}
      {!data && !error && <div className="skeleton" />}
      {data && !items.length && !error && (
        <p className="group-empty muted">
          在 Bot 聊天里委托一个有完成条件的项目后，可以在这里跟进。
        </p>
      )}
      {items.map((mandate) => {
        const { id, goal, state, wait, needsOwner } = mandate;
        const label = needsOwner
          ? '需要你'
          : wait
            ? wait.condition
              ? '等待外部条件'
              : '等待复查'
            : mandateStateLabel[state];
        return (
          <button key={id} className="task" type="button" onClick={() => w.selectMandate(id)}>
            <span className="task-top">
              <strong className="task-goal">{goal}</strong>
              <Tag tone={needsOwner ? 'attention' : state === 'active' ? 'info' : 'neutral'}>
                {label}
              </Tag>
            </span>
            {wait && (
              <span className="task-meta wrap">
                {wait.condition && <span>条件 · {stageConditionText(wait.condition)}</span>}
                {wait.checkAt && <span>下次检查 · {time(wait.checkAt)}</span>}
              </span>
            )}
          </button>
        );
      })}
    </section>
  );
}

function MandateDetailView({ w }: { w: WorkspaceState }) {
  const { detail: data, error } = w.mandates ?? {};
  const open = data?.items.filter((item) => item.state === 'open') ?? [];
  const active = data?.state === 'active';
  return (
    <section className="card" aria-label="项目委托详情">
      <header className="group-head">
        <button className="small" type="button" onClick={() => w.selectMandate('')}>
          ← 项目委托
        </button>
        {data && <Tag tone={active ? 'info' : 'neutral'}>{mandateStateLabel[data.state]}</Tag>}
      </header>
      {error && (
        <p className="group-empty muted" role="status">
          {error}
        </p>
      )}
      {!data && !error && <div className="skeleton" />}
      {data?.botId === w.botId && data.id === w.mandateId && (
        <div className="card-body">
          <h2>{data.charter.goal}</h2>
          {data.decisions[0] && (
            <p className="muted full-text">最近安排 · {data.decisions[0].decision.reason}</p>
          )}
          {active && data.pending && (
            <p role="status">
              待 Bot 核对下一步{data.pending.issue ? ` · ${data.pending.issue}` : ''}
            </p>
          )}
          {open.map(({ id, kind, data: plan, observation, nextCheckAt }) => {
            if (kind === 'question')
              return (
                <Section key={id} title="需要你决定">
                  <p className="full-text">{plan.reason}</p>
                  <p className="muted">在原 Bot 聊天里回复。</p>
                </Section>
              );
            if (kind !== 'wait') return null;
            return (
              <Section key={id} title={plan.condition ? '等待外部条件' : '等待复查'}>
                {plan.condition && <p>条件 · {stageConditionText(plan.condition)}</p>}
                {observation && <p className="muted full-text">{observation.detail}</p>}
                {active && nextCheckAt && <p className="muted">下次检查 · {time(nextCheckAt)}</p>}
                <dl>
                  <dt>条件满足后</dt>
                  <dd>{plan.goal}</dd>
                </dl>
              </Section>
            );
          })}
          {active && data.conclusion && data.charter.humanReview && (
            <p className="attention-box">请在原 Bot 聊天签收本版项目结论。</p>
          )}
          <Section title={data.conclusion ? '项目结论' : '完成条件'}>
            <ul>
              {data.charter.criteria.map((criterion) => {
                const finding = data.conclusion?.conclusions?.find(
                  (c) => c.criterion === criterion,
                )?.finding;
                return (
                  <li key={criterion}>
                    {criterion}
                    {finding && <p className="full-text">{finding}</p>}
                  </li>
                );
              })}
            </ul>
          </Section>
          <Section title="相关任务">
            {!data.children.length && <p className="muted">尚未安排任务。</p>}
            {data.children.map((task) => (
              <div className="path" key={task.id}>
                <button className="small" type="button" onClick={() => w.select(task.id)}>
                  {task.goal}
                </button>
                <Tag>
                  {
                    { open: '未结束', review: '待验收', completed: '已完成', cancelled: '已取消' }[
                      task.lifecycle
                    ]
                  }
                </Tag>
                {task.result && (
                  <button
                    className="small"
                    type="button"
                    onClick={() =>
                      w.select(task.id, {
                        kind: 'result',
                        taskId: task.id,
                        resultId: task.result!.id,
                      })
                    }
                  >
                    查看成果
                  </button>
                )}
              </div>
            ))}
          </Section>
        </div>
      )}
    </section>
  );
}

export function ProjectMandates({ w, inbox }: { w: WorkspaceState; inbox?: boolean }) {
  return !inbox && w.mandateId ? <MandateDetailView w={w} /> : <MandateList w={w} inbox={inbox} />;
}
