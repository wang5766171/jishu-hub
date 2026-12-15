import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";

/**
 * 窗框融合：标题栏左边那一块和页面左边那一栏是同一块面板。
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
 *
 * 会折叠的左栏还报「怎么收起」「怎么展开」（onCollapse / onExpand）：标题栏左区那一对按钮按的就是它们
 * （useTitlebarLeftCollapse / useTitlebarLeftExpand）。停稳在展开态时左区画「收起侧栏」，停稳在收起态时同一位置画
 * 「展开侧栏」——两个状态下这一对按钮在同一个地方。收起、展开后的状态只有左栏自己知道，标题栏不替它存；
 * 不会折叠的左栏不报，这两枚就不画。
 */
export type LeftColumnStage = "expanded" | "collapsing" | "collapsed" | "expanding";

export interface TitlebarLeftColumn {
  /** 左栏现在的宽（随全局字号走的用 rem 或令牌，不用写死的像素）。 */
  width: string;
  /** 侧栏那一块面（和 .chat-sidebar 同底、同右缘线），还是管理页左栏那种面板面。 */
  surface: "sidebar" | "panel";
  /** 只有侧栏会折叠；不会折叠的左栏一直是 expanded。 */
  stage: LeftColumnStage;
  /** 会折叠的左栏：怎么收起。不会折叠的左栏（管理页那种）不给。 */
  onCollapse?: () => void;
  /** 会折叠的左栏：怎么展开。同上。 */
  onExpand?: () => void;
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

/** 标题栏左区读它：只有停稳在展开态，里面的按钮才看得见、点得到。 */
export function useTitlebarLeftStage(): LeftColumnStage {
  return useSyncExternalStore(subscribeStage, () => currentStage, () => currentStage);
}

/** 当前左栏报上来的收起动作；没有会折叠的左栏在报就是 null。 */
let currentCollapse: (() => void) | null = null;
const collapseListeners = new Set<() => void>();

function publishCollapse(next: (() => void) | null): void {
  if (currentCollapse === next) return;
  currentCollapse = next;
  for (const listener of collapseListeners) listener();
}

const subscribeCollapse = (listener: () => void) => {
  collapseListeners.add(listener);
  return () => {
    collapseListeners.delete(listener);
  };
};

/** 标题栏左区那一枚「收起侧栏」按下去做什么：当前左栏报上来的收起动作；没有会折叠的左栏就是 null（那一枚不画）。 */
export function useTitlebarLeftCollapse(): (() => void) | null {
  return useSyncExternalStore(subscribeCollapse, () => currentCollapse, () => null);
}

/** 当前左栏报上来的展开动作；没有会折叠的左栏在报就是 null。 */
let currentExpand: (() => void) | null = null;
const expandListeners = new Set<() => void>();

function publishExpand(next: (() => void) | null): void {
  if (currentExpand === next) return;
  currentExpand = next;
  for (const listener of expandListeners) listener();
}

const subscribeExpand = (listener: () => void) => {
  expandListeners.add(listener);
  return () => {
    expandListeners.delete(listener);
  };
};

/** 标题栏左区那一枚「展开侧栏」按下去做什么：当前左栏报上来的展开动作；没有会折叠的左栏就是 null（那一枚不画）。 */
export function useTitlebarLeftExpand(): (() => void) | null {
  return useSyncExternalStore(subscribeExpand, () => currentExpand, () => null);
}

export function useTitlebarLeftColumn(report: TitlebarLeftColumn) {
  const { width, surface, stage, onCollapse, onExpand } = report;
  /** 调用方多半每次渲染都给一个新的函数（内联箭头）：登记出去的那一个不跟着换，按的时候再取最新的。 */
  const collapseRef = useRef(onCollapse);
  useEffect(() => {
    collapseRef.current = onCollapse;
  });
  const expandRef = useRef(onExpand);
  useEffect(() => {
    expandRef.current = onExpand;
  });
  const hasCollapse = onCollapse !== undefined;
  const hasExpand = onExpand !== undefined;
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--titlebar-left-w", width);
    root.dataset.leftColSurface = surface;
    root.dataset.leftColStage = stage;
    publishStage(stage);
    publishCollapse(hasCollapse ? () => collapseRef.current?.() : null);
    publishExpand(hasExpand ? () => expandRef.current?.() : null);
    return () => {
      root.style.removeProperty("--titlebar-left-w");
      delete root.dataset.leftColSurface;
      delete root.dataset.leftColStage;
      // 和根元素上的属性一起清掉：标题栏回到「没有左栏」的样子
      publishStage("expanded");
      publishCollapse(null);
      publishExpand(null);
    };
  }, [width, surface, stage, hasCollapse, hasExpand]);
}
