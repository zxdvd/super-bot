/** Values crossing the product/host boundary; no DSH or UI types. */
import type { WorkdirRequest, WorkdirInfo } from './workdir.ts';
import type { ClusterProbe, PriorTools, ProbeResult } from './read-only-recovery.ts';
import type { WorkStage } from './work-stage.ts';
import type { ReleaseReceipt } from './gitlab-release.ts';
export type { WorkdirRequest, WorkdirInfo };
export interface WorkspaceStatus {
  product: 'Super Bot';
  version: string;
  runtime: string;
  sqliteVersion: string;
  journalMode: string;
  startedAt: number;
  configWarnings?: string[];
  mirrorIssue?: string;
}

export class AppError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface Bot {
  id: string;
  name: string;
  instructions: string;
  configRevision: number;
  managerSessionId: string | null;
  createdAt: number;
  materials: ReferenceInfo[];
}
export const DEFAULT_BOT_RUNNING_TASKS = 5;

export interface BotCapacity {
  maxRunningTasks: number | null;
  botLimit: number;
  botHeld: number;
}
export interface ReferenceInfo {
  path: string;
  sha256: string;
  bytes: number;
}
export interface ReferenceMaterial extends ReferenceInfo {
  text: string;
}
export interface TaskBotContext {
  instructions: string;
  materials: ReferenceMaterial[];
  workConvention?: { source: 'default' | 'override'; text: string };
}
export type Lifecycle = 'open' | 'review' | 'completed' | 'cancelled';
export type ControlMode = 'auto' | 'paused' | 'manual';
export type TaskCloseRequest = {
  id: string;
  taskRevision: number;
  runId: string | null;
  activeRun: boolean;
  blocker?: { code: string; message: string };
};
export type WorkActivity = 'working' | 'attention' | 'review';
export type BotWorkSummary = {
  id: string;
  name: string;
  sessionId: string | null;
  working: number;
  attention: number;
  review: number;
};

export interface Task {
  reviewFollowUp?: 'reading' | 'waiting' | 'pending' | 'unavailable' | 'stale';
  mandateId?: string | null;
  id: string;
  botId: string;
  goal: string;
  scope: string;
  acceptance: string;
  reviewPolicy: 'human' | 'bot';
  lifecycle: Lifecycle;
  controlMode: ControlMode;
  taskRevision: number;
  rowVersion: number;
  sessionId: string | null;
  createdAt: number;
  updatedAt: number;
  status:
    | 'unscheduled'
    | 'needs-input'
    | 'approval'
    | 'paused'
    | 'manual'
    | 'completed'
    | 'cancelled'
    | 'review'
    | 'queued'
    | 'running'
    | 'stopping'
    | 'recovery'
    | 'blocked';
  /** Next actor from the ledger, supplied by work view queries. */
  activity?: WorkActivity | null;
  activityReason?: 'delivery' | 'review';
  activityQuestion?: string;
  managerReviewed?: boolean;
  blockingAttention?: 'input' | 'approval' | 'recovery' | null;
  lastRunOutcome?: RunOutcome;
  /** The Worker ended with a blocker and no concrete action is assigned to the owner. */
  waitingForPrerequisite?: true;
  stageState?: WorkStage['state'];
  deliveredAt?: number;
  botConfigRevision: number;
  /** What the Bot asked for when creating the task; null means the configured default. */
  workdirRequest?: WorkdirRequest | null;
}
export const RESULT_FRESH_MS = 3 * 24 * 3600 * 1000;
export const TEST_TASK_PREFIX = '【测试】';
export const isTestTask = (task: Pick<Task, 'goal'>): boolean =>
  task.goal.startsWith(TEST_TASK_PREFIX);

