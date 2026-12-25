/**
 * 任务指挥台——跨端数据类型（v0.10.0 需求2）。
 *
 * 镜像后端任务层的模型：**跨端字段一律 snake_case**，命令入参在 api.ts 里
 * 转成 camelCase。时间戳一律是 unix 毫秒。可选字段后端给 `null`，这里按
 * `| null` 声明，读取处不再判 undefined。
 *
 * 字段集与后端结构体逐字段对齐（守卫见 src/pages/cross-boundary-contract.test.ts）：
 * 后端结构体有的字段这里都要列出——哪怕界面暂时不读。
 */

/** 审批档（按任务选定，可随时改，只对之后到达的执行者请求生效）。 */
export type Tier = "full_auto" | "smart_review" | "manual_review";

export type TaskStatus =
  /** 还没有方案。 */
  | "pending"
  /** 分派者正在拆步 / 改写方案。 */
  | "dispatching"
  /** 方案已出，等人确认后才开始执行（v0.10.0 评审 R1）。 */
  | "confirming"
  | "active"
  | "attention"
  | "done"
  | "cancelled";

export type StepStatus =
  | "queued"
  | "ready"
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "blocked"
  | "skipped"
  | "cancelled"
  /** 已暂缓（v0.10.2 需求15）：轮到它也不开跑，依赖它的步骤照常等；「…」里取消暂缓后回到排队中。 */
  | "paused";

/** 步骤上「需要人留意」的标记。 */
export type Attention = "none" | "stuck" | "blocked" | "failed" | "manual_review";

export type RequestKind = "approval" | "interaction";

/** 请求记录的状态：已接管 / 自动答复 / 分派者已裁决 / 已转述给用户 / 用户已答复 / 已答复执行者 / 处理失败。 */
export type RequestState =
  | "held"
  | "auto"
  | "decided"
  | "escalated"
  | "answered"
  | "resolved"
  | "failed";

/** 请求的风险等级：普通 / 高风险（删除文件、改动项目外的内容、推送、安装依赖等）。 */
export type RequestRisk = "normal" | "high";

/** 请求为什么转给了人：`high_risk` = 全托管下因为高风险才转来（不经分派者）；其余为 null。 */
export type EscalatedReason = "high_risk";

/** 分派者被引擎请过的那一轮的种类。`batch` = 安排下一批（任务批次）；
 * `handle`：步骤受阻 / 失败 / 疑似卡住时请分派者判断怎么处置（v0.10.0 公司实测反馈轮第 9 条后半、第 14 条）；
 * `replan_confirm`：调整方案会停掉在跑的步骤时，落地前先请分派者确认影响面（v0.10.3 需求3 批次06）。
 * 人在常规会话页里和分派者说话不是这里的一种轮次——那是会话里的普通消息。 */
export type DispatcherTurnKind =
  | "dispatch"
  | "replan"
  | "review"
  | "decide"
  | "relay"
  | "ask"
  | "batch"
  | "handle"
  | "replan_confirm";

/**
 * 任务的一个批次（任务批次）：任务里的一轮安排——人对这一批的要求 + 分派者据此拆出的步骤。
 * 第 1 批没有单独的要求（就是任务目标）。批次的状态取任务状态的同一组取值：最新批次
 * 等于任务状态，前面的批次是它们还是最新批次时的状态。
 */
export interface TaskBatch {
  task_id: string;
  /** 从 1 起。 */
  no: number;
  /** 人对这一批的要求；第 1 批为 null。 */
  instruction: string | null;
  status: TaskStatus;
  created_at: number;
}

export interface CommandCenterProject {
  path: string;
  name: string;
  /** 给人看的名字；几个项目同名时带上上级目录（例如 `test（work）`）。 */
  display_name: string;
}

/** 智能体不能在指挥台里用的原因：只支持命令行方式 / 尚未安装。 */
export type UnusableReason = "cli_transport" | "not_installed";

