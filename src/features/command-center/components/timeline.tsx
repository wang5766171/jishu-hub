/**
 * 动态（v0.10.0 需求2）：任务时间线，旧的在前、新的在后，自动滚到最新。
 * 只显示后端给的 `text`（已经是给人看的一句话）。人往上翻看旧记录时不抢滚动。
 *
 * v0.10.3 需求2 前半：去掉写死的 256 像素上限（max-h-64）——动态区随内容拉长，
 * 最长到屏幕底部，放不下才在动态区里滚（宽屏右栏固定、动态区占满到屏幕底部，
 * 由 task-detail 的右栏粘性列撑出高度；窄屏动态区排在最后、随内容拉长）。
 */
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { formatClock } from "../labels";
import type { TaskEvent } from "../types";

/** 离底部多近算「贴着底部」（像素）。 */
const STICK_THRESHOLD_PX = 48;

/** 不进「动态」的事件：只给机器看的记录（方案落地记录给会话里的方案卡片用，见 plan-card.tsx）。
 *  v0.10.3：执行者的结果上报也是机器记录——往来卡片（主会话里）已经照实画了，看板动态不重复。 */
const HIDDEN_KINDS = new Set(["plan_adopted", "executor_reported"]);

export function Timeline({ events, className }: { events: TaskEvent[]; className?: string }) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [events.length]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD_PX;
  };

  const ordered = events.filter((event) => !HIDDEN_KINDS.has(event.kind)).sort((a, b) => a.seq - b.seq);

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
      >
        {ordered.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("commandCenter.timeline.empty")}</p>
        ) : (
          <ol className="space-y-1.5">
            {ordered.map((event) => (
              <li key={event.seq} className="flex gap-2 text-xs leading-snug">
                <span className="shrink-0 tabular-nums text-muted-foreground">{formatClock(event.at)}</span>
                <span className="min-w-0 break-words text-foreground/90">{event.text}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}
