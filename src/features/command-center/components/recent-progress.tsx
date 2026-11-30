/**
 * 最近进展（v0.10.0 评审 R3）：疑似卡住时，先让人看到这一步最近在做什么，
 * 再决定打断还是推进。数据是后端随步骤下发的最近几条（只在跑的时候有）。
 */
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { relativeTimeLabel } from "../labels";
import type { ProgressSnippet } from "../types";

export function RecentProgress({
  items,
  emptyText,
  className,
}: {
  items: readonly ProgressSnippet[];
  emptyText: string;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <div className={cn("text-xs", className)} data-recent-progress={items.length}>
      <div className="font-medium text-muted-foreground">{t("commandCenter.step.recentProgress")}</div>
      {items.length === 0 ? (
        <p className="mt-0.5 text-muted-foreground">{emptyText}</p>
      ) : (
        <ul className="mt-0.5 flex flex-col gap-0.5">
          {items.map((item, index) => (
            <li key={`${item.at}-${index}`} className="flex gap-2 leading-snug">
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {relativeTimeLabel(item.at, t)}
              </span>
              <span className="min-w-0 break-words text-foreground/90">{item.text}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
