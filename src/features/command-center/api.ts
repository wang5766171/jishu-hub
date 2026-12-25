/**
 * 任务指挥台——IPC 封装层（v0.10.0 需求2）。
 *
 * 前端不直接 invoke：这里统一经 `invokeCommand`。命令名是后端约定
 * （`command_center_*`），入参 camelCase，返回值 snake_case（见 types.ts）。
 * 错误原样向上抛（字符串），由界面经 userFacingError 转成给用户看的话。
 *
 * 分派模型候选与聊天选模型**同源**：同样读 `get_model_picker_options` /
 * `get_active`。这里只读不写——绝不调用 `set_active` / `session_model_set`，
 * 分派用的模型随任务下发，不回写聊天用的全局默认。
 */
import { invokeCommand } from "@/hooks/use-invoke";
import type { ModelPickerOption } from "@/features/chat-core/use-model-picker";
import type { Message } from "@/types";
import type {
  AnswerValue,
  CommandCenterAgent,
  CommandCenterProject,
  CommandCenterStep,
  CommandCenterTask,
  CreateTaskInput,
  ExecutionSettingsSnapshot,
  LeadBusy,
  LeadInfo,
  LeadSessionInfo,
  LeadWorkspace,
  TaskContextInfo,
  PlanRevisionSummary,
  PlanStep,
  StepInfo,
  StepToolCalls,
  TaskDetail,
  TaskGroupInfo,
  TaskListItem,
  Tier,
} from "./types";

// ── 候选数据 ──────────────────────────────────────────────────────────

export function fetchCommandCenterProjects(): Promise<CommandCenterProject[]> {
  return invokeCommand<CommandCenterProject[]>("command_center_projects");
}

export function fetchCommandCenterAgents(): Promise<CommandCenterAgent[]> {
  return invokeCommand<CommandCenterAgent[]>("command_center_agents");
}

/** 某个智能体可选的模型（与聊天模型选择器同一命令）。 */
export function fetchModelOptions(agentId: string): Promise<ModelPickerOption[]> {
  return invokeCommand<ModelPickerOption[]>("get_model_picker_options", { agentId });
}

/** 某个智能体当前激活的模型（只读）。 */
export function fetchActiveModel(agentId: string): Promise<{ provider: string; model: string } | null> {
  return invokeCommand<{ provider: string; model: string } | null>("get_active", { agentId });
}

// ── 任务 ──────────────────────────────────────────────────────────────

export function listCommandCenterTasks(): Promise<TaskListItem[]> {
  return invokeCommand<TaskListItem[]>("command_center_list_tasks");
}

/** 新建任务的入参形状（两个入口共用）。 */
function createTaskArgs(input: CreateTaskInput) {
  return {
    goal: input.goal,
    acceptance: input.acceptance,
    projectScope: input.projectScope,
    tier: input.tier,
    dispatcherAgentId: input.dispatcherAgentId,
    dispatcherProvider: input.dispatcherProvider,
    dispatcherModel: input.dispatcherModel,
    executorAgentId: input.executorAgentId,
    executorProvider: input.executorProvider,
    executorModel: input.executorModel,
    autoRun: input.autoRun,
    worktreeMode: input.worktreeMode,
  };
}

/**
 * 新建任务（看板表单发起）。`firstMessage` 是按界面语言把表单整理成的一段话（v0.10.1「出方案改成一段」，
 * 用户 2026-12-11 裁决：看板发起在后台也走「在会话里发起」同一条路——任务以「还没有方案」建好、这句话发给
 * 主智能体，它在同一轮里把方案交上来）。后端把这个参数当可选的：没给就照旧直接出考卷；不认识的参数
 * （后端还没跟上的版本）会被忽略。
 */
export function createCommandCenterTask(input: CreateTaskInput, firstMessage?: string | null): Promise<CommandCenterTask> {
  return invokeCommand<CommandCenterTask>("command_center_create_task", {
    ...createTaskArgs(input),
    firstMessage: firstMessage ?? null,
  });
}

/**
 * 在会话里直接发起任务：入参和新建任务一样，goal 是任务目标（v0.10.0 需求2 装包后第七轮反馈第 1 条）。
 * `firstMessage` 是原样发给主智能体的第一句话（第八轮反馈第 3 条：发起页是常规会话页的输入框，那句话里可能带
 * 附件说明、点名的技能）；不给就是目标。`pendingKey` 是发起那一次起的直播编号（v0.10.2 需求2 第 3 件）——
 * 主智能体这一轮按它发事件，前端起的直播才接得上；看板表单那条路没有，不给。
 */
