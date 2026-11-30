/**
 * 指挥台的「看板 / 会话 / 产物」模式与顶部任务条要显示的东西（v0.10.0 公司实测反馈轮第 6、8、13 条）。
 *
 * - 模式记在本机浏览器存储里：下次打开指挥台还是上次那个模式（用户：「看板和会话两种模式」）。
 * - 任务条画在标题栏里（App 渲染），拿不到指挥台页面的数据层；所以由数据层把「当前任务的一行摘要」
 *   镜像到这里——唯一写点是 `use-command-center`，任务条只读。
 *
 * 与 `command-center-nav.ts` 同一种模块级状态的写法（页面状态在顶层、消费方嵌套很深）。
 */
import { useSyncExternalStore } from "react";
import type { TaskStatus } from "./types";

export type CenterViewMode = "board" | "chat" | "artifacts";

/** 任务条要的一行摘要。 */
export interface TaskBarSnapshot {
  taskId: string;
  title: string;
  status: TaskStatus;
  /** 正在执行的步骤数。 */
  running: number;
  /** 需要你处理的步骤数。 */
  attention: number;
}

const MODE_KEY = "jishu-hub.command-center.view.v1";

function readMode(): CenterViewMode {
  try {
    const saved = window.localStorage.getItem(MODE_KEY);
    return saved === "chat" || saved === "artifacts" ? saved : "board";
  } catch {
    return "board";
  }
}

let mode: CenterViewMode = readMode();
let snapshot: TaskBarSnapshot | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 现在是哪种模式。 */
export function getViewMode(): CenterViewMode {
  return mode;
}

/** 切换模式并记住。 */
export function setViewMode(next: CenterViewMode): void {
  if (next === mode) return;
  mode = next;
  try {
    window.localStorage.setItem(MODE_KEY, next);
  } catch {
    // 记不住就只在这次有效。
  }
  emit();
}

export function useViewMode(): CenterViewMode {
  return useSyncExternalStore(subscribe, getViewMode, getViewMode);
}

/** 当前任务的一行摘要；没选任务 → null。 */
export function getTaskBarSnapshot(): TaskBarSnapshot | null {
  return snapshot;
}

/** 数据层在选中任务 / 它的状态变化时调用（唯一写点）。内容没变就不通知，免得渲染兜圈。 */
export function setTaskBarSnapshot(next: TaskBarSnapshot | null): void {
  const same =
    snapshot === null
      ? next === null
      : next !== null &&
        snapshot.taskId === next.taskId &&
        snapshot.title === next.title &&
        snapshot.status === next.status &&
        snapshot.running === next.running &&
        snapshot.attention === next.attention;
  if (same) return;
  snapshot = next;
  emit();
}

export function useTaskBarSnapshot(): TaskBarSnapshot | null {
  return useSyncExternalStore(subscribe, getTaskBarSnapshot, getTaskBarSnapshot);
}

/** 测试复位：回到看板、清掉镜像。 */
export function resetCenterViewForTests(): void {
  mode = "board";
  snapshot = null;
  try {
    window.localStorage.removeItem(MODE_KEY);
  } catch {
    // 同上。
  }
  emit();
}
