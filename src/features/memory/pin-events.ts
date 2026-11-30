/**
 * 钉住清单的变更通知（v0.10.0 需求1）：右键钉入之后，会话头的「对话记忆」悬浮窗与钉住页面要重新读条数。
 * 右键菜单与面板 / 页面没有共同的 React 祖先可以传 props，走模块级的订阅。
 *
 * v0.10.0 公司实测反馈轮第 3 条：变更带种类（钉入 / 其它）与刚钉入的那条 id——「记忆被写入
 * 自动打开组件」要认得出「这是新钉了一条」；另加一个「打开钉住页面」的请求（悬浮窗里的
 * 「管理钉住内容」发给会话页的钩子）。
 */
import { useEffect, useState, useSyncExternalStore } from "react";

export type PinChangeKind = "add" | "update";

let version = 0;
/** 最近一次变动的会话号（null = 全部）。 */
let lastSession: string | null = null;
let lastKind: PinChangeKind = "update";
let lastAddedId: string | null = null;
/** 「钉入」发生的次数（只数 add）。 */
let addedCount = 0;
const listeners = new Set<() => void>();

/**
 * 某个会话的钉住清单变了。`kind`：钉入一条 = "add"（悬浮窗据此自动弹开），修改 / 移除 /
 * 转为项目记忆 = "update"；钉入时把那一条的 id 一起给（悬浮窗标「刚钉入」）。
 */
export function notifyPinsChanged(sessionId: string | null, kind: PinChangeKind = "update", pinId: string | null = null): void {
  version += 1;
  lastSession = sessionId;
  lastKind = kind;
  lastAddedId = kind === "add" ? pinId : lastAddedId;
  if (kind === "add") addedCount += 1;
  for (const listener of listeners) listener();
}

/** 订阅某个会话的钉住清单变动，返回单调递增的版本号（变了就 +1）。 */
export function usePinVersion(sessionId: string | null): number {
  const [state, setState] = useState(() => ({ value: version, session: lastSession }));
  useEffect(() => {
    const listener = () => setState((previous) => {
      const relevant = lastSession === null || lastSession === sessionId;
      return relevant ? { value: previous.value + 1, session: lastSession } : previous;
    });
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, [sessionId]);
  return state.value;
}

/** 某个会话「钉入」发生的次数（换会话归零）；悬浮窗据此自动弹开。 */
export function usePinAddedCount(sessionId: string | null): number {
  const [state, setState] = useState(() => ({ value: addedCount, session: lastSession }));
  useEffect(() => {
    const listener = () => setState((previous) => {
      const relevant = lastSession !== null && lastSession === sessionId && lastKind === "add";
      return relevant ? { value: previous.value + 1, session: lastSession } : previous;
    });
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, [sessionId]);
  return state.value;
}

/** 最近一次钉入的那条 id（没钉过 → null）。 */
export function lastAddedPinId(): string | null {
  return lastAddedId;
}

// ── 「打开钉住页面」的请求 ───────────────────────────────────────────

let openRequest = 0;
const openListeners = new Set<() => void>();

/** 请求会话页打开钉住页面（悬浮窗里的「管理钉住内容」）。 */
export function requestPinnedPageOpen(): void {
  openRequest += 1;
  for (const listener of openListeners) listener();
}

/** 订阅「打开钉住页面」的请求；返回请求序号（变了就 +1）。 */
export function usePinnedPageOpenRequest(): number {
  return useSyncExternalStore(
    (cb) => {
      openListeners.add(cb);
      return () => {
        openListeners.delete(cb);
      };
    },
    () => openRequest,
    () => openRequest,
  );
}

/** 测试复位。 */
export function resetPinEventsForTests(): void {
  version = 0;
  lastSession = null;
  lastKind = "update";
  lastAddedId = null;
  addedCount = 0;
  openRequest = 0;
}
