import { memo } from "react";
import { useTranslation } from "react-i18next";
import type { SessionNotice } from "@/types";
import { cn } from "@/lib/utils";
import { noticeLine } from "./session-notice-text";

/**
 * 会话里的一行「花费 / 损失」提示（v0.10.1 需求1 D11 甲）：缓存未命中 / 保温花费 / 压缩花费 / 推理丢失。
 * 一行小字，不挡正文，不折叠进「已工作」；直播、回放、任务面板三个渲染点画的都是它。
 * 压缩的花费居中，排在「上下文已压缩」分隔线下面。`data-notice` 写着是哪一类。
 *
 * 别用负边距往分隔线那边凑：回放的时候每一块各自包在一个 overflow-hidden 的格子里，负边距会把这一行的
 * 上半截裁掉（2026-12-09 真机上看到的）。
 */
export const SessionNoticeLine = memo(function SessionNoticeLine({ notice }: { notice: SessionNotice }) {
  const { t } = useTranslation();
  return (
    <p
      data-notice={notice.kind}
      className={cn("text-xs leading-relaxed text-muted-foreground tabular-nums", notice.kind === "compaction_cost" && "text-center")}
    >
      {noticeLine(notice, t)}
    </p>
  );
});