export interface TaskPage {
  items: Task[];
  total: number;
  offset: number;
  limit: number;
  snapshotVersion: number;
  counts: { all: number; open: number; review: number; completed: number; cancelled: number };
}
export type TaskInboxPage = TaskPage & { truncated: boolean; reviewTotal: number };
export interface NewBot {
  name: string;
  instructions: string;
  referencePaths?: string[];
}
export function botDraft(input: NewBot): NewBot {
  const paths = input.referencePaths ?? [];
  if (!Array.isArray(paths) || paths.length > 4)
    throw new AppError('invalid-input', '最多指定四份本地参考文本。');
  const referencePaths = [
    ...new Set(paths.map((path) => requiredText(path, '参考文本路径', 2000))),
  ];
  return {
    name: requiredText(input.name, 'Bot 名称', 80),
    instructions: requiredText(input.instructions, 'Bot 职责'),
    ...(referencePaths.length ? { referencePaths } : {}),
  };
}
export interface NewTask {
  botId: string;
  goal: string;
  scope: string;
  acceptance: string;
  reviewPolicy?: Task['reviewPolicy'];
  startPaused?: boolean;
  workdir?: WorkdirRequest;
}
export interface Binding {
  id: string;
  taskId: string;
  generation: number;
  taskRevision: number;
  requestedSessionId: string;
  sessionId: string | null;
  cwd: string;
  state: 'creating' | 'ready' | 'recovery' | 'released';
  createdAt: number;
  workdir?: WorkdirInfo | null;
}
export interface ExistingSessionGrant {
  taskId: string;
  expectedRowVersion: number;
  sessionId: string;
  cwd: string;
  fullHistoryApproved: boolean;
  directoryApproved: boolean;
  source?: ChatSource;
}
export interface ExistingSessionPreview {
  sessionId: string;
  cwd: string;
  quiet: boolean;
  reason: string;
}
export interface ManagerBinding {
  id: string;
  botId: string;
  generation: number;
  configRevision: number;
  requestedSessionId: string;
  sessionId: string | null;
  cwd: string;
  state: 'creating' | 'ready' | 'recovery' | 'released';
  createdAt: number;
}
export interface ManagerEvent {
  id: string;
  taskId: string | null;
  payload: string;
  state: string;
  createdAt: number;
}
export interface NotificationReceiptStart {
  origin?: string;
  sessionId: string;
  managerId: string;
  seq: number;
}
export type ChatDeliveryStatus = {
  state: 'awaiting-review' | 'pending' | 'uncertain' | 'delivered' | 'handled';
  reason?: string;
};
export type UncertainDelivery = {
  id: string;
  taskId: string;
  taskGoal: string;
  resultId: string;
  reason: string;
  sessionId: string | null;
  at: number;
  turn?: number;
};
export type ReloadReceipt = {
  resultId: string;
  build: string;
  from: string;
  to: string;
  pid: number;
  at: number;
};
export type TaskProgress = {
  worker: { runId: string; summary: string; at: number } | null;
  runId: string | null;
  inputEnteredAt: number | null;
  acceptance: { actor: 'user' | 'bot'; at: number } | null;
  reload: ReloadReceipt | null;
};
export type RunOutcome = 'blocked' | 'failed';
export const settledRunOutcome = (kind: unknown): RunOutcome | undefined =>
  kind === 'blocked' || kind === 'failed' ? kind : undefined;

export interface Run {
  id: string;
  taskId: string;
  bindingId: string;
  sessionId: string;
  taskRevision: number;
  generation: number;
  inputId: string;
  state: 'queued' | 'running' | 'settled' | 'failed' | 'cancelling' | 'cancelled' | 'interrupted';
  createdAt: number;
  finishedAt: number | null;
  note: string;
}
export type RunDetail = Run & { outcome?: RunOutcome };
export interface RunInput {
  id: string;
  taskId: string;
  kind: string;
  content: string;
  state: string;
  messageId: string | null;
  messageJson: string | null;
  attentionId: string | null;
  createdAt: number;
}
export type WorkerPriorInput = Pick<RunInput, 'id' | 'content' | 'messageId'> & {
  kind: 'answer' | 'rework' | 'continuation';
  order: number;
  createdAt?: number;
  priorDirections?: string[];
};

