/**
 * 主会话里和任务有关的两条小条（v0.10.2 需求15 批次02 17.2 / 17.3），浮在输入框上方方案胶囊的上面
 * （`LeadConversation` 把它们和胶囊一起挂进会话页的「输入框上方」悬浮位；批次03 起方案卡收进了胶囊）：
 * - 任务停下来等你时：「任务停下来了：……。我的建议：……」——第一个没解决的停下的说明；
 *   没有需要处理的步骤就不画（说明清掉了这条就跟着消失）。
 * - 上次的调整方案没成功（`last_plan_issue`）：「上次的调整没有成功：……」+「重试」；之后有方案成功
 *   落地时后端清空，这条跟着消失。方案卡上也显示同一句（plan-card.tsx）。
 *
 * 样式照「主智能体的决定」小条（lead-action-note.tsx）那一类灰底小字。
 */
import { useContext } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useActionState } from "../use-action-state";
import { CommandCenterContext } from "../use-command-center";
import type { CommandCenterStep, TaskDetail } from "../types";

/** 第一个还带着「停下的说明」的步骤（按序号）；没有 → null。 */
export function firstStoppedStepOf(detail: TaskDetail): CommandCenterStep | null {
  const stopped = detail.steps
    .filter((step) => step.stop_note !== null)
    .sort((a, b) => a.position - b.position);
  return stopped[0] ?? null;
}

/** 上次「调整方案没成功」的那一句；没有 → null。 */
export function planIssueTextOf(detail: TaskDetail): string | null {
  return detail.task.last_plan_issue?.text ?? null;
}

export function LeadTaskNotices({ taskId }: { taskId: string }) {
  const { t } = useTranslation();
  const cc = useContext(CommandCenterContext);
  const action = useActionState();
  const detail = cc !== null && cc.detail !== null && cc.detail.task.id === taskId ? cc.detail : null;
  if (detail === null || cc === null) return null;
  const stopNote = firstStoppedStepOf(detail)?.stop_note ?? null;
  const planIssue = planIssueTextOf(detail);
  if (stopNote === null && planIssue === null) return null;
  return (
    <div className="flex w-full flex-col gap-1">
      {stopNote !== null && (
        <p className="my-1 rounded-md bg-fill px-2 py-1 text-xs text-muted-foreground" data-lead-stop-note={stopNote.kind}>
          {t("commandCenter.lead.taskStopped", { text: stopNote.text })}
          {stopNote.suggestion !== null && t("commandCenter.lead.taskStoppedSuggestion", { suggestion: stopNote.suggestion })}
        </p>
      )}
      {planIssue !== null && (
        <p className="my-1 flex flex-wrap items-center gap-1.5 rounded-md bg-fill px-2 py-1 text-xs text-muted-foreground" data-lead-plan-issue="">
          <span className="min-w-0 break-words">{t("commandCenter.lead.planIssueLine", { text: planIssue })}</span>
          <Button
            variant="outline"
            size="xs"
            className="h-auto py-0.5"
            disabled={action.pending !== null}
            onClick={() => void action.run("retry-plan", () => cc.retryPlan(taskId))}
          >
            {t("commandCenter.lead.planIssueRetry")}
          </Button>
        </p>
      )}
    </div>
  );
}
