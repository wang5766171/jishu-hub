/**
 * 动态（v0.10.0 需求2）：任务时间线，旧的在前、新的在后，自动滚到最新。
 * 只显示后端给的 `text`（已经是给人看的一句话）。人往上翻看旧记录时不抢滚动。
 *
 * v0.10.3 需求2 前半：去掉写死的 256 像素上限（max-h-64）——动态区随内容拉长，
 * 最长到屏幕底部，放不下才在动态区里滚（宽屏右栏固定、动态区占满到屏幕底部，
 * 由 task-detail 的右栏粘性列撑出高度；窄屏动态区排在最后、随内容拉长）。
 *
 * v0.10.3 需求2 后半（看板上的往来）：任务动态用和主会话同一种往来卡片，按时间排
 * （读详情里带的 `interactionCards`——与主会话同一份数据合成的）；系统自己的事
 * （备工作树、租约、状态变化这类）折成小字排在卡片之间。
 */
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { InteractionCard } from "./interaction-card";
import { formatClock } from "../labels";
import type { InteractionCardDoc, TaskEvent } from "../types";

/** 离底部多近算「贴着底部」（像素）。 */
const STICK_THRESHOLD_PX = 48;

/** 不进「动态」的事件：只给机器看的记录（方案落地记录给会话里的方案卡片用，见 plan-card.tsx）。
 *  v0.10.3：执行者的结果上报也是机器记录——往来卡片（主会话里）已经照实画了，看板动态不重复。 */
const HIDDEN_KINDS = new Set(["plan_adopted", "executor_reported"]);

/** 动态里的一行：往来卡片（按时间插在事件之间），或系统自己的事（小字）。 */
type TimelineRow =
  | { at: number; card: InteractionCardDoc }
  | { at: number; event: TaskEvent };

/** 事件与往来卡片合成一行序列：按时刻排（事件同刻的按 seq 稳定次序）。 */
export function timelineRows(
  events: readonly TaskEvent[],
  cards: readonly InteractionCardDoc[],
): TimelineRow[] {
  const cardAt = (card: InteractionCardDoc) =>
    card.entries?.[0]?.at ?? 0;
  const rows: TimelineRow[] = [];
  for (const event of events) {
    if (HIDDEN_KINDS.has(event.kind)) continue;
    rows.push({ at: event.at, event });
  }
  for (const card of cards) {
    rows.push({ at: cardAt(card), card });
  }
  // 稳定排序：同一时刻事件保住 seq 次序，卡片排在其后（sort 在 JS 里是稳定的）。
  return rows.sort((a, b) => a.at - b.at);
}

/** 卡片的代码块内容（InteractionCard 按会话里同一种 ```jishu-interaction 内容解析）。 */
export function cardCode(card: InteractionCardDoc): string {
  return JSON.stringify(card);
}

export function Timeline({
  events,
  interactionCards = [],
  className,
}: {
  events: TaskEvent[];
  /** 往来卡片（详情带出，与主会话同一份数据）；不给就没有卡片行。 */
  interactionCards?: readonly InteractionCardDoc[];
  className?: string;
}) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  const rowCount = events.length + interactionCards.length;
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [rowCount]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD_PX;
  };

  const rows = timelineRows(events, interactionCards);

  return (
    <section
      className={`flex min-h-0 flex-col ${className ?? ""}`}
      data-task-timeline=""
    >
      <h3 className="mb-2 text-xs font-medium text-muted-foreground">{t("commandCenter.timeline.title")}</h3>
      <div
        ref={scrollRef}
        onScroll={onScroll}
        role="log"
        aria-label={t("commandCenter.timeline.title")}
        className="min-h-0 flex-1 overflow-y-auto rounded-lg bg-fill p-3"
        data-task-timeline-rows={rows.length}
      >
        {rows.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("commandCenter.timeline.empty")}</p>
        ) : (
          <ol className="space-y-1.5">
            {rows.map((row, index) =>
              "card" in row ? (
                <li key={`card-${row.card.entries?.[0]?.id ?? index}`} className="min-w-0">
                  <InteractionCard code={cardCode(row.card)} />
                </li>
              ) : (
                <li key={row.event.seq} className="flex gap-2 text-xs leading-snug" data-timeline-event={row.event.kind}>
                  <span className="shrink-0 tabular-nums text-muted-foreground">{formatClock(row.event.at)}</span>
                  <span className="min-w-0 break-words text-foreground/90">{row.event.text}</span>
                </li>
              ),
            )}
          </ol>
        )}
      </div>
    </section>
  );
}
