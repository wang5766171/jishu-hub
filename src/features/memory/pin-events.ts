/**
 * 钉住清单的变更通知：右键钉入之后，会话头的 📌 角标与钉住页面要重新读条数。
 * 右键菜单与角标 / 页面没有共同的 React 祖先可以传 props，走模块级的订阅。
 */
import { useEffect, useState } from "react";

let version = 0;
/** 最近一次变动的会话号（null = 全部）。 */
let lastSession: string | null = null;
const listeners = new Set<() => void>();

/** 某个会话的钉住清单变了（钉入 / 修改 / 移除 / 转为项目记忆之后调用）。 */
export function notifyPinsChanged(sessionId: string | null): void {
  version += 1;
  lastSession = sessionId;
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
