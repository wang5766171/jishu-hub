/**
 * 步骤上的动作（v0.10.0 需求2）：步骤卡片与处理面板共用同一组按钮，
 * 按步骤状态决定哪些出现。
 *
 * - 进入会话：步骤已有会话时出现；
 * - 执行中：打断（两段式）+ 推进（补一句话）；
 * - 已打断 / 受阻 / 失败：推进 + 重试 + 跳过（两段式）；
 * - 已暂缓：跳过（两段式，v0.10.2 需求15 批次02——先放一放的步骤后来决定不做，不用先取消暂缓）。
 *
 * 打断与推进由人决定：这里只把人的决定送出去。
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { MessageSquare, SkipForward } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useActionState } from "../use-action-state";
import { useCommandCenter } from "../use-command-center";
import type { CommandCenterStep } from "../types";
import { InlineNotice } from "./inline-notice";
import { TwoStepButton } from "./two-step-button";
// v0.10.1 需求6：做完 / 停下的步骤可以换执行者重做（在步骤会话上切段）。
import { StepRedoWithAgent, canRedoWithAnother } from "@/features/session-handoff/components/step-handoff";

/** 进入某个步骤的会话：App 负责切项目、换页、打开会话（必要时切到该步骤的智能体）。
 *  失败时拒绝（或抛出），由这里在步骤卡片里页面内提示。 */
export type OpenSessionFn = (
  projectPath: string,
  sessionId: string,
  agentId?: string | null,
) => void | Promise<void>;

export interface StepActionsProps {
  step: CommandCenterStep;
  /** 任务的默认执行智能体（步骤没单独指定时用它）。 */
  executorAgentId: string | null;
  onOpenSession?: OpenSessionFn;
  /** 是否显示「进入会话」（处理面板里默认不显示）。 */
  showEnterSession?: boolean;
  /** 「进入会话」按钮的文字（缺省「进入会话」；疑似卡住的卡上叫「查看会话」）。 */
  enterSessionLabel?: string;
  /** 什么都不给点：方案待确认时步骤还没开始跑，没有可打断 / 推进 / 进入的会话。 */
  locked?: boolean;
}

export function StepActions({
  step,
  executorAgentId,
  onOpenSession,
  showEnterSession = true,
  enterSessionLabel,
  locked = false,
}: StepActionsProps) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const action = useActionState();
  const [advanceOpen, setAdvanceOpen] = useState(false);
  const [advanceText, setAdvanceText] = useState("");

  const running = step.status === "running";
  // 需要人接手的步骤：已打断 / 受阻 / 失败，或带着注意标记却不在运行。
  const needsHand =
    step.status === "interrupted" ||
    step.status === "blocked" ||
    step.status === "failed" ||
    (step.attention !== "none" && !running);
  // 后端只允许对这三种状态的步骤重试。
  const canRetry = step.status === "failed" || step.status === "interrupted" || step.status === "blocked";
  const canAdvance = running || needsHand;
  // 已暂缓的也能跳过（v0.10.2 需求15 批次02：先放一放的步骤后来决定不做，不用先取消暂缓）。
  const canSkip = needsHand || step.status === "paused";
  const busy = action.pending !== null;
  const sessionId = step.session_id;

  const submitAdvance = () => {
    const message = advanceText.trim();
    void action.run("advance", async () => {
      // 空话不送出去：在按钮下方提示，不打扰执行者。
      if (!message) throw new Error(t("commandCenter.error.advanceEmpty"));
      await cc.advanceStep(step.id, message);
      setAdvanceOpen(false);
      setAdvanceText("");
    });
  };

  if (locked) return null;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {showEnterSession && sessionId && onOpenSession && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() =>
              void action.run("open-session", async () => {
                await onOpenSession(step.project_path, sessionId, step.agent_id ?? executorAgentId);
              })
            }
          >
            <MessageSquare className="h-3.5 w-3.5" />
            {enterSessionLabel ?? t("commandCenter.step.enterSession")}
          </Button>
        )}
        {running && (
          <TwoStepButton
            label={t("commandCenter.step.interrupt")}
            onConfirm={() => void action.run("interrupt", () => cc.interruptStep(step.id))}
            disabled={busy}
          />
        )}
        {canAdvance && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            aria-expanded={advanceOpen}
            onClick={() => setAdvanceOpen((open) => !open)}
          >
            {t("commandCenter.step.advance")}
          </Button>
        )}
        {canRetry && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void action.run("retry", () => cc.retryStep(step.id))}
          >
            {t("commandCenter.step.retry")}
          </Button>
        )}
        {canRedoWithAnother(step) && (
          <StepRedoWithAgent step={step} executorAgentId={executorAgentId} disabled={busy} />
        )}
        {canSkip && (
          <TwoStepButton
            label={t("commandCenter.step.skip")}
            icon={<SkipForward className="h-3.5 w-3.5" />}
            onConfirm={() => void action.run("skip", () => cc.skipStep(step.id))}
            disabled={busy}
          />
        )}
      </div>
      {advanceOpen && canAdvance && (
        <div className="flex items-center gap-1.5">
          <Input
            value={advanceText}
            onChange={(e) => setAdvanceText(e.target.value)}
            placeholder={t("commandCenter.step.advancePlaceholder")}
            aria-label={t("commandCenter.step.advance")}
            className="h-(--control-h-md) flex-1 text-sm"
            disabled={busy}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                submitAdvance();
              }
            }}
          />
          <Button size="sm" disabled={busy} onClick={submitAdvance}>
            {t("commandCenter.step.send")}
          </Button>
        </div>
      )}
      {action.error !== null && <InlineNotice tone="error">{action.error}</InlineNotice>}
    </div>
  );
}