/** 全部智能体（可用的与不可用的都在；不可用的在界面上禁用并写明原因）。 */
export interface CommandCenterAgent {
  id: string;
  label: string;
  usable: boolean;
  unusable_reason: UnusableReason | null;
  /** 内置智能体（随应用出厂的那一个）：新建任务时执行者的默认值是它。任务页只认这个标志，不认智能体的 id。 */
  builtin: boolean;
}

/**
 * 执行者方式（v0.10.1 需求4「按步骤指定执行智能体」）。建任务时二选一，建好后不改：
 * - `unified` 统一执行者：所有步骤用任务的默认执行智能体（和以前完全一样）；
 * - `per_step` 分步指定执行者：每一步可以不同，方案一律先过确认、由人逐步选定。
 * 旧档案没有这一项 = 统一（后端读出时补上）。
 */
export type ExecutorMode = "unified" | "per_step";

export interface CommandCenterTask {
  id: string;
  title: string;
  goal: string;
  acceptance: string | null;
  /** 用户限定的项目范围（路径）；空 = 不限。任务上没有「所属项目」。 */
  project_scope: string[];
  tier: Tier;
  status: TaskStatus;
  dispatcher_agent_id: string;
  dispatcher_provider: string | null;
  dispatcher_model: string | null;
  dispatcher_session_id: string | null;
  executor_agent_id: string | null;
  /** 定格的执行模型（公司实测反馈轮第 3 / 4 条）：建任务那一刻记下的，之后聊天页换模型不影响这个任务。空 = 旧任务，跟随全局激活模型。 */
  executor_provider: string | null;
  executor_model: string | null;
  /** 执行者方式（统一 / 分步指定）。 */
  executor_mode: ExecutorMode;
  plan_summary: string | null;
  /** 方案出来直接开始执行、不等人确认（v0.10.0 公司实测反馈轮第 1 条；按任务记）。分步指定的任务不认这一项。 */
  auto_run: boolean;
  /** 当前是第几版方案（v0.10.2 需求15）；还没有方案时 0。换执行者、选模型不单独算一版。 */
  plan_revision: number;
  /** 最近一次「主会话交的调整方案没成功」（v0.10.2 需求15）；之后有方案成功落地时后端清空。 */
  last_plan_issue: { text: string; at: number } | null;
  /** Worktree 模式（v0.10.2 需求16）：每一步在自己的工作树里执行。建任务时定，之后不改。 */
  worktree_mode: boolean;
  /** 集成分支（Worktree 模式开着才有意义）：步骤的树从它拉、做完合回它；null = 第一次备树时才记下。 */
  integration_branch: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

/** 任务列表项：任务字段 + 汇总计数（扁平）+ 涉及的项目。 */
export interface TaskListItem extends CommandCenterTask {
  total_steps: number;
  completed_steps: number;
  running_steps: number;
  attention_steps: number;
  /** 这个任务的步骤落在了哪些项目（路径，去重）。 */
  project_paths: string[];
  /** 这个任务安排了几个批次（任务批次）。 */
  batch_count: number;
  /** 归档了没有（v0.10.1 需求11）；旧数据没有这一项 = 没归档。只是清单上的一个标记，不影响任务自己。 */
  archived?: boolean;
  /**
   * 这个任务在哪个自己建的分组里（v0.10.3 需求19）；旧数据没有这一项 / null = 没进分组。
   * 和归档标记同一套存法：档案库任务行上的定向写点，整行覆盖不碰它；归档优先是显示层的事
   * （归档了的只出现在「已归档」里，取消归档回分组）。
   */
  group_id?: string | null;
}

/** 一个自己建的任务分组（v0.10.3 需求19）：名字与建的先后（列表最上面的分组节按它排）。 */
export interface TaskGroupInfo {
  id: string;
  name: string;
  /** 建的时间（毫秒）：分组按它从上到下排，同毫秒按落库先后。 */
  created_at: number;
}

/** 步骤最近的一条进展（只在步骤这一轮还在跑的时候给，最多 3 条，旧的在前；不落库，重启后为空）。 */
export interface ProgressSnippet {
  at: number;
  kind: "tool_start" | "tool_end" | "text";
  text: string;
}

/**
 * 停下的说明（v0.10.2 需求15 前后端约定）：步骤停下来等人时引擎写的一句给人看的话 + 建议。
 * 批次01 只进字段集；步骤卡上「为什么停 / 建议」的显示属批次02。
 */
export type StopNoteBy = "user" | "lead" | "system";

export type StopKind =
  | "user_interrupt"
  | "user_skip"
  | "user_stop"
  | "system_abort"
  | "restart"
  | "turn_error"
  | "not_started"
  | "deps_blocked"
  | "executor_blocked"
  | "review_rework_exhausted"
  | "awaiting_answer"
  | "stuck"
  | "lead_escalated"
  | "auto_gave_up"
  /** 已暂缓（v0.10.2 需求15 批次02）：暂缓那一下写的说明。 */
  | "paused";

export interface StopNote {
  kind: StopKind;
  /** 一句给用户看的话，中文，不写内部术语。 */
  text: string;
  /** 建议；没有就是 null（界面显示默认的那一个按钮）。 */
  suggestion: string | null;
  by: StopNoteBy;
  at: number;
}

/** 一个模型：服务商 + 模型名。 */
export interface ModelRef {
  provider: string;
  model: string;
}

export interface CommandCenterStep {
  id: string;
  task_id: string;
  /** 从 1 开始的显示序号。批次之后序号跨批次连续（第 2 批接着第 1 批往下排）。 */
  position: number;
  /** 属于第几个批次（任务批次）。 */
  batch_no: number;
  title: string;
  instruction: string;
  project_path: string;
  /** 依赖的步骤 id（全部完成后本步骤才会开始）。 */
  depends_on: string[];
  /** 为空 = 用任务的默认执行智能体。 */
  agent_id: string | null;
  status: StepStatus;
  /** 本次执行里已经发起过几轮（含自动重试）。 */
  attempt: number;
  rework_rounds: number;
  /** 执行者会话的真实会话号。 */
  session_id: string | null;
  result_summary: string | null;
  error: string | null;
  attention: Attention;
  suspected_stuck: boolean;
  /** 被标「疑似卡住」的时刻。 */
  stuck_since: number | null;
  recent_progress: ProgressSnippet[];
  /** 领取执行权时写入的标记与时刻（界面不读，列出只为与后端字段集对齐）。 */
  lease_token: string | null;
  lease_at: number | null;
  /** 最近一次有进展的时刻。 */
  last_progress_at: number | null;
  started_at: number | null;
  finished_at: number | null;
  created_at: number;
  updated_at: number;
  /** 这一步实际用的模型（公司实测反馈轮第 7 条；后端查询时算出来）：会话里锁定的优先，否则是任务上定格的；都没有 → null。 */
  executor_model: ModelRef | null;
  /** 这一步指定的服务商（v0.10.2 需求15；只对内置智能体的步骤有意义）；null = 照任务规则。 */
  provider: string | null;
  /** 这一步指定的模型（v0.10.2 需求15）；null = 照任务规则。 */
  model: string | null;
  /** 当前没解决的「停下的说明」（v0.10.2 需求15）；没有 → null。 */
  stop_note: StopNote | null;
  /** 这一步的工作树（v0.10.2 需求16）：null = 不用树 / 还没备。 */
  worktree_path: string | null;
  /** 树的分支名（方案落地时定下）；null = 这一步不要树。 */
  worktree_branch: string | null;
  /** 备树那一刻树所在的提交（“从哪个提交拉的”）。 */
  base_commit: string | null;
  /** 共用组（share:<名字>）：同组同项目的步骤共用一棵树。 */
  worktree_group: string | null;
  /** 租约归属的实例（一个步骤一个执行者；界面不读，列出只为与后端字段集对齐）。 */
  lease_owner: string | null;
  /** 沿用了谁的会话（v0.10.3 需求10）：被沿用那一步的步骤 id；null = 自己的新会话。 */
  session_from: string | null;
  /** 这一步担的角色（v0.10.3 需求1）：主智能体在方案里写的（「代码审核」这类）；null = 没写。
   * 界面暂不显示它，列出为与后端字段集对齐。 */
  role_tag: string | null;
}

/** 时间线上的一条记录；`text` 是直接给用户看的一句话。 */
export interface TaskEvent {
  seq: number;
  task_id: string;
  step_id: string | null;
  at: number;
  kind: string;
  text: string;
  data?: unknown;
}

/**
 * 被接管的执行者请求的内容。审批 → {tool?, summary?, approval_kind?}；
 * 提问 → {prompt, options, allow_multiple, allow_custom_text}。
 * 各字段一律按可选读取（见 labels.ts 的 readRequestView），后端少给字段时界面降级而不报错。
 */
export interface RequestPayload {
  tool?: string | null;
  summary?: string | null;
  approval_kind?: string | null;
  prompt?: string | null;
  options?: RequestOption[] | null;
  allow_multiple?: boolean | null;
  allow_custom_text?: boolean | null;
}

export interface RequestOption {
  id: string;
  label: string;
  description?: string | null;
}

export interface RequestRecord {
  id: string;
  task_id: string;
  step_id: string | null;
  /** 请求到达时会话所用的键（界面不读，列出只为与后端字段集对齐）。 */
  session_key: string;
  kind: RequestKind;
  /** 运行时的请求号（界面不读，列出只为与后端字段集对齐）。 */
  request_key: string;
  payload: RequestPayload | null;
  state: RequestState;
  /** 请求到达时任务的审批档。 */
  tier: Tier;
  risk: RequestRisk;
  /** 为什么转给了人；见 EscalatedReason。 */
  escalated_reason: EscalatedReason | null;
  /** 分派者转述给用户的问题（人工审核）。 */
  dispatcher_summary: string | null;
  /** 分派者的建议：approve / deny / option:<id> / text:<内容>。 */
  dispatcher_suggestion: string | null;
  /** 分派者为什么这么建议。 */
  dispatcher_reason: string | null;
  final_answer: string | null;
  created_at: number;
  resolved_at: number | null;
}

/** 往来卡片 JSON 里的一条往来（后端 interaction_cards.rs 的 CardEntry，camelCase）。 */
export interface InteractionCardEntry {
  id?: number;
  at?: number;
  detail?: string;
  summary?: string;
  content?: string;
  /** 这一条属于哪一步（显示序号）；没有步骤的往来不写。 */
  stepNo?: number;
  /** 调度动作族的结果状态（pending / ok / failed）；没有结果的往来不写。 */
  resultState?: string;
  resultNote?: string;
}

/** 一张往来卡片（后端 interaction_cards.rs 的 CardDoc；会话里的卡片同一形状）。 */
export interface InteractionCardDoc {
  v?: number;
  direction?: string;
  kind?: string;
  /** 折叠时的一行（后端合成好的中文）。 */
  title?: string;
  entries?: InteractionCardEntry[];
}

export interface TaskDetail {
  task: CommandCenterTask;
  steps: CommandCenterStep[];
  /** 旧的在前、新的在后。 */
  events: TaskEvent[];
  open_requests: RequestRecord[];
  /** 这个任务的批次，按批次号升序（任务批次）。 */
  batches: TaskBatch[];
  /** 往来卡片（v0.10.3 需求2 后半）：与会话里同一份数据合成的卡片 JSON，按落库先后。 */
  interaction_cards: InteractionCardDoc[];
}

/** 分派者对话里的一轮（只读）。 */
export interface DispatcherTurn {
  at: number;
  kind: DispatcherTurnKind;
  step_id: string | null;
  prompt: string;
  output: string | null;
  ok: boolean;
}

export interface StepBrief {
  id: string;
  /** 任务里的显示序号（与详情一致；批次之后不能按行号数）。 */
  position: number;
  /** 属于第几个批次（任务批次）。 */
  batch_no: number;
  title: string;
  status: StepStatus;
  attention: Attention;
  project_path: string;
  /** 这个步骤的执行者会话号（还没解析出来时为 null）：侧边面板据此打开别的步骤。 */
  session_id: string | null;
  /** 这一步由哪家智能体执行（没有记的旧步骤为 null）：打开它的会话要带上，否则按会话区当前的那家去读、读出来是空的。 */
  agent_id: string | null;
  suspected_stuck: boolean;
}

/** 某个会话所属步骤的全貌（会话页侧边任务面板用）。 */
export interface StepInfo {
  task_id: string;
  task_title: string;
  step_id: string;
  step_title: string;
  step_status: StepStatus;
  attention: Attention;
  project_path: string;
  session_id: string | null;
  /** 任务定格的执行智能体：步骤自己没记执行者时用它（和看板「进入会话」同一条规则）。 */
  executor_agent_id: string | null;
  /** 任务的执行者方式（v0.10.1 需求4）：统一执行者的任务，面板上不显示每一步的执行者。 */
  executor_mode: ExecutorMode;
  steps: StepBrief[];
}

/**
 * 主智能体（分派者）的会话属于哪个任务（会话页侧边任务面板用）。主会话不是某一步：
 * 没有「本步骤」，只有任务和它的全部步骤。
 */
export interface LeadInfo {
  task_id: string;
  task_title: string;
  /** 任务定格的执行智能体：步骤自己没记执行者时用它（和看板「进入会话」同一条规则）。 */
  executor_agent_id: string | null;
  /** 任务的执行者方式（v0.10.1 需求4）：统一执行者的任务，面板上不显示每一步的执行者。 */
  executor_mode: ExecutorMode;
  steps: StepBrief[];
}

/** 会话页侧边任务面板拿到的结论：步骤会话 → `StepInfo`，主会话 → `LeadInfo`；都不是 → null。 */
export type SessionTaskInfo = StepInfo | LeadInfo;

/** 用户在处理面板里对「执行者询问」的答复（命令入参）。 */
export type AnswerValue =
  | { kind: "approve" }
  | { kind: "deny" }
  | { kind: "option"; value: string }
  | { kind: "text"; value: string };

/**
 * 分派者（主智能体）的会话在哪儿（v0.10.0 公司实测反馈轮装包后第二轮：右栏的「会话」页签用常规会话页
 * 打开它）。`project_path` 是 hub 自己的目录——不在任何项目下，常规会话列表里因此看不到这条会话。
 */
export interface LeadSessionInfo {
  task_id: string;
  /** 方案还没出来时还没有会话 → null。 */
  session_id: string | null;
  project_path: string;
  project_encoded: string;
  /** 跑分派者的智能体（建任务时选的；可能和会话区当前的不一样）。 */
  agent_id: string;
}

/**
 * 分派者会话所在的目录（v0.10.0 需求2 装包后第八轮反馈第 3 条）：任务还没建时发起页问它——发起页就是常规会话页
 * 的输入框，常规会话页要有目录才画。和 `LeadSessionInfo` 里的是同一处。
 */
export interface LeadWorkspace {
  project_path: string;
  project_encoded: string;
}

/** 一个步骤会话里的一次工具调用（后端只留名字与入参里的字符串项，v0.10.0 公司实测反馈轮第 13 条）。 */
export interface StepToolCall {
  name: string;
  input: Record<string, string>;
}

/**
 * 一个步骤会话里的工具调用。「哪些算产物」不在后端判——前端按会话页产物中心那一份规则算
 * （`task-artifacts.ts`）。
 */
export interface StepToolCalls {
  step_id: string;
  /** 跑这一步的智能体。 */
  agent_id: string;
  project_path: string;
  session_id: string;
  /** 会话读不到时的原因；读到了为 null。 */
  error: string | null;
  calls: StepToolCall[];
}

/** 新建任务的入参（命令入参形状）。 */
export interface CreateTaskInput {
  goal: string;
  acceptance: string | null;
  projectScope: string[];
  tier: Tier;
  dispatcherAgentId: string;
  /** 为 null = 用分派智能体的默认模型。 */
  dispatcherProvider: string | null;
  dispatcherModel: string | null;
  executorAgentId: string;
  /** 定格的执行模型；为 null = 跟随聊天页的激活模型。 */
  executorProvider: string | null;
  executorModel: string | null;
  /** 方案出来直接开始执行、不等人确认（缺省跟着设置走，确认29 的默认值不动）。 */
  autoRun: boolean;
  /** Worktree 模式（v0.10.2 需求16）：每一步在自己的工作树里执行（缺省不勾）。 */
  worktreeMode: boolean;
}

// ── 方案修订记录（v0.10.2 需求15 批次01）───────────────────────────────
//
// 方案是任务名下的记录：每改一次记一版（谁、什么时候、为什么、改了什么、当时的完整方案）。
// 摘要走 `command_center_plan_revisions`，某一版的完整方案走 `command_center_plan_revision_plan`（只读）。
// 字段与 Task / Step 一样按跨端约定 snake_case（评审修复 D25：上线时曾用 camelCase，已改回）。

/** 方案是因哪种改动记的这一版。`skip` = 主会话或用户跳过一步也记一版（批次02 补的取值）。 */
export type PlanRevisionSource =
  | "initial"
  | "lead_replan"
  | "batch"
  | "append"
  | "insert"
  | "edit"
  | "move"
  | "remove"
  | "upgrade"
  | "skip";

/** 谁改的这一版方案。 */
export type PlanRevisionActor = "lead" | "user" | "system";

/** 一版方案的摘要（旧前新后）。 */
export interface PlanRevisionSummary {
  /** 第几版，从 1 起。 */
  revision: number;
  created_at: number;
  source: PlanRevisionSource;
  actor: PlanRevisionActor;
  /** 你或主智能体说的调整要求；初次出方案没有 → null。 */
  reason: string | null;
  /** 一句话：「新增 1 步」「改了步骤 6 的内容」。 */
  summary: string;
}

/** 某一版完整方案里的一步（只读）。 */
export interface PlanStep {
  id: string;
  position: number;
  title: string;
  instruction: string;
  project: string;
  depends_on: string[];
  agent_id?: string | null;
  provider?: string | null;
  model?: string | null;
}

// ── 执行设置的「开启时」快照（v0.10.2 需求15 批次02，只读面板用）─────────────
//
// 「开始执行」那一刻任务行上的执行设置（升级前就开始的任务、还没点过开始执行的 → null）。
// 字段与任务行同构，按跨端约定 snake_case（评审修复 D25）。

export interface ExecutionSettingsSnapshot {
  executor_mode: ExecutorMode;
  executor_agent_id: string | null;
  executor_provider: string | null;
  executor_model: string | null;
  auto_run: boolean;
  project_scope: string[];
  tier: Tier;
  dispatcher_agent_id: string | null;
  dispatcher_provider: string | null;
  dispatcher_model: string | null;
}

/** 主会话忙不忙（v0.10.2 需求15 批次02，只读）：引擎问着的那一轮还活着时，
 * 人在主会话里发的话会排队。前端暂不调用，封装按契约先备着（命令清单的锚定里有它）。
 * 字段按跨端约定 snake_case（评审修复 D25）。 */
export interface LeadBusy {
  busy: boolean;
  /** 那一轮是什么（`DispatcherTurn` 的 kind：dispatch / replan / review / decide / relay / batch / handle）。 */
  kind: string | null;
  /** 引擎已经等到超时、不再等了（那一轮还在跑）。 */
  timed_out: boolean;
  /** 排队等送的话的句数。 */
  queued_messages: number;
}

/** 这条会话是不是任务会话（v0.10.2 需求15 批次04）：会话页的访问权限按钮问它——任务模式
 *  （发起页 / 主会话 / 步骤会话）下选项里没有「只读模式」。字段按跨端约定 snake_case（评审修复 D25）。 */
export interface TaskContextInfo {
  is_task_session: boolean;
}