export function startCommandCenterTaskFromConversation(input: CreateTaskInput, firstMessage?: string | null, pendingKey?: string | null): Promise<CommandCenterTask> {
  return invokeCommand<CommandCenterTask>("command_center_start_task_from_conversation", {
    ...createTaskArgs(input),
    firstMessage: firstMessage ?? null,
    pendingKey: pendingKey ?? null,
  });
}

/** 分派者的会话在哪个目录——任务还没建时发起页问它（常规会话页要有目录才画；v0.10.0 需求2 装包后第八轮反馈第 3 条）。 */
/** 这条会话是不是任务会话（v0.10.2 需求15 批次04）：主会话 / 步骤会话的访问权限按钮问它。 */
export function getTaskSessionContext(projectPath: string, sessionId: string): Promise<TaskContextInfo> {
  return invokeCommand<TaskContextInfo>("command_center_task_context", { projectPath, sessionId });
}

export function getLeadWorkspace(): Promise<LeadWorkspace> {
  return invokeCommand<LeadWorkspace>("command_center_lead_workspace").then((next) => {
    lastLeadWorkspace = next;
    return next;
  });
}

let lastLeadWorkspace: LeadWorkspace | null = null;

/** 最近一次读到的分派者会话所在目录（发起页读到过就有）。主智能体的会话栏在会话信息还没读回来那一拍、
 *  正有一句发起中的话等着时，先拿它顶着按会话页的样子画，画面不先换成「读取中」。 */
export function lastLeadWorkspaceValue(): LeadWorkspace | null {
  return lastLeadWorkspace;
}

export function getCommandCenterTask(taskId: string): Promise<TaskDetail> {
  return invokeCommand<TaskDetail>("command_center_get_task", { taskId });
}

// ── 智能体标签（v0.10.3 需求1）────────────────────────────────────────

/** 智能体身上的一个标签（智能体管理页读的那一行）。 */
export interface CommandCenterAgentTag {
  agent_id: string;
  tag: string;
  created_at: number;
  updated_at: number;
}

/** 全部标签（旧的在前）；管理页按智能体分组画。 */
export function listCommandCenterAgentTags(): Promise<CommandCenterAgentTag[]> {
  return invokeCommand<CommandCenterAgentTag[]>("command_center_agent_tags");
}

/** 给智能体加一个标签。已经带着同名的 → false（沿用已有的，不重复起）。 */
export function addCommandCenterAgentTag(agentId: string, tag: string): Promise<boolean> {
  return invokeCommand<boolean>("command_center_agent_tag_add", { agentId, tag });
}

/** 给智能体的一个标签改名。 */
export function renameCommandCenterAgentTag(agentId: string, oldTag: string, newTag: string): Promise<void> {
  return invokeCommand<void>("command_center_agent_tag_rename", { agentId, old: oldTag, new: newTag });
}

/** 删掉智能体的一个标签。本来就没有 → false。 */
export function deleteCommandCenterAgentTag(agentId: string, tag: string): Promise<boolean> {
  return invokeCommand<boolean>("command_center_agent_tag_delete", { agentId, tag });
}

/** 档案被谁占着（v0.10.2 需求16）：另一个机枢进程活着时返回它的实例号，指挥台顶部提示用；没被占 → null。 */
export function commandCenterArchiveHeld(): Promise<string | null> {
  return invokeCommand<string | null>("command_center_archive_held");
}

/** 这个任务的分派者（主智能体）的会话在哪儿（v0.10.0 公司实测反馈轮装包后第二轮：右栏的「会话」页签
 * 用常规会话页看它）。 */
export function getLeadSession(taskId: string): Promise<LeadSessionInfo> {
  return invokeCommand<LeadSessionInfo>("command_center_lead_session", { taskId });
}

/** 接上一个跑到一半的分派者会话时问：这一轮是给人看的出方案轮次吗；是就回那条「正在出方案」分隔线的标题，
 * 不是回空（v0.10.0 需求2 装包后第七轮反馈第 2 条）。后端只在头一批事件里发一次这条分隔线，页面晚一步挂上
 * 来就错过了，所以接流时自己问一次补上。 */
export function getPlanTurnTitle(sessionId: string): Promise<string | null> {
  return invokeCommand<string | null>("command_center_plan_turn_title", { sessionId });
}

/** 这个任务各步骤会话里的工具调用（产物页签，v0.10.0 公司实测反馈轮第 13 条）。 */
export function getCommandCenterArtifacts(taskId: string): Promise<StepToolCalls[]> {
  return invokeCommand<StepToolCalls[]>("command_center_artifacts", { taskId });
}

