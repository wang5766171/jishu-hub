/**
 * 测试夹具（仅测试引用）：任务指挥台的后端替身。
 *
 * 各测试文件自己声明 `vi.mock("@/hooks/use-invoke")`（mock 是文件作用域的），
 * 再把 mock 函数交给 installBackend 按命令名分发数据。
 */
import type { Mock } from "vitest";
import type { ModelPickerOption } from "@/features/chat-core/use-model-picker";
import type {
  CommandCenterAgent,
  CommandCenterProject,
  CommandCenterStep,
  CommandCenterTask,
  CreateTaskInput,
  DispatcherTurn,
  LeadInfo,
  PlanRevisionSummary,
  PlanStep,
  StepInfo,
  StepToolCalls,
  TaskDetail,
  TaskListItem,
  TaskGroupInfo,
  Tier,
  LeadSessionInfo,
  LeadWorkspace,
} from "../types";
import type { StepContentInput, UpdateStepInput } from "../api";
import { clearCreateTaskDraft } from "../create-task-draft";
import { makeTask, sampleAgents, sampleModelOptions, sampleProjects } from "./test-data";

export interface BackendData {
  tasks?: TaskListItem[];
  /** 按任务 id 的详情；读不到的任务抛错（模拟后端「任务不存在」）。 */
  details?: Record<string, TaskDetail | (() => TaskDetail)>;
  projects?: CommandCenterProject[];
  agents?: CommandCenterAgent[];
  /** 按智能体 id 的模型候选。 */
  modelOptions?: Record<string, ModelPickerOption[]>;
  /** 按智能体 id 的当前激活模型。 */
  activeModels?: Record<string, { provider: string; model: string } | null>;
  transcripts?: Record<string, DispatcherTurn[]>;
  /** 按任务 id 的「各步骤会话里的工具调用」（产物页签，v0.10.0 公司实测反馈轮第 13 条）。 */
  artifacts?: Record<string, StepToolCalls[] | (() => StepToolCalls[])>;
  /** 预览读文本文件：按路径给内容（默认给一行同名文字）。 */
  fileText?: (path: string) => string;
  /** 按任务 id 的「分派者会话在哪儿」（右栏「会话」页签用；装包后第二轮）。 */
  leadSessions?: Record<string, LeadSessionInfo | (() => LeadSessionInfo)>;
  /** 「分派者会话在哪个目录」（任务还没建时发起页问；装包后第八轮反馈第 3 条）。 */
  leadWorkspace?: LeadWorkspace;
  /** 按会话 id 的「属于哪个步骤」。 */
  stepForSession?: Record<string, StepInfo | null>;
  /** 按会话 id 的「是不是某个任务的主会话」（面板先问属于哪一步，不是任何一步才问这里）。 */
  leadTaskForSession?: Record<string, LeadInfo | null>;
  attentionCount?: number;
  /** 「需要你处理的任务」id（入口跳转用）。 */
  attentionTasks?: string[];
  /** 让某些命令失败：命令名 → 报错的原话（字符串拒绝，同后端）。 */
  fail?: Record<string, string>;
  /** 建任务请求的入参。`firstMessage` 是看板表单整理成的一段话（「出方案改成一段」，v0.10.1）；
   *  没传是 null（后端老版本没这个参数，给不给都建）。用例经 `argsOf(mock, "command_center_create_task")` 断言它。 */
  createTask?: (input: CreateTaskInput & { firstMessage?: string | null }) => CommandCenterTask;
  /** 在会话里直接发起任务之后做什么（默认：建一个「待分派」的新任务）。 */
  startFromConversation?: (input: CreateTaskInput) => CommandCenterTask;
  startTask?: (taskId: string) => CommandCenterTask;
  /** 重新分派之后做什么（例如把任务改成「待确认方案」）。 */
  replanTask?: (taskId: string, instruction: string) => void;
  /** 安排下一批（任务批次）之后做什么（例如把任务改成「分派中」）。 */
  addBatch?: (taskId: string, instruction: string) => void;
  deleteTask?: (taskId: string) => void;
  /** 归档 / 取消归档一批之后做什么（v0.10.1 需求11）。默认：把清单里这几条的 `archived` 改成给的那个值。 */
  archiveTasks?: (taskIds: string[], archived: boolean) => void;
  /** 直接调整方案（v0.10.2 需求15 批次01）：各命令之后做什么（默认一律成功、返回 null——用例多经 argsOf 断言入参）。 */
  appendStep?: (taskId: string, input: StepContentInput, afterStepIds?: string[]) => CommandCenterStep | null;
  insertStep?: (taskId: string, afterStepId: string, input: StepContentInput) => CommandCenterStep | null;
  updateStep?: (stepId: string, input: UpdateStepInput) => CommandCenterStep | null;
  moveStep?: (stepId: string, direction: "up" | "down" | "to", targetStepId?: string) => CommandCenterStep | null;
  removeStep?: (stepId: string) => void;
  holdStep?: (stepId: string) => CommandCenterStep | null;
  releaseStep?: (stepId: string) => CommandCenterStep | null;
  /** 按任务 id 的历次方案摘要（旧前新后）；默认空清单。 */
  planRevisions?: Record<string, PlanRevisionSummary[] | (() => PlanRevisionSummary[])>;
  /** 某一版的完整方案（只读）；默认空清单。 */
  planRevisionPlan?: (taskId: string, revision: number) => PlanStep[];
  /** 自己建的任务分组（v0.10.3 需求19）；默认空清单。替身里建 / 改 / 删同步改这份。 */
  groups?: TaskGroupInfo[];
  /** 分组自增序号：替身里建分组用它编号。 */
  nextGroupId?: number;
}

