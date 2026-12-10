/**
 * 指挥台的「看板 / 会话」模式与顶部任务条要显示的东西（v0.10.0 公司实测反馈轮第 6、8、13 条）。
 *
 * - 模式只在这次打开里有效、不落本机存储：进入指挥台默认落在「会话」（v0.10.0 装包后第七轮反馈：「进入
 *   任务控制台，默认改为进入会话tab，可以通过会话直接发起任务」；此前默认看板）。进去之后点哪个任务都
 *   不动页签（v0.10.0 需求2 装包后第九轮反馈，用户：「我在看板，点击任务列表，就进入看板，现在在看板点击
 *   列表也进会话，只有在常规会话区切到任务控制台的时候才默认进会话」）。页面卸载时 `leaveCenterView`
 *   把页签复位（`CommandCenterPage` 每次进入重新挂载）。
 * - 任务条画在标题栏里（App 渲染），拿不到指挥台页面的数据层；所以由数据层把「当前任务的一行摘要」
 *   镜像到这里——唯一写点是 `use-command-center`，任务条只读。
 *
 * 与 `command-center-nav.ts` 同一种模块级状态的写法（页面状态在顶层、消费方嵌套很深）。
 */
import { useSyncExternalStore } from "react";
import type { TaskStatus } from "./types";

export type CenterViewMode = "board" | "chat";

/**
 * 任务条要的一行摘要。只带状态与进度、不带任务名（2026-12-10 第四个测试包反馈第 13 条：
 * 上方改成任务概览——任务名在会话里已经有了，不再重复）。
 */
export interface TaskBarSnapshot {
  taskId: string;
  status: TaskStatus;
  /** 正在执行的步骤数。 */
  running: number;
  /** 需要你处理的步骤数。 */
  attention: number;
  /** 步骤总数（全部批次加起来）。 */
  totalSteps: number;
  /** 已完成的步骤数。 */
  completedSteps: number;
}

/** 以前把模式记在本机存储里的那个键：现在不读了，启动时顺手清掉。 */
const LEGACY_MODE_KEY = "jishu-hub.command-center.view.v1";

try {
  window.localStorage.removeItem(LEGACY_MODE_KEY);
} catch {
  // 读不到本机存储就不管它。
}

let mode: CenterViewMode = "chat";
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

/**
 * 离开指挥台（页面卸载）：页签回到默认的会话。不复位的话，下次进来还停在上次离开前的页签，
 * 「进入指挥台默认落会话」就不成立了。
 */
export function leaveCenterView(): void {
  mode = "chat";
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
        snapshot.status === next.status &&
        snapshot.running === next.running &&
        snapshot.attention === next.attention &&
        snapshot.totalSteps === next.totalSteps &&
        snapshot.completedSteps === next.completedSteps;
  if (same) return;
  snapshot = next;
  emit();
}

export function useTaskBarSnapshot(): TaskBarSnapshot | null {
  return useSyncExternalStore(subscribe, getTaskBarSnapshot, getTaskBarSnapshot);
}

/** 测试复位：回到默认（会话）、清掉镜像。 */
export function resetCenterViewForTests(): void {
  mode = "chat";
  snapshot = null;
  emit();
}
