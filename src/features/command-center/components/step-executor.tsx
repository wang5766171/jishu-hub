/**
 * 步骤的执行者（v0.10.1 需求4「按步骤指定执行智能体」）：卡上那一行「执行：X」，和换执行者的下拉。
 *
 * 只有分步指定的任务用得到（统一执行者的任务各处不多显示执行者，决策清单 E27）。三处入口共用这一份
 * （决策清单 D2：改的是同一份数据）——看板的方案确认面板、看板任务详情里还没开始的步骤、会话里的
 * 方案卡片。下拉里第一项是「默认（任务的默认执行者）」，其后是全部智能体：能用的可选，不能用的照常
 * 列出、写明原因并禁用（和新建任务表单同一个规矩）。
 *
 * 下拉走 `picker-menu.tsx`（按钮 + 浮层，Esc 可关、按钮带名）；测试与场景包认触发件上的
 * `data-picker` / `data-value`、候选项上的 `role="option"` / `data-option`。
 */
import { useMemo, useState } from "react";
import { MoreHorizontal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AgentLogo } from "@/agents/AgentLogo";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useAgentLabel } from "../use-agent-label";
import { useActionState } from "../use-action-state";
import { useCommandCenter } from "../use-command-center";
import { executorOptionOf, executorOptions } from "../executor-mode";
import { UNUSABLE_OPTION_KEY } from "../labels";
import type { CommandCenterStep } from "../types";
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

/** 换执行者的下拉（`picker` 是触发件上的标识，几处入口各不相同）。 */
export function StepExecutorPicker({
  step,
  defaultExecutorId,
  picker,
  className,
}: {
  step: CommandCenterStep;
  /** 任务的默认执行智能体（「默认」那一项写它的名字）。 */
  defaultExecutorId: string | null;
  picker: string;
  /** 触发件的额外定位（宽度等）。 */
  className?: string;
}) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const action = useActionState();
  const agentLabelOf = useAgentLabel();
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
        disabled={busy}
        emptyText={t("commandCenter.detail.executor")}
        onChange={(value) =>
          void action.run("set-step-agent", async () => {
            await cc.setStepAgent(step.id, value || null);
          })
        }
        className={className}
      />
      {action.error !== null && <InlineNotice tone="error">{action.error}</InlineNotice>}
    </div>
  );
}

/**
 * 步骤卡右上角的「…」：分步指定的任务里，还没开始的步骤才有（决策清单 E26）。点开是换执行者的入口；
 * 选了就把下拉画出来。
 */
export function StepMoreMenu({ onPick }: { onPick: () => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="shrink-0 text-muted-foreground hover:text-foreground"
          title={t("commandCenter.stepExecutors.more")}
          aria-label={t("commandCenter.stepExecutors.more")}
          data-step-more=""
          aria-haspopup="menu"
          aria-expanded={open}
        >
          <MoreHorizontal className="size-4" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-48 p-1.5">
        <div role="menu" aria-label={t("commandCenter.stepExecutors.more")}>
          <button
            type="button"
            role="menuitem"
            data-step-more-item="switch-executor"
            className="flex min-h-(--row-h) w-full items-center rounded-md px-2.5 text-left text-xs text-foreground transition-fast hover:bg-hover"
            onClick={() => {
              setOpen(false);
              onPick();
            }}
          >
            {t("commandCenter.stepExecutors.switch")}
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
