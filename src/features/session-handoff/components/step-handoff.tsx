/**
 * 步骤卡的执行历史、「换执行者重做」、方案卡片 / 任务弹窗里的「之前：A」
 * （v0.10.1 需求6 三段 H13 / H16 / H17）。
 *
 * - 执行历史：步骤换过执行者才出现——「第 2 次 · B · 进行中」和一份只增不改的清单
 *   「第 1 次 · A · 已完成（被替换）」；清单上有「查看会话」：进去是同一个步骤会话，A 那段折叠着；
 * - 「换执行者重做」：只对已做完 / 停下的步骤；选执行者（能用的才能选、现在的执行者不可选）、
 *   可以写一句不满意的地方；确认后在步骤会话上切段，引擎接着发出重做指令；
 * - 「之前：A」：方案卡片和右上角任务弹窗里，这一步当前执行者后面写着之前是谁。
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Repeat2 } from "lucide-react";
import { AgentLogo } from "@/agents/AgentLogo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { InlineNotice } from "@/features/command-center/components/inline-notice";
import { PickerMenu, type PickerOption } from "@/features/command-center/components/picker-menu";
import { useActionState } from "@/features/command-center/use-action-state";
import { useAgentLabel } from "@/features/command-center/use-agent-label";
import { useCommandCenter } from "@/features/command-center/use-command-center";
import { STEP_STATUS_LABEL_KEY, UNUSABLE_OPTION_KEY } from "@/features/command-center/labels";
import type { CommandCenterStep, StepStatus } from "@/features/command-center/types";
import type { OpenSessionFn } from "@/features/command-center/components/step-actions";
import { describeHandoffError, redoStepWith } from "../api";
import { attemptCount, forgetStepHandoff, hasExecutionHistory, useStepHandoff } from "../use-step-handoff";
import type { HandoffSegment } from "../types";

/** 做完 / 停下的步骤才能换执行者重做（正在执行的先停，E33）。 */
export function canRedoWithAnother(step: Pick<CommandCenterStep, "status">): boolean {
  return (
    step.status === "completed" ||
    step.status === "failed" ||
    step.status === "interrupted" ||
    step.status === "blocked" ||
    step.status === "skipped"
  );
}

const KNOWN_STEP_STATUS: ReadonlySet<string> = new Set(Object.keys(STEP_STATUS_LABEL_KEY));

/** 一段怎么收场的，按步骤状态的说法；认不出的落库名原样写。 */
function segmentStatusLabel(status: string | null, t: (key: string) => string): string | null {
  if (!status) return null;
  if (KNOWN_STEP_STATUS.has(status)) return t(STEP_STATUS_LABEL_KEY[status as StepStatus]);
  return status;
}

function executorLine(
  t: (key: string, options?: Record<string, unknown>) => string,
  n: number,
  agent: string,
  status: string | null,
): string {
  const attempt = t("sessionHandoff.history.attempt", { n });
  return status ? `${attempt} · ${agent} · ${status}` : `${attempt} · ${agent}`;
}

/**
 * 步骤卡的执行历史。没换过执行者的步骤什么都不画。
 * `onOpenSession`：进去看这个步骤的会话（各家智能体的分段都在里面，别家的折叠着）。
 */
export function StepExecutionHistory({
  step,
  onOpenSession,
}: {
  step: CommandCenterStep;
  onOpenSession?: OpenSessionFn;
}) {
  const { t } = useTranslation();
  const agentLabelOf = useAgentLabel();
  const handoff = useStepHandoff(step.id, `${step.status}:${step.updated_at ?? ""}`);
  if (!hasExecutionHistory(handoff)) return null;
  const segments = handoff?.segments ?? [];
  const current = segments[segments.length - 1];
  const closed = segments.slice(0, -1);
  const nameOf = (segment: HandoffSegment) => agentLabelOf(segment.agent_id) ?? segment.agent_id;
  return (
    <div className="mt-2 text-xs text-muted-foreground" data-step-history={step.id} data-step-attempts={segments.length}>
      <p className="text-foreground">
        {executorLine(t, segments.length, nameOf(current), segmentStatusLabel(current.status, t) ?? t(STEP_STATUS_LABEL_KEY[step.status]))}
      </p>
      <details className="mt-1" data-step-history-list={step.id}>
        <summary className="cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground">
          {t("sessionHandoff.history.title")}
        </summary>
        <ul className="mt-1 flex flex-col gap-0.5 rounded-md bg-fill p-2">
          {closed.map((segment) => (
            <li key={segment.index} className="flex flex-wrap items-center gap-1.5" data-step-attempt={segment.index}>
              <span>
                {executorLine(t, segment.index + 1, nameOf(segment), segmentStatusLabel(segment.status, t))}
              </span>
              <span>（{t("sessionHandoff.history.replaced")}）</span>
              {segment.result_summary && (
                <span className="line-clamp-1 min-w-0 flex-1 text-foreground/80" title={segment.result_summary}>
                  {segment.result_summary}
                </span>
              )}
            </li>
          ))}
        </ul>
        {current && onOpenSession && (
          <Button
            variant="outline"
            size="xs"
            className="mt-1"
            onClick={() => void onOpenSession(step.project_path, current.session_key, current.agent_id)}
          >
            {t("sessionHandoff.history.viewSession")}
          </Button>
        )}
      </details>
    </div>
  );
}

