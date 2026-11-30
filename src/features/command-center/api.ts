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
import type {
  AnswerValue,
  CommandCenterAgent,
  CommandCenterProject,
  CommandCenterSettings,
  CommandCenterTask,
  CreateTaskInput,
  DispatcherTurn,
  StepInfo,
  StepToolCalls,
  TalkReply,
  TaskDetail,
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

export function createCommandCenterTask(input: CreateTaskInput): Promise<CommandCenterTask> {
  return invokeCommand<CommandCenterTask>("command_center_create_task", {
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
  });
}

export function getCommandCenterTask(taskId: string): Promise<TaskDetail> {
  return invokeCommand<TaskDetail>("command_center_get_task", { taskId });
}

/** 和这个任务的分派者说一句话（v0.10.0 公司实测反馈轮第 6 条）。分派者正忙时后端会让这句话排队，命令跟着等。 */
export function talkToCommandCenterDispatcher(taskId: string, message: string): Promise<TalkReply> {
  return invokeCommand<TalkReply>("command_center_talk", { taskId, message });
}

export function getDispatcherTranscript(taskId: string): Promise<DispatcherTurn[]> {
  return invokeCommand<DispatcherTurn[]>("command_center_dispatcher_transcript", { taskId });
}

/** 这个任务各步骤会话里的工具调用（产物页签，v0.10.0 公司实测反馈轮第 13 条）。 */
export function getCommandCenterArtifacts(taskId: string): Promise<StepToolCalls[]> {
  return invokeCommand<StepToolCalls[]>("command_center_artifacts", { taskId });
}

export function cancelCommandCenterTask(taskId: string): Promise<void> {
  return invokeCommand<void>("command_center_cancel_task", { taskId });
}

/** 确认分派方案：之后才开始执行（方案待确认的状态下才可用）。 */
export function startCommandCenterTask(taskId: string): Promise<CommandCenterTask> {
  return invokeCommand<CommandCenterTask>("command_center_start_task", { taskId });
}

/** 删除任务档案（只对已结束的任务：已完成 / 已取消）。 */
export function deleteCommandCenterTask(taskId: string): Promise<void> {
  return invokeCommand<void>("command_center_delete_task", { taskId });
}

export function replanCommandCenterTask(taskId: string, instruction: string): Promise<void> {
  return invokeCommand<void>("command_center_replan_task", { taskId, instruction });
}

/**
 * 安排下一批（需求3）：任务走完（已完成 / 需要处理 / 已取消）之后，带着前面所有批次的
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

// ── 执行者请求 ────────────────────────────────────────────────────────

export function answerCommandCenterRequest(requestId: string, answer: AnswerValue): Promise<void> {
  return invokeCommand<void>("command_center_answer_request", { requestId, answer });
}

// ── 设置 ──────────────────────────────────────────────────────────────

export function getCommandCenterSettings(): Promise<CommandCenterSettings> {
  return invokeCommand<CommandCenterSettings>("command_center_settings_get");
}

export function setCommandCenterSettings(settings: CommandCenterSettings): Promise<CommandCenterSettings> {
  return invokeCommand<CommandCenterSettings>("command_center_settings_set", { settings });
}

// ── 会话页侧边任务面板 ────────────────────────────────────────────────

/** 某个会话属于哪个步骤；不属于任何步骤（普通会话）时为 null。 */
export function getCommandCenterStepForSession(sessionId: string): Promise<StepInfo | null> {
  return invokeCommand<StepInfo | null>("command_center_step_for_session", { sessionId });
}

/** 需要你处理的任务数。 */
export function getCommandCenterAttentionCount(): Promise<number> {
  return invokeCommand<number>("command_center_attention_count");
}

/** 需要你处理的任务 id（入口跳转用：落到其中第一个）。 */
export function getCommandCenterAttentionTasks(): Promise<string[]> {
  return invokeCommand<string[]>("command_center_attention_tasks");
}
