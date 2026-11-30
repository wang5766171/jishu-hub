/**
 * 步骤卡片（v0.10.0 需求2）：一步在哪个项目做、进展如何、能对它做什么。
 * 完整指令可展开看（评审 S2）；方案待确认时卡片只读（评审 R1）。
 */
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { lastProgressOf, minutesSince } from "../labels";
import { useCommandCenter } from "../use-command-center";
import { useNow } from "../use-now";
import type { CommandCenterStep } from "../types";
import { RecentProgress } from "./recent-progress";
import { AttentionBadge, StepStatusBadge } from "./status-badge";
import { StepActions, type OpenSessionFn } from "./step-actions";

export interface StepCardProps {
  step: CommandCenterStep;
  executorAgentId: string | null;
  onOpenSession?: OpenSessionFn;
  /** 方案待确认：步骤还没开始跑，卡片上不给任何动作。 */
  locked?: boolean;
}

export function StepCard({ step, executorAgentId, onOpenSession, locked = false }: StepCardProps) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const now = useNow(60_000);
  const projectLabel = cc.projectLabel(step.project_path);
  const note = step.error ?? step.result_summary;
  const stuck = step.attention === "stuck";
  const stuckMinutes = stuck ? minutesSince(lastProgressOf(step), now) : null;

  return (
    <li
      className="rounded-xl border border-border bg-card p-3"
      data-step-id={step.id}
      data-step-status={step.status}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h4 className="text-sm font-medium text-foreground" title={step.instruction}>
            {t("commandCenter.step.position", { n: step.position })} · {step.title}
          </h4>
          <p className="mt-0.5 text-xs text-muted-foreground" title={step.project_path}>
            {t("commandCenter.step.project")}：{projectLabel ?? t("commandCenter.step.noProject")}
          </p>
        </div>
        <StepStatusBadge status={step.status} />
      </div>
      {step.attention !== "none" && (
        <p className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-destructive">
          <AttentionBadge attention={step.attention} />
          {stuckMinutes !== null && t("commandCenter.step.stuckMinutes", { minutes: stuckMinutes })}
        </p>
      )}
      {note !== null && (
        <p
          className={cn("mt-2 line-clamp-3 text-xs leading-snug", step.error ? "text-destructive" : "text-muted-foreground")}
          title={note}
        >
          {note}
        </p>
      )}
      <details className="mt-2" data-step-instruction={step.id}>
        <summary className="cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground">
          {t("commandCenter.step.viewInstruction")}
        </summary>
        <p className="mt-1 whitespace-pre-wrap break-words rounded-md bg-muted/50 p-2 text-xs leading-relaxed text-foreground/90">
          {step.instruction}
        </p>
      </details>
      {stuck && (
        <RecentProgress
          className="mt-2"
          items={step.recent_progress}
          emptyText={t("commandCenter.step.noRecentProgress")}
        />
      )}
      <div className="mt-3">
        <StepActions
          step={step}
          executorAgentId={executorAgentId}
          onOpenSession={onOpenSession}
          locked={locked}
        />
      </div>
    </li>
  );
}