/**
 * 「换执行者重做」：按钮点开是一小块——选执行者、可以写一句不满意的地方、确认。
 * 确认后步骤回到执行中，由新的执行者接着做（引擎发重做指令）。
 */
export function StepRedoWithAgent({
  step,
  executorAgentId,
  disabled = false,
}: {
  step: CommandCenterStep;
  /** 任务的默认执行智能体（步骤没单独指定时用它）。 */
  executorAgentId: string | null;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const action = useActionState();
  const agentLabelOf = useAgentLabel();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState("");
  const [reason, setReason] = useState("");
  const current = (step.agent_id ?? executorAgentId ?? "").trim();
  const busy = action.pending !== null;

  const options: PickerOption[] = cc.agents
    .filter((agent) => agent.usable)
    .map((agent) => {
      const isCurrent = agent.id === current;
      const name = agentLabelOf(agent.id) ?? agent.label;
      return {
        value: agent.id,
        label: isCurrent ? t("sessionHandoff.redo.currentOption", { name }) : name,
        disabled: isCurrent,
        title: isCurrent ? t("sessionHandoff.error.sameExecutor") : name,
        icon: <AgentLogo agentId={agent.id} size={16} />,
      };
    });
  const selectable = options.filter((option) => !option.disabled);
  const others = cc.agents
    .filter((agent) => !agent.usable)
    .map((agent) => ({
      value: agent.id,
      label: t(UNUSABLE_OPTION_KEY[agent.unusable_reason ?? "not_installed"], {
        name: agentLabelOf(agent.id) ?? agent.label,
      }),
      disabled: true,
      title: agentLabelOf(agent.id) ?? agent.label,
      icon: <AgentLogo agentId={agent.id} size={16} />,
    }));
  // 不能用的也列出来、置灰写原因（和新建任务表单同一个规矩）。
  const allOptions = [...options, ...others];

  const close = () => {
    setOpen(false);
    setPicked("");
    setReason("");
  };
  const submit = () => {
    if (!picked) return;
    void action.run("redo-with-agent", async () => {
      await redoStepWith(step.id, picked, reason);
      forgetStepHandoff(step.id);
      close();
      await cc.refresh(step.task_id);
    });
  };

  return (
    <div className="flex flex-col gap-2" data-step-redo={step.id}>
      <Button
        variant="outline"
        size="sm"
        disabled={disabled || busy}
        aria-expanded={open}
        data-step-redo-toggle={step.id}
        onClick={() => setOpen((value) => !value)}
      >
        <Repeat2 className="h-3.5 w-3.5" aria-hidden="true" />
        {t("sessionHandoff.redo.button")}
      </Button>
      {open && (
        <div className="flex flex-col gap-1.5 rounded-md border border-l2 bg-fill/40 p-2" data-step-redo-panel={step.id}>
          {selectable.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("sessionHandoff.redo.noCandidates")}</p>
          ) : (
            <PickerMenu
              picker="redo-agent"
              caption={t("sessionHandoff.redo.executor")}
              value={picked}
              options={allOptions}
              disabled={busy}
              emptyText={t("sessionHandoff.redo.noCandidates")}
              onChange={setPicked}
              className="h-8 text-xs"
            />
          )}
          <Input
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder={t("sessionHandoff.redo.reasonPlaceholder")}
            aria-label={t("sessionHandoff.redo.reason")}
            className="h-8 text-sm"
            disabled={busy}
          />
          <div className="flex items-center gap-1.5">
            <Button size="sm" disabled={busy || !picked} onClick={submit}>
              {t("sessionHandoff.redo.confirm")}
            </Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={close}>
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      )}
      {action.error !== null && (
        <InlineNotice tone="error">{describeHandoffError(action.rawError ?? action.error, t)}</InlineNotice>
      )}
    </div>
  );
}

/**
 * 「执行：B · 之前：A」——这一步换过执行者时才画（方案卡片、右上角任务弹窗共用）。
 * 没换过人的步骤什么都不画，和以前完全一样。
 */
export function StepPreviousExecutor({
  stepId,
  version,
  className,
}: {
  stepId: string;
  version?: string | number | null;
  className?: string;
}) {
  const { t } = useTranslation();
  const agentLabelOf = useAgentLabel();
  const handoff = useStepHandoff(stepId, version);
  if (!hasExecutionHistory(handoff)) return null;
  const segments = handoff?.segments ?? [];
  const current = segments[segments.length - 1];
  const previous = segments[segments.length - 2];
  if (!current || !previous) return null;
  return (
    <span className={cn("truncate text-2xs text-muted-foreground", className)} data-step-previous-executor={stepId}>
      {t("sessionHandoff.previousExecutor.previous", {
        previous: agentLabelOf(previous.agent_id) ?? previous.agent_id,
      })}
    </span>
  );
}

export { attemptCount };
