/**
 * 主会话里和任务有关的小条（v0.10.2 需求15 批次02 17.3，批次08 第 4 件起只剩这一条），浮在输入框上方
 * 方案胶囊的上面（`LeadConversation` 把它和胶囊一起挂进会话页的「输入框上方」悬浮位）：
 * - 上次的调整方案没成功（`last_plan_issue`）：「上次的调整没有成功：……」+「重试」；之后有方案成功
 *   落地时后端清空，这条跟着消失。方案卡上也显示同一句（plan-card.tsx）。
 *
 * 「任务停下来了：……。我的建议：……」那条浮动小条已去掉（批次08 第 4 件，用户 2026-12-20 夜看截图后
 * 的原话见批次08 的 01：说明信息这种应该去掉，应该放到主会话 agent 去反馈情况，而不是飘在这）——
 * 停下等人的情况改由主会话在对话里反馈（`rust:command_center/completion.rs` 的停住说明链）；
 * 步骤卡与「需要你处理」面板里的结构化「停下的说明」不变。
 *
 * 样式照「主智能体的决定」小条（lead-action-note.tsx）那一类灰底小字。
 */
import { useContext } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useActionState } from "../use-action-state";
import { CommandCenterContext } from "../use-command-center";
import type { TaskDetail } from "../types";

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
  const planIssue = planIssueTextOf(detail);
  if (planIssue === null) return null;
  return (
    <div className="flex w-full flex-col gap-1">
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
    </div>
  );
}