export interface ModelRoute {
  provider: string;
  model: string;
  reasoningEffort: string | null;
}
export type WorkerModelPlan = ModelRoute &
  (
    | { source: 'role-override' | 'native-selection' | 'host-default' }
    | { source: 'manager-inheritance'; sourceSessionId: string }
  );
export interface ActualModelRequest extends ModelRoute {
  turn: number;
  step: number;
  eventSeq: number;
  headerSeq: number | null;
  evidence: 'assistant/message' | 'assistant/attempt';
}
export interface RunModels {
  runId: string;
  sessionId: string;
  createdAt: number;
  expected: WorkerModelPlan | null;
  actual: ActualModelRequest[];
}
export interface WorkerModelPreview {
  current: ModelRoute | null;
  expected: WorkerModelPlan | null;
}
export interface TaskModelHistory {
  taskId: string;
  runs: RunModels[];
}
export interface ChildWaitMember {
  nativeRunId: string;
  childId: string;
  parentSessionId: string;
  sessionId: string | null;
  startedAt: number;
  endedAt: number | null;
  stopReason: string | null;
}
export interface RunChildWait {
  id: string;
  runId: string;
  turn: number;
  startSeq: number;
  inputSeq: number;
  source: 'ready' | 'turn-stopping';
  startedAt: number;
  endedAt: number | null;
  outcome: 'waiting' | 'checking' | 'converged' | 'clear' | 'cancelled' | 'unknown';
  pendingCount: number | null;
  children: ChildWaitMember[];
}
export type ChildWaitDetail = RunChildWait & { elapsedMs: number | null };

export interface Evidence {
  path: string;
  sha256: string;
  bytes: number;
}
export type DeliveryLinks = Record<string, string>;
export type DeliveryArtifacts = { links: DeliveryLinks; primaryLink?: string };
export type ChatDelivery = DeliveryArtifacts & {
  taskId: string;
  resultId: string;
  nativeDelivery?: true;
  deliveryText?: string;
};
export interface WorkReport {
  reviewHandled?: string[];
  kind: 'progress' | 'stage' | 'waiting' | 'ready' | 'blocked' | 'failed';
  summary: string;
  checks?: string;
  evidence?: Evidence[];
  requestedFiles?: string[];
  links?: DeliveryLinks;
  primaryLink?: string;
  stage?: string;
  evidenceRef?: string;
}
export interface Result {
  id: string;
  runId: string;
  taskId: string;
  taskRevision: number;
  summary: string;
  checks: string;
  evidence: Evidence[];
  createdAt: number;
  humanAcceptedAt: number | null;
}
export interface DeliveredResult extends Result, DeliveryArtifacts {
  deliveredAt: number;
  deliveryText?: string;
}
export interface Attention {
  id: string;
  taskId: string;
  kind: 'input' | 'approval' | 'review' | 'recovery';
  question: string;
  taskRevision: number;
  state: 'open' | 'responding' | 'resolved' | 'stale';
  createdAt: number;
}

export function requiresHumanAcceptance(task: Task): boolean {
  return (
    task.lifecycle === 'review' && (task.reviewPolicy === 'human' || task.managerReviewed === true)
  );
}

export function taskStatus(
  task: Pick<Task, 'lifecycle' | 'controlMode' | 'scope' | 'acceptance'>,
): Task['status'] {
  if (task.lifecycle === 'completed' || task.lifecycle === 'cancelled') return task.lifecycle;
  if (!task.scope || !task.acceptance) return 'needs-input';
  if (task.controlMode === 'paused' || task.controlMode === 'manual') return task.controlMode;
  return task.lifecycle === 'review' ? 'review' : 'unscheduled';
}

export function requiredText(value: unknown, label: string, max = 10000): string {
  if (typeof value !== 'string' || !value.trim())
    throw new AppError('invalid-input', `请填写${label}。`);
  const text = value.trim();
  if (text.length > max) throw new AppError('invalid-input', `${label}不能超过 ${max} 字符。`);
  return text;
}
export function optionalText(value: unknown, label: string, max = 10000): string {
  if (value === '' || value === undefined) return '';
  return requiredText(value, label, max);
}