export function cancelCommandCenterTask(taskId: string): Promise<void> {
  return invokeCommand<void>("command_center_cancel_task", { taskId });
}

/** 改任务的名字（v0.10.3 需求20，右键「重命名」）：只写名字这一列，返回改完的任务。 */
export function renameCommandCenterTask(taskId: string, title: string): Promise<CommandCenterTask> {
  return invokeCommand<CommandCenterTask>("command_center_rename_task", { taskId, title });
}

/** 确认分派方案：之后才开始执行（方案待确认的状态下才可用）。 */
export function startCommandCenterTask(taskId: string): Promise<CommandCenterTask> {
  return invokeCommand<CommandCenterTask>("command_center_start_task", { taskId });
}

/** 删除任务档案（只对已结束的任务：已完成 / 已取消）。 */
export function deleteCommandCenterTask(taskId: string): Promise<void> {
  return invokeCommand<void>("command_center_delete_task", { taskId });
}

/** 归档 / 取消归档一批任务（v0.10.1 需求11）：只是清单上的一个标记，不影响任务自己；返回这次改了几条。 */
export function archiveCommandCenterTasks(taskIds: string[], archived: boolean): Promise<number> {
  return invokeCommand<number>("archive_set_tasks", { taskIds, archived });
}

// ── 任务分组（v0.10.3 需求19）───────────────────────────────────────

/** 全部分组，按建的先后排（列表最上面的分组节、右键「加入分组」子菜单都按这一份画）。 */
export function listCommandCenterGroups(): Promise<TaskGroupInfo[]> {
  return invokeCommand<TaskGroupInfo[]>("command_center_list_groups");
}

/** 建一个分组：名字先过口径（空白存不了、超 40 截断），建满 5 个后端报带 GROUP_LIMIT: 前缀的错。 */
export function createCommandCenterGroup(name: string): Promise<TaskGroupInfo> {
  return invokeCommand<TaskGroupInfo>("command_center_create_group", { name });
}

/** 改分组名（分组标题条右键「重命名分组」）。 */
export function renameCommandCenterGroup(groupId: string, name: string): Promise<TaskGroupInfo> {
  return invokeCommand<TaskGroupInfo>("command_center_rename_group", { groupId, name });
}

/** 删除分组（分组标题条右键「删除分组」）：不删任务，里面的任务回到普通列表。 */
export function deleteCommandCenterGroup(groupId: string): Promise<void> {
  return invokeCommand<void>("command_center_delete_group", { groupId });
}

/** 把任务放进 / 挪到 / 移出分组：`groupId` 给 null = 移出分组（一个任务只在一个分组里，挪就是改这一列）。 */
export function setCommandCenterTaskGroup(taskId: string, groupId: string | null): Promise<void> {
  return invokeCommand<void>("command_center_set_task_group", { taskId, groupId });
}

export function replanCommandCenterTask(taskId: string, instruction: string): Promise<void> {
  return invokeCommand<void>("command_center_replan_task", { taskId, instruction });
}

/**
 * 安排下一批（任务批次）：任务走完（已完成 / 需要处理 / 已取消）之后，带着前面所有批次的
 * 结果再安排一轮。和重新分派一样，等到分派者把方案出完才返回（可能要几分钟）。
 * 任务还没走完时后端报带 `TASK_NOT_SETTLED:` 前缀的错误。
 */
export function addCommandCenterBatch(taskId: string, instruction: string): Promise<void> {
  return invokeCommand<void>("command_center_add_batch", { taskId, instruction });
}

export function setCommandCenterTier(taskId: string, tier: Tier): Promise<void> {
  return invokeCommand<void>("command_center_set_tier", { taskId, tier });
}

// ── 步骤 ──────────────────────────────────────────────────────────────

export function interruptCommandCenterStep(stepId: string): Promise<void> {
  return invokeCommand<void>("command_center_interrupt_step", { stepId });
}

/** 推进：往执行者会话补一句话。 */
export function advanceCommandCenterStep(stepId: string, message: string): Promise<void> {
  return invokeCommand<void>("command_center_advance_step", { stepId, message });
}

export function retryCommandCenterStep(stepId: string): Promise<void> {
  return invokeCommand<void>("command_center_retry_step", { stepId });
}

export function skipCommandCenterStep(stepId: string): Promise<void> {
  return invokeCommand<void>("command_center_skip_step", { stepId });
}

/**
 * 改某一步的执行者（v0.10.1 需求4「按步骤指定执行智能体」）。只对分步指定的任务、只对还没开始的步骤
 * 生效；`agentId` 为 null = 改回任务的默认执行者。返回改完的步骤。
 * v0.10.2 需求15：同时定这一步的模型（只对内置智能体）；`model` 不给、或给了里面是 null = 跟任务规则。
 */
