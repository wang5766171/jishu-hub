/**
 * v0.9.5 测试期修复（用户实测「系统通知没有效果了」）：应用窗口激活态跟踪。
 *
 * 背景：turn-complete 通知的门控是「正在查看的会话不打扰」——仅后台会话
 * 回合完成时通知。但用户最常见诉求是「最小化窗口等回复，完成时弹通知」：
 * 正在查看的会话在窗口最小化/失焦时同样无任何通知（v0.9.5 起 subagent
 * 集成进主会话工具卡，不再产生后台会话——通知实际触发面归零）。
 *
 * 语义：窗口激活 = 可见（visibilitychange）且聚焦（focus/blur）。两维均由
 * 真实窗口事件驱动（不轮询 document.hasFocus()——过渡瞬间与事件可能瞬时不
 * 一致，且测试环境不可驱动）。失焦（用户在其他应用）或不可见（最小化）都
 * 视为「用户没在看」→ 回合完成应通知。纯窗口级状态，非 React（事件管线在
 * 非 React 语境同步读取）。
 */

import { devLog } from "@/lib/dev-log";

let visible = true;
let focused = true;
let attached = false;

// v0.9.8 需求24：激活态变化的订阅（焦点 / 可见性任一变化时通知，当前态用
// isAppWindowActive 读）。「用户回到窗口」这件事此前只有事件管线在同步读取，
// 没有「变化时通知」的口子。
type ActivityListener = () => void;
const listeners = new Set<ActivityListener>();

function notifyActivityChanged(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch (error) {
      devLog("ipc", "window activity listener failed:", error);
    }
  }
}

/** 订阅激活态变化；返回取消订阅函数。 */
export function subscribeWindowActivity(fn: ActivityListener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function onVisibilityChange(): void {
  visible = document.visibilityState === "visible";
  notifyActivityChanged();
}

function onFocus(): void {
  focused = true;
  notifyActivityChanged();
}

function onBlur(): void {
  focused = false;
  notifyActivityChanged();
}

/** 挂载窗口激活跟踪（app 根部调用一次；返回清理函数便于测试）。 */
export function attachWindowActivityTracking(): () => void {
  if (attached) return () => undefined;
  attached = true;
  visible = document.visibilityState === "visible";
  // 三轮评审 C27：初始聚焦态从真实窗口状态取——修前假设 true（应用启动时
  // 用户可能尚未聚焦到本窗口，通知会被误抑制一轮）；hasFocus 是同步快照，
  // 仅作初值（后续由 focus/blur 事件驱动，与设计注释的「不轮询」不冲突）。
  focused = document.hasFocus();
  window.addEventListener("focus", onFocus);
  window.addEventListener("blur", onBlur);
  document.addEventListener("visibilitychange", onVisibilityChange);
  return () => {
    attached = false;
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("blur", onBlur);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

/** 事件管线同步读取：应用窗口当前是否激活（可见且聚焦）。 */
export function isAppWindowActive(): boolean {
  return visible && focused;
}

/** 测试口：直写激活态（jsdom 无真实窗口事件）。 */
export function setWindowActiveForTest(active: boolean): void {
  visible = active;
  focused = active;
}
