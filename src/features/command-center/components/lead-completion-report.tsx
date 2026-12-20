/**
 * 「主会话的汇报」卡片（v0.10.2 需求15 批次08，02 的 25 节；用户 2026-12-20 夜：
 * 「目前任务步骤都完成后，主会话没有任何反馈，应该对任务完成情况进行总结与反馈，汇报任务情况」）。
 *
 * 任务完成时引擎请主会话汇报一回合，结果（它的话或失败说明 + 保底摘要）写进时间线事件
 * `task_completion_reported`（`../completion.ts`）；这张卡固定在主会话消息列尾部
 * （`listTrailing` 挂点——当初为主会话末尾的方案卡建的，`chat-page.tsx`），锚点独立
 * （`data-lead-completion-report`）。卡片只读：不自动开批次、不改方案；人在主会话说的
 * 话照旧排队（E48 的机制不动）。
 *
 * 主会话没回成（超时 / 失败）时给保底摘要加一句说明；卡片里的事实（每步一行）是引擎
 * 数出来的，不是模型说的。样式照「主智能体的决定」小条那一类灰底小字（lead-action-note.tsx）。
 */
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { completionReportOf, type CompletionStepSummary } from "../completion";
import { STEP_STATUS_LABEL_KEY } from "../labels";
import type { StepStatus } from "../types";
import { CommandCenterContext } from "../use-command-center";
import { useContext } from "react";

/** 一行事实要显示什么：步骤号与标题、状态（产品的词）、执行者与模型、耗时、跳过 / 失败说明。 */
export function completionStepLineOf(
  t: (key: string, options?: Record<string, unknown>) => string,
  step: CompletionStepSummary,
): string {
  const statusKey = STEP_STATUS_LABEL_KEY[step.status as StepStatus];
  const parts = [
    `${t("commandCenter.lead.completion.stepNo", { position: String(step.position) })}「${step.title}」`,
    statusKey ? t(statusKey) : step.status,
  ];
  const agent = step.agent_id ?? t("commandCenter.lead.completion.defaultAgent");
  const model = step.agent_model ? ` · ${step.agent_model}` : "";
  parts.push(`${agent}${model}`);
  if (step.duration_secs !== null) {
    parts.push(t("commandCenter.lead.completion.duration", { secs: String(step.duration_secs) }));
  }
  return parts.join(" · ");
}

export function LeadCompletionReport({ taskId }: { taskId: string }) {
  const { t } = useTranslation();
  const cc = useContext(CommandCenterContext);
  const report = completionReportOf(cc?.detail, taskId);
  if (!report) return null;
  const { summary } = report;
  return (
    <div
      className="my-1 rounded-md bg-fill px-2 py-1 text-xs text-muted-foreground"
      data-lead-completion-report=""
      data-completion-ok={report.ok ? "true" : "false"}
    >
      <p className="mb-0.5 font-medium text-foreground">{t("commandCenter.lead.completion.title")}</p>
      {!report.ok || report.report === null ? (
        <p className="mb-0.5" data-completion-fallback="">
          {t("commandCenter.lead.completion.fallback")}
        </p>
      ) : (
        <p className={cn("mb-0.5 whitespace-pre-wrap")} data-completion-report-text="">
          {report.report}
        </p>
      )}
      <p className="mb-0.5" data-completion-facts="">
        {t("commandCenter.lead.completion.batches", { count: String(summary.batch_count) })}
        {summary.steps.map((step) => (
          <span key={`${step.position}-${step.title}`} className="mt-0.5 block">
            {completionStepLineOf(t, step)}
            {step.note !== null && (
              <span className="block pl-2">{step.note}</span>
            )}
          </span>
        ))}
      </p>
    </div>
  );
}
