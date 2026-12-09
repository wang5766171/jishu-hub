/**
 * 发起页上人能选的四样，和建任务的其余默认值（v0.10.0 需求2 装包后第八轮反馈第 3 条，用户：「图3选择的智能体和模型
 * 就是分派智能体，将审批方式换到+号旁边这个完全访问……这里选审批方式。+号的功能保留」；第七轮裁决：「是取默认值」）。
 *
 * 规矩和新建任务表单同源（用的是同一批函数 / 同一个设置）：
 * - 分派者 = 这页上选的智能体，分派模型 = 这页上选的模型（底行的切换器、右下的模型菜单；只属于这一次发起，
 *   不写聊天用的全局默认）；没选之前按表单的默认规则带出来——上次选的 → 内置智能体 → 第一个能用的
 *   （`pickDefaultAgent`），模型是上次选的 → 这个智能体此刻的激活模型（`useAgentModels`）；
 * - 执行者、执行模型：人在这页选不到，照表单的默认规则；
 * - 审批方式：人没动之前跟着设置走（插件中心「任务指挥台」卡），动过以人为准；「自动执行」取设置；
 * - 项目范围：不限，或者人选的那一个。
 *
 * 候选还没到齐时 `ready` 为假——这时外面不让发（免得带着空值建任务）。智能体没有可选模型时模型两项为空，
 * 和表单一样下发 null（用智能体自己的默认模型），不影响发送。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  COMMAND_CENTER_PLUGIN_ID,
  commandCenterConfigSchema,
} from "@/features/session-kernel/plugins/builtin/command-center-plugin";
import { usePluginConfig } from "@/features/session-kernel/plugins/config-plane";
import { isUsableAgent, pickDefaultAgent } from "./labels";
import { readLastSelection, writeLastSelection } from "./last-selection";
import type { CreateTaskInput, Tier } from "./types";
import { useAgentModels } from "./use-agent-models";
import { useCommandCenter } from "./use-command-center";
import { defaultTierOf, splitModelValue } from "./components/create-task-form";

/** 建任务要的那一组值（目标和验收标准由那句话定，不在这里）。 */
export type CreateTaskDefaults = Omit<CreateTaskInput, "goal" | "acceptance">;

export function useTaskStartPicks(): {
  /** 现在能不能发。 */
  ready: boolean;
  noUsableAgent: boolean;
  /** 分派者（这页上选的智能体）和它的模型候选。 */
  dispatcherAgentId: string | null;
  setDispatcherAgentId: (id: string | null) => void;
  dispatcherModels: ReturnType<typeof useAgentModels>;
  tier: Tier;
  setTier: (tier: Tier) => void;
  /** 项目范围：null = 不限。 */
  scope: string | null;
  setScope: (path: string | null) => void;
  /** 建任务的入参；还没到齐时为 null。 */
  input: CreateTaskDefaults | null;
  /** 建成功后记「上次选的两组」，下次打开表单 / 发起页带出来。 */
  remember(): void;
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
  // 审批档：人没动之前跟着设置走（null = 还没动），动过以人为准。
  const [tierPicked, setTier] = useState<Tier | null>(null);
  const tier = tierPicked ?? defaultTierOf(commandCenterConfig.defaultTier as string);
  const autoRun = commandCenterConfig.autoRunDefault === true;
  const [scope, setScope] = useState<string | null>(null);

  // 候选到齐就能发：模型那两项空着不算没到齐——智能体没有可选模型（或读不到候选）时值为空，照表单的规矩
  // 下发 null（用智能体自己的默认模型）。以前把「值为空」当成「没到齐」，这种智能体当默认值时发送钮永远是灰的。
  const dispatcherUsable = dispatcherAgentId !== null && usableAgents.some((agent) => agent.id === dispatcherAgentId);
  const ready =
    candidatesReady
    && dispatcherUsable
    && executorAgentId !== null
    && !dispatcherModels.loading
    && !executorModels.loading;
  const input = useMemo<CreateTaskDefaults | null>(() => {
    if (!ready || dispatcherAgentId === null || executorAgentId === null) return null;
    const dispatcher = splitModelValue(dispatcherModels.value);
    const executor = splitModelValue(executorModels.value);
    return {
      projectScope: scope === null ? [] : [scope],
      tier,
      dispatcherAgentId,
      dispatcherProvider: dispatcher.provider,
      dispatcherModel: dispatcher.model,
      executorAgentId,
      executorProvider: executor.provider,
      executorModel: executor.model,
      // 一句话发起的任务是统一执行者（和以前一样）；要分步指定，到「看板」页签的新建任务表单里选
      // （v0.10.1 需求4：这一页只选分派者、审批方式和项目范围）。
      executorMode: "unified",
      autoRun,
    };
  }, [
    ready,
    scope,
    tier,
    autoRun,
    dispatcherAgentId,
    executorAgentId,
    dispatcherModels.value,
    executorModels.value,
  ]);

  const remember = useCallback(() => {
    if (dispatcherAgentId === null || executorAgentId === null) return;
    writeLastSelection({
      dispatcher: { agentId: dispatcherAgentId, modelValue: dispatcherModels.value },
      executor: { agentId: executorAgentId, modelValue: executorModels.value },
    });
  }, [dispatcherAgentId, executorAgentId, dispatcherModels.value, executorModels.value]);

  return {
    ready,
    noUsableAgent: candidatesReady && usableAgents.length === 0,
    dispatcherAgentId,
    setDispatcherAgentId,
    dispatcherModels,
    tier,
    setTier,
    scope,
    setScope,
    input,
    remember,
  };
}
