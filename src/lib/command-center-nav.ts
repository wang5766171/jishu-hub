/**
 * command-center-nav —— 任务指挥台相关的跨页面导航事件（v0.10.0 需求2）。
 *
 * 与 app-nav 同款的事件模式：发送方只管 dispatch，App 订阅后执行。页面状态在
 * 顶层、发送方嵌套很深，props 透传成本高，所以走窗口事件。
 *
 * - 去指挥台：左栏入口、会话页任务面板的「返回指挥台」/「打开指挥台」、侧边任务面板；
 * - 进某个步骤的会话：会话页任务面板里点某个步骤（含跨项目、跨任务）。切项目、
 *   换页、打开会话由 App 经指挥台「进入会话」的那一条路完成（v0.10.0 装包实测反馈轮）。
 *
 * 任务指挥台是与项目、常规会话并列的顶级区域：进入它不需要先选项目。
 */

export interface CommandCenterNavDetail {
  /** 要聚焦的任务（可空 = 保持上次的选中）。 */
  taskId?: string;
}

/** 要进入的步骤会话：步骤所在项目、会话号、该步骤的智能体（可空 = 用当前的）。 */
export interface StepSessionNavDetail {
  projectPath: string;
  sessionId: string;
  agentId?: string | null;
}

const NAV_COMMAND_CENTER_EVENT = "jishu:navigate-command-center";
const NAV_STEP_SESSION_EVENT = "jishu:open-step-session";

/** 请求跳转到任务指挥台（可带要聚焦的任务）。 */
export function openCommandCenter(taskId?: string): void {
  const detail: CommandCenterNavDetail = taskId ? { taskId } : {};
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