export function setCommandCenterStepAgent(
  stepId: string,
  agentId: string | null,
  model?: { provider: string | null; model: string | null },
): Promise<CommandCenterStep> {
  return invokeCommand<CommandCenterStep>("command_center_set_step_agent", {
    stepId,
    agentId,
    provider: model?.provider ?? null,
    model: model?.model ?? null,
  });
}

/**
 * 「没拿到方案」之后重试（v0.10.1 需求4）：还没有方案的任务重新请分派者出方案。
 * 和重新分派一样等到方案出来才返回（可能要几分钟）。
 */
export function retryCommandCenterPlan(taskId: string): Promise<CommandCenterTask> {
  return invokeCommand<CommandCenterTask>("command_center_retry_plan", { taskId });
}

// ── 直接调整方案（v0.10.2 需求15 批次01）───────────────────────────────
//
// 小调整不经过主智能体：人在界面上改（追加 / 插入 / 编辑 / 挪动 / 删除），点下去就完成。
// 每个写命令后端在一个事务里校验（任务没结束、不在分派中、依赖存在且不成环），出错时 reject
// 一句给用户看的话。执行者与模型两栏只对内置智能体的步骤有意义；不给 = 照任务规则。

/** 新一步的内容（追加 / 插入共用一份形状）。 */
export interface StepContentInput {
  title: string;
  instruction: string;
  project: string;
  /** 不给 = 用任务的默认执行者。 */
  agentId?: string | null;
  provider?: string | null;
  model?: string | null;
  /** 沿用谁的会话（v0.10.3 需求10）：被沿用那一步的步骤 id；不给 / null = 新会话。 */
  sessionFrom?: string | null;
}

/** 在最后追加一步（`afterStepIds` 不给 = 依赖当前所有「后面没有别的步骤依赖它」的步骤）。 */
export function appendCommandCenterStep(
  taskId: string,
  input: StepContentInput,
  afterStepIds?: string[],
): Promise<CommandCenterStep> {
  return invokeCommand<CommandCenterStep>("command_center_append_step", {
    taskId,
    title: input.title,
    instruction: input.instruction,
    project: input.project,
    agentId: input.agentId ?? null,
    provider: input.provider ?? null,
    model: input.model ?? null,
    session: input.sessionFrom ?? null,
    afterStepIds,
  });
}

/** 在某一步后面插入一步（和别的步骤并行）。 */
export function insertCommandCenterStep(
  taskId: string,
  afterStepId: string,
  input: StepContentInput,
): Promise<CommandCenterStep> {
  return invokeCommand<CommandCenterStep>("command_center_insert_step", {
    taskId,
    afterStepId,
    title: input.title,
    instruction: input.instruction,
    project: input.project,
    agentId: input.agentId ?? null,
    provider: input.provider ?? null,
    model: input.model ?? null,
    session: input.sessionFrom ?? null,
  });
}

/** 改一步的入参：没给（undefined）的字段不改；`agentId` 给 null = 改回任务默认执行者；`provider` / `model` 给 null = 清掉；`session` 给 null = 改回新会话，给步骤 id = 沿用那一步的会话（v0.10.3 需求10）。 */
export interface UpdateStepInput {
  title?: string;
  instruction?: string;
  project?: string;
  agentId?: string | null;
  provider?: string | null;
  model?: string | null;
  /** 依赖的步骤 id（全部完成后本步骤才会开始）；不给 = 不改。 */
  dependsOn?: string[];
  /** 会话一栏（v0.10.3 需求10）：不给 = 不改；null = 新会话；步骤 id = 沿用那一步。 */
  session?: string | null;
}

/** 改一步还没开跑的内容（标题 / 本步内容 / 项目 / 执行者与模型 / 依赖）。 */
export function updateCommandCenterStep(stepId: string, input: UpdateStepInput): Promise<CommandCenterStep> {
  return invokeCommand<CommandCenterStep>("command_center_update_step", {
    stepId,
    title: input.title,
    instruction: input.instruction,
    project: input.project,
    agentId: input.agentId,
    provider: input.provider,
    model: input.model,
    dependsOn: input.dependsOn,
    session: input.session,
  });
}

/** 从这一步克隆出一步（v0.10.3 需求10，确认49）：项目、执行者、工作树、会话四样带过来，
 *  标题加「（续）」，指令空着等写。返回克隆出来的新步骤。 */
