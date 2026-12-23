/**
 * 测试夹具（仅测试引用）：任务指挥台的跨端数据样例。字段集与后端结构体一致。
 */
import type {
  CommandCenterAgent,
  CommandCenterProject,
  CommandCenterStep,
  DispatcherTurn,
  LeadInfo,
  PlanRevisionSummary,
  PlanStep,
  ProgressSnippet,
  RequestRecord,
  StepInfo,
  TaskBatch,
  TaskDetail,
  TaskEvent,
  TaskListItem,
} from "../types";

const T0 = 1_764_400_000_000;

export const makeTask = (overrides: Partial<TaskListItem> = {}): TaskListItem => ({
  id: "task-1",
  title: "给登录页加验证码",
  goal: "给登录页加图形验证码\n并补上测试",
  acceptance: "登录必须先过验证码",
  project_scope: [],
  tier: "full_auto",
  status: "active",
  dispatcher_agent_id: "jishu-self",
  dispatcher_provider: "zhipu",
  dispatcher_model: "glm-5.3",
  dispatcher_session_id: null,
  executor_agent_id: "jishu-self",
  executor_provider: null,
  executor_model: null,
  executor_mode: "unified",
  plan_summary: null,
  auto_run: false,
  plan_revision: 1,
  last_plan_issue: null,
  worktree_mode: false,
  integration_branch: null,
  created_at: T0,
  updated_at: T0,
  finished_at: null,
  total_steps: 2,
  completed_steps: 0,
  running_steps: 1,
  attention_steps: 0,
  project_paths: [],
  batch_count: 1,
  ...overrides,
});

export const makeStep = (overrides: Partial<CommandCenterStep> = {}): CommandCenterStep => ({
  id: "task-1-s1",
  task_id: "task-1",
  position: 1,
  batch_no: 1,
  title: "写验证码组件",
  instruction: "实现验证码组件并接入登录页",
  project_path: "D:\\work\\jishu-hub",
  depends_on: [],
  agent_id: null,
  status: "running",
  attempt: 1,
  rework_rounds: 0,
  session_id: "sess-1",
  result_summary: null,
  error: null,
  attention: "none",
  suspected_stuck: false,
  stuck_since: null,
  last_progress_at: T0,
  started_at: T0,
  finished_at: null,
  created_at: T0,
  updated_at: T0,
  recent_progress: [],
  executor_model: null,
  provider: null,
  model: null,
  stop_note: null,
  lease_token: null,
  lease_at: null,
  worktree_path: null,
  worktree_branch: null,
  base_commit: null,
  worktree_group: null,
  lease_owner: null,
  session_from: null,
  role_tag: null,
  ...overrides,
});

export const makeProgress = (overrides: Partial<ProgressSnippet> = {}): ProgressSnippet => ({
  at: T0,
  kind: "text",
  text: "正在读登录页的代码",
  ...overrides,
});

export const makeEvent = (overrides: Partial<TaskEvent> = {}): TaskEvent => ({
  seq: 1,
  task_id: "task-1",
  step_id: null,
  at: T0,
  kind: "task_created",
  text: "任务已创建",
  ...overrides,
});

export const makeRequest = (overrides: Partial<RequestRecord> = {}): RequestRecord => ({
  id: "req-1",
  task_id: "task-1",
  step_id: "task-1-s1",
  session_key: "sess-1",
  kind: "interaction",
  request_key: "rk-1",
  payload: null,
  state: "escalated",
  tier: "manual_review",
  dispatcher_summary: null,
  dispatcher_suggestion: null,
  risk: "normal",
  escalated_reason: null,
  dispatcher_reason: null,
  final_answer: null,
  created_at: T0,
  resolved_at: null,
  ...overrides,
});

export const makeDetail = (overrides: Partial<TaskDetail> = {}): TaskDetail => ({
  task: makeTask(),
  steps: [makeStep()],
  events: [makeEvent()],
  open_requests: [],
  batches: [makeBatch()],
  interaction_cards: [],
  ...overrides,
});

