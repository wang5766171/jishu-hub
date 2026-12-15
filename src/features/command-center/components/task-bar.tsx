/**
 * 顶部任务条（v0.10.0 公司实测反馈轮第 8 条，用户：「任务模式下，上方的标签最好能利用起来…设计下
 * 什么内容可以呈现在那」）。任务模式下标题栏中间那一排不再是会话区的项目标签，换成当前任务的
 * 一行概览和「看板 / 会话」切换（承接第 6 条）。没选任务时只写「任务指挥台」。回会话区走左栏的
 * 「会话工作区」入口。
 *
 * 概览只显示状态 + 进度、不显示任务名（2026-12-10 第四个测试包反馈第 13 条，用户：「标签的位置显示
 * 名称，和会话里的名称重复了，上方改成显示任务概览」；已定：只显示状态 + 进度，不显示任务名和目标
 * 一句话）：状态徽标 + 「第 X / Y 步」。进度只在还有没走完的步骤时出；全部走完 / 取消了，状态徽标
 * 已经说清。
 *
 * 「需要你处理」在这一条上只出现一次（用户 2026-12-04：「很多重复信息显示，比如标题，需要你处理，
 * 这些优化下，不要重复显示」）：任务状态本来就是「需要你处理」时，状态徽标和角标说的是同一件事，
 * 合成一个带条数的角标；别的情况下有要处理的事才另出角标。
 *
 * 「指挥台设置」的入口在这一条的最右边、和切换按钮在同一个框里（v0.10.0 一页纸批注第 5 条：点开了跳到插件中心
 * 「任务指挥台」卡的设置）。放这里是因为它一直在：新建任务时、停在「会话」页签时、左栏收起时都看得到。
 * 左栏里不放齿轮——标题栏左区有一枚系统「设置」，两处挨着的齿轮分不清各管什么（v0.10.1 需求1）。
 *
 * 画在标题栏的拖拽区里：只有切换按钮和设置按钮设成不可拖拽，别的地方照旧能拖窗口。
 */
import { Settings } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { useTaskBarSnapshot, useViewMode, setViewMode, type CenterViewMode } from "../command-center-view";
import { openCommandCenterSettings } from "../open-settings";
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
  // 进度：还有没走完的步骤、任务也没收场（已完成 / 已取消不再报「第几步」）才出；
  // X = 已完成数 + 1，即「进行到第几步」（有步骤在跑时是正在跑的位置，闲时是接下来要跑的位置），封顶到总数。
  const progress =
    snapshot !== null &&
    snapshot.totalSteps > 0 &&
    snapshot.completedSteps < snapshot.totalSteps &&
    snapshot.status !== "done" &&
    snapshot.status !== "cancelled"
      ? Math.min(snapshot.completedSteps + 1, snapshot.totalSteps)
      : null;
  return (
    <div className="flex min-w-0 items-center gap-2.5 px-2 text-sm" data-task-bar={snapshot ? "task" : "none"}>
      {snapshot ? (
        <>
          {!mergedAttention && <TaskStatusBadge status={snapshot.status} />}
          {progress !== null && (
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground" data-task-bar-progress={progress}>
              {t("commandCenter.taskBar.progress", { n: progress, total: snapshot.totalSteps })}
            </span>
          )}
          {snapshot.attention > 0 && (
            <span
              className="shrink-0 rounded-full bg-destructive/15 px-1.5 py-0.5 text-2xs tabular-nums text-(--state-err-ink)"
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
        className="ml-auto flex shrink-0 items-center rounded-md border border-l2 p-0.5"
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        data-task-bar-tools
      >
        <div className="flex items-center" role="tablist" aria-label={t("commandCenter.taskBar.mode")} data-task-bar-modes>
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
                mode === candidate ? "bg-active text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {t(MODE_LABEL_KEY[candidate])}
            </button>
          ))}
        </div>
        <span className="mx-0.5 h-4 w-px shrink-0 bg-l2" aria-hidden="true" />
        <button
          type="button"
          title={t("commandCenter.settings.title")}
          aria-label={t("commandCenter.settings.title")}
          data-board-settings-button=""
          onClick={openCommandCenterSettings}
          className="flex h-6 items-center rounded px-1.5 text-xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
        >
          <Settings className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
