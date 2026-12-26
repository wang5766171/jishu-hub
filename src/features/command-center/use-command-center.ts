/**
 * 任务指挥台——数据钩子（v0.10.0 需求2）。
 *
 * 指挥台页面的全部数据在这里取：任务列表、选中任务的详情、设置、候选项
 * （项目 / 智能体），以及全部动作。组件经 `useCommandCenter()` 拿同一份，
 * 不层层透传。
 *
 * 订阅任务层的变更事件（见 use-command-center-events）：每次变更后重查；
 * 变更带任务 id 且不是当前选中的那个时，只重查列表。重查都带序号——先发
 * 后到的旧结果不覆盖新的（切任务、连点动作时不会串台）。
 *
 * 动作函数失败时原样抛出，由调用方决定在哪里提示（见 use-action-state）。
 */
import { createContext, createElement, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { devLog } from "@/lib/dev-log";
import { userFacingError } from "@/lib/user-facing-error";
import { rememberNewTask, rememberViewedTask } from "@/lib/command-center-nav";
import { setTaskBarSnapshot, setViewMode } from "./command-center-view";
import { setPendingLeadFirstMessage } from "./lead-first-message";
import {
  addCommandCenterBatch,
  answerCommandCenterRequest,
  advanceCommandCenterStep,
  appendCommandCenterStep,
  archiveCommandCenterTasks,
  cancelCommandCenterTask,
  createCommandCenterGroup,
  createCommandCenterTask,
  deleteCommandCenterGroup,
  deleteCommandCenterTask,
  fetchCommandCenterAgents,
  fetchCommandCenterProjects,
  getCommandCenterAttentionCount,
  getCommandCenterLeadTaskForSession,
  getCommandCenterTask,
  getCommandCenterStepForSession,
  getLeadSession,
  holdCommandCenterStep,
  insertCommandCenterStep,
  listCommandCenterGroups,
  listCommandCenterTasks,
  moveCommandCenterStep,
  releaseCommandCenterStep,
  removeCommandCenterStep,
  replanCommandCenterTask,
  renameCommandCenterGroup,
  renameCommandCenterTask,
  setCommandCenterTaskGroup,
  startCommandCenterTaskFromConversation,
  interruptCommandCenterStep,
  retryCommandCenterPlan,
  retryCommandCenterStep,
  setCommandCenterStepAgent,
  setCommandCenterTier,
  skipCommandCenterStep,
  startCommandCenterTask,
  updateCommandCenterStep,
} from "./api";
import { groupTasksWithUserGroups, projectLabelOf } from "./labels";
import { useCommandCenterEvents } from "./use-command-center-events";
import type {
  AnswerValue,
  CommandCenterAgent,
  CommandCenterProject,
  CommandCenterTask,
  CreateTaskInput,
  SessionTaskInfo,
  StepInfo,
  TaskDetail,
  TaskGroupInfo,
  TaskListItem,
  LeadSessionInfo,
  Tier,
} from "./types";
import { cloneCommandCenterStep } from "./api";
import type { StepContentInput, UpdateStepInput } from "./api";

export interface UseCommandCenterStateOptions {
  /** 打开时就选中的任务（从别处带任务 id 跳转过来）。 */
  initialTaskId?: string | null;
  /** 打开时就落在新建任务页（上次是从那儿离开的）：清单到了也不把最近的任务选回来。 */
  initialNewTask?: boolean;
}

export interface CommandCenterState {
  // ── 候选项 ──
  projects: CommandCenterProject[];
  agents: CommandCenterAgent[];
  /** 候选清单到过一次（之后表单才判「有没有可用的智能体」、才让提交）。 */
  candidatesReady: boolean;
  reloadCandidates(): Promise<void>;
  /** 项目给人看的名字（候选清单里的显示名；对不上退回路径最后一段）。 */
  projectLabel(path: string | null | undefined): string | null;

  // ── 任务列表 ──
  tasks: TaskListItem[];
  listLoading: boolean;
  listError: string | null;
  /**
   * 自己建的任务分组，按建的先后排（v0.10.3 需求19）：列表最上面的分组节、右键「加入分组」
   * 子菜单、「上限 5 个」的判定都按这一份画。读不出当空（清单照常出，分组节没有）。
   */
  groups: TaskGroupInfo[];

  // ── 选中的任务 ──
  /** 「正在看什么」只有这一处决定：选中的任务。v0.10.0 公司实测反馈第 5 条：此前表单开关是页面自己的状态、靠
   *  「选中值变化」的副作用收起——点「新建任务」没动选中，再点原来那个任务选中值也没变，表单就收不起来了。
   *  v0.10.0 需求2 装包后第八轮反馈第 3 / 4 条起（用户：「我切换上方tab的时候，如果是在新会话界面切换到，那么
   *  自然就进入看板的新任务界面」）**没选任务 = 正在新建**，不再另设表单开关：两个页签各是「新建」的一副样子——
   *  「会话」页签里是常规新会话页（发起任务的输入框），「看板」页签里是新建任务表单，切页签就在这两副样子之间切。
   *  点任何任务行都收起新建、落到那个任务。 */
  selectedTaskId: string | null;
  /** 选中一个任务：同时离开「新建」（包括点的还是原来那个任务）。 */
  selectTask(taskId: string | null): void;
  /**
   * 新建任务表单上的「取消」：丢下表单、回「会话」页签的新会话页——还是「新建」、什么都不选（表单只能从新会话页
   * 切页签进来，取消就是回到它那儿；表单里填的草稿由表单自己清掉）。要看哪个任务，点左栏的任务行。
   */
  closeCreateForm(): void;
  /** 左栏「新建任务」：什么都不选，页签不动——停在看板就是新建任务表单，停在会话就是常规新会话页（直接说一句话发起任务）。 */
  startFromConversation(): void;
  /** 选中任务的详情；没选或还在读第一份时为 null。 */
  detail: TaskDetail | null;
  detailLoading: boolean;
  detailError: string | null;
  /** 需求31 B4（R3）：会话信息（`command_center_lead_session`）——选中变化那一拍与详情**同帧并行**读的那份
   *  （taskId 已对齐选中任务）；null = 还没读到 / 不在读 / 读失败。会话页签挂上时直接用它，为 null 才自己发。 */
  leadSession?: LeadSessionInfo | null;
  /** 会话信息在不在读（与 `leadSession` 配套；旧提供方可以不给，消费方按「没有」回落自己读）。 */
  leadSessionLoading?: boolean;
  /** 重读会话信息（换任务、会话号还没解析出来时由会话页签按 1.5s 节奏续问）。旧提供方可不给。 */
  refreshLeadSession?: (taskId: string) => Promise<LeadSessionInfo>;

  // ── 动作（失败时抛出）──
  /**
   * 新建任务（看板表单发起）。`firstMessage` 是表单按界面语言整理成的一段话（「出方案改成一段」：
   * 看板发起在后台与「在会话里发起」同一条路，主智能体在那一轮里把方案交上来）；不给后端就拿目标当第一句。
   */
  createTask(input: CreateTaskInput, firstMessage?: string | null): Promise<CommandCenterTask>;
  /**
   * 在会话里直接发起任务：goal 是用户说的那一句，按新建任务的默认值建任务（v0.10.0 需求2 装包后第七轮反馈第 1 条）。
   * `firstMessage` 是原样发给主智能体的第一句话（第八轮反馈第 3 条：发起页是常规会话页的输入框，那句话里可能带
   * 附件说明、点名的技能）；不给就是 goal。`liveId` 是发起那一次起的直播编号（v0.10.2 需求2 第 3 件）——
   * 后台起主智能体那一轮用它，前端起的直播才接得上事件；看板表单那条路没有，不给。
   */
  startTaskFromConversation(input: CreateTaskInput, firstMessage?: string | null, liveId?: string | null): Promise<CommandCenterTask>;
  /** 确认分派方案，之后才开始执行。 */
  startTask(taskId: string): Promise<void>;
  cancelTask(taskId: string): Promise<void>;
  /** 删除任务档案（只对已结束的任务）。删掉的是当前选中的那个时，改选相邻的一个，或回到空态。 */
  deleteTask(taskId: string): Promise<void>;
  /**
   * 删除一批任务档案（v0.10.1 需求11）：只能删已结束的，哪些能删由调用方先挑好；这里只重查一次。
   * 有几条没删掉时其余的照常生效，并抛出 [`PartialDeleteError`]（带着条数）；一条都没删掉时抛出后端的那句话。
   */
  deleteTasks(taskIds: string[]): Promise<void>;
  /**
   * 归档 / 取消归档一批任务（v0.10.1 需求11）：只是清单上的一个标记，任务自己的运行不受影响。
   * 失败时抛出后端给的那句话。
   */
  archiveTasks(taskIds: string[], archived: boolean): Promise<void>;
  // ── 任务分组（v0.10.3 需求19）──
  /**
   * 建一个分组（右键「加入分组」→「新建分组…」）。后端口径：空白存不了、超 40 截断；建满 5 个
   * 报带 `GROUP_LIMIT:` 前缀的错（菜单在满的时候本来就灰掉了，这里是最后一道）。失败时抛出。
   */
  createTaskGroup(name: string): Promise<TaskGroupInfo>;
  /** 改分组名（分组标题条右键「重命名分组」）。失败时抛出后端给的那句话。 */
  renameTaskGroup(groupId: string, name: string): Promise<void>;
  /** 删除分组（分组标题条右键「删除分组」）：不删任务，里面的任务回到普通列表。失败时抛出。 */
  deleteTaskGroup(groupId: string): Promise<void>;
  /** 把任务放进 / 挪到 / 移出分组：`groupId` 给 null = 移出分组。失败时抛出后端给的那句话。 */
  setTaskGroup(taskId: string, groupId: string | null): Promise<void>;
  replanTask(taskId: string, instruction: string): Promise<void>;
  /** 右键「重命名」（v0.10.3 需求20）：改任务的名字；后端只写名字这一列，成功后重查（各处显示跟着变）。 */
  renameTask(taskId: string, title: string): Promise<void>;
  /**
   * 安排下一批（任务批次）：只能对走完的任务（已完成 / 需要处理 / 已取消）调用；和重新分派
   * 一样等到分派者把方案出完才返回，失败时抛出后端给的那句话。
   */
  addBatch(taskId: string, instruction: string): Promise<void>;
  setTier(taskId: string, tier: Tier): Promise<void>;
  interruptStep(stepId: string): Promise<void>;
  advanceStep(stepId: string, message: string): Promise<void>;
  retryStep(stepId: string): Promise<void>;
  skipStep(stepId: string): Promise<void>;
  /**
   * 改某一步的执行者（v0.10.1 需求4「按步骤指定执行智能体」）：只对分步指定的任务、只对还没开始的
   * 步骤生效；`agentId` 为 null = 改回任务的默认执行者。v0.10.2 需求15：`model` 同时定这一步的模型
   * （只对内置智能体）；不给或里面是 null = 跟任务规则。失败时抛出后端给的那句话。
   */
  setStepAgent(stepId: string, agentId: string | null, model?: { provider: string | null; model: string | null }): Promise<void>;
  /**
   * 直接调整方案（v0.10.2 需求15 批次01）：在最后追加一步（`afterStepIds` 不给 = 接在最后）。
   * 不经过主智能体，点下去就完成；失败时抛出后端给的那句话。
   */
  appendStep(taskId: string, input: StepContentInput, afterStepIds?: string[]): Promise<void>;
  /** 直接调整：在某一步后面插入一步（和别的步骤并行）。 */
  insertStep(taskId: string, afterStepId: string, input: StepContentInput): Promise<void>;
  /**
   * 直接调整：改一步还没开跑的内容。没给的字段不改；`agentId` 给 null = 改回任务默认执行者；
   * `provider` / `model` 给 null = 清掉。
   */
  updateStep(stepId: string, input: UpdateStepInput): Promise<void>;
  /** 从这一步克隆出一步（v0.10.3 需求10）。 */
  cloneStep(stepId: string): Promise<void>;
  /** 直接调整：上移 / 下移 / 挪到某一步后面。 */
  moveStep(stepId: string, direction: "up" | "down" | "to", targetStepId?: string): Promise<void>;
  /** 直接调整：删一步（原来依赖它的步骤改成依赖「它自己的依赖」）。 */
  removeStep(stepId: string): Promise<void>;
  /** 暂缓一步（只对排队中 / 就绪；v0.10.2 需求15）。 */
  holdStep(stepId: string): Promise<void>;
  /** 取消暂缓，回到排队中。 */
  releaseStep(stepId: string): Promise<void>;
  /**
   * 「没拿到方案」之后重试（v0.10.1 需求4）：还没有方案的任务重新请分派者出方案。和重新分派一样
   * 等到方案出来才返回，失败时抛出后端给的那句话。
   */
  retryPlan(taskId: string): Promise<void>;
  answerRequest(requestId: string, answer: AnswerValue): Promise<void>;
  /** 立刻重查；带任务 id 时只重查列表和该任务（当前选中的话）。 */
  refresh(changedTaskId?: string | null): Promise<void>;
}

interface DetailBox {
  taskId: string;
  data: TaskDetail;
}

/** 删一批任务时有几条没删掉（其余的已经删了）：带着条数，话由调用方按界面语言说。 */
export class PartialDeleteError extends Error {
  constructor(
    readonly failedCount: number,
    readonly totalCount: number,
  ) {
    super(`${failedCount} of ${totalCount} tasks were not deleted`);
    this.name = "PartialDeleteError";
  }
}

/**
 * 删掉一个任务后该选中谁：按列表的分组顺序，原位置后面最近的那一个；后面没有了就前面最近的那一个。
 * `before` 是删除前的列表（含被删的那个），`removedId` 是被删的。自己建的分组节排在最前面
 * （v0.10.3 需求19），删除后的相邻位也按这份顺序算。
 */
export function pickNeighborTask(
  before: readonly TaskListItem[],
  groups: readonly TaskGroupInfo[],
  removedId: string,
): TaskListItem | null {
  const { userSections, statusGroups } = groupTasksWithUserGroups(before, groups);
  const ordered = [...userSections.flatMap((section) => section.tasks), ...statusGroups.flatMap((group) => group.tasks)];
  const others = ordered.filter((task) => task.id !== removedId);
  const rank = Math.max(ordered.findIndex((task) => task.id === removedId), 0);
  return others[rank] ?? others[rank - 1] ?? null;
}

/**
 * 最近有动静的那个任务：`updated_at` 最大；一样新时取清单里靠前的。空清单给 null。
 * （v0.10.0 公司实测反馈轮第 11 条：进入指挥台默认落到一个任务上。）
 */
export function pickMostRecentTask(tasks: readonly TaskListItem[]): TaskListItem | null {
  let latest: TaskListItem | null = null;
  for (const task of tasks) {
    if (!latest || (task.updated_at ?? 0) > (latest.updated_at ?? 0)) latest = task;
  }
  return latest;
}

export function useCommandCenterState(options: UseCommandCenterStateOptions = {}): CommandCenterState {
  const [tasks, setTasks] = useState<TaskListItem[]>([]);
  // 自己建的任务分组（v0.10.3 需求19）：跟任务清单同一路重查；读不出当空（分组节没有，不拖垮页面）。
  const [groups, setGroups] = useState<TaskGroupInfo[]>([]);
  // 最新列表的同步读法（删除任务后算「下一个选中谁」时要读它）。
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [projects, setProjects] = useState<CommandCenterProject[]>([]);
  const [agents, setAgents] = useState<CommandCenterAgent[]>([]);
  // 候选清单（项目 / 智能体）到了没有：没到之前新建表单不判「没有可用的智能体」，也不让提交。
  const [candidatesReady, setCandidatesReady] = useState(false);

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(options.initialTaskId ?? null);
  const selectedRef = useRef<string | null>(selectedTaskId);
  selectedRef.current = selectedTaskId;
  // 人点了「新建任务」= 明确要「什么都不选」（「会话」页签里是常规新会话页，直接说一句话发起任务）：默认落点那条
  // 效果不再把最近的任务选回来。只在这次打开里有效（页面重挂就归零）；带着「落在新建任务页」进来时一开场就成立。
  const stayUnselectedRef = useRef(options.initialNewTask ?? false);
  const [detailBox, setDetailBox] = useState<DetailBox | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  // 需求31 B4（R3 / R31-8）：会话信息与详情并行——入参在清单/选中那一刻就都已知，不必等详情回来再串行发。
  // 串行四跳（清单 → 详情 → 会话信息 → 消息）是「会话区进指挥台两次中间态」的第一根因。
  const [leadSessionBox, setLeadSessionBox] = useState<{ taskId: string; data: LeadSessionInfo } | null>(null);
  const [leadSessionLoading, setLeadSessionLoading] = useState(false);
  const leadSessionRunRef = useRef(0);

  const listRunRef = useRef(0);
  const detailRunRef = useRef(0);

  const logFailure = useCallback((what: string, e: unknown) => {
    devLog("ipc", `[command-center] ${what} failed`, { error: String(e) });
  }, []);

  // ── 重查 ──
  const refreshTasks = useCallback(async (): Promise<TaskListItem[]> => {
    const run = ++listRunRef.current;
    try {
      const [rows, groupRows] = await Promise.all([
        listCommandCenterTasks(),
        listCommandCenterGroups().catch((e: unknown) => {
          logFailure("list_groups", e);
          return [] as TaskGroupInfo[];
        }),
      ]);
      if (run !== listRunRef.current) return [];
      setTasks(rows);
      setGroups(groupRows);
      setListError(null);
      return rows;
    } catch (e) {
      if (run !== listRunRef.current) return [];
      logFailure("list_tasks", e);
      setListError(userFacingError(e));
      return [];
    } finally {
      if (run === listRunRef.current) setListLoading(false);
    }
  }, [logFailure]);

  const refreshDetail = useCallback(async (silent: boolean) => {
    const taskId = selectedRef.current;
    const run = ++detailRunRef.current;
    if (!taskId) {
      setDetailBox(null);
      setDetailLoading(false);
      return;
    }
    if (!silent) setDetailLoading(true);
    try {
      const data = await getCommandCenterTask(taskId);
      if (run !== detailRunRef.current) return;
      setDetailBox({ taskId, data });
      setDetailError(null);
    } catch (e) {
      if (run !== detailRunRef.current) return;
      logFailure("get_task", e);
      setDetailError(userFacingError(e));
    } finally {
      if (run === detailRunRef.current) setDetailLoading(false);
    }
  }, [logFailure]);

  // 需求31 B4（R3 / R31-8）：会话信息重读——选中变化那一拍与 refreshDetail 同帧发（见下面的选中 effect）；
  // 会话号还没解析出来（刚建的任务）时由 LeadConversation 按既有的 1.5s 节奏经这里续问。失败不置全局错
  //（LeadConversation 自己的回落读会在它的那一块里给人看），晚到结果不覆盖新任务。
  const refreshLeadSession = useCallback(async (taskId: string): Promise<LeadSessionInfo> => {
    const run = ++leadSessionRunRef.current;
    setLeadSessionLoading(true);
    try {
      const data = await getLeadSession(taskId);
      if (run !== leadSessionRunRef.current) return data;
      setLeadSessionBox({ taskId, data });
      return data;
    } catch (e) {
      if (run === leadSessionRunRef.current) logFailure("lead_session", e);
      throw e;
    } finally {
      if (run === leadSessionRunRef.current) setLeadSessionLoading(false);
    }
  }, [logFailure]);

  const reloadCandidates = useCallback(async () => {
    const [projectList, agentList] = await Promise.all([
      fetchCommandCenterProjects().catch((e: unknown) => {
        logFailure("projects", e);
        return [] as CommandCenterProject[];
      }),
      fetchCommandCenterAgents().catch((e: unknown) => {
        logFailure("agents", e);
        return [] as CommandCenterAgent[];
      }),
    ]);
    setProjects(projectList);
    setAgents(agentList);
    setCandidatesReady(true);
  }, [logFailure]);

  /** 变更后的重查：列表总是查；详情与对话只在「就是选中的那个任务」或「不知道是哪个」时查。 */
  const refresh = useCallback(async (changedTaskId: string | null = null) => {
    const selected = selectedRef.current;
    const jobs: Promise<unknown>[] = [refreshTasks()];
    if (selected && (changedTaskId === null || changedTaskId === selected)) {
      jobs.push(refreshDetail(true));
    }
    await Promise.all(jobs);
  }, [refreshTasks, refreshDetail]);

  // ── 首次加载 + 变更订阅 ──
  useEffect(() => {
    void refreshTasks();
    void reloadCandidates();
    // 只在挂载时跑一次；后续刷新由 refresh / 变更事件驱动。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useCommandCenterEvents((taskId) => {
    void refresh(taskId);
  });

  // ── 选中变化：读详情 + 会话信息（需求31 B4：两者同帧并行，入参同一拍都已已知）；上一个任务的详情 / 会话信息不留在屏幕上 ──
  useEffect(() => {
    setDetailError(null);
    void refreshDetail(false);
    if (selectedTaskId !== null) {
      void refreshLeadSession(selectedTaskId).catch(() => undefined);
    } else {
      setLeadSessionBox(null);
    }
  }, [selectedTaskId, refreshDetail, refreshLeadSession]);

  // ── 动作 ──
  /** 「正在看某个任务」：选中就是唯一的那份状态（没选任务 = 正在新建），这里一次写，不靠「值变了」的副作用。 */
  const showTask = useCallback((taskId: string | null) => {
    // 先把人选的记进 ref：清单刚到、默认落点那条效果还没跑完时人就点了另一行，那条效果读到的
    // 是人选的这个，不会把它盖回「最近有动静的那个」。
    selectedRef.current = taskId;
    setSelectedTaskId(taskId);
    // 选任务不动页签（v0.10.0 需求2 装包后第九轮反馈，用户：「我在看板，点击任务列表，就进入看板，
    // 现在在看板点击列表也进会话，只有在常规会话区切到任务控制台的时候才默认进会话」）：默认落会话
    // 只在进入指挥台那一刻（`leaveCenterView` 每次离开时复位页签）。
    if (taskId !== null) {
      // 人选了任务：「什么都不选」的状态结束，之后默认落点照常管事。
      stayUnselectedRef.current = false;
    }
    // 看过哪个任务记下来（这次运行内）：下次从左栏进指挥台、没有需要你处理的任务时落回它。
    rememberViewedTask(taskId);
  }, []);
  /**
   * 什么都不选。之后清单刷新也不把最近的任务选回来（v0.10.0 装包后第七轮反馈第 1 条「可以通过会话直接
   * 发起任务」、第八轮反馈第 4 条）。页签不动——停在哪个页签，新建就是哪一副样子（会话页签是发起页，
   * 看板页签是新建表单）。同时记下「停在新建任务页」：从这儿离开任务区，下次进来（没有需要你处理的
   * 任务时）还落在这儿；之后再选中哪个任务，记的就换成那个任务。
   */
  const deselectForCreate = useCallback(() => {
    stayUnselectedRef.current = true;
    selectedRef.current = null;
    setSelectedTaskId(null);
    rememberNewTask();
  }, []);
  /** 新建表单上的「取消」：丢下表单，回发起页（会话页签的常规新会话页）。 */
  const closeCreateForm = useCallback(() => {
    deselectForCreate();
    setViewMode("chat");
  }, [deselectForCreate]);
  /**
   * 左栏「新建任务」：在哪儿点的新建就留在哪儿（v0.10.1 需求4 批次08，用户 2026-12-15 晚：「在看板页面，
   * 点击新建任务进的是会话页面，这个改成一致逻辑吧，在看板新建就进看板」）——停在看板就是新建任务表单，
   * 停在会话就是发起页。以前一律切到会话页签。
   */
  const startFromConversation = deselectForCreate;

  // ── 顶部任务条要的一行摘要（v0.10.0 公司实测反馈轮第 8 条）：唯一写点在这里 ──
  useEffect(() => {
    const row = tasksRef.current.find((task) => task.id === selectedRef.current) ?? null;
    setTaskBarSnapshot(
      row
        ? {
            taskId: row.id,
            status: row.status,
            running: row.running_steps,
            attention: row.attention_steps,
            totalSteps: row.total_steps,
            completedSteps: row.completed_steps,
          }
        : null,
    );
  }, [tasks, selectedTaskId]);

  // ── 默认落点（v0.10.0 公司实测反馈轮第 11 条，用户裁决「甲」）──
  // 没带着任务进来：任务清单到了就落在最近有动静的那个任务上，不用再手点一下列表。
  // 带着任务进来的照旧落它——除非清单里已经没有它（比如被删了），那就同样落到最近的，
  // 不让人对着一个「任务不存在」的右栏。只在「没有选中的任务」时才定：人已经选了哪个任务、
  // 或者清单回来之前已经点了「新建」，都不抢。
  useEffect(() => {
    if (listLoading || listError !== null) return;
    // 人点了「新建任务」：什么都不选，留给新会话页。
    if (stayUnselectedRef.current) return;
    const selected = selectedRef.current;
    if (selected !== null && tasks.some((task) => task.id === selected)) {
      rememberViewedTask(selected);
      return;
    }
    const latest = pickMostRecentTask(tasks);
    if (latest) showTask(latest.id);
  }, [listLoading, listError, tasks, showTask]);

  const createTask = useCallback(async (input: CreateTaskInput, firstMessage?: string | null) => {
    const task = await createCommandCenterTask(input, firstMessage);
    const words = firstMessage?.trim();
    if (words) {
      // 看板发起带了整理好的那句话时，它也是引擎替人发的（v0.10.1「出方案改成一段」：和会话发起同一条路）——
      // 同样记成「待交接的第一句」，主智能体的会话页签先把它画出来，等页面自己读到它再摘。没带那句话的
      //（后端照旧直接出考卷，会话里没有这一句）不记，不然会画出一句磁盘上没有的话。
      setPendingLeadFirstMessage(task.id, words);
    }
    showTask(task.id);
    await refreshTasks();
    return task;
  }, [refreshTasks, showTask]);

  const startTaskFromConversation = useCallback(async (input: CreateTaskInput, firstMessage?: string | null, liveId?: string | null) => {
    const task = await startCommandCenterTaskFromConversation(input, firstMessage, liveId);
    // 那句话是引擎替人发的（`send_message_as`），会话页要拿到真实会话号才挂上（2026-12-10 反馈第 4 条）：
    // 记成「待交接的第一句」，主智能体的会话页签先把它画出来，等页面自己读到它再摘（回落规则与后端
    // `lead_first_message` 一致：firstMessage 有字用它，否则目标）。带上直播编号（v0.10.2 需求2 第 3 件）：
    // 任务的会话栏挂上来时按它接前端起的那条直播。
    setPendingLeadFirstMessage(task.id, firstMessage?.trim() || input.goal, liveId ?? undefined);
    // 建完就落在这个任务的会话上：主智能体正在回答那句话。
    showTask(task.id);
    await refreshTasks();
    return task;
  }, [refreshTasks, showTask]);

  const afterChange = useCallback(async (changedTaskId: string | null) => {
    // 变更事件可能晚到：动作成功后自己先重查一次，界面立刻跟上。
    await refresh(changedTaskId);
  }, [refresh]);

  const cancelTask = useCallback(async (taskId: string) => {
    await cancelCommandCenterTask(taskId);
    await afterChange(taskId);
  }, [afterChange]);

  const startTask = useCallback(async (taskId: string) => {
    await startCommandCenterTask(taskId);
    await afterChange(taskId);
  }, [afterChange]);

  /**
   * 删除一批（单个删除也走这里）：一条一条删，删完只处理一次选中、只重查一次。哪几条没删掉不影响其余的
   * （那种情况抛 [`PartialDeleteError`]，带着没删掉几条、一共几条，话由调用方说）；一条都没删掉时抛出第一句错话。
   */
  const deleteTasks = useCallback(async (taskIds: string[]) => {
    const failed: { id: string; message: string }[] = [];
    for (const taskId of taskIds) {
      try {
        await deleteCommandCenterTask(taskId);
      } catch (err) {
        failed.push({ id: taskId, message: err instanceof Error ? err.message : String(err) });
      }
    }
    const gone = new Set(taskIds.filter((taskId) => !failed.some((item) => item.id === taskId)));
    if (gone.size === 0) {
      if (failed.length > 0) throw new Error(failed[0].message);
      return;
    }
    // 先把这几条从列表缓存里拿掉，再处理选中：被删的任务不能再被读一次。
    const before = tasksRef.current;
    const selectedNow = selectedRef.current;
    const wasSelected = selectedNow !== null && gone.has(selectedNow);
    // 改选也走 `showTask`：换了一个任务就落回它的会话页签，和点列表换任务是同一条规矩。
    // 相邻的那个按「其余被删的已经不在、被删的选中那个还在原位」的那份清单找——落在它原来位置的后一个，没有就前一个。
    // 分组节排在最前面（需求19），相邻位按这份顺序算；groups 走闭包（回调依赖里有它）。
    const next = wasSelected
      ? pickNeighborTask(
          before.filter((task) => !gone.has(task.id) || task.id === selectedNow),
          groups,
          selectedNow,
        )
      : null;
    if (wasSelected) showTask(next?.id ?? null);
    // 在途的详情读取作废，被删任务的详情立刻从屏幕上拿掉。
    detailRunRef.current += 1;
    setDetailLoading(false);
    setDetailError(null);
    setDetailBox((prev) => (prev !== null && gone.has(prev.taskId) ? null : prev));
    setTasks(before.filter((task) => !gone.has(task.id)));
    // 只重查列表：变更事件随后带被删任务的 id 到达时，选中的已是别的任务（或没有），不会去读它。
    await refreshTasks();
    if (failed.length > 0) throw new PartialDeleteError(failed.length, taskIds.length);
  }, [refreshTasks, showTask, groups]);

  const deleteTask = useCallback((taskId: string) => deleteTasks([taskId]), [deleteTasks]);

  /** v0.10.1 需求11：归档 / 取消归档一批任务；改完重查（「需要你处理」的数字跟着变）。 */
  const archiveTasks = useCallback(async (taskIds: string[], archived: boolean) => {
    await archiveCommandCenterTasks(taskIds, archived);
    await afterChange(null);
  }, [afterChange]);

  // ── 任务分组（v0.10.3 需求19）：建 / 改名 / 删除都是分组节和子菜单的事，任务进出分组连带
  // 角标数字；统一按「全部可能变了」重查，后端命令改完本来就发一次「有变化，重读」，这里
  // 先重查一拍让界面立刻跟上。 ──
  const createTaskGroup = useCallback(async (name: string) => {
    const group = await createCommandCenterGroup(name);
    devLog("panel", `[task-list]「新建分组」建了分组 ${group.id}「${group.name}」`, {
      groupId: group.id,
      name: group.name,
    });
    await afterChange(null);
    return group;
  }, [afterChange]);

  const renameTaskGroup = useCallback(
    async (groupId: string, name: string) => {
      const group = await renameCommandCenterGroup(groupId, name);
      devLog("panel", `[task-list]「重命名分组」${groupId}改成「${group.name}」`, { groupId, name: group.name });
      await afterChange(null);
    },
    [afterChange],
  );

  const deleteTaskGroup = useCallback(
    async (groupId: string) => {
      await deleteCommandCenterGroup(groupId);
      devLog("panel", `[task-list]「删除分组」${groupId}：里面的任务回到普通列表`, { groupId });
      await afterChange(null);
    },
    [afterChange],
  );

  const setTaskGroup = useCallback(
    async (taskId: string, groupId: string | null) => {
      await setCommandCenterTaskGroup(taskId, groupId);
      devLog("panel", `[task-list]「加入分组」任务 ${taskId} 的分组 → ${groupId ?? "（移出）"}`, {
        taskId,
        groupId,
      });
      await afterChange(null);
    },
    [afterChange],
  );

  const replanTask = useCallback(async (taskId: string, instruction: string) => {
    await replanCommandCenterTask(taskId, instruction);
    await afterChange(taskId);
  }, [afterChange]);

  /** 右键「重命名」（v0.10.3 需求20）：改任务的名字。后端只写名字这一列（状态变化的整行
   *  覆盖不再碰它），改完重查——清单、详情、托盘上显示的名字跟着变。 */
  const renameTask = useCallback(
    async (taskId: string, title: string) => {
      const task = await renameCommandCenterTask(taskId, title);
      devLog("panel", `[task-list]「重命名」任务改名：${taskId}「${task.title}」`, { taskId, title: task.title });
      await afterChange(taskId);
    },
    [afterChange],
  );

  const addBatch = useCallback(async (taskId: string, instruction: string) => {
    await addCommandCenterBatch(taskId, instruction);
    await afterChange(taskId);
  }, [afterChange]);

  const setTier = useCallback(async (taskId: string, tier: Tier) => {
    await setCommandCenterTier(taskId, tier);
    await afterChange(taskId);
  }, [afterChange]);

  /** 步骤动作：命令只认步骤 id，重查时按「全部可能变了」处理。 */
  const stepAction = useCallback(async (command: (stepId: string) => Promise<void>, stepId: string) => {
    await command(stepId);
    await afterChange(null);
  }, [afterChange]);

  const interruptStep = useCallback(
    (stepId: string) => stepAction(interruptCommandCenterStep, stepId),
    [stepAction],
  );
  const retryStep = useCallback((stepId: string) => stepAction(retryCommandCenterStep, stepId), [stepAction]);
  const skipStep = useCallback((stepId: string) => stepAction(skipCommandCenterStep, stepId), [stepAction]);
  /** 换执行者（与这一步的模型）只认步骤 id：重查时按「全部可能变了」处理（任务详情里的这一步、会话里的方案卡片都跟着变）。 */
  const setStepAgent = useCallback(
    async (stepId: string, agentId: string | null, model?: { provider: string | null; model: string | null }) => {
      await setCommandCenterStepAgent(stepId, agentId, model);
      await afterChange(null);
    },
    [afterChange],
  );
  // 直接调整（v0.10.2 需求15 批次01）：都只认步骤 / 任务 id，改完按「全部可能变了」重查——步骤、编号、
  // 时间线、方案修订都跟着变。
  const appendStep = useCallback(
    async (taskId: string, input: StepContentInput, afterStepIds?: string[]) => {
      await appendCommandCenterStep(taskId, input, afterStepIds);
      await afterChange(null);
    },
    [afterChange],
  );
  const insertStep = useCallback(
    async (taskId: string, afterStepId: string, input: StepContentInput) => {
      await insertCommandCenterStep(taskId, afterStepId, input);
      await afterChange(null);
    },
    [afterChange],
  );
  const updateStep = useCallback(
    async (stepId: string, input: UpdateStepInput) => {
      await updateCommandCenterStep(stepId, input);
      await afterChange(null);
    },
    [afterChange],
  );
  const moveStep = useCallback(
    async (stepId: string, direction: "up" | "down" | "to", targetStepId?: string) => {
      await moveCommandCenterStep(stepId, direction, targetStepId);
      await afterChange(null);
    },
    [afterChange],
  );
  const removeStep = useCallback(async (stepId: string) => {
    await removeCommandCenterStep(stepId);
    await afterChange(null);
  }, [afterChange]);
  const holdStep = useCallback(async (stepId: string) => {
    await holdCommandCenterStep(stepId);
    await afterChange(null);
  }, [afterChange]);
  const releaseStep = useCallback(async (stepId: string) => {
    await releaseCommandCenterStep(stepId);
    await afterChange(null);
  }, [afterChange]);
  const cloneStep = useCallback(
    async (stepId: string) => {
      await cloneCommandCenterStep(stepId);
      await afterChange(null);
    },
    [afterChange],
  );
  const retryPlan = useCallback(async (taskId: string) => {
    await retryCommandCenterPlan(taskId);
    await afterChange(taskId);
  }, [afterChange]);
  const advanceStep = useCallback(
    (stepId: string, message: string) =>
      stepAction((id) => advanceCommandCenterStep(id, message), stepId),
    [stepAction],
  );

  const answerRequest = useCallback(async (requestId: string, answer: AnswerValue) => {
    await answerCommandCenterRequest(requestId, answer);
    await afterChange(null);
  }, [afterChange]);

  const projectLabel = useCallback(
    (path: string | null | undefined) => projectLabelOf(path, projects),
    [projects],
  );

  return {
    projects,
    agents,
    candidatesReady,
    reloadCandidates,
    projectLabel,
    tasks,
    listLoading,
    listError,
    groups,
    selectedTaskId,
    selectTask: showTask,
    closeCreateForm,
    startFromConversation,
    detail: detailBox && detailBox.taskId === selectedTaskId ? detailBox.data : null,
    detailLoading,
    detailError,
    // 需求31 B4：会话信息（选中那一拍与详情并行读的那份；taskId 已对齐选中任务）
    leadSession: leadSessionBox && leadSessionBox.taskId === selectedTaskId ? leadSessionBox.data : null,
    leadSessionLoading,
    refreshLeadSession,
    createTask,
    startTaskFromConversation,
    startTask,
    cancelTask,
    deleteTask,
    deleteTasks,
    archiveTasks,
    createTaskGroup,
    renameTaskGroup,
    deleteTaskGroup,
    setTaskGroup,
    replanTask,
    renameTask,
    addBatch,
    setTier,
    interruptStep,
    advanceStep,
    retryStep,
    skipStep,
    setStepAgent,
    appendStep,
    insertStep,
    updateStep,
    cloneStep,
    moveStep,
    removeStep,
    holdStep,
    releaseStep,
    retryPlan,
    answerRequest,
    refresh,
  };
}

// ── 上下文：页面里各组件共用同一份数据与动作 ──────────────────────────

export const CommandCenterContext = createContext<CommandCenterState | null>(null);

export function CommandCenterProvider({
  children,
  initialTaskId = null,
  initialNewTask = false,
}: {
  children: ReactNode;
  initialTaskId?: string | null;
  /** 打开时就落在新建任务页（上次是从那儿离开的）。 */
  initialNewTask?: boolean;
}) {
  const state = useCommandCenterState({ initialTaskId, initialNewTask });
  // 本文件是 .ts：用 createElement 而不是 JSX。
  return createElement(CommandCenterContext.Provider, { value: state }, children);
}

/** 取指挥台的数据与动作（须在 CommandCenterProvider 内使用）。 */
export function useCommandCenter(): CommandCenterState {
  const value = useContext(CommandCenterContext);
  if (!value) throw new Error("useCommandCenter must be used within CommandCenterProvider");
  return value;
}

// ── 侧边任务面板 / 标题栏角标用的小钩子 ────────────────────────────────

/**
 * 某个会话属于任务的哪一部分；换会话或任务层有变更时重查。两种会话形态都认（v0.10.0 需求2 装包后
 * 第九轮反馈，用户：「主会话和步骤会话均能识别到当前任务情况」）：步骤会话 → `StepInfo`（有「本步骤」），
 * 主会话（分派者的会话）→ `LeadInfo`（只有任务和全部步骤）；都不属于时 info 为 null。
 * `loading`：当前会话还没有结论（第一次读取在途）——必须从首帧起就成立，
 * 否则内容件会把「还没读到」误当成「普通会话」而把面板收起。
 */
export function useCommandCenterStepForSession(sessionId: string | null): {
  info: SessionTaskInfo | null;
  loading: boolean;
} {
  const [box, setBox] = useState<{ sessionId: string; info: SessionTaskInfo | null } | null>(null);
  const runRef = useRef(0);

  const load = useCallback(async (id: string | null) => {
    const run = ++runRef.current;
    if (!id) {
      setBox(null);
      return;
    }
    try {
      const step = await getCommandCenterStepForSession(id);
      if (run !== runRef.current) return;
      // 不是任何一步，再问是不是某个任务的主会话；两问都空才是普通会话。
      const info: SessionTaskInfo | null = step ?? (await getCommandCenterLeadTaskForSession(id));
      if (run !== runRef.current) return;
      setBox({ sessionId: id, info });
    } catch (e) {
      if (run !== runRef.current) return;
      devLog("ipc", "[command-center] step_for_session failed", { error: String(e) });
      // 读不到：第一次按「不属于任何步骤」处理（面板不出现，不打扰会话）；
      // 刷新失败则保留已有的内容，不因为一次抖动把面板收掉。
      setBox((prev) => (prev && prev.sessionId === id ? prev : { sessionId: id, info: null }));
    }
  }, []);

  useEffect(() => {
    void load(sessionId);
  }, [sessionId, load]);

  useCommandCenterEvents(() => {
    void load(sessionId);
  });

  return {
    info: box && sessionId !== null && box.sessionId === sessionId ? box.info : null,
    loading: sessionId !== null && box?.sessionId !== sessionId,
  };
}

/** 这份结论是不是「某个步骤的会话」——主会话的结论里没有 `step_id`。 */
export function isStepInfo(info: SessionTaskInfo): info is StepInfo {
  return "step_id" in info;
}

/** 需要你处理的任务数（标题栏入口的角标）；任务层有变更时重查。 */
export function useCommandCenterAttentionCount(): number {
  const [count, setCount] = useState(0);
  const load = useCallback(() => {
    void getCommandCenterAttentionCount()
      .then((n) => setCount(typeof n === "number" && Number.isFinite(n) ? n : 0))
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  useCommandCenterEvents(load);
  return count;
}
