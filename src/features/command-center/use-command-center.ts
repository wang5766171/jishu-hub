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
import { rememberViewedTask } from "@/lib/command-center-nav";
import { setTaskBarSnapshot } from "./command-center-view";
import {
  addCommandCenterBatch,
  answerCommandCenterRequest,
  advanceCommandCenterStep,
  cancelCommandCenterTask,
  createCommandCenterTask,
  deleteCommandCenterTask,
  fetchCommandCenterAgents,
  fetchCommandCenterProjects,
  getCommandCenterAttentionCount,
  getCommandCenterSettings,
  getCommandCenterTask,
  getCommandCenterStepForSession,
  getDispatcherTranscript,
  interruptCommandCenterStep,
  listCommandCenterTasks,
  replanCommandCenterTask,
  retryCommandCenterStep,
  setCommandCenterSettings,
  setCommandCenterTier,
  skipCommandCenterStep,
  startCommandCenterTask,
  talkToCommandCenterDispatcher,
} from "./api";
import { groupTasks, projectLabelOf } from "./labels";
import { useCommandCenterEvents } from "./use-command-center-events";
import type {
  AnswerValue,
  CommandCenterAgent,
  CommandCenterProject,
  CommandCenterSettings,
  CommandCenterTask,
  CreateTaskInput,
  DispatcherTurn,
  StepInfo,
  TalkReply,
  TaskDetail,
  TaskListItem,
  Tier,
} from "./types";

export interface UseCommandCenterStateOptions {
  /** 打开时就选中的任务（从别处带任务 id 跳转过来）。 */
  initialTaskId?: string | null;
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

  // ── 选中的任务 ──
  selectedTaskId: string | null;
  /** 选中一个任务：同时收起新建表单（包括点的还是原来那个任务）。 */
  selectTask(taskId: string | null): void;
  /**
   * 新建任务表单是否打开。「正在看什么」只有这一处决定：表单打开 = 正在看「新建」，
   * 此时选中任务**不变**（取消后回到它，详情缓存不清）；点任何任务行都回到那个任务。
   * v0.10.0 公司实测反馈第 5 条：此前表单开关是页面自己的状态、靠「选中值变化」的副作用
   * 收起——点「新建任务」没动选中，再点原来那个任务选中值也没变，表单就收不起来了。
   */
  creating: boolean;
  /** 打开新建任务表单（左栏「新建任务」、空态里的「新建第一个任务」）。 */
  startCreating(): void;
  /** 收起新建任务表单（取消）；不改选中。 */
  closeCreating(): void;
  /** 选中任务的详情；没选或还在读第一份时为 null。 */
  detail: TaskDetail | null;
  detailLoading: boolean;
  detailError: string | null;

  // ── 分派者对话（展开才读） ──
  transcriptOpen: boolean;
  setTranscriptOpen(open: boolean): void;
  transcript: DispatcherTurn[];
  transcriptLoading: boolean;

  // ── 设置 ──
  settings: CommandCenterSettings | null;

  // ── 动作（失败时抛出）──
  createTask(input: CreateTaskInput): Promise<CommandCenterTask>;
  /** 确认分派方案，之后才开始执行。 */
  startTask(taskId: string): Promise<void>;
  cancelTask(taskId: string): Promise<void>;
  /** 删除任务档案（只对已结束的任务）。删掉的是当前选中的那个时，改选相邻的一个，或回到空态。 */
  deleteTask(taskId: string): Promise<void>;
  replanTask(taskId: string, instruction: string): Promise<void>;
  /**
   * 安排下一批（需求3）：只能对走完的任务（已完成 / 需要处理 / 已取消）调用；和重新分派
   * 一样等到分派者把方案出完才返回，失败时抛出后端给的那句话。
   */
  addBatch(taskId: string, instruction: string): Promise<void>;
  /**
   * 和这个任务的分派者说一句话（v0.10.0 公司实测反馈轮第 6 条）：等它回答，然后把对话与详情重新读一遍。
   * 分派者没能回答时抛出后端给的那句话。
   */
  talkToDispatcher(taskId: string, message: string): Promise<TalkReply>;
  setTier(taskId: string, tier: Tier): Promise<void>;
  interruptStep(stepId: string): Promise<void>;
  advanceStep(stepId: string, message: string): Promise<void>;
  retryStep(stepId: string): Promise<void>;
  skipStep(stepId: string): Promise<void>;
  answerRequest(requestId: string, answer: AnswerValue): Promise<void>;
  saveSettings(settings: CommandCenterSettings): Promise<CommandCenterSettings>;
  /** 立刻重查；带任务 id 时只重查列表和该任务（当前选中的话）。 */
  refresh(changedTaskId?: string | null): Promise<void>;
}

