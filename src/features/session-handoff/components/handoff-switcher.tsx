/**
 * 会话头的切换入口（v0.10.1 需求6 H5）：点开直接选目标智能体，没有要填的东西（决策清单 D5、E35）。
 *
 * - 当前正在用的那家标着「当前」，不可选；不能用的置灰并写原因（没安装；任务里不能用：事件不经过指挥台）；
 * - 这段对话里做过一段的智能体标着「之前用过」——选它就是切回去；
 * - 这一段还在回复时整颗钮置灰，提示先等这一轮结束或先停止（E33）。
 * 自绘的浮层：点外面、按 Esc 都收（`useDismiss`）。
 */
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react";
import { AgentLogo } from "@/agents/AgentLogo";
import { useDismiss } from "@/hooks/use-dismiss";
import { cn } from "@/lib/utils";

/** 能不能选、为什么不能。 */
export interface HandoffCandidate {
  id: string;
  label: string;
  /** 现在正在用的那家：不可选。 */
  current: boolean;
  usable: boolean;
  /** 不能用的原因；能用 → null。 */
  unusableReason: "notInstalled" | "notForTasks" | null;
  /** 这家智能体在这段对话里做过一段（选它就是切回去）。 */
  usedBefore: boolean;
}

export function handoffCandidateReason(
  reason: HandoffCandidate["unusableReason"],
  t: (key: string) => string,
): string | null {
  if (reason === "notInstalled") return t("sessionHandoff.reason.notInstalled");
  if (reason === "notForTasks") return t("sessionHandoff.reason.notForTasks");
  return null;
}

export function HandoffSwitcher({
  currentId,
  currentLabel,
  candidates,
  disabled,
  disabledHint,
  onSelect,
}: {
  currentId: string;
  currentLabel: string;
  candidates: ReadonlyArray<HandoffCandidate>;
  /** 这一段还在回复（或正在切换）：置灰。 */
  disabled: boolean;
  disabledHint: string;
  /** 人选了一家能用的、不是当前那家。 */
  onSelect: (agentId: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(ref, open, () => setOpen(false));

  return (
    <div ref={ref} className="relative min-w-0" data-handoff-switcher-wrap="">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("sessionHandoff.switchAgent")}
        title={disabled ? disabledHint : t("sessionHandoff.switchAgent")}
        data-handoff-switcher={currentId}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "inline-flex h-7 min-w-0 max-w-[11rem] items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground",
          open && "bg-active text-foreground",
          "disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent disabled:hover:text-muted-foreground",
        )}
      >
        <AgentLogo agentId={currentId} size={16} />
        <span className="min-w-0 truncate">{currentLabel}</span>
        <ChevronDown
          className={cn(
            "h-3 w-3 shrink-0 transition-transform",
            open && "rotate-180",
          )}
          aria-hidden="true"
        />
      </button>
      {open && (
        <div
          role="menu"
          aria-label={t("sessionHandoff.switchAgent")}
          data-handoff-menu=""
          className="absolute left-0 top-full z-50 mt-1 w-64 rounded-lg border border-border bg-popover p-2 shadow-lg"
        >
          {candidates.map((candidate) => {
            const reason = handoffCandidateReason(candidate.unusableReason, t);
            const selectable = candidate.usable && !candidate.current;
            return (
              <button
                key={candidate.id}
                type="button"
                role="menuitem"
                aria-disabled={!selectable}
                data-handoff-option={candidate.id}
                data-handoff-option-usable={selectable ? "true" : "false"}
                title={reason ?? undefined}
                onClick={() => {
                  setOpen(false);
                  if (selectable) onSelect(candidate.id);
                }}
                className={cn(
                  "flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-xs transition-fast",
                  selectable
                    ? "text-foreground hover:bg-hover"
                    : "cursor-default text-muted-foreground/60",
                )}
              >
                <AgentLogo agentId={candidate.id} size={16} />
                <span className="min-w-0 flex-1 truncate">{candidate.label}</span>
                {candidate.current && (
                  <span className="shrink-0 text-2xs text-muted-foreground">{t("sessionHandoff.current")}</span>
                )}
                {candidate.usedBefore && !candidate.current && (
                  <span className="shrink-0 text-2xs text-muted-foreground">{t("sessionHandoff.usedBefore")}</span>
                )}
                {reason && <span className="shrink-0 text-2xs">{reason}</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
