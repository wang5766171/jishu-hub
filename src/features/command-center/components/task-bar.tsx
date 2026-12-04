/**
 * 顶部任务条（v0.10.0 公司实测反馈轮第 8 条，用户：「任务模式下，上方的标签最好能利用起来…设计下
 * 什么内容可以呈现在那」）：任务模式下标题栏中间那一排不再是会话区的项目标签，换成当前任务的一行——
 * 任务名 + 状态 + 进行中的步骤数 + 需要你处理的角标——和「看板 / 会话」切换（承接第 6 条）。
 * 没选任务时只写「任务指挥台」。回会话区走左栏的「会话工作区」入口。
 *
 * 「需要你处理」在这一条上只出现一次（用户 2026-12-04：「很多重复信息显示，比如标题，需要你处理，
 * 这些优化下，不要重复显示」）：任务状态本来就是「需要你处理」时，状态徽标和角标说的是同一件事，
 * 合成一个带条数的角标；别的情况下有要处理的事才另出角标。
 *
 * 画在标题栏的拖拽区里：只有切换按钮设成不可拖拽，别的地方照旧能拖窗口。
 */
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { useTaskBarSnapshot, useViewMode, setViewMode, type CenterViewMode } from "../command-center-view";
import { TaskStatusBadge } from "./status-badge";

const MODES: readonly CenterViewMode[] = ["board", "chat"];

/** 每个模式的按钮文字（写死的键，i18n 守卫才扫得到）。 */
const MODE_LABEL_KEY: Record<CenterViewMode, string> = {
  board: "commandCenter.taskBar.board",
  chat: "commandCenter.taskBar.chat",
};

export function CommandTaskBar() {
  const { t } = useTranslation();
  const mode = useViewMode();
  const snapshot = useTaskBarSnapshot();
  // 状态徽标和「需要你处理」角标说的是同一件事时只画角标（带条数）。
  const mergedAttention = snapshot !== null && snapshot.status === "attention" && snapshot.attention > 0;
  return (
    <div className="flex min-w-0 items-center gap-2.5 px-2 text-sm" data-task-bar={snapshot ? "task" : "none"}>
      {snapshot ? (
        <>
          <span className="min-w-0 truncate font-medium text-foreground" title={snapshot.title} data-task-bar-title>
            {snapshot.title}
          </span>
          {!mergedAttention && <TaskStatusBadge status={snapshot.status} />}
          {snapshot.running > 0 && (
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground" data-task-bar-running={snapshot.running}>
              {t("commandCenter.taskBar.running", { n: snapshot.running })}
            </span>
          )}
          {snapshot.attention > 0 && (
            <span
              className="shrink-0 rounded-full bg-destructive/15 px-1.5 py-0.5 text-[11px] tabular-nums text-destructive"
              data-task-bar-attention={snapshot.attention}
              data-task-bar-status={mergedAttention ? snapshot.status : undefined}
            >
              {t("commandCenter.taskBar.attention")}
              {snapshot.attention > 1 ? ` ${snapshot.attention}` : ""}
            </span>
          )}
        </>
      ) : (
        <span className="text-muted-foreground">{t("commandCenter.taskBar.noTask")}</span>
      )}
      <div
        className="ml-auto flex shrink-0 items-center rounded-md border border-border p-0.5"
        role="tablist"
        aria-label={t("commandCenter.taskBar.mode")}
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        data-task-bar-modes
      >
        {MODES.map((candidate) => (
          <button
            key={candidate}
            type="button"
            role="tab"
            aria-selected={mode === candidate}
            data-view-mode={candidate}
            onClick={() => setViewMode(candidate)}
            className={cn(
              "rounded px-2.5 py-1 text-xs transition-fast",
              mode === candidate ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {t(MODE_LABEL_KEY[candidate])}
          </button>
        ))}
      </div>
    </div>
  );
}
