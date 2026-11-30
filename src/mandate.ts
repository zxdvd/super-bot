import { AppError, requiredText } from './model.ts';
import { readStageCondition, type StageCondition, type StageObservation } from './work-stage.ts';

export const MANDATE_ACTIONS = ['read', 'edit', 'test', 'open-review'] as const;
export type MandateCharter = {
  goal: string;
  criteria: string[];
  repositories: string[];
  actions: string[];
  boundaries: string;
  humanReview: boolean;
  deliverEach: boolean;
};

export type MandateState = 'active' | 'paused' | 'completed' | 'closed';
export type MandateListItem = {
  id: string;
  goal: string;
  state: MandateState;
  revision: number;
  rowVersion: number;
  needsOwner: boolean;
  wait: { condition?: StageCondition; checkAt: number | null } | null;
};

export function invalidMandate(message: string): never {
  throw new AppError('mandate-invalid', message);
}

export function objectValue(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return invalidMandate('需要结构化的委托参数。');
  return value as Record<string, unknown>;
}

export function textList(value: unknown, field: string, empty = false): string[] {
  if (!Array.isArray(value) || (!empty && !value.length) || value.length > 40)
    return invalidMandate(`请提供有效的${field}列表。`);
  const items = value.map((item) => requiredText(item, field, 2000));
  if (new Set(items).size !== items.length) return invalidMandate(`${field}含有重复项。`);
  return items;
}

export function readCharter(value: unknown): MandateCharter {
  const v = objectValue(value);
  const actions = textList(v.actions, '允许动作');
  if (!actions.every((a) => MANDATE_ACTIONS.some((allowed) => allowed === a)))
    return invalidMandate('委托含有不支持的自主动作。');
  for (const key of ['humanReview', 'deliverEach'])
    if (v[key] !== undefined && typeof v[key] !== 'boolean')
      return invalidMandate('无效的验收或交付方式。');
  return {
    goal: requiredText(v.goal, '委托目标'),
    criteria: textList(v.criteria, '完成条件'),
    repositories: textList(v.repositories, '仓库'),
    actions,
    boundaries: requiredText(v.boundaries, '授权边界'),
    humanReview: v.humanReview === true,
    deliverEach: v.deliverEach === true,
  };
}

export const operations = [
  'create_task',
  'wait',
  'ask_owner',
  'finish',
  'keep',
  'continue_task',
] as const;
export type Decision = {
  action: (typeof operations)[number];
  reason: string;
  criteria: string[];
  evidence: string[];
  goal?: string;
  reviewUrl?: string;
  acceptance?: string;
  repositories?: string[];
  actions?: string[];
  condition?: StageCondition;
  checkAt?: number;
  requireCommit?: boolean;
  failureResponse?: 'diagnose' | 'correct';
  targetId?: string;
  stageRunId?: string;
  expectedTaskVersion?: number;
  conclusions?: { criterion: string; resultId: string; finding: string }[];
};
export function readDecision(input: unknown): Decision {
  const v = objectValue(input);
  const action = operations.find((a) => a === v.action);
  if (!action) return invalidMandate('未知的委托决定。');
  const d: Decision = {
    action,
    reason: requiredText(v.reason, '判断依据'),
    criteria: textList(v.criteria, '判据'),
    evidence: textList(v.evidence ?? [], '依据编号', true),
  };
  if (action === 'create_task')
    Object.assign(d, {
      goal: requiredText(v.goal, 'Task 目标'),
      acceptance: requiredText(v.acceptance, 'Task 验收条件'),
      repositories: textList(v.repositories, '仓库'),
      actions: textList(v.actions, '动作'),
    });
  if (action === 'create_task' && v.reviewUrl !== undefined)
    d.reviewUrl = requiredText(v.reviewUrl, '评审链接', 2000);
  if (v.failureResponse === 'diagnose' || v.failureResponse === 'correct')
    d.failureResponse = v.failureResponse;
  if (action === 'wait') {
    d.goal = requiredText(v.goal, '满足条件后的下一步');
    if (v.condition !== undefined) d.condition = readStageCondition(v.condition);
    if (v.checkAt !== undefined) {
      if (typeof v.checkAt !== 'number' || !Number.isSafeInteger(v.checkAt) || v.checkAt <= 0)
        return invalidMandate('复查时间必须是毫秒时间戳。');
      d.checkAt = v.checkAt;
    }
    if (!d.condition && !d.checkAt) return invalidMandate('等待需要确切外部对象或复查时间。');
    d.requireCommit =
      v.requireCommit === undefined
        ? d.condition?.kind === 'gitlab-merge'
        : v.requireCommit === true;
  }
  if (action === 'keep' || action === 'continue_task')
    d.targetId = requiredText(v.targetId, '当前工作编号');
  if (action === 'continue_task') {
    d.stageRunId = requiredText(v.stageRunId, '阶段 Run 编号');
    if (typeof v.expectedTaskVersion !== 'number' || !Number.isSafeInteger(v.expectedTaskVersion))
      return invalidMandate('需要原 Task 的当前版本。');
    d.expectedTaskVersion = v.expectedTaskVersion;
    d.goal = requiredText(v.goal, '原阶段下一步');
  }
  if (action === 'finish') {
    if (!Array.isArray(v.conclusions) || v.conclusions.length !== d.criteria.length)
      return invalidMandate('缺少逐项结论。');
    d.conclusions = v.conclusions.map((c) => {
      const x = objectValue(c);
      return {
        criterion: requiredText(x.criterion, '判据'),
        resultId: requiredText(x.resultId, '成果编号'),
        finding: requiredText(x.finding, '结论'),
      };
    });
  }
  return d;
}

export type MandateWait = {
  id: string;
  mandateId: string;
  planVersion: number;
  checkAt: number;
  data: Decision;
  failures: number;
};
export type MandateObservation = StageObservation & { commit?: string };
