import { useLayoutEffect, useSyncExternalStore } from "react";

/**
 * 窗框融合（v0.10.1 需求1 B2-2，HDS §3.4）：标题栏左边那一块和页面左边那一栏是同一块面板。
 *
 * 左栏在这里报上「我多宽、是哪一块面、折叠走到哪一步」，写在根元素上；标题栏的左区和样式表只认根元素上的这几样
 * （`--titlebar-left-w`、`data-left-col-surface`、`data-left-col-stage`）——照着同宽、同底、同一条右缘线，
 * 折叠时和侧栏同一步调。报过的左栏卸载（换到没有左栏的页面）时清掉，标题栏回到「没有左栏」的样子：左区按内容宽。
 *
 * 现在有两处在报：侧栏骨架（会话工作区与任务工作区共用）和管理页的左栏。
 *
 * 折叠阶段除了写给样式表，还经一个小小的外部仓库告诉标题栏（useTitlebarLeftStage）：样式表只会把左区里的内容淡出去、
 * 让鼠标点不到，拿不掉「能被 Tab 停到、被读屏读到」——那一样要 React 在元素上写 inert（v0.10.1 评审 ⑧）。
 * 两处写的是同一个值、在同一个效果里一起写，源头只有左栏报上来的那一个。
 */
export type LeftColumnStage = "expanded" | "collapsing" | "collapsed" | "expanding";

export interface TitlebarLeftColumn {
  /** 左栏现在的宽（随全局字号走的用 rem 或令牌，不用写死的像素）。 */
  width: string;
  /** 侧栏那一块面（和 .chat-sidebar 同底、同右缘线），还是管理页左栏那种面板面。 */
  surface: "sidebar" | "panel";
  /** 只有侧栏会折叠；不会折叠的左栏一直是 expanded。 */
  stage: LeftColumnStage;
}

/** 现在折叠到哪一步。没有左栏在报（还没挂上、或者换到了没有左栏的页面）= expanded：左区按内容宽，内容露着。 */
let currentStage: LeftColumnStage = "expanded";
const stageListeners = new Set<() => void>();

function publishStage(next: LeftColumnStage): void {
  if (currentStage === next) return;
  currentStage = next;
  for (const listener of stageListeners) listener();
}

const subscribeStage = (listener: () => void) => {
  stageListeners.add(listener);
  return () => {
    stageListeners.delete(listener);
  };
};

/** 标题栏左区读它：只有停稳在展开态，里面的「管理 / 外观」才看得见、点得到。 */
export function useTitlebarLeftStage(): LeftColumnStage {
  return useSyncExternalStore(subscribeStage, () => currentStage, () => currentStage);
}

export function useTitlebarLeftColumn(report: TitlebarLeftColumn) {
  const { width, surface, stage } = report;
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--titlebar-left-w", width);
    root.dataset.leftColSurface = surface;
    root.dataset.leftColStage = stage;
    publishStage(stage);
    return () => {
      root.style.removeProperty("--titlebar-left-w");
      delete root.dataset.leftColSurface;
      delete root.dataset.leftColStage;
      // 和根元素上的属性一起清掉：标题栏回到「没有左栏」的样子
      publishStage("expanded");
    };
  }, [width, surface, stage]);
}