interface DetailBox {
  taskId: string;
  data: TaskDetail;
}

interface TranscriptBox {
  taskId: string;
  turns: DispatcherTurn[];
}

/**
 * 删掉一个任务后该选中谁：按列表的分组顺序，原位置后面最近的那一个；后面没有了就前面最近的那一个。
 * `before` 是删除前的列表（含被删的那个），`removedId` 是被删的。
 */
export function pickNeighborTask(before: readonly TaskListItem[], removedId: string): TaskListItem | null {
  const ordered = groupTasks(before).flatMap((group) => group.tasks);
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
  // 最新列表的同步读法（删除任务后算「下一个选中谁」时要读它）。
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [projects, setProjects] = useState<CommandCenterProject[]>([]);
  const [agents, setAgents] = useState<CommandCenterAgent[]>([]);
  // 候选清单（项目 / 智能体）到了没有：没到之前新建表单不判「没有可用的智能体」，也不让提交。
  const [candidatesReady, setCandidatesReady] = useState(false);
  const [settings, setSettings] = useState<CommandCenterSettings | null>(null);

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(options.initialTaskId ?? null);
  const selectedRef = useRef<string | null>(selectedTaskId);
  selectedRef.current = selectedTaskId;
  const [creating, setCreating] = useState(false);
  // 新建表单开没开的同步读法：默认落点要等任务清单到了才定，那时得知道人是不是已经点了「新建」。
  const creatingRef = useRef(creating);
  creatingRef.current = creating;
  const [detailBox, setDetailBox] = useState<DetailBox | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const transcriptOpenRef = useRef(transcriptOpen);
  transcriptOpenRef.current = transcriptOpen;
  const [transcriptBox, setTranscriptBox] = useState<TranscriptBox | null>(null);
  const [transcriptLoading, setTranscriptLoading] = useState(false);

  const listRunRef = useRef(0);
  const detailRunRef = useRef(0);
  const transcriptRunRef = useRef(0);

  const logFailure = useCallback((what: string, e: unknown) => {
    devLog("ipc", `[command-center] ${what} failed`, { error: String(e) });
  }, []);

  // ── 重查 ──
  const refreshTasks = useCallback(async (): Promise<TaskListItem[]> => {
    const run = ++listRunRef.current;
    try {
      const rows = await listCommandCenterTasks();
      if (run !== listRunRef.current) return [];
      setTasks(rows);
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

  /** 分派者对话：展开着才读；没展开时把加载态归零。 */
  const refreshTranscript = useCallback(async (silent: boolean) => {
    const taskId = selectedRef.current;
    const run = ++transcriptRunRef.current;
    if (!transcriptOpenRef.current || !taskId) {
      setTranscriptLoading(false);
      return;
    }
    if (!silent) setTranscriptLoading(true);
    try {
      const turns = await getDispatcherTranscript(taskId);
      if (run !== transcriptRunRef.current) return;
      setTranscriptBox({ taskId, turns });
    } catch (e) {
      if (run !== transcriptRunRef.current) return;
      logFailure("dispatcher_transcript", e);
      setTranscriptBox({ taskId, turns: [] });
    } finally {
      if (run === transcriptRunRef.current) setTranscriptLoading(false);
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
      // 对话展开着时跟着详情一起刷新（分派者每被调用一次就多一轮）。
      if (transcriptOpenRef.current) void refreshTranscript(true);
    } catch (e) {
      if (run !== detailRunRef.current) return;
      logFailure("get_task", e);
      setDetailError(userFacingError(e));
    } finally {
      if (run === detailRunRef.current) setDetailLoading(false);
    }
  }, [logFailure, refreshTranscript]);

  const refreshSettings = useCallback(async () => {
    try {
      setSettings(await getCommandCenterSettings());
    } catch (e) {
      logFailure("settings_get", e);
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
    void refreshSettings();
    void reloadCandidates();
    // 只在挂载时跑一次；后续刷新由 refresh / 变更事件驱动。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useCommandCenterEvents((taskId) => {
    void refresh(taskId);
  });

  // ── 选中变化：读详情（显示加载态）；上一个任务的详情不留在屏幕上 ──
  useEffect(() => {
    setDetailError(null);
    void refreshDetail(false);
    void refreshTranscript(false);
  }, [selectedTaskId, refreshDetail, refreshTranscript]);

  // ── 对话展开：读一次 ──
  useEffect(() => {
    if (transcriptOpen) void refreshTranscript(false);
  }, [transcriptOpen, refreshTranscript]);

  // ── 动作 ──
  /** 「正在看某个任务」：选中和表单开关在同一次更新里一起写，不靠「值变了」的副作用。 */
  const showTask = useCallback((taskId: string | null) => {
    setCreating(false);
    setSelectedTaskId(taskId);
    // 看过哪个任务记下来（这次运行内）：下次从左栏进指挥台、没有需要你处理的任务时落回它。
    rememberViewedTask(taskId);
  }, []);
  const startCreating = useCallback(() => setCreating(true), []);
  const closeCreating = useCallback(() => setCreating(false), []);

  // ── 顶部任务条要的一行摘要（v0.10.0 公司实测反馈轮第 8 条）：唯一写点在这里 ──
  useEffect(() => {
    const row = creatingRef.current
      ? null
      : (tasksRef.current.find((task) => task.id === selectedRef.current) ?? null);
    setTaskBarSnapshot(
      row
        ? {
            taskId: row.id,
            title: row.title,
            status: row.status,
            running: row.running_steps,
            attention: row.attention_steps,
          }
        : null,
    );
  }, [tasks, selectedTaskId, creating]);

  // ── 默认落点（v0.10.0 公司实测反馈轮第 11 条，用户裁决「甲」）──
  // 没带着任务进来：任务清单到了就落在最近有动静的那个任务上，不用再手点一下列表。
  // 带着任务进来的照旧落它——除非清单里已经没有它（比如被删了），那就同样落到最近的，
  // 不让人对着一个「任务不存在」的右栏。只在「没有选中的任务」时才定：人已经选了哪个任务、
  // 或者清单回来之前已经点了「新建」，都不抢。
  useEffect(() => {
    if (listLoading || listError !== null) return;
    if (creatingRef.current) return;
    const selected = selectedRef.current;
    if (selected !== null && tasks.some((task) => task.id === selected)) {
      rememberViewedTask(selected);
      return;
    }
    const latest = pickMostRecentTask(tasks);
    if (latest) showTask(latest.id);
  }, [listLoading, listError, tasks, showTask]);

  const createTask = useCallback(async (input: CreateTaskInput) => {
    const task = await createCommandCenterTask(input);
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

  const deleteTask = useCallback(async (taskId: string) => {
    await deleteCommandCenterTask(taskId);
    // 先把这条从列表缓存里拿掉，再处理选中：被删的任务不能再被读一次。
    const before = tasksRef.current;
    const wasSelected = selectedRef.current === taskId;
    const next = wasSelected ? pickNeighborTask(before, taskId) : null;
    if (wasSelected) {
      selectedRef.current = next?.id ?? null;
      setSelectedTaskId(next?.id ?? null);
    }
    // 在途的详情 / 对话读取作废，被删任务的详情立刻从屏幕上拿掉。
    detailRunRef.current += 1;
    transcriptRunRef.current += 1;
    setDetailLoading(false);
    setDetailError(null);
    setDetailBox((prev) => (prev?.taskId === taskId ? null : prev));
    setTranscriptBox((prev) => (prev?.taskId === taskId ? null : prev));
    setTasks(before.filter((task) => task.id !== taskId));
    // 只重查列表：变更事件随后带被删任务的 id 到达时，选中的已是别的任务（或没有），不会去读它。
    await refreshTasks();
  }, [refreshTasks]);

  const replanTask = useCallback(async (taskId: string, instruction: string) => {
    await replanCommandCenterTask(taskId, instruction);
    await afterChange(taskId);
  }, [afterChange]);

  const addBatch = useCallback(async (taskId: string, instruction: string) => {
    await addCommandCenterBatch(taskId, instruction);
    await afterChange(taskId);
  }, [afterChange]);

  const talkToDispatcher = useCallback(async (taskId: string, message: string) => {
    const reply = await talkToCommandCenterDispatcher(taskId, message);
    // 对话展开着时 refreshDetail 会跟着重读对话（下面的时间线、任务状态也一并刷新）。
    void refresh(taskId);
    return reply;
  }, [refresh]);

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
  const advanceStep = useCallback(
    (stepId: string, message: string) =>
      stepAction((id) => advanceCommandCenterStep(id, message), stepId),
    [stepAction],
  );

  const answerRequest = useCallback(async (requestId: string, answer: AnswerValue) => {
    await answerCommandCenterRequest(requestId, answer);
    await afterChange(null);
  }, [afterChange]);

  const saveSettings = useCallback(async (next: CommandCenterSettings) => {
    const saved = await setCommandCenterSettings(next);
    setSettings(saved);
    return saved;
  }, []);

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
    selectedTaskId,
    selectTask: showTask,
    creating,
    startCreating,
    closeCreating,
    detail: detailBox && detailBox.taskId === selectedTaskId ? detailBox.data : null,
    detailLoading,
    detailError,
    transcriptOpen,
    setTranscriptOpen,
    transcript: transcriptBox && transcriptBox.taskId === selectedTaskId ? transcriptBox.turns : [],
    transcriptLoading,
    settings,
    createTask,
    startTask,
    cancelTask,
    deleteTask,
    replanTask,
    addBatch,
    talkToDispatcher,
    setTier,
    interruptStep,
    advanceStep,
    retryStep,
    skipStep,
    answerRequest,
    saveSettings,
    refresh,
  };
}

// ── 上下文：页面里各组件共用同一份数据与动作 ──────────────────────────

export const CommandCenterContext = createContext<CommandCenterState | null>(null);

export function CommandCenterProvider({
  children,
  initialTaskId = null,
}: {
  children: ReactNode;
  initialTaskId?: string | null;
}) {
  const state = useCommandCenterState({ initialTaskId });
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
 * 某个会话属于哪个步骤；换会话或任务层有变更时重查。不属于任何步骤时 info 为 null。
 * `loading`：当前会话还没有结论（第一次读取在途）——必须从首帧起就成立，
 * 否则内容件会把「还没读到」误当成「普通会话」而把面板收起。
 */
export function useCommandCenterStepForSession(sessionId: string | null): {
  info: StepInfo | null;
  loading: boolean;
} {
  const [box, setBox] = useState<{ sessionId: string; info: StepInfo | null } | null>(null);
  const runRef = useRef(0);

  const load = useCallback(async (id: string | null) => {
    const run = ++runRef.current;
    if (!id) {
      setBox(null);
      return;
    }
    try {
      const info = await getCommandCenterStepForSession(id);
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
