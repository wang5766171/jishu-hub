/**
 * 命令卡「展开正文」的状态（v0.10.0 需求5 第 1 条）：按这一张卡（工具调用 id）记，模块级单例。
 *
 * - 内存为准；localStorage 只是显示层缓存（重开应用后，展开过的卡还展开）——里面只存 id、有条数上限。
 *   这不是业务状态（架构文档 §13）：丢了最多是回到折叠。
 * - 流式和回放是同一个组件、同一个调用 id，所以流式时展开的卡，转回放后还展开。
 */
import { useSyncExternalStore } from "react";

const KEY = "jishu-expanded-command-cards.v1";
/** 最多记这么多张（最老的先丢）。 */
const MAX_ENTRIES = 500;

function readAll(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

let state = new Set<string>(readAll());
const listeners = new Set<() => void>();

function persist(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify([...state]));
  } catch {
    /* 存储异常静默——展开状态不是关键数据 */
  }
}

function emit(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* 单个监听者异常不扩散 */
    }
  }
}

export function isCommandExpanded(callId: string): boolean {
  return state.has(callId);
}

export function setCommandExpanded(callId: string, expanded: boolean): void {
  const has = state.has(callId);
  if (expanded && !has) {
    if (state.size >= MAX_ENTRIES) {
      const oldest = state.values().next().value;
      if (oldest !== undefined) state.delete(oldest);
    }
    state.add(callId);
    persist();
    emit();
  } else if (!expanded && has) {
    state.delete(callId);
    persist();
    emit();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 这一张卡的命令正文是否被展开，以及改它的函数。 */
export function useCommandExpanded(callId: string): [boolean, (next: boolean) => void] {
  const expanded = useSyncExternalStore(
    subscribe,
    () => state.has(callId),
    () => false,
  );
  return [expanded, (next: boolean) => setCommandExpanded(callId, next)];
}

/** 测试用：清空内存与缓存。 */
export function resetCommandExpandStateForTest(): void {
  state = new Set();
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
  emit();
}
