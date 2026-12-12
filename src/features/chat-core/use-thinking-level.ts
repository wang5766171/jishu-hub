/**
 * v0.10.0 需求6-A：思考等级按会话记（chat-page 的思考档位域，v0.8.0 三域拆分的重组）。
 * 用户原话：「jishu agent 思考等级只影响会话内，新会话默认取模型配置（缺陷）」
 *
 * 显示值的来源，按优先级：
 * 1. 会话内事件回传 / 用户刚选的（live）——事件管线只把正在查看的会话的事件送进来；
 * 2. 后端读回的（stored）：这个会话还没生效的选择，或会话记录里最后一次变更；
 * 3. 都没有 → null（选择器显示「默认」= 新会话取模型配置）。
 *
 * 新对话页在页面上是占位的 "new"（或 null），这里一律当作「没有会话」。
 * 切换会话 / 智能体时两样都重置：上一个会话的档位不跟过来。
 * 离开一个「还没发首条消息的新对话页」时把那里的选择撤掉（后端给「下一个新会话」记的那份）。
 * 这里不再读智能体状态里的 thinking_level——那个值恒为空（档位不属于智能体）。
 */
import { useCallback, useEffect, useState } from "react";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";

export interface UseSessionThinkingLevelOptions {
  agentId: string | null;
  /** 当前查看的会话；null = 还没发首条消息的新对话。 */
  selectedSession: string | null;
  /** 当前查看的会话的最新值（发首条消息的过程中会被 SessionResolved 改写，所以要读 ref 不读快照）。 */
  getSelectedSession: () => string | null;
  /** 项目路径之类的归属键：换了就当换了会话（页面不按项目重挂，换项目停在新对话页时靠它重置）。 */
  scopeKey?: string | null;
  /** 测试替身。 */
  invoke?: typeof invokeCommand;
}

export interface SessionThinkingLevel {
  /** 选择器显示值；null = 「默认」。 */
  value: string | null;
  /** 事件管线回写（thinking_level_changed）。 */
  setLiveLevel: (level: string) => void;
  /** 用户在选择器里选了档位。 */
  handleChange: (level: string) => Promise<void>;
  /** 点「新对话」：回到「默认」，并撤掉新对话页上还没生效的选择。 */
  resetToDefault: () => Promise<void>;
}

/** 新对话页：页面把「选中会话」记成占位的 "new"（或空）；发首条消息、进程还没起来的那段
 *  记的是临时号（pending-… / new_session_…，与后端 is_transient_session_id 同一条规则）——
 *  都不是会话。临时号那段要是当成「切到了别的会话」，新对话页上刚选的档位会被立刻撤掉，
 *  后端起会话时取不到（场景包 R6-CM1 实测）。 */
export function realSessionId(selected: string | null | undefined): string | null {
  if (!selected || selected === "new") return null;
  if (selected.startsWith("pending-") || selected.startsWith("new_session_")) return null;
  return selected;
}

const invokeDefault: typeof invokeCommand = (command, args) => invokeCommand(command, args);

export function useSessionThinkingLevel({
  agentId,
  selectedSession,
  getSelectedSession,
  scopeKey = null,
  invoke = invokeDefault,
}: UseSessionThinkingLevelOptions): SessionThinkingLevel {
  const [liveLevel, setLiveLevel] = useState<string | null>(null);
  const [storedLevel, setStoredLevel] = useState<string | null>(null);
  const session = realSessionId(selectedSession);

  // 切换会话 / 智能体 / 项目：两样重置（上一个会话的档位不跟过来）；
  // 离开新对话页（切到别的会话 / 智能体 / 项目，或页面卸载）时，撤掉新对话页上还没生效的选择
  useEffect(() => {
    setLiveLevel(null);
    setStoredLevel(null);
    if (!agentId || session !== null) return;
    return () => {
      invoke("set_agent_thinking_level", { agentId, sessionId: null, level: null }).catch(() => {});
    };
  }, [agentId, session, scopeKey, invoke]);

  // 读回这个会话自己的档位（没生效的选择 / 会话记录里最后一次变更）；切走了的晚到结果不认
  useEffect(() => {
    if (!agentId) return;
    let stale = false;
    invoke("session_thinking_level", { agentId, sessionId: session })
      .then((level) => {
        if (!stale) setStoredLevel(typeof level === "string" && level ? level : null);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [agentId, session, scopeKey, invoke]);

  const handleChange = useCallback(
    async (level: string) => {
      if (!agentId) return;
      setLiveLevel(level);
      try {
        await invoke("set_agent_thinking_level", { agentId, sessionId: realSessionId(getSelectedSession()), level });
      } catch (err) {
        devLog("ipc", "Failed to set thinking level:", err);
      }
    },
    [agentId, getSelectedSession, invoke],
  );

  const resetToDefault = useCallback(async () => {
    setLiveLevel(null);
    setStoredLevel(null);
    if (!agentId) return;
    await invoke("set_agent_thinking_level", { agentId, sessionId: null, level: null }).catch(() => {});
  }, [agentId, invoke]);

  return {
    value: liveLevel ?? storedLevel,
    setLiveLevel: setLiveLevel,
    handleChange,
    resetToDefault,
  };
}