/** 一个批次（任务批次）；默认是第 1 批、跟着任务状态、没有单独的要求。 */
export const makeBatch = (overrides: Partial<TaskBatch> = {}): TaskBatch => ({
  task_id: "task-1",
  no: 1,
  instruction: null,
  status: "active",
  created_at: T0,
  ...overrides,
});

export const makeTurn = (overrides: Partial<DispatcherTurn> = {}): DispatcherTurn => ({
  at: T0,
  kind: "dispatch",
  step_id: null,
  prompt: "请把目标拆成步骤",
  output: "{\"title\":\"给登录页加验证码\",\"steps\":[]}",
  ok: true,
  ...overrides,
});

/** 一版方案的摘要（v0.10.2 需求15 批次01）；默认是主智能体出的第 1 版。 */
export const makePlanRevision = (overrides: Partial<PlanRevisionSummary> = {}): PlanRevisionSummary => ({
  revision: 1,
  created_at: T0,
  source: "initial",
  actor: "lead",
  reason: null,
  summary: "出了方案，共 2 步",
  ...overrides,
});

/** 某一版完整方案里的一步（只读）。 */
export const makePlanStep = (overrides: Partial<PlanStep> = {}): PlanStep => ({
  id: "d1",
  position: 1,
  title: "写验证码组件",
  instruction: "实现验证码组件并接入登录页",
  project: "D:\\work\\jishu-hub",
  depends_on: [],
  agent_id: null,
  provider: null,
  model: null,
  ...overrides,
});

export const makeStepInfo = (overrides: Partial<StepInfo> = {}): StepInfo => ({
  task_id: "task-1",
  task_title: "给登录页加验证码",
  step_id: "task-1-s1",
  step_title: "写验证码组件",
  step_status: "running",
  attention: "none",
  project_path: "D:\\work\\jishu-hub",
  session_id: "sess-1",
  executor_agent_id: "jishu-self",
  executor_mode: "unified",
  steps: [
    {
      id: "task-1-s1",
      position: 1,
      batch_no: 1,
      title: "写验证码组件",
      status: "running",
      attention: "none",
      project_path: "D:\\work\\jishu-hub",
      // 当前这个步骤的执行者会话
      session_id: "sess-1",
      agent_id: null,
      suspected_stuck: false,
    },
    {
      id: "task-1-s2",
      position: 2,
      batch_no: 1,
      title: "接入登录页",
      status: "queued",
      attention: "none",
      project_path: "D:\\work\\jishu-hub",
      // 还没轮到它，执行者会话尚未解析出来
      session_id: null,
      agent_id: null,
      suspected_stuck: false,
    },
  ],
  ...overrides,
});

/** 主会话（分派者的会话）问「属于哪个任务」的答复：任务 + 全部步骤，没有「本步骤」。 */
export const makeLeadInfo = (overrides: Partial<LeadInfo> = {}): LeadInfo => ({
  task_id: "task-1",
  task_title: "给登录页加验证码",
  executor_agent_id: "jishu-self",
  executor_mode: "unified",
  steps: makeStepInfo().steps,
  ...overrides,
});

export const sampleProjects = (): CommandCenterProject[] => [
  { path: "D:\\work\\alpha", name: "alpha", display_name: "alpha" },
  { path: "D:\\work\\beta", name: "beta", display_name: "beta" },
];

export const sampleAgents = (): CommandCenterAgent[] => [
  { id: "jishu-self", builtin: true, label: "Jishu Agent", usable: true, unusable_reason: null },
  { id: "claude_code", builtin: false, label: "Claude Code", usable: true, unusable_reason: null },
];

export const sampleModelOptions = (): Array<{
  value: string;
  label: string;
  thinking_levels: string[];
  reasoning: boolean;
}> => [
  { value: "zhipu/glm-5.3", label: "智谱 · glm-5.3", thinking_levels: ["off"], reasoning: false },
  { value: "zhipu/flash", label: "智谱 · flash", thinking_levels: ["off"], reasoning: false },
];
