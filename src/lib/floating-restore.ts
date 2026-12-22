/**
 * floating-restore —— 悬浮窗「恢复」的落点（v0.10.3 需求18）。
 *
 * 悬浮窗右上角的「恢复」发 `floating-restore { sessionId, agentId, projectEncoded, taskId? }`
 * （src/components/sessions/floating-session.tsx），主窗口在 App 里接。落点分两条：
 * - **带任务号**：任务列表右键「悬浮窗口」开出的主会话悬浮窗（开窗时把任务号带在 URL 上）——
 *   恢复回指挥台、选中这个任务、停在「会话」页（确认79）。主会话不在常规会话列表里，
 *   走常规会话页那条路回不到它（需求级 01 的核查结论）。
 * - **不带任务号**：会话侧栏右键 / 会话头按钮开出的普通悬浮窗——照旧切智能体、切项目
 *   （项目清单里才有）、换会话页、跳到那条会话（v0.7.0 以来的行为，一行不改）。
 *
 * 纯分发，不碰 React 与 Tauri：App 把各路动作以函数交进来，路由本身可单测。
 */

/** 悬浮窗「恢复」事件的载荷（floating-session 发的；taskId 是需求18 加的）。 */
export interface FloatingRestoreDetail {
  sessionId: string;
  agentId: string;
  projectEncoded: string;
  /** 悬浮的是哪个任务的主会话（任务列表开出的窗 URL 带 `task`）。不带 = 普通会话的悬浮窗。 */
  taskId?: string | null;
}

export interface FloatingRestoreDeps {
  /** 任务主会话：回指挥台、选中任务、停在「会话」页（App 走 command-center-nav 的既有一条）。 */
  goToCommandCenterTask(taskId: string): void;
  /** 普通会话：切智能体、切项目（清单里才有）、换到会话页、跳到那条会话。 */
  goToSession(detail: FloatingRestoreDetail): void;
}

/** 落点："command" = 指挥台（任务主会话）；"chat" = 常规会话页（普通会话）。 */
export function applyFloatingRestore(detail: FloatingRestoreDetail, deps: FloatingRestoreDeps): "command" | "chat" {
  if (detail.taskId) {
    deps.goToCommandCenterTask(detail.taskId);
    return "command";
  }
  deps.goToSession(detail);
  return "chat";
}