/** Actual host user input supplied by the adapter, never model arguments.
 * A single message retains its original shape. For a multi-message turn, the top-level
 * identity is the latest message; text is complete and messages preserves each source.
 */
export interface ChatSource {
  sessionId: string;
  messageId: string;
  seq: number;
  text: string;
  messages?: { messageId: string; seq: number; text: string }[];
}

export type WorkerSupplement = Pick<ChatSource, 'sessionId' | 'messageId' | 'text'> & {
  id: string;
  createdAt: number;
};

export type RecoveryDirection = {
  id: string;
  source: ChatSource;
  mode: 'read-only' | 'authorized-work';
};
export type RecoveryDirectionChange = { kind: 'replace' | 'revoke'; ids?: string[] };
export type RecoveryDirectionStatus =
  | 'recorded'
  | 'next-run'
  | 'queued'
  | 'entered'
  | 'delivery-unknown'
  | 'discarded'
  | 'revoked'
  | 'archived';
export interface RecoveryInstruction {
  id: string;
  source: ChatSource;
  taskRevision: number;
  priorRunId: string;
  mode?: RecoveryDirection['mode'];
  priorDirection?: ChatSource;
  directions?: RecoveryDirection[];
  change?: { kind: RecoveryDirectionChange['kind']; removedIds: string[] };
  stageRunId?: string;
  runId?: string;
}
export interface RecoveryWorkContext {
  priorRelease?: Pick<ReleaseReceipt, 'url' | 'state'>;
  priorRunId: string;
  mode: NonNullable<RecoveryInstruction['mode']>;
  priorDirection?: string;
  priorDirections?: { id: string; text: string }[];
  directionIds?: string[];
  priorReport?: Pick<WorkReport, 'kind' | 'summary' | 'checks'>;
  priorCheck?: ProbeResult;
  observations?: { probe: ClusterProbe; result: ProbeResult }[];
  priorReadQueries?: PriorTools['queries'];
  lateJobs?: string[];
  priorProgress?: string;
  effectUncertain: boolean;
  priorEffectUncertainty?: string;
  probes: ClusterProbe[];
}

/** Why a prepared task is waiting and which earlier task is entitled to the slot, if known. */
export interface DispatchWait {
  code: 'capacity';
  scope: 'bot';
  holderTaskId: string | null;
  holderGoal: string | null;
}

export interface RecoveryContinuation {
  attentionId: string;
  bindingId: string;
  expectedBindingGeneration: number;
}
export type RecoveryInputKind = 'human' | 'task' | 'job-result' | 'child-result' | 'other';
export interface RecoveryInput {
  queue: 'next-turn' | 'next-step';
  kind: RecoveryInputKind;
  count: number;
}
export interface RecoveryDetail {
  attentionId: string | null;
  canContinue: boolean;
  worker: { sessionId: string; status: string | null; inputs: RecoveryInput[] | null } | null;
  jobs: { id: string; sessionId: string; status: string; label?: string }[] | null;
  subtree: {
    state: 'active' | 'clear' | 'unknown';
    children: { sessionId: string; status: string }[];
  };
}

/** Immutable process-observed boundary; quiet is evidence from the original process, not a fresh Job list. */
export interface RunTurn {
  runId: string;
  turn: number | null;
  startSeq: number | null;
  inputSeq: number | null;
  endSeq: number | null;
  endKind: string | null;
  quiet: number;
  reportId: string | null;
}
export type LateJobProof = {
  jobs: {
    id: string;
    registeredSeq: number;
    settledSeq: number;
    noticeSeq: number;
    consumedEndSeq: number;
  }[];
  lastSeq: number;
};
export type LateJobRecovery = {
  ids: string[];
  rowVersion: number;
  deadline: number;
  instructionId?: string;
} & (
  | { state: 'waiting'; terminalObserved?: boolean }
  | { state: 'blocked'; reason: string }
  | { state: 'ready'; proof: LateJobProof }
  | { state: 'continued'; proof: LateJobProof; nextRunId: string }
);
