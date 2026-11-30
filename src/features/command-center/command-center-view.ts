/**
 * 指挥台的「看板 / 会话 / 产物」模式与顶部任务条要显示的东西（v0.10.0 公司实测反馈轮第 6、8、13 条）。
 *
 * - 模式只在这次打开里有效、不落本机存储：进入一个任务默认落在看板（装包后第二轮反馈：「进入任务默认
 *   进入看板tab，现在进入了产物tab」——上次记成的「产物」被带了过来）。
 * - 任务条画在标题栏里（App 渲染），拿不到指挥台页面的数据层；所以由数据层把「当前任务的一行摘要」
 *   镜像到这里——唯一写点是 `use-command-center`，任务条只读。
 *
 * 与 `command-center-nav.ts` 同一种模块级状态的写法（页面状态在顶层、消费方嵌套很深）。
 */
import { useSyncExternalStore } from "react";
import type { TaskStatus } from "./types";

export type CenterViewMode = "board" | "chat";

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

/** 以前把模式记在本机存储里的那个键：现在不读了，启动时顺手清掉。 */
const LEGACY_MODE_KEY = "jishu-hub.command-center.view.v1";

try {
  window.localStorage.removeItem(LEGACY_MODE_KEY);
} catch {
  // 读不到本机存储就不管它。
}

let mode: CenterViewMode = "board";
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

/** 切换模式（只在这次打开里有效）。 */
export function setViewMode(next: CenterViewMode): void {
  if (next === mode) return;
  mode = next;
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
  emit();
}
