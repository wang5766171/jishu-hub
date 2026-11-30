/**
 * 分派方案确认（v0.10.0 评审 R1）：方案出来后先给人看，点「开始执行」才开始跑。
 *
 * 任务处在「待确认方案」时，中栏用这一块代替平时表头上的操作：
 * 标题、共几步、步骤卡片（都还没开始，只读）、「开始执行」、「取消任务」，
 * 以及一个「以后建任务不再确认」的勾选框——勾上只改设置，对下一个任务起作用。
 *
 * 批次（v0.10.0 需求3）：新批次同样过这道门。`steps` 只传这一批（最新批次）的新步骤；
 * 第 2 批起标题写「第 N 批方案」，前面批次的步骤不在这里（详情的步骤区照旧列着）。
 */
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useActionState } from "../use-action-state";
import { useCommandCenter } from "../use-command-center";
import type { CommandCenterStep, CommandCenterTask } from "../types";
import { InlineNotice } from "./inline-notice";
import { StepCard } from "./step-card";
import { TwoStepButton } from "./two-step-button";

export function PlanConfirmPanel({
  task,
  steps,
  batchNo = 1,
  executorAgentId,
  className,
}: {
  task: CommandCenterTask;
  steps: CommandCenterStep[];
  /** 这一方案是第几批的；第 1 批标题是「分派方案」（不变）。 */
  batchNo?: number;
  executorAgentId: string | null;
  /** 外层给的定位（详情页两栏排布里它在左栏最前；窄容器下靠 order 排到最前）。 */
  className?: string;
}) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const action = useActionState();
  const settings = cc.settings;
  const busy = action.pending !== null;
  // 勾选框反映的是已保存的设置：设置里已经不再确认时它才是勾上的（缺省不勾）。
  const skipSaved = settings ? settings.confirm_plan === false : false;
  const title = batchNo > 1 ? t("commandCenter.batch.planTitle", { no: batchNo }) : t("commandCenter.plan.title");

  /** 勾上 = 以后建任务不再确认（设置 confirm_plan 写成 false）；取消勾选写回 true。只对之后的任务起作用。 */
  const saveSkipConfirm = (skip: boolean) => {
    if (!settings) return;
    void action.run("skip-confirm", async () => {
      await cc.saveSettings({ ...settings, confirm_plan: !skip });
    });
  };

  return (
    <section
      aria-label={title}
      data-plan-confirm={task.id}
      data-plan-batch={batchNo}
      className={cn("flex flex-col gap-3 rounded-xl border border-primary/40 bg-card p-4", className)}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        <span className="text-xs text-muted-foreground">
          {steps.length > 0
            ? t("commandCenter.plan.summary", { n: steps.length })
            : t("commandCenter.detail.noSteps")}
        </span>
      </div>

      {steps.length > 0 && (
        <ol className="flex flex-col gap-2.5">
          {steps.map((step) => (
            <StepCard key={step.id} step={step} executorAgentId={executorAgentId} locked />
          ))}
        </ol>
      )}

      {action.error !== null && <InlineNotice tone="error">{action.error}</InlineNotice>}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={busy || steps.length === 0}
          onClick={() => void action.run("start", () => cc.startTask(task.id))}
        >
          {t("commandCenter.plan.start")}
        </Button>
        <TwoStepButton
          label={t("commandCenter.detail.cancelTask")}
          title={t("commandCenter.detail.cancelTaskHint")}
          onConfirm={() => void action.run("cancel", () => cc.cancelTask(task.id))}
          disabled={busy}
        />
      </div>

      <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <input
          type="checkbox"
          data-plan-skip-confirm={skipSaved ? "true" : "false"}
          checked={skipSaved}
          disabled={busy || settings === null}
          onChange={(e) => saveSkipConfirm(e.target.checked)}
        />
        {t("commandCenter.plan.skipNextTime")}
      </label>
    </section>
  );
}
