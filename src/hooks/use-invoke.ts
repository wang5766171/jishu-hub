import { invoke } from "@tauri-apps/api/core";
import { useState, useEffect, useCallback, useRef, type Dispatch, type SetStateAction } from "react";

interface UseInvokeResult<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  refetch: (silent?: boolean) => Promise<T>;
  /** 与 useState 的 setter 同一个类型：可以给值，也可以给「按上一份算下一份」的函数。 */
  setData: Dispatch<SetStateAction<T | null>>;
  /**
   * 手里这份 data 是按哪一份参数读回来的（参数的 JSON；一次都没读成过是 null）。
   * 和「现在的参数」比一下就知道手里的数据是不是现在的——keepStale 时换参数以后旧数据还挂着、
   * loading 又要到提交之后才翻真，光看 loading 分不出来。
   */
  loadedArgsKey: string | null;
}

/** 需求9 补充2 续（2026-11-10）：keepStale——args 变化（如切项目）时保留旧
 * 数据直至新数据到达（stale-while-revalidate，切换无空窗）；仅请求**失败**
 * 时清空（残留旧项目的数据会误导操作）。 */
interface UseInvokeOptions {
  keepStale?: boolean;
}

export function useInvoke<T>(command: string, args?: Record<string, unknown>, refreshKey?: number | string, options?: UseInvokeOptions): UseInvokeResult<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadedArgsKey, setLoadedArgsKey] = useState<string | null>(null);
  // Bumped on every fetch invocation. Old in-flight promises that
  // resolve after a newer one started are ignored, so a slow
  // claude-code fetch can't overwrite a faster codex fetch's result
  // when the user switches agents.
  const runIdRef = useRef(0);
  // v0.7.0：记录上次 fetch 的 command/args，区分"参数变化的首次 fetch"（清空 data）
  // 和"同参数的 refetch"（保留 data）。
  const lastCommandRef = useRef<string | null>(null);
  const lastArgsRef = useRef<string | null>(null);
  const keepStaleRef = useRef(false);
  keepStaleRef.current = options?.keepStale === true;

  const fetch = useCallback((silent?: boolean): Promise<T> => {
    const runId = ++runIdRef.current;
    if (!silent) setLoading(true);
    setError(null);
    if (!command) {
      setLoading(false);
      setData(null);
      setLoadedArgsKey(null);
      return Promise.resolve(null as unknown as T);
    }
    // v0.7.0：command/args 变化（如 agent 切换）时先清空旧数据，避免新请求失败时
    // 残留上一个 agent 的数据。但同一参数的普通刷新（如 turn_complete 后 refetch）
    // 不清空——失败时保留已有数据更友好（如 list_sessions 遇到新项目目录不存在）。
    // 通过比较 runId 区分：args 变化触发的新 fetch（command/args 在 useCallback 依赖里
    // 变化才重建 fetch）清空；refetch（同参数）不清空。
    if (runId === 1 || command !== lastCommandRef.current || JSON.stringify(args) !== lastArgsRef.current) {
      // keepStale：args 变化保留旧数据（切换无空窗），仅失败时清（见 catch）。
      if (!keepStaleRef.current) setData(null);
    }
    lastCommandRef.current = command;
    lastArgsRef.current = JSON.stringify(args);
    return timedInvoke<T>(command, args)
      .then((result) => {
        if (runId !== runIdRef.current) return result;
        setData(result);
        setLoading(false);
        setLoadedArgsKey(lastArgsRef.current);
        return result;
      })
      .catch((err) => {
        if (runId !== runIdRef.current) throw err;
        setError(String(err));
        setLoading(false);
        // keepStale 失败兜底：新请求失败不残留旧 args 的数据（防误导操作）。
        if (keepStaleRef.current) setData(null);
        throw err;
      });
  }, [command, JSON.stringify(args)]);

  // v0.9.4 需求7 测试期修复：refreshKey 触发的重拉走 silent——非 silent 会
  // setLoading(true) 引发依赖 loading 的布局抖动（骨架/禁用态切换），回合完成
  // 后的列表刷新等场景被用户感知为「界面刷新」。首挂与 args 变化（fetch 重建）
  // 保持非 silent（清空 data + loading 骨架仍是正确反馈）。
  const lastKeyRef = useRef(refreshKey);
  useEffect(() => {
    const keyChanged = lastKeyRef.current !== refreshKey;
    lastKeyRef.current = refreshKey;
    fetch(keyChanged).catch((err) => {
      devLog("ipc", "[useInvoke] fetch failed:", err);
    });
  }, [fetch, refreshKey]);

  return { data, loading, error, refetch: fetch, setData, loadedArgsKey };
}

import { devLog } from "@/lib/dev-log";

const DEV_TRACED_COMMANDS = new Set([
  "send_message", "abort_chat", "steer_chat", "chat_turn_active",
  "get_session_messages", "session_generate_title", "persist_partial_assistant",
  "respond_chat_interaction", "resolve_chat_approval",
  // v0.9.4 需求12（用户补充）：模型切换 / 会话压缩 / 权限与工具模式。
  "set_active", "compact_chat", "set_agent_tool_mode", "set_agent_permission_mode",
  "session_set_tools", "fork_agent_session",
]);

export async function invokeCommand<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  // v0.9.4 需求12：dev 日志（会话关键命令 + 耗时；其余命令不记）。
  if (DEV_TRACED_COMMANDS.has(command)) {
    const t = Date.now();
    try {
      const r = await timedInvoke<T>(command, args);
      const brief = command === "set_active"
        ? { ms: Date.now() - t, model: (args?.active as { provider?: string; model?: string } | undefined)?.model }
        : { ms: Date.now() - t, sessionId: args?.sessionId ?? args?.session_id, mode: args?.mode };
      devLog("ipc", `${command} ok`, brief);
      return r;
    } catch (e) {
      devLog("ipc", `${command} FAIL`, { ms: Date.now() - t, error: String(e).slice(0, 120), args: command === "send_message" ? { sessionId: args?.sessionId } : undefined });
      throw e;
    }
  }
  return timedInvoke<T>(command, args);
}

// v0.7.2 需求 1 / M5.3：开发模式下打印每个 IPC 命令耗时，便于在 DevTools 量化启动性能。
// 生产构建被 import.meta.env.DEV 短路，零开销。
function timedInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (import.meta.env.DEV) {
    const t = performance.now();
    return invoke<T>(command, args).finally(() => {
      devLog("ipc", `[ipc] ${command}: ${(performance.now() - t).toFixed(0)}ms`);
    });
  }
  return invoke<T>(command, args);
}
