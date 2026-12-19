/**
 * 步骤的执行者（v0.10.1 需求4「按步骤指定执行智能体」）：卡上那一行「执行：X」，和换执行者的下拉。
 *
 * 只有分步指定的任务用得到（统一执行者的任务各处不多显示执行者，决策清单 E27）。方案确认面板与会话里
 * 的方案卡片（待确认时）共用这一份（决策清单 D2：改的是同一份数据）。看板步骤卡的「…」里换执行者
 * 并进了「编辑」（v0.10.2 需求15 第 4 条），那里走 `step-editor`。下拉里第一项是「默认（任务的默认
 * 执行者）」，其后是全部智能体：能用的可选，不能用的照常列出、写明原因并禁用（和新建任务表单同一个规矩）。
 *
 * v0.10.2 需求15 第 8 条：执行者是内置智能体时，旁边再多一个模型下拉——第一项「跟任务（模型名）」，
 * 其后是模型选择器的候选（与聊天选模型同源，只读不写）；别家执行者不出这个下拉。追加 / 编辑的表单里
 * 是同一份选择（`step-editor.tsx`）。
 *
 * 下拉走 `picker-menu.tsx`（按钮 + 浮层，Esc 可关、按钮带名）；测试与场景包认触发件上的
 * `data-picker` / `data-value`、候选项上的 `role="option"` / `data-option`。
 */
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { AgentLogo } from "@/agents/AgentLogo";
import { useAgentLabel } from "../use-agent-label";
import { useAgentModels } from "../use-agent-models";
import { useActionState } from "../use-action-state";
import { useCommandCenter } from "../use-command-center";
import { executorIdOf, executorOptionOf, executorOptions } from "../executor-mode";
import { UNUSABLE_OPTION_KEY } from "../labels";
import { useModelLabel } from "../use-model-label";
import type { CommandCenterStep, CommandCenterTask } from "../types";
import { InlineNotice } from "./inline-notice";
import { PickerMenu } from "./picker-menu";

/** 「执行：X」那一行用的文案键。 */
export const STEP_EXECUTOR_KEY = "commandCenter.stepExecutors.executor";

/**
 * 「执行：X」（只写执行者，不写模型）。单独成一个组件：它要用智能体显示名那个钩子，而方案卡片、任务面板
 * 是会话插件的内容件，统一执行者的任务不该为一个用不上的钩子去碰智能体上下文。
 */
export function StepExecutorText({ executorId }: { executorId: string | null }) {
  const { t } = useTranslation();
  const agentLabelOf = useAgentLabel();
  return (
    <>
      {t(STEP_EXECUTOR_KEY, {
        agent: (executorId ? agentLabelOf(executorId) : null) ?? t("commandCenter.unknown.agent"),
      })}
    </>
  );
}

/** 换执行者的下拉（`picker` 是触发件上的标识，几处入口各不相同）。`locked` = 只读展示（v0.10.2 需求15
 *  批次03 F2：方案卡上已经开始的步骤，两栏样子不变、不能点）。 */
export function StepExecutorPicker({
  step,
  task,
  picker,
  className,
  locked = false,
}: {
  step: CommandCenterStep;
  /** 这一步所属的任务：「跟任务（模型名）」那一项写它定格的模型，执行者取它的默认。 */
  task: CommandCenterTask;
  picker: string;
  /** 触发件的额外定位（宽度等）。 */
  className?: string;
  /** 只读：下拉照常显示选中的那一家，但不能点（开始了的步骤）。 */
  locked?: boolean;
}) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const action = useActionState();
  const agentLabelOf = useAgentLabel();
  const defaultExecutorId = task.executor_agent_id;
  const defaultName = defaultExecutorId
    ? (agentLabelOf(defaultExecutorId) ?? t("commandCenter.unknown.agent"))
    : t("commandCenter.detail.executorUnspecified");
  const options = useMemo(
    () =>
      executorOptions({
        agents: cc.agents,
        defaultLabel: t("commandCenter.stepExecutors.default", { name: defaultName }),
        labelOf: (id) => agentLabelOf(id) ?? t("commandCenter.unknown.agent"),
        unusableOf: (agent) =>
          t(UNUSABLE_OPTION_KEY[agent.unusable_reason ?? "not_installed"], {
            name: agentLabelOf(agent.id) ?? t("commandCenter.unknown.agent"),
          }),
        iconOf: (id) => <AgentLogo agentId={id} size={16} />,
      }),
    [cc.agents, defaultName, agentLabelOf, t],
  );
  const busy = action.pending !== null;
  return (
    <div className="min-w-0" data-step-executor-picker={step.id}>
      <PickerMenu
        picker={picker}
        caption={t("commandCenter.detail.executor")}
        value={executorOptionOf(step)}
        options={options}
        disabled={busy || locked}
        emptyText={t("commandCenter.detail.executor")}
        onChange={(value) =>
          void action.run("set-step-agent", async () => {
            // 换执行者时这一步自己定的模型一并清掉（模型跟着任务规则走；要单独选，用下面的模型下拉）。
            await cc.setStepAgent(step.id, value || null, { provider: null, model: null });
          })
        }
        className={className}
      />
      {/* 执行者是内置智能体时多一个模型下拉（v0.10.2 需求15 第 8 条）。 */}
      <StepModelPicker
        executorId={executorIdOf(step, task)}
        task={task}
        value={stepValueOf(step)}
        picker={`${picker}-model`}
        onPick={(model) =>
          void action.run("set-step-model", async () => {
            // 只动模型：执行者照这一步现在的（默认那一步给 null，不动它）。
            await cc.setStepAgent(step.id, executorOptionOf(step) || null, model);
          })
        }
        disabled={busy || locked}
        quiet={locked}
      />
      {action.error !== null && <InlineNotice tone="error">{action.error}</InlineNotice>}
    </div>
  );
}

