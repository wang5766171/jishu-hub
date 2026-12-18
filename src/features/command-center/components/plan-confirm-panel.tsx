/**
 * 分派方案确认（v0.10.0 评审 R1）：方案出来后先给人看，点「开始执行」才开始跑。
 *
 * 任务处在「待确认方案」时，中栏用这一块代替平时表头上的操作：
 * 标题、共几步、步骤卡片（都还没开始，只读）、「开始执行」、「取消任务」。
 * 要不要过这道门按任务记（v0.10.0 公司实测反馈轮第 1 条）：新建任务时勾了
 * 「方案出来后直接开始执行」的任务不会停在这里，这一块也就不出现。
 *
 * 批次（v0.10.0 任务批次（原「需求3」））：新批次同样过这道门。`steps` 只传这一批（最新批次）的新步骤；
 * 第 2 批起标题写「第 N 批方案」，前面批次的步骤不在这里（详情的步骤区照旧列着）。
 *
 * 调整方案（v0.10.0 装包后第四轮反馈，用户：「我只能点击开始执行或取消任务，没法调整，应该在这个
 * 界面上可以通过会话调整方案」→ 裁决「面板加入口，切到会话页签」）：面板上的「调整方案」切到会话页签，
 * 在那里跟主智能体说怎么改；改完的新方案在会话里也是一张卡片，回到这里也会更新。
 */
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { isPerStep } from "../executor-mode";
import { useActionState } from "../use-action-state";
import { useCommandCenter } from "../use-command-center";
import type { CommandCenterStep, CommandCenterTask } from "../types";
import { InlineNotice } from "./inline-notice";
import { PlanRevisionsArea } from "./plan-revisions";
import { StepCard } from "./step-card";
import { StepExecutorPicker } from "./step-executor";
import { TwoStepButton } from "./two-step-button";

export function PlanConfirmPanel({
  task,
  steps,
  batchNo = 1,
  executorAgentId,
  className,
  onAdjust,
}: {
  task: CommandCenterTask;
  steps: CommandCenterStep[];
  /** 这一方案是第几批的；第 1 批标题是「分派方案」（不变）。 */
  batchNo?: number;
  executorAgentId: string | null;
  /** 外层给的定位（详情页两栏排布里它在左栏最前；窄容器下靠 order 排到最前）。 */
  className?: string;
  /** 点「调整方案」：切到会话页签、光标落到输入框（看板给；不给就没有这个按钮）。 */
  onAdjust?: () => void;
}) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const action = useActionState();
  const busy = action.pending !== null;
  const title = batchNo > 1 ? t("commandCenter.batch.planTitle", { no: batchNo }) : t("commandCenter.plan.title");
  // 分步指定的任务（v0.10.1 需求4）：每张步骤卡带执行者选择，每一步都默认选着默认执行者（决策清单 D2 / E30）。
  // 统一执行者的任务和以前完全一样，不显示执行者（E27）。
  const perStep = isPerStep(task);
  // 「全部恢复默认」只对改过的步骤发请求（方案待确认时步骤都还没开始，都换得了）。
  const changedSteps = perStep ? steps.filter((step) => Boolean(step.agent_id?.trim())) : [];

  return (
    <section
      aria-label={title}
      data-plan-confirm={task.id}
      data-plan-batch={batchNo}
      className={cn("flex flex-col gap-3 rounded-lg border border-primary/40 bg-card p-4", className)}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        <span className="text-xs text-muted-foreground">
          {steps.length > 0
            ? t("commandCenter.plan.summary", { n: steps.length })
            : t("commandCenter.detail.noSteps")}
        </span>
      </div>
      {/* 版本行 + 折叠的「调整记录」（v0.10.2 需求15 第 7 条第 3 点，E5）：和会话里那张方案卡同一个件。 */}
      <PlanRevisionsArea taskId={task.id} revision={task.plan_revision} />

      {perStep && steps.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 text-xs text-muted-foreground">{t("commandCenter.stepExecutors.planHint")}</p>
          {changedSteps.length > 0 && (
            <Button
              variant="outline"
              size="xs"
              disabled={busy}
              data-plan-reset-executors=""
              onClick={() =>
                void action.run("reset-executors", async () => {
                  for (const step of changedSteps) {
                    await cc.setStepAgent(step.id, null);
                  }
                })
              }
            >
              {t("commandCenter.stepExecutors.resetAll")}
            </Button>
          )}
        </div>
      )}

      {steps.length > 0 && (
        <ol className="flex flex-col gap-2.5">
          {steps.map((step) => (
            <StepCard
              key={step.id}
              step={step}
              executorAgentId={executorAgentId}
              task={task}
              locked
              executorPicker={
                perStep ? (
                  <StepExecutorPicker
                    step={step}
                    defaultExecutorId={task.executor_agent_id}
                    picker="plan-agent"
                    className="w-44"
                  />
                ) : undefined
              }
            />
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
        {onAdjust && (
          <Button variant="outline" size="sm" disabled={busy} onClick={onAdjust} data-plan-adjust="">
            {t("commandCenter.plan.adjust")}
          </Button>
        )}
      </div>
      {onAdjust && <p className="text-xs text-muted-foreground">{t("commandCenter.plan.adjustHint")}</p>}
    </section>
  );
}