export type InvokeArgs = Record<string, unknown> | undefined;

export function installBackend(invokeMock: Mock, data: BackendData = {}): void {
  // 新建任务表单的草稿是模块级的（切页签不丢）；跨用例留着会串——每个用例从干净的草稿开始。
  clearCreateTaskDraft();
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string, args: InvokeArgs = {}) => {
    const failure = data.fail?.[cmd];
    if (failure !== undefined) return Promise.reject(failure);
    switch (cmd) {
      case "command_center_list_tasks":
        return data.tasks ?? [];
      case "command_center_get_task": {
        const found = data.details?.[String(args.taskId)];
        if (!found) throw new Error("任务不存在");
        return typeof found === "function" ? found() : found;
      }
      case "command_center_dispatcher_transcript":
        return data.transcripts?.[String(args.taskId)] ?? [];
      case "command_center_lead_session": {
        const own = data.leadSessions?.[String(args.taskId)];
        return typeof own === "function" ? own() : (own ?? { task_id: String(args.taskId), session_id: null, project_path: "", project_encoded: "", agent_id: "jishu-self" });
      }
      case "command_center_artifacts": {
        const own = data.artifacts?.[String(args.taskId)];
        return typeof own === "function" ? own() : (own ?? []);
      }
      case "read_text_file": {
        const path = String(args.path);
        const content = data.fileText ? data.fileText(path) : `（${path}）`;
        return { content, truncated: false, size: content.length };
      }
      case "read_image_as_data_url":
        return "data:image/png;base64,iVBORw0KGgo=";
      case "command_center_projects":
        return data.projects ?? sampleProjects();
      case "command_center_lead_workspace":
        return data.leadWorkspace ?? { project_path: "C:/hub/command-center/dispatcher", project_encoded: "hub-command-center-dispatcher" };
      case "command_center_agents":
        return data.agents ?? sampleAgents();
      case "get_model_picker_options":
        return data.modelOptions?.[String(args.agentId)] ?? sampleModelOptions();
      case "get_active":
        return data.activeModels?.[String(args.agentId)] ?? { provider: "zhipu", model: "glm-5.3" };
      case "command_center_step_for_session":
        return data.stepForSession?.[String(args.sessionId)] ?? null;
      case "command_center_lead_task_for_session":
        return data.leadTaskForSession?.[String(args.sessionId)] ?? null;
      case "command_center_attention_count":
        return data.attentionCount ?? 0;
      case "command_center_attention_tasks":
        return data.attentionTasks ?? [];
      case "command_center_start_task": {
        const taskId = String(args.taskId);
        if (data.startTask) return data.startTask(taskId);
        // 默认：任务离开「待确认方案」，开始执行。
        const found = data.details?.[taskId];
        const task = found ? (typeof found === "function" ? found() : found).task : data.tasks?.find((item) => item.id === taskId);
        if (!task) throw new Error("任务不存在");
        task.status = "active";
        return task;
      }
      case "command_center_replan_task":
        data.replanTask?.(String(args.taskId), String(args.instruction));
        return null;
      case "command_center_add_batch":
        // 需求3：安排下一批。真实后端等分派者出完方案才返回；替身只回调（用例在里面改任务状态）。
        data.addBatch?.(String(args.taskId), String(args.instruction));
        return null;
      case "command_center_delete_task": {
        const taskId = String(args.taskId);
        if (data.deleteTask) {
          data.deleteTask(taskId);
          return null;
        }
        // 默认：从列表与详情里拿掉。
        if (data.tasks) data.tasks = data.tasks.filter((item) => item.id !== taskId);
        if (data.details) delete data.details[taskId];
        return null;
      }
      case "command_center_rename_task": {
        // v0.10.3 需求20：改名。真实后端返回改完的任务；替身只把清单与详情里的名字改掉。
        const taskId = String(args.taskId);
        const title = String(args.title);
        if (data.tasks) data.tasks = data.tasks.map((item) => (item.id === taskId ? { ...item, title } : item));
        if (data.details?.[taskId]) {
          const detail = data.details[taskId];
          const current = typeof detail === "function" ? detail() : detail;
          data.details[taskId] = { ...current, task: { ...current.task, title } };
        }
        return makeTask({ id: taskId, title });
      }
      case "archive_set_tasks": {
        const taskIds = Array.isArray(args.taskIds) ? (args.taskIds as string[]).map(String) : [];
        const archived = Boolean(args.archived);
        if (data.archiveTasks) {
          data.archiveTasks(taskIds, archived);
        } else if (data.tasks) {
          const picked = new Set(taskIds);
          data.tasks = data.tasks.map((item) => (picked.has(item.id) ? { ...item, archived } : item));
        }
        return taskIds.length;
      }
      case "command_center_set_tier": {
        // 审批档的改动记进详情（界面重查后能看到新档位）。
        const found = data.details?.[String(args.taskId)];
        if (found && typeof found !== "function") found.task.tier = args.tier as Tier;
        return null;
      }
      // 直接调整方案（v0.10.2 需求15 批次01）：默认成功（返回 null）；用例要改状态时给回调。
      case "command_center_append_step":
        return data.appendStep?.(String(args.taskId), args as unknown as StepContentInput, args.afterStepIds as string[] | undefined) ?? null;
      case "command_center_insert_step":
        return data.insertStep?.(String(args.taskId), String(args.afterStepId), args as unknown as StepContentInput) ?? null;
      case "command_center_update_step":
        return data.updateStep?.(String(args.stepId), args as unknown as UpdateStepInput) ?? null;
      case "command_center_move_step":
        return data.moveStep?.(String(args.stepId), args.direction as "up" | "down" | "to", args.targetStepId as string | undefined) ?? null;
      case "command_center_remove_step":
        data.removeStep?.(String(args.stepId));
        return null;
      case "command_center_hold_step":
        return data.holdStep?.(String(args.stepId)) ?? null;
      case "command_center_release_step":
        return data.releaseStep?.(String(args.stepId)) ?? null;
      case "command_center_plan_revisions": {
        const own = data.planRevisions?.[String(args.taskId)];
        return typeof own === "function" ? own() : (own ?? []);
      }
      case "command_center_plan_revision_plan":
        return data.planRevisionPlan?.(String(args.taskId), Number(args.revision)) ?? [];
      // ── 任务分组（v0.10.3 需求19）：建 / 改 / 删同步改替身里的 groups；任务进出分组同步改
      // 清单行上的 group_id，用例重查后看得到。 ──
      case "command_center_list_groups":
        return data.groups ?? [];
      case "command_center_create_group": {
        // 入参是未知形状（InvokeArgs）：窄化成字符串再处理，不 String() 硬转。
        const name = typeof args.name === "string" ? args.name.trim() : "";
        if (!name) throw new Error("分组名字不能是空的，写点什么再保存");
        if ((data.groups ?? []).length >= 5) throw new Error("GROUP_LIMIT:最多 5 个分组，先删掉一个再建");
        const group = { id: `group-${(data.nextGroupId ?? 1)}`, name, created_at: 1000 + (data.nextGroupId ?? 1) };
        data.nextGroupId = (data.nextGroupId ?? 1) + 1;
        (data.groups ??= []).push(group);
        return group;
      }
      case "command_center_rename_group": {
        const group = (data.groups ?? []).find((item) => item.id === args.groupId);
        if (!group) throw new Error("分组已经不在了");
        group.name = typeof args.name === "string" ? args.name.trim() : group.name;
        return group;
      }
      case "command_center_delete_group": {
        const groupId = args.groupId;
        if (data.groups) data.groups = data.groups.filter((item) => item.id !== groupId);
        if (data.tasks) data.tasks = data.tasks.map((item) => (item.group_id === groupId ? { ...item, group_id: null } : item));
        return null;
      }
      case "command_center_set_task_group": {
        const taskId = args.taskId;
        const groupId = typeof args.groupId === "string" ? args.groupId : null;
        if (data.tasks) data.tasks = data.tasks.map((item) => (item.id === taskId ? { ...item, group_id: groupId } : item));
        return null;
      }
      case "command_center_create_task":
        return data.createTask
          ? data.createTask(args as unknown as CreateTaskInput)
          : makeTask({ id: "task-new", title: String(args.goal).slice(0, 20), goal: String(args.goal) });
      case "command_center_start_task_from_conversation":
        // 需求2 装包后第七轮反馈第 1 条 + 第八轮反馈第 2 条：会话里发起的任务先是「待出方案」（主智能体定验收标准——
        // 事项明确就当轮交出方案，实在看不出才问一次）。
        return data.startFromConversation
          ? data.startFromConversation(args as unknown as CreateTaskInput)
          : makeTask({ id: "task-new", title: String(args.goal).slice(0, 20), goal: String(args.goal), status: "pending" });
      default:
        // 动作类命令（取消 / 打断 / 推进 / …）默认成功。
        return null;
    }
  });
}

/** 某个命令每次调用时的入参。 */
export function argsOf(invokeMock: Mock, cmd: string): InvokeArgs[] {
  return invokeMock.mock.calls.filter((call) => call[0] === cmd).map((call) => call[1]);
}

/** 调用过的全部命令名。 */
export function commandsCalled(invokeMock: Mock): string[] {
  return invokeMock.mock.calls.map((call) => call[0] as string);
}
