/**
 * 折叠组头 + 智能体切换说明卡（v0.10.1 需求6 H8、H11）——画在消息流里的两样东西。
 *
 * 组头：一家智能体那一段的标题行（智能体、几轮、起止时间），点它展开 / 收起这一段；右边的入口
 * 「在它里面查看原始会话」切到那家智能体、打开它这一段的原生会话（E40：收进聚合会话的原生会话
 * 不再在原来那家名下单列，从这里进）。
 *
 * 说明卡：收起时一行「已从谁 切到谁 · 时间」，点开是那一次切换发给新智能体的接力内容原文
 * （内部提示词，E39）；它在会话内容里、跟着那一条消息走，不固定在整个会话最上面。
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, ExternalLink, FolderOpen, ArrowLeftRight } from "lucide-react";
import { AgentLogo } from "@/agents/AgentLogo";
import { Button } from "@/components/ui/button";
import { invokeCommand } from "@/hooks/use-invoke";
import { cn } from "@/lib/utils";
import { isReturning } from "../handoff-view";
import type { HandoffSegment, HandoffSession } from "../types";

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** 时刻写成 `时:分`（本机时区）；不合理的时刻留空。 */
export function formatClock(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 组头上的时间：有头有尾写「20:10 – 20:40」。 */
export function formatSegmentTime(startAt: number, endAt: number | null): string {
  const start = formatClock(startAt);
  const end = formatClock(endAt);
  if (!start) return end;
  return end ? `${start} – ${end}` : start;
}

export function HandoffGroupHeader({
  segment,
  agentLabel,
  collapsed,
  error,
  onToggle,
  onOpenOriginal,
}: {
  segment: HandoffSegment;
  agentLabel: string;
  collapsed: boolean;
  /** 这一段读不出来时的原因（D3）：组头上要有一句提示，不让那一组凭空消失；读得出来不传。 */
  error?: string;
  onToggle: () => void;
  onOpenOriginal: () => void;
}) {
  const { t } = useTranslation();
  const turns = segment.turns ?? 0;
  const time = formatSegmentTime(segment.start_at, segment.end_at);
  return (
    <div
      data-handoff-group={segment.index}
      data-handoff-collapsed={collapsed ? "true" : "false"}
      className="flex items-center gap-2 rounded-lg border border-l1 bg-fill/60 px-2 py-1 text-xs text-muted-foreground"
    >
      <button
        type="button"
        aria-expanded={!collapsed}
        title={collapsed ? t("sessionHandoff.group.expand") : t("sessionHandoff.group.collapse")}
        data-handoff-toggle={segment.index}
        onClick={onToggle}
        className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-0.5 text-left transition-fast hover:text-foreground"
      >
        {collapsed ? (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        )}
        <AgentLogo agentId={segment.agent_id} size={16} />
        <span className="min-w-0 truncate font-medium text-foreground">{agentLabel}</span>
        <span className="shrink-0" data-handoff-group-meta="">
          {time ? `· ${t("sessionHandoff.group.turns", { count: turns })} · ${time}` : `· ${t("sessionHandoff.group.turns", { count: turns })}`}
        </span>
        {error && (
          <span
            className="shrink-0 text-amber-600 dark:text-amber-400"
            data-handoff-group-error=""
            title={t("sessionHandoff.group.unreadableTitle")}
          >
            · {t("sessionHandoff.group.unreadable")}
          </span>
        )}
      </button>
      <Button
        variant="ghost"
        size="icon-xs"
        className="shrink-0 text-muted-foreground hover:text-foreground"
        title={t("sessionHandoff.group.openOriginal")}
        aria-label={t("sessionHandoff.group.openOriginal")}
        data-handoff-open-original={segment.index}
        onClick={onOpenOriginal}
      >
        <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
      </Button>
    </div>
  );
}

export function HandoffSwitchCard({
  segment,
  handoff,
  fromLabel,
  toLabel,
}: {
  segment: HandoffSegment;
  handoff: HandoffSession;
  fromLabel: string;
  toLabel: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const time = formatClock(segment.switch_at);
  const back = isReturning(segment, handoff);
  const line = back
    ? t("sessionHandoff.card.switchedBack", { from: fromLabel, to: toLabel, time })
    : t("sessionHandoff.card.switched", { from: fromLabel, to: toLabel, time });
  return (
    <div data-handoff-card={segment.index} data-handoff-card-open={open ? "true" : "false"} className="my-1">
      <button
        type="button"
        aria-expanded={open}
        title={t("sessionHandoff.card.show")}
        data-handoff-card-toggle={segment.index}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-l2 bg-fill/60 px-2.5 py-1 text-2xs text-muted-foreground transition-fast hover:text-foreground"
      >
        <ArrowLeftRight className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span className="truncate" data-handoff-card-line="">
          {line}
        </span>
        <ChevronDown
          className={cn("h-3 w-3 shrink-0 transition-transform", open && "rotate-180")}
          aria-hidden="true"
        />
      </button>
      {open && (
        <div className={cn("mt-1 rounded-lg border border-l1 bg-fill/40 p-3 text-xs")}>
          <p className="mb-1 font-medium text-foreground">{t("sessionHandoff.card.contentTitle")}</p>
          <pre
            data-handoff-card-content=""
            className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md bg-background/60 p-2 font-mono text-2xs leading-relaxed text-foreground/90"
          >
            {segment.handoff_text}
          </pre>
          {segment.record_path && (
            <p className="mt-2 flex min-w-0 items-center gap-1.5 text-muted-foreground">
              <span className="min-w-0 truncate" title={segment.record_path}>
                {t("sessionHandoff.card.recordFile")}: {segment.record_path}
              </span>
              <Button
                variant="ghost"
                size="icon-xs"
                className="shrink-0 text-muted-foreground hover:text-foreground"
                title={t("sessionHandoff.card.revealRecord")}
                aria-label={t("sessionHandoff.card.revealRecord")}
                data-handoff-reveal-record=""
                onClick={() => {
                  void invokeCommand("reveal_in_file_manager", { path: segment.record_path }).catch(() => undefined);
                }}
              >
                <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </p>
          )}
        </div>
      )}
    </div>
  );
}
