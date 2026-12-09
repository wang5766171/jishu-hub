/**
 * 会话「等你处理」登记（v0.10.1 需求1 C-8）。
 *
 * 某个会话里有等用户回答的事（权限审批、智能体的提问）时记在这里；答了、撤了就跟着消失。
 * 内存态、不落盘：引擎重启以后旧请求多半已经过期，不跨重启保留。
 *
 * 和另外两套标记分开，互不混计：
 * - 未读点（session-unread）：回合结束的结果通知，看一眼才清；
 * - 指挥台「需要你处理」：任务层面的事（方案卡、步骤审批）。
 *
 * 生产方：会话页按自己的两张待处理队列算出来登记（页面卸载时撤掉自己那一份；
 * 同时挂着几个会话页就合并几个）。
 * 消费方：会话列表的行首灯、项目标签的状态灯、会话头的标记、任务指挥台左栏「会话工作区」入口的角标。
 */
import { useEffect, useState, useSyncExternalStore } from "react";

export interface WaitingEntry {
  /** 等用户批的权限请求。 */
  approvals: number;
  /** 等用户回答的提问。 */
  interactions: number;
}

/** 会话 ID → 有几件事等你。 */
export type WaitingMap = Record<string, WaitingEntry>;

export function waitingTotal(entry: WaitingEntry | null | undefined): number {
  if (!entry) return 0;
  return entry.approvals + entry.interactions;
}

/** 有事等你的会话数（入口角标用）。 */
export function waitingSessionCount(map: WaitingMap): number {
  let count = 0;
  for (const entry of Object.values(map)) {
    if (waitingTotal(entry) > 0) count += 1;
  }
  return count;
}

/** 两张待处理队列 → 哪个会话有几件事等你（纯计算）。 */
export function waitingFromQueues(
  approvals: ReadonlyArray<{ sessionId: string }>,
  interactions: ReadonlyArray<{ sessionId: string }>,
): WaitingMap {
  const map: WaitingMap = {};
  const entryOf = (sessionId: string): WaitingEntry => {
    let entry = map[sessionId];
    if (!entry) {
      entry = { approvals: 0, interactions: 0 };
      map[sessionId] = entry;
    }
    return entry;
  };
  for (const item of approvals) entryOf(item.sessionId).approvals += 1;
  for (const item of interactions) entryOf(item.sessionId).interactions += 1;
  return map;
}

/** 几份登记合成一份：同一个会话的数相加。 */
export function mergeWaiting(maps: Iterable<WaitingMap>): WaitingMap {
  const merged: WaitingMap = {};
  for (const map of maps) {
    for (const [sessionId, entry] of Object.entries(map)) {
      if (waitingTotal(entry) <= 0) continue;
      const target = merged[sessionId] ?? { approvals: 0, interactions: 0 };
      target.approvals += entry.approvals;
      target.interactions += entry.interactions;
      merged[sessionId] = target;
    }
  }
  return merged;
}

function sameMap(a: WaitingMap, b: WaitingMap): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const left = a[key];
    const right = b[key];
    if (!left || !right || left.approvals !== right.approvals || left.interactions !== right.interactions) return false;
  }
  return true;
}

let state: WaitingMap = {};
const sources = new Map<symbol, WaitingMap>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* 单监听者异常不扩散 */
    }
  }
}

function recompute(): void {
  const next = mergeWaiting(sources.values());
  if (sameMap(state, next)) return;
  state = next;
  emit();
}

export function sessionWaitingSnapshot(): WaitingMap {
  return state;
}

function publish(source: symbol, map: WaitingMap): void {
  sources.set(source, map);
  recompute();
}

function drop(source: symbol): void {
  sources.delete(source);
  recompute();
}

function subscribe(fn: () => void): () => boolean {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** React 订阅：任一登记变化触发重渲染。 */
export function useSessionWaiting(): WaitingMap {
  return useSyncExternalStore(subscribe, sessionWaitingSnapshot, sessionWaitingSnapshot);
}

/**
 * 把一份「哪个会话有几件事等你」登记进来；这份变了就跟着换，调用方卸载时撤掉。
 */
export function usePublishSessionWaiting(map: WaitingMap): void {
  // 这一份登记的身份证：挂上时发一个，重渲染不变。
  const [source] = useState(() => Symbol("session-waiting"));
  // 登记和撤掉分开放：放在同一个 effect 里，队列一变 React 会先跑清理（撤掉）再重登，
  // 登记处会先空一下再回来——订阅方白重渲染两回。
  useEffect(() => {
    publish(source, map);
  }, [map, source]);
  useEffect(() => () => drop(source), [source]);
}
