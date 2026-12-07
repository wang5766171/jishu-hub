/**
 * session-sidebar —— 右侧栏（挤压式：面板贴窗口右缘，主区被顶开让位）的壳层状态
 * （v0.9.2 测试期，用户裁决：能力中心支持悬浮/侧栏两种形态；v0.10.0 装包后
 * 第三轮反馈抽成公共右侧栏：会话页的侧边栏面板、文件预览、任务指挥台的
 * 「需要你处理」与看板插件共用一副外壳）。
 *
 * 与 dock-layout 平行的壳层模块，只管插件无关的四件事：
 * ① openId + occupant——哪个住户展开、它叫什么（胶囊与外壳标题用）；
 * ② collapsed——收起为胶囊（住户还在，外壳不画、主区不被顶开）；
 * ③ userWidth——用户拖拽设定的宽度（localStorage 持久化；null = 未自定义）；
 * ④ effectiveWidth——实际渲染宽度（app 层 ViewerPushRow 按内容区测量回填，
 *   默认 = 内容区宽 × 40%），面板与顶开 margin 共用同一数值保证齐边。
 *
 * 住户是谁登记的，谁负责给它显示信息（标题 / 图标 / 角标）：会话面板层登记
 * 侧边栏形态的插件，指挥台登记「需要你处理」与看板插件。本模块不认识任何一种。
 */
import { useSyncExternalStore } from "react";
import { clampPanelWidth } from "@/lib/panel-width";

