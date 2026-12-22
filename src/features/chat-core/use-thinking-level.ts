/**
 * v0.10.0 需求6-A：思考等级按会话记（chat-page 的思考档位域，v0.8.0 三域拆分的重组）。
 * 用户原话：「jishu agent 思考等级只影响会话内，新会话默认取模型配置（缺陷）」
 * —— v0.10.3 需求23 起新会话不再取模型配置，改为**继承最近一次选择**（与模型同语义）。
 *
 * 显示值的来源，按优先级：
 * 1. 会话内事件回传 / 用户刚选的（live）——事件管线只把正在查看的会话的事件送进来；
 * 2. 后端读回的（stored）：这个会话还没生效的选择，或会话记录里最后一次变更；
 *    新对话页（没有会话）：一次性选择 → 没有就继承这家智能体「最近一次选择」的档位；
 * 3. 都没有 → null（选择器显示「默认」——只在从没选过档位时出现，= 模型自己的缺省档）。
 *
 * 新对话页在页面上是占位的 "new"（或 null），这里一律当作「没有会话」。
 * 切换会话 / 智能体时两样都重置：上一个会话的档位不跟过来（继承值由后端在新对话页上给）。
 * 离开一个「还没发首条消息的新对话页」时把那里的选择撤掉（后端给「下一个新会话」记的那份）；
 * 撤掉只撤一次性意图，继承值不动（选档时已另行落账，见 persistLastSelected）。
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
  /**
   * v0.10.3 需求23：选档位时是否落一份「这家智能体最近一次选择」（新会话的显示与起会话
   * 从它继承，与模型同语义）。缺省 true；任务发起页传 false——那一屏的模型也「只属于
   * 这一次发起」，档位同口径。
   */
  persistLastSelected?: boolean;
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
  /** 点「新对话」：撤掉新对话页上还没生效的选择；显示值随后回落到继承的最近一次选择（从没选过才是「默认」）。 */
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

// ── 发起页（任务指挥台「在会话里发起」那一屏）──
// 那一屏也用这个钩子：选的档位照「下一个新会话」的一次性意图记，发起的后台任务把主智能体
// 的会话开起来时取走（src-tauri 的 command_center::lifecycle）。发起建完任务这一屏立刻
// 卸载，而下面「离开新对话页撤掉还没生效的选择」的清理会在卸载时跑、赶在取走之前——建成
// 那一刻置上交接标记（`markThinkingLevelHandedToLaunch`），那一回清理就让路。一次性：
// 让过一回就复位，之后的撤除照常。
let handedToLaunch: string | null = null;

/** 发起建成任务后调（agentId = 那次发起的分派者）：档位已随这次发起交给后端，别在发起页卸载时撤掉它。 */
export function markThinkingLevelHandedToLaunch(agentId: string): void {
  handedToLaunch = agentId;
}

/** 测试读交接标记。 */
export function getThinkingHandover(): string | null {
  return handedToLaunch;
}

/** 测试清交接标记。 */
export function resetThinkingHandoverForTests(): void {
  handedToLaunch = null;
}

/** 发起页的档位候选：跟着**分派模型**走（那一屏右下模型菜单选的），不是智能体的全局当前
 *  模型——发起选模型只属于这一次发起，档位同理。没选分派模型（或候选里没有它）→ 空，不画。 */
export function startComposerThinkingLevels(
  options: ReadonlyArray<{ value: string; thinking_levels: string[] }>,
  value: string | null,
): string[] {
  return options.find((option) => option.value === value)?.thinking_levels ?? [];
}

export function useSessionThinkingLevel({
  agentId,
  selectedSession,
  getSelectedSession,
  scopeKey = null,
  persistLastSelected = true,
  invoke = invokeDefault,
}: UseSessionThinkingLevelOptions): SessionThinkingLevel {
  const [liveLevel, setLiveLevel] = useState<string | null>(null);
  const [storedLevel, setStoredLevel] = useState<string | null>(null);
  // 点「新对话」后重读一次显示值（回落到继承的最近一次选择）用的令牌（v0.10.3 需求23）
  const [rereadToken, bumpReread] = useState(0);
  const session = realSessionId(selectedSession);

  // 切换会话 / 智能体 / 项目：两样重置（上一个会话的档位不跟过来）；
  // 离开新对话页（切到别的会话 / 智能体 / 项目，或页面卸载）时，撤掉新对话页上还没生效的选择
  useEffect(() => {
    setLiveLevel(null);
    setStoredLevel(null);
    if (!agentId || session !== null) return;
    return () => {
      // 档位已随一次发起交出去了（后端起会话时取走）：这一回不撤，撤了发起就取不到。只让一回。
      if (handedToLaunch === agentId) {
        handedToLaunch = null;
        return;
      }
      invoke("set_agent_thinking_level", { agentId, sessionId: null, level: null }).catch(() => {});
    };
  }, [agentId, session, scopeKey, invoke]);

  // 读回这个会话自己的档位（没生效的选择 / 会话记录里最后一次变更；新对话页 = 一次性
  // 选择 → 继承的最近一次选择）；切走了的晚到结果不认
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
  }, [agentId, session, scopeKey, invoke, rereadToken]);

  const handleChange = useCallback(
    async (level: string) => {
      if (!agentId) return;
      setLiveLevel(level);
      try {
        await invoke("set_agent_thinking_level", {
          agentId,
          sessionId: realSessionId(getSelectedSession()),
          level,
          persistLast: persistLastSelected,
        });
      } catch (err) {
        devLog("ipc", "Failed to set thinking level:", err);
      }
    },
    [agentId, getSelectedSession, invoke, persistLastSelected],
  );

  const resetToDefault = useCallback(async () => {
    setLiveLevel(null);
    setStoredLevel(null);
    if (!agentId) return;
    await invoke("set_agent_thinking_level", { agentId, sessionId: null, level: null }).catch(() => {});
    // 撤掉一次性选择后重读：显示值回落到继承的最近一次选择（从没选过才是「默认」）。
    bumpReread((n) => n + 1);
  }, [agentId, invoke]);

  return {
    value: liveLevel ?? storedLevel,
    setLiveLevel: setLiveLevel,
    handleChange,
    resetToDefault,
  };
}
