import { useTranslation } from "react-i18next";

import { waitingTotal, useSessionWaiting } from "@/features/session-kernel/session-waiting";
import { cn } from "@/lib/utils";

/**
 * v0.10.1 需求1 C-8：会话头上的「等你处理」标记。
 * 这个会话里有等你回答的事（智能体的提问）时出现，不用在会话流里翻；
 * 点它把输入区里那张提问卡拉到眼前、光标落到第一个选项上。
 */
export function SessionWaitingPill({
  sessionId,
  onLocate,
  className,
}: {
  sessionId: string | null;
  onLocate: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const waiting = useSessionWaiting();
  const count = sessionId ? waitingTotal(waiting[sessionId]) : 0;
  if (count <= 0) return null;
  return (
    <button
      type="button"
      data-session-waiting={count}
      onClick={onLocate}
      title={t("sessions.waitingPillHint")}
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full border border-amber-500/45 bg-amber-500/10 px-2 text-2xs font-medium text-foreground transition-fast hover:bg-amber-500/20",
        className,
      )}
    >
      <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden="true" />
      {t("sessions.waitingPill", { count })}
    </button>
  );
}

/** 点会话头的标记以后：输入区里的提问卡滚进视野，光标落到它第一个能操作的地方。 */
export function locateWaitingPanel(root: ParentNode = document): boolean {
  const panel = root.querySelector<HTMLElement>("[data-interaction-composer]");
  if (!panel) return false;
  panel.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  const first = panel.querySelector<HTMLElement>("button:not([disabled]), textarea:not([disabled])");
  first?.focus({ preventScroll: true });
  return true;
}