export function cloneCommandCenterStep(stepId: string): Promise<CommandCenterStep> {
  return invokeCommand<CommandCenterStep>("command_center_clone_step", { stepId });
}

/** 上移 / 下移 / 挪到某一步后面。 */
export function moveCommandCenterStep(
  stepId: string,
  direction: "up" | "down" | "to",
  targetStepId?: string,
): Promise<CommandCenterStep> {
  return invokeCommand<CommandCenterStep>("command_center_move_step", { stepId, direction, targetStepId });
}

/** 删一步；原来依赖它的步骤改成依赖「它自己的依赖」。 */
export function removeCommandCenterStep(stepId: string): Promise<void> {
  return invokeCommand<void>("command_center_remove_step", { stepId });
}

/** 暂缓一步（只对排队中 / 就绪）。 */
export function holdCommandCenterStep(stepId: string): Promise<CommandCenterStep> {
  return invokeCommand<CommandCenterStep>("command_center_hold_step", { stepId });
}

/** 取消暂缓，回到排队中。 */
export function releaseCommandCenterStep(stepId: string): Promise<CommandCenterStep> {
  return invokeCommand<CommandCenterStep>("command_center_release_step", { stepId });
}

// ── 方案修订记录（v0.10.2 需求15 批次01，只读）────────────────────────

/** 这个任务的历次方案（摘要，旧前新后）。 */
export function fetchCommandCenterPlanRevisions(taskId: string): Promise<PlanRevisionSummary[]> {
  return invokeCommand<PlanRevisionSummary[]>("command_center_plan_revisions", { taskId });
}

/** 某一版的完整方案（只读）。 */
export function fetchCommandCenterPlanRevisionPlan(taskId: string, revision: number): Promise<PlanStep[]> {
  return invokeCommand<PlanStep[]>("command_center_plan_revision_plan", { taskId, revision });
}

/** 「开始执行」那一刻的执行设置（快照；还没点过开始执行 → null）与任务行上的现值
 *  （v0.10.2 需求15 批次02，只读面板用）。 */
export function fetchCommandCenterExecutionSettings(
  taskId: string,
): Promise<{ started: ExecutionSettingsSnapshot | null; current: ExecutionSettingsSnapshot }> {
  return invokeCommand<{ started: ExecutionSettingsSnapshot | null; current: ExecutionSettingsSnapshot }>(
    "command_center_execution_settings",
    { taskId },
  );
}

/** 这个任务的主会话忙不忙（v0.10.2 需求15 批次02，只读）：引擎问着的那一轮还活着时，
 * 人在主会话里发的话会排队。前端暂不调用，封装按契约先备着（命令清单的锚定里有它）。 */
export function fetchCommandCenterLeadBusy(taskId: string): Promise<LeadBusy> {
  return invokeCommand<LeadBusy>("command_center_lead_busy", { taskId });
}

// ── 执行者请求 ────────────────────────────────────────────────────────

export function answerCommandCenterRequest(requestId: string, answer: AnswerValue): Promise<void> {
  return invokeCommand<void>("command_center_answer_request", { requestId, answer });
}

// ── 会话页侧边任务面板 ────────────────────────────────────────────────

/** 某个会话属于哪个步骤；不属于任何步骤时为 null（是不是任务的主会话另问 `getCommandCenterLeadTaskForSession`）。 */
export function getCommandCenterStepForSession(sessionId: string): Promise<StepInfo | null> {
  return invokeCommand<StepInfo | null>("command_center_step_for_session", { sessionId });
}

/** 某个会话是不是某个任务的主会话（分派者的会话）；不是 → null。 */
export function getCommandCenterLeadTaskForSession(sessionId: string): Promise<LeadInfo | null> {
  return invokeCommand<LeadInfo | null>("command_center_lead_task_for_session", { sessionId });
}

/** 一步执行者会话的完整正文（与 get_session_messages 同形的 Message[]）：会话页待办面板把任务步骤
 *  当子智能体列、点开在右侧侧栏只读看它的会话用。步骤还没有会话号时后端如实报错。 */
export function getCommandCenterStepSessionMessages(stepId: string): Promise<Message[]> {
  return invokeCommand<Message[]>("command_center_step_session_messages", { stepId });
}

/** 需要你处理的任务数。 */
export function getCommandCenterAttentionCount(): Promise<number> {
  return invokeCommand<number>("command_center_attention_count");
}

/** 需要你处理的任务 id（入口跳转用：落到其中第一个）。 */
export function getCommandCenterAttentionTasks(): Promise<string[]> {
  return invokeCommand<string[]>("command_center_attention_tasks");
}
