/**
 * 新建任务的默认值（v0.10.0 需求2 装包后第七轮反馈第 1 条，用户裁决：「是取默认值」）。在会话里直接发起
 * 任务时，界面按新建任务表单打开时的那一组默认值建任务：
 * - 审批档、「自动执行」：插件中心「任务指挥台」卡的设置；
 * - 分派者 / 执行者：上次选的 → 内置智能体 → 第一个可用的（`pickDefaultAgent`，表单用的是同一个函数）；
 * - 模型：上次选的 → 这个智能体此刻的激活模型（`useAgentModels`，和表单同源）；
 * - 项目范围：不限。
 * 候选还没到齐时 `ready` 为假——这时不发请求，免得带着空值建任务。智能体没有可选模型时模型两项为空，
 * 和表单一样下发 null（用智能体自己的默认模型），不影响发送。
 */
import { useEffect, useMemo, useState } from "react";
import {
  COMMAND_CENTER_PLUGIN_ID,
  commandCenterConfigSchema,
} from "@/features/session-kernel/plugins/builtin/command-center-plugin";
import { usePluginConfig } from "@/features/session-kernel/plugins/config-plane";
import { isUsableAgent, pickDefaultAgent } from "./labels";
import { readLastSelection } from "./last-selection";
import type { CreateTaskInput } from "./types";
import { useAgentModels } from "./use-agent-models";
import { useCommandCenter } from "./use-command-center";
import { defaultTierOf, splitModelValue } from "./components/create-task-form";

/** 建任务要的那一组默认值（目标和验收标准由用户那句话定，不在这里）。 */
export type CreateTaskDefaults = Omit<CreateTaskInput, "goal" | "acceptance">;

export function useCreateTaskDefaults(): {
  ready: boolean;
  noUsableAgent: boolean;
  defaults: CreateTaskDefaults | null;
} {
  const cc = useCommandCenter();
  const { values: commandCenterConfig } = usePluginConfig(COMMAND_CENTER_PLUGIN_ID, commandCenterConfigSchema);
  const [last] = useState(() => readLastSelection());
  const { agents, candidatesReady } = cc;
  const usableAgents = useMemo(() => agents.filter(isUsableAgent), [agents]);
  const [dispatcherAgentId, setDispatcherAgentId] = useState<string | null>(null);
  const [executorAgentId, setExecutorAgentId] = useState<string | null>(null);
  useEffect(() => {
    if (usableAgents.length === 0) return;
    setDispatcherAgentId((prev) => pickDefaultAgent(prev, last?.dispatcher.agentId, usableAgents));
    setExecutorAgentId((prev) => pickDefaultAgent(prev, last?.executor.agentId, usableAgents));
  }, [usableAgents, last]);
  const dispatcherModels = useAgentModels(dispatcherAgentId, last?.dispatcher.modelValue ?? "");
  const executorModels = useAgentModels(executorAgentId, last?.executor.modelValue ?? "");
  const tier = defaultTierOf(commandCenterConfig.defaultTier as string);
  const autoRun = commandCenterConfig.autoRunDefault === true;

  // 候选到齐就能发：模型那两项空着不算没到齐——智能体没有可选模型（或读不到候选）时值为空，照表单的
  // 规矩下发 null（用智能体自己的默认模型）。以前把「值为空」当成「没到齐」，这种智能体当默认值时
  // 发送钮永远是灰的、也没有一句说明。
  const ready =
    candidatesReady
    && dispatcherAgentId !== null
    && executorAgentId !== null
    && !dispatcherModels.loading
    && !executorModels.loading;
  const defaults = useMemo<CreateTaskDefaults | null>(() => {
    if (!ready || dispatcherAgentId === null || executorAgentId === null) return null;
    const dispatcher = splitModelValue(dispatcherModels.value);
    const executor = splitModelValue(executorModels.value);
    return {
      projectScope: [],
      tier,
      dispatcherAgentId,
      dispatcherProvider: dispatcher.provider,
      dispatcherModel: dispatcher.model,
      executorAgentId,
      executorProvider: executor.provider,
      executorModel: executor.model,
      autoRun,
    };
  }, [
    ready,
    tier,
    autoRun,
    dispatcherAgentId,
    executorAgentId,
    dispatcherModels.value,
    executorModels.value,
  ]);
  return {
    ready,
    noUsableAgent: candidatesReady && usableAgents.length === 0,
    defaults,
  };
}