/** 这一步现在自己定的模型在下拉里的值（`服务商/模型名`；没有 → 空串 = 跟任务）。 */
function stepValueOf(step: Pick<CommandCenterStep, "provider" | "model">): string {
  return step.provider && step.model ? `${step.provider}/${step.model}` : "";
}

/**
 * 每一步的模型下拉（v0.10.2 需求15 第 8 条）：执行者是内置智能体时才有。第一项「跟任务（模型名）」——
 * 任务定格的那个（旧任务没定格就写这家此刻的激活模型）；其后是模型选择器的候选（与聊天选模型同源）。
 * 值是 `服务商/模型名`，空串 = 跟任务。别家执行者不出这个下拉。选择交给调用方（`onPick`）：确认面板
 * 和方案卡走 `set_step_agent`，追加 / 编辑的表单随内容一起交。
 */
export function StepModelPicker({
  executorId,
  task,
  value,
  picker,
  onPick,
  disabled = false,
  quiet = false,
  className,
}: {
  /** 这一步现在的执行者（下拉只对内置智能体出现）。 */
  executorId: string | null;
  task: CommandCenterTask;
  /** 现在选的那一项（`服务商/模型名`；空串 = 跟任务）。 */
  value: string;
  picker: string;
  onPick: (model: { provider: string | null; model: string | null }) => void;
  disabled?: boolean;
  /** 只读展示（开始了的步骤）：不去读模型候选——方案卡上几十张卡都挂着这一个下拉，只读的那些不该各发一次请求；
   *  「跟任务」那一项因此不带模型名，其余不受影响（选中的值还在）。 */
  quiet?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  // 「跟任务（X）」里的 X：任务定格的那个；旧任务没定格就写这家此刻的激活模型。
  const taskModelLabel = useModelLabel(task.executor_agent_id, task.executor_provider, task.executor_model);
  const models = useAgentModels(quiet ? null : executorId);
  // 钩子都在早退之前（换了执行者时这里先空转一拍，下一拍候选到齐）。
  const builtin = executorId !== null && cc.agents.find((agent) => agent.id === executorId)?.builtin === true;
  if (!builtin) return null;
  const activeLabel = models.options.find((option) => option.value === models.value)?.label ?? null;
  const followName = taskModelLabel ?? activeLabel;
  const followLabel = followName
    ? t("commandCenter.stepExecutors.followTaskModel", { model: followName })
    : t("commandCenter.stepExecutors.followTask");
  const options = [
    { value: "", label: followLabel, title: followLabel },
    ...models.options.map((option) => ({ value: option.value, label: option.label })),
  ];
  return (
    <PickerMenu
      caption={t("commandCenter.create.picker.model")}
      picker={picker}
      value={value}
      options={options}
      onChange={(next) => {
        if (next === "") {
          onPick({ provider: null, model: null });
          return;
        }
        const split = next.split("/");
        onPick({ provider: split[0] ?? null, model: split.slice(1).join("/") || null });
      }}
      disabled={disabled}
      emptyText={t("commandCenter.create.modelDefault")}
      mono
      className={className}
    />
  );
}
