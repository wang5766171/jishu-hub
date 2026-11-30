/**
 * 智能体显示名（v0.10.0 需求2）：任务指挥台里凡是写到智能体的地方都经这里取名字。
 *
 * 来源与聊天页的智能体切换器是同一处——`useAgent()` 的智能体清单
 * （`agent_list_statuses` 给的 display_name，`AgentSwitcher` / 会话页头部直接
 * 渲染的就是这个字段），不另立第二套命名。指挥台自己的候选清单
 * （`command_center_agents` 的 label）是同一个字段的副本，排在后面兜底。
 *
 * 两处都给不出显示名时返回 null：调用方换一个中性的占位。界面上任何时候
 * 都不显示智能体的内部标识（DEVELOP_READ §5.2）。
 */
import { useCallback, useMemo } from "react";
import { useAgent } from "@/agents";
import { resolveAgentLabel } from "./labels";
import { useCommandCenter } from "./use-command-center";

/** 返回「智能体 id → 显示名」的查法；查不到为 null。 */
export function useAgentLabel(): (id: string | null | undefined) => string | null {
  const { agents: chatAgents } = useAgent();
  const { agents: commandCenterAgents } = useCommandCenter();

  const chatEntries = useMemo(
    () => (chatAgents ?? []).map((agent) => ({ id: agent.id, label: agent.display_name })),
    [chatAgents],
  );

  return useCallback(
    (id: string | null | undefined) => resolveAgentLabel(id, chatEntries, commandCenterAgents),
    [chatEntries, commandCenterAgents],
  );
}
