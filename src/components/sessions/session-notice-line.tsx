import { memo } from "react";
import { useTranslation } from "react-i18next";
import type { SessionNotice } from "@/types";
import { cn } from "@/lib/utils";
import { noticeLine } from "./session-notice-text";

/**
 * 会话里的一行「花费 / 损失」提示（v0.10.1 需求1 D11 甲）：缓存未命中 / 保温花费 / 压缩花费 / 推理丢失。
 * 一行小字，不挡正文，不折叠进「已工作」；直播、回放、任务面板三个渲染点画的都是它。
 * 压缩的花费贴在「上下文已压缩」分隔线正下方、居中——读起来是分隔线下面的一句。`data-notice` 写着是哪一类。
 */
export const SessionNoticeLine = memo(function SessionNoticeLine({ notice }: { notice: SessionNotice }) {
  const { t } = useTranslation();
  const underDivider = notice.kind === "compaction_cost";
  return (
    <p
      data-notice={notice.kind}
      className={cn(
        "text-xs leading-relaxed text-muted-foreground tabular-nums",
        underDivider && "-mt-3 text-center",
      )}
    >
      {noticeLine(notice, t)}
    </p>
  );
});