// 需求7 修复（BUG2）：默认宽度 50% → 40% 内容区——用户实测 50% 时侧栏
// 约为会话区 1.4 倍观感过宽；40% 时侧栏:会话 ≈ 2:3（明显窄于会话区）。
export const SESSION_SIDEBAR_WIDTH_RATIO = 0.4;
const WIDTH_STORAGE_KEY = "jishu-session-sidebar-width";
function loadUserWidth(): number | null {
  const raw = localStorage.getItem(WIDTH_STORAGE_KEY);
  const n = raw == null ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 右侧栏的一个住户：外壳标题与胶囊显示的信息。 */
export interface SidebarOccupant {
  id: string;
  /** 标题 i18n key 与兜底文案。 */
  titleKey: string;
  titleFallback: string;
  /** 图标（icon-picker 注册键，与会话插件描述符的 icon 同一套）；缺省回落通用图标。 */
  icon?: string;
  /** 角标数字（如「需要你处理」的条数）；不传不显示。 */
  badge?: number;
}

export interface SessionSidebarState {
  /** 展开着的住户；null = 没有住户。 */
  openId: string | null;
  /** 当前住户的显示信息（openId 非空时有值）。 */
  occupant: SidebarOccupant | null;
  /** 收起为胶囊：住户还在、外壳不画、主区不被顶开。 */
  collapsed: boolean;
  /** 用户拖拽设定宽度（null = 默认比例）。 */
  userWidth: number | null;
  /** 实际生效宽度（px；ViewerPushRow 测量回填，面板/margin 共用）。收起时为 0。 */
  effectiveWidth: number | null;
  /**
   * 这个住户是插件自己请求弹开的（ctx.openPanel，如 preview_html 的自动预览；「每个新会话自动展开」也算），
   * 不是人点开的。面板换归属时据此决定收不收：自己弹开的，新归属没有内容就收（修复22）；人点开的不收
   * （v0.10.1 需求1 B1-4）。人再点开同一个面板就改回 false。
   */
  requested: boolean;
}

let state: SessionSidebarState = {
  openId: null,
  occupant: null,
  collapsed: false,
  userWidth: loadUserWidth(),
  effectiveWidth: null,
  requested: false,
};
const listeners = new Set<() => void>();

function set(next: Partial<SessionSidebarState>): void {
  state = { ...state, ...next };
  for (const fn of listeners) fn();
}

/** 打开一个住户（同一个住户再打开 = 从胶囊展开）。`requested`：是插件自己请求弹开的。 */
export function openSessionSidebar(occupant: SidebarOccupant, options: { requested?: boolean } = {}): void {
  const requested = options.requested === true;
  if (state.openId === occupant.id && !state.collapsed && state.occupant === occupant) {
    // 已经开着：只更正「是谁弹开的」——上一刻是自己弹开的，人又点了一次就算人打开的
    if (state.requested !== requested) set({ requested });
    return;
  }
  set({ openId: occupant.id, occupant, collapsed: false, requested });
}

export function closeSessionSidebar(): void {
  if (state.openId === null) return;
  set({ openId: null, occupant: null, collapsed: false, requested: false });
}

/** 收起为胶囊（住户保留）。没有住户或已收起时什么都不做。 */
export function collapseSessionSidebar(): void {
  if (state.openId === null || state.collapsed) return;
  set({ collapsed: true });
}

/** 从胶囊展开。 */
export function expandSessionSidebar(): void {
  if (state.openId === null || !state.collapsed) return;
  set({ collapsed: false });
}

export function toggleSessionSidebar(occupant: SidebarOccupant): void {
  if (state.openId === occupant.id && !state.collapsed) collapseSessionSidebar();
  else openSessionSidebar(occupant);
}

/** 住户的显示信息变了（如「需要你处理」的条数）：只有它正开着才更新。 */
export function updateSessionSidebarOccupant(occupant: SidebarOccupant): void {
  if (state.openId !== occupant.id || state.occupant === occupant) return;
  set({ occupant });
}

/** 用户拖拽设定宽度（px；持久化）。null = 恢复默认比例。 */
export function setSessionSidebarUserWidth(px: number | null): void {
  if (px === null) {
    localStorage.removeItem(WIDTH_STORAGE_KEY);
    set({ userWidth: null });
    return;
  }
  localStorage.setItem(WIDTH_STORAGE_KEY, String(Math.round(px)));
  set({ userWidth: Math.round(px) });
}

/** ViewerPushRow 按内容区测量回填的生效宽度（面板与 margin 共用）。 */
export function setSessionSidebarEffectiveWidth(px: number | null): void {
  if (state.effectiveWidth === px) return;
  set({ effectiveWidth: px });
}

/** 宽度收敛：直接复用文件预览的钳制（窗口宽基准 + 主区保底——用户裁决
 * 「参考文件预览的逻辑」，不要内容区 80% 上限）。 */
export { clampPanelWidth as clampSidebarWidth };

/** 主区该让出多宽（app 层 ViewerPushRow 用；纯计算）：没有住户、或收起为胶囊时为 0。
 *  默认宽度 = 内容区宽 × 40%（不含左侧导航的内容区，用户 2026-09-12 裁决）。 */
export function sidebarPushWidth(state: SessionSidebarState, baseWidth: number, viewportWidth: number): number {
  if (!state.openId || state.collapsed) return 0;
  return clampPanelWidth(state.userWidth ?? baseWidth * SESSION_SIDEBAR_WIDTH_RATIO, viewportWidth);
}

export function getSessionSidebarState(): SessionSidebarState {
  return state;
}

// ── 谁能画外壳 ──────────────────────────────────────────────────────────
// 能画右侧栏外壳的层（会话页的侧栏面板层、任务指挥台的右侧栏）挂上时登记「我能画哪些住户」。
// - 一层卸载时，只有住户再没人能画才收掉：看板上打开的插件切到「会话」页签再切回看板，不被
//   会话页的收尾顺手关掉；会话页里打开的产物中心离开会话页（没人能画了）照旧收掉，不留一条空白的让位。
// - 两层同时挂着、都能画同一个住户（「会话」页签里的会话页 + 看板，遇上一个支持看板的会话插件）：
//   会话插件由会话页那一层画，指挥台那一层问一句「别的层画不画」，画就不重复画。
const renderers = new Map<string, (occupantId: string) => boolean>();

/** 登记一个能画外壳的层（owner = 层的名字）；返回注销函数。登记 / 注销会通知订阅者——
 *  「别的层画不画」变了，画外壳的层要重新决定画不画。 */
export function registerSidebarRenderer(owner: string, canRender: (occupantId: string) => boolean): () => void {
  renderers.set(owner, canRender);
  set({});
  return () => {
    if (renderers.get(owner) === canRender) {
      renderers.delete(owner);
      set({});
    }
  };
}

/** 现在有没有挂着的层能画这个住户（`exceptOwner`：不算这一层）。 */
export function sidebarRenderable(occupantId: string | null, exceptOwner?: string): boolean {
  if (occupantId === null) return false;
  for (const [owner, canRender] of renderers) {
    if (owner === exceptOwner) continue;
    if (canRender(occupantId)) return true;
  }
  return false;
}

export function subscribeSessionSidebar(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useSessionSidebar(): SessionSidebarState {
  return useSyncExternalStore(subscribeSessionSidebar, getSessionSidebarState);
}

/** 测试用：清空状态（模块级单例，用例之间不串）。 */
export function resetSessionSidebarForTest(): void {
  renderers.clear();
  set({ openId: null, occupant: null, collapsed: false, effectiveWidth: null, requested: false });
}
