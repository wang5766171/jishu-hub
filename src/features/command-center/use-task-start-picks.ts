/**
 * 发起页上人能选的几样，和建任务的入参（v0.10.0 需求2 装包后第八轮反馈第 3 条，用户：「图3选择的智能体和模型
 * 就是分派智能体，将审批方式换到+号旁边这个完全访问……这里选审批方式。+号的功能保留」；第七轮裁决：「是取默认值」）。
 *
 * v0.10.1 需求4 批次08（用户 2026-12-15 晚：「会话模式对齐看板模式的能力，看板可以选择的内容，会话模式均可选择」）：
 * 执行者方式、执行者、「方案出来后直接开始执行」从这一版起人在发起页上选得到，收在「执行设置」那一枚胶囊里；
 * 项目范围和看板表单一样可多选。规矩和新建任务表单同源（用的是同一批函数 / 同一个设置）：
 * - 分派者 = 这页上选的智能体，分派模型 = 这页上选的模型（底行的切换器、右下的模型菜单；只属于这一次发起，
 *   不写聊天用的全局默认）；执行者、执行模型在「执行设置」里选。两个角色没选之前都按表单的默认规则带出来——
 *   上次选的 → 内置智能体 → 第一个能用的（`pickDefaultAgent`），模型是上次选的 → 这个智能体此刻的激活模型
 *   （`useAgentModels`）；
 * - 执行者方式：人没动之前是「统一执行者」（和以前一样）；
 * - 审批方式：「方案出来后直接开始执行」人没动之前跟着设置走（插件中心「任务指挥台」卡），动过以人为准；
 *   分步指定的任务要先为每一步选执行者，「直接开始执行」对它不成立——勾选框禁用、按没勾下发（和表单同一条规矩）；
 * - 项目范围：空 = 不限项目，否则是人选的那几个。
 *
 * 这几项和看板的新建任务表单共用一份草稿（v0.10.2 需求2 第 2 件）：人动过的审批档 / 直接执行 / 执行者方式
 * 挂上时从草稿带出、改动写回；项目范围没有「动过」标记，两边始终同一份清单。建成功照旧清草稿。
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
import { readCreateTaskDraft, writeCreateTaskDraft, type CreateTaskDraft } from "./create-task-draft";
import type { CreateTaskInput, ExecutorMode, Tier } from "./types";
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
  /** 项目范围（可多选，和新建任务表单一样）；空数组 = 不限项目。 */
  scope: string[];
  setScope: (paths: string[]) => void;
  /** 执行者方式（统一 / 分步）：人没动之前是「统一执行者」。 */
  executorMode: ExecutorMode;
  setExecutorMode: (mode: ExecutorMode) => void;
  /** 执行者（智能体）和它的模型候选：没选之前按表单的默认规则带出。 */
  executorAgentId: string | null;
  setExecutorAgentId: (id: string | null) => void;
  executorModels: ReturnType<typeof useAgentModels>;
  /** 「方案出来后直接开始执行」人动过没有（null = 没动，跟着设置走）。 */
  autoRunPicked: boolean | null;
  setAutoRun: (on: boolean) => void;
  /** 这一刻下发用的值：分步指定的任务恒为否。 */
  autoRun: boolean;
  /** Worktree 模式（v0.10.2 需求16）：每一步在自己的工作树里执行；人没动之前不勾。 */
  worktreeMode: boolean;
  setWorktreeMode: (on: boolean) => void;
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
  // 看板表单的草稿（v0.10.2 需求2 第 2 件）：发起页和看板的新建任务表单是同一件「新建任务」的两个门，
  // 默认值和记忆用同一套——表单把人动过的审批档 / 直接执行 / 执行者方式记在草稿里（没动过的是空值），
  // 项目范围没有「动过」标记、两边始终同一份清单。发起页挂上时从草稿带出，人改了就写回去；
  // 草稿里表单打的字（目标、验收标准）、展开状态和分派者 / 执行者 / 模型不碰，原样留着。
  const [saved] = useState(() => readCreateTaskDraft());
  // 审批档：人没动之前跟着设置走（null = 还没动，草稿里动过就带出来），动过以人为准。
  const [tierPicked, setTierState] = useState<Tier | null>(saved?.tier ?? null);
  const tier = tierPicked ?? defaultTierOf(commandCenterConfig.defaultTier as string);
  // 执行者方式：人没动之前是「统一执行者」，动过以人为准。
  const [executorModePicked, setExecutorModeState] = useState<ExecutorMode | null>(saved?.executorMode ?? null);
  const executorMode: ExecutorMode = executorModePicked ?? "unified";
  const perStep = executorMode === "per_step";
  // 「方案出来后直接开始执行」：人没动之前跟着设置走；分步指定的任务要先为每一步选执行者，这一项对它不成立——
  // 禁用、按没勾下发；切回统一执行者时恢复人原来勾的样子（和新建任务表单同一条规矩）。
  const [autoRunPicked, setAutoRunState] = useState<boolean | null>(saved?.autoRun ?? null);
  const autoRun = !perStep && (autoRunPicked ?? commandCenterConfig.autoRunDefault === true);
  // Worktree 模式（v0.10.2 需求16）：人没动之前不勾，动过以人为准。
  const [worktreePicked, setWorktreeState] = useState<boolean | null>(saved?.worktree ?? null);
  const worktreeMode = worktreePicked ?? false;
  // 项目范围：没有「动过」标记，初值一律从草稿带、改动时整份写回。
  const [scope, setScopeState] = useState<string[]>(saved?.scope ?? []);
  // 写回草稿：只动发起页管的四项，其余字段（表单打的字等）以草稿里的现值为准。草稿还不存在时
  // 补一份空草稿打底（目标 / 验收标准空、分派者 / 执行者 / 模型没记——按表单自己的默认规则带）。
  const persistPicks = useCallback((patch: Partial<CreateTaskDraft>) => {
    const current = readCreateTaskDraft();
    writeCreateTaskDraft({
      goal: "",
      acceptance: "",
      scope: [],
      scopeExpanded: false,
      tier: null,
      dispatcherAgentId: null,
      executorAgentId: null,
      autoRun: null,
      worktree: null,
      executorMode: null,
      dispatcherModelValue: "",
      executorModelValue: "",
      ...(current ?? null),
      ...patch,
    });
  }, []);
  const setTier = useCallback(
    (value: Tier) => {
      setTierState(value);
      persistPicks({ tier: value });
    },
    [persistPicks],
  );
  const setScope = useCallback(
    (paths: string[]) => {
      setScopeState(paths);
      persistPicks({ scope: paths });
    },
    [persistPicks],
  );
  const setExecutorMode = useCallback(
    (mode: ExecutorMode) => {
      setExecutorModeState(mode);
      persistPicks({ executorMode: mode });
    },
    [persistPicks],
  );
  const setAutoRun = useCallback(
    (on: boolean) => {
      setAutoRunState(on);
      persistPicks({ autoRun: on });
    },
    [persistPicks],
  );
  const setWorktreeMode = useCallback(
    (on: boolean) => {
      setWorktreeState(on);
      persistPicks({ worktree: on });
    },
    [persistPicks],
  );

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
      projectScope: scope,
      tier,
      dispatcherAgentId,
      dispatcherProvider: dispatcher.provider,
      dispatcherModel: dispatcher.model,
      executorAgentId,
      executorProvider: executor.provider,
      executorModel: executor.model,
      executorMode,
      autoRun,
      worktreeMode,
    };
  }, [
    ready,
    scope,
    tier,
    executorMode,
    autoRun,
    worktreeMode,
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
    executorMode,
    setExecutorMode,
    executorAgentId,
    setExecutorAgentId,
    executorModels,
    autoRunPicked,
    setAutoRun,
    autoRun,
    worktreeMode,
    setWorktreeMode,
    input,
    remember,
  };
}
