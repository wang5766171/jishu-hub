/**
 * 「没有拿到方案」的卡（v0.10.1 需求4 L3 / L4）：出方案超时、连续几次都没拿到、或者出方案时你点了停止，
 * 任务停在「需要你处理」、还没有方案——卡上写明原因，给三件事：重试（重新请分派者出方案）、调整方案
 * （写一句要求再重新分派）、取消任务。点一次停止就停在这里，不再自动重试（决策清单 D1 甲、E12、E13）。
 *
 * 原因那一句直接取时间线上的（后端写的：等了多久 / 是不是你点的停止），这里不另拼；和会话页签里
 * 那一行状态是同一句话。
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useActionState } from "../use-action-state";
import { useCommandCenter } from "../use-command-center";
import { InlineNotice } from "./inline-notice";
import { TwoStepButton } from "./two-step-button";

export function PlanFailedCard({ reason }: { reason: string }) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const action = useActionState();
  const [adjusting, setAdjusting] = useState(false);
  const [text, setText] = useState("");
  const busy = action.pending !== null;
  const taskId = cc.detail?.task.id ?? null;

  const retry = () =>
    void action.run("retry-plan", async () => {
      if (taskId === null) return;
      await cc.retryPlan(taskId);
    });
  const adjust = () => {
    const instruction = text.trim();
    void action.run("replan", async () => {
      if (!instruction) throw new Error(t("commandCenter.error.replanEmpty"));
      if (taskId === null) return;
      await cc.replanTask(taskId, instruction);
    });
  };

  return (
    <div
      className="rounded-lg border border-destructive/40 bg-card p-3"
      data-plan-failed=""
      data-plan-failed-reason={reason || undefined}
    >
      <h3 className="text-sm font-medium text-foreground">{t("commandCenter.stepExecutors.planFailedTitle")}</h3>
      {reason !== "" && <p className="mt-1 text-xs leading-snug text-muted-foreground">{reason}</p>}
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <Button size="sm" disabled={busy || taskId === null} data-plan-failed-retry="" onClick={retry}>
          {t("commandCenter.stepExecutors.retryPlan")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={busy || taskId === null}
          aria-expanded={adjusting}
          data-plan-failed-adjust=""
          onClick={() => setAdjusting((open) => !open)}
        >
          {t("commandCenter.plan.adjust")}
        </Button>
        {taskId !== null && (
          <TwoStepButton
            label={t("commandCenter.detail.cancelTask")}
            title={t("commandCenter.detail.cancelTaskHint")}
            onConfirm={() => void action.run("cancel", () => cc.cancelTask(taskId))}
            disabled={busy}
          />
        )}
      </div>
      {adjusting && (
        <div className="mt-2 flex items-center gap-1.5">
          <Input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={t("commandCenter.detail.replanPlaceholder")}
            aria-label={t("commandCenter.detail.replanInstruction")}
            className="h-(--control-h-md) min-w-0 flex-1 text-sm"
            disabled={busy}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                adjust();
              }
            }}
          />
          <Button size="sm" disabled={busy} onClick={adjust}>
            {t("commandCenter.detail.replanConfirm")}
          </Button>
        </div>
      )}
      {action.error !== null && <InlineNotice tone="error">{action.error}</InlineNotice>}
    </div>
  );
}
