/**
 * command-center-nav —— 任务指挥台相关的跨页面导航事件（v0.10.0 需求2）。
 *
 * 与 app-nav 同款的事件模式：发送方只管 dispatch，App 订阅后执行。页面状态在
 * 顶层、发送方嵌套很深，props 透传成本高，所以走窗口事件。
 *
 * - 去指挥台：左栏入口、会话页任务面板的「进入任务看板」/「打开指挥台」、侧边任务面板；
 *   进去之后停在哪个页签由请求自己带（面板的「进入任务看板」带「看板」；其余不带 = 默认的会话页签）；
 * - 进某个步骤的会话：会话页任务面板里点某个步骤（含跨项目、跨任务）。切项目、
 *   换页、打开会话由 App 经指挥台「进入会话」的那一条路完成（v0.10.0 装包实测反馈轮）。
 *
 * 任务指挥台是与项目、常规会话并列的顶级区域：进入它不需要先选项目。
 */

/** 进指挥台之后停在哪个页签。 */
export type CommandCenterViewHint = "board" | "chat";

export interface CommandCenterNavDetail {
  /** 要聚焦的任务（可空 = 保持上次的选中）。 */
  taskId?: string;
  /** 进去之后停在哪个页签（可空 = 默认的「会话」页签）。 */
  view?: CommandCenterViewHint;
}

/** App 记下的最近一次「去指挥台」请求：聚焦的任务、停在的页签；key 每次请求加一（同一个任务连点两次也重新聚焦）。 */
export interface CommandCenterFocus {
  taskId: string | null;
  /** 进去之后停在的页签（空 = 默认的「会话」页签）。 */
  view?: CommandCenterViewHint | null;
  key: number;
}

/** 要进入的步骤会话：步骤所在项目、会话号、该步骤的智能体（可空 = 用当前的）。 */
export interface StepSessionNavDetail {
  projectPath: string;
  sessionId: string;
  agentId?: string | null;
}

const NAV_COMMAND_CENTER_EVENT = "jishu:navigate-command-center";
const NAV_STEP_SESSION_EVENT = "jishu:open-step-session";

/**
 * 请求跳转到任务指挥台（可带要聚焦的任务、和进去之后停在的页签）。
 * 什么都不带 = 保持上次的选中、默认的页签（detail 是空对象，订阅方按老样子读）。
 */
export function openCommandCenter(taskId?: string, view?: CommandCenterViewHint): void {
  const detail: CommandCenterNavDetail = {};
  if (taskId) detail.taskId = taskId;
  if (view) detail.view = view;
  window.dispatchEvent(new CustomEvent<CommandCenterNavDetail>(NAV_COMMAND_CENTER_EVENT, { detail }));
}

/** 订阅跳转请求（App 换页时消费）。返回退订函数。 */
export function onCommandCenterNav(handler: (detail: CommandCenterNavDetail) => void): () => void {
  const listener = (e: Event) => {
    const detail = (e as CustomEvent<CommandCenterNavDetail>).detail;
    handler(detail ?? {});
  };
  window.addEventListener(NAV_COMMAND_CENTER_EVENT, listener);
  return () => window.removeEventListener(NAV_COMMAND_CENTER_EVENT, listener);
}

/** 请求进入某个步骤的会话（面板里点了某一步；项目不一样也由这条路切）。 */
export function openStepSession(detail: StepSessionNavDetail): void {
  window.dispatchEvent(new CustomEvent<StepSessionNavDetail>(NAV_STEP_SESSION_EVENT, { detail }));
}

/** 订阅「进入步骤会话」请求（App 消费）。返回退订函数。 */
export function onStepSessionNav(handler: (detail: StepSessionNavDetail) => void): () => void {
  const listener = (e: Event) => {
    const detail = (e as CustomEvent<StepSessionNavDetail>).detail;
    if (detail && typeof detail.sessionId === "string" && typeof detail.projectPath === "string") handler(detail);
  };
  window.addEventListener(NAV_STEP_SESSION_EVENT, listener);
  return () => window.removeEventListener(NAV_STEP_SESSION_EVENT, listener);
}

/**
 * 上次在指挥台里看过的任务（v0.10.0 公司实测反馈轮第 11 条，用户裁决「甲」）。
 *
 * 从左栏进指挥台、又没有需要你处理的任务时，落回它。只在应用开着期间记得、不落盘——
 * 与「会话位置记忆只在软件开启期间有效」同一口径。指挥台页面每次进入都重新挂载，
 * 所以记在模块里而不是页面状态里。
 */
let lastViewedTaskId: string | null = null;

/** 记下「正在看这个任务」；传 `null` = 清掉（删到最后一个任务、测试复位）。 */
export function rememberViewedTask(taskId: string | null): void {
  lastViewedTaskId = taskId;
}

/** 上次看过的任务号；这次运行还没看过 → null。 */
export function lastViewedTask(): string | null {
  return lastViewedTaskId;
}
