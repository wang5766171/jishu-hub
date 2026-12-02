/**
 * 指挥台的右侧栏与看板的能力中心（v0.10.0 装包后第三轮反馈，用户：「现在右侧需要你处理是一个固定的
 * 侧边栏，无法折叠，样式也不一致，参考图3的会话产物的侧边栏，上方标题栏样式是和会话标题对齐一致的，
 * 侧边栏可以收起来」「把侧边栏抽象成一个公共组件，产物可以使用、任务的提醒也可以使用」「产物的看板也
 * 支持接入插件入口，会话已经有插件了，看板也可以有插件」）。
 *
 * 公共右侧栏（components/sidebar/right-sidebar）在指挥台这一侧的住户有两种：
 * - 「需要你处理」：选中的任务有要处理的事时自动打开；右上角收起后变成带条数的胶囊（用户裁决
 *   「变成右上角胶囊」），点胶囊再展开；换一个任务重新自动打开。
 * - 声明了 `taskBoard` 的会话插件：看板右上角的能力中心点开，面板画在同一个右侧栏里（用户裁决
 *   「都开在右侧栏」）。
 * 一次只显示一个住户；「会话」页签里那套会话页自己的侧边栏面板（产物中心等）与本侧共用同一个位置
 * （同一个壳层状态）。看板与「会话」页签里这一栏都在。
 *
 * 这里是指挥台自己的特性目录：谁能在看板上开、怎么开由这里决定；会话内核只提供描述符上的声明
 * （`taskBoard`）与公共外壳（架构文档 §8.2 / §8.4：宿主通用，任务不进内核）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Bell, LayoutGrid } from "lucide-react";
import { RightSidebar, RightSidebarCapsule } from "@/components/sidebar/right-sidebar";
import { cn } from "@/lib/utils";
import { resolvePluginIcon } from "@/components/ui/icon-picker";
import { buildOverlayPluginContext } from "@/features/session-kernel/plugins/hub-capabilities";
import { devLog } from "@/lib/dev-log";
import { listSessionPlugins, useEnabledSessionPlugins } from "@/features/session-kernel/plugins/registry";
import {
  dockPanelsOf,
  sidebarPanelsOf,
  type SessionKernelContext,
  type SessionPluginDescriptor,
} from "@/features/session-kernel/plugins/types";
import {
  clampSidebarWidth,
  closeSessionSidebar,
  collapseSessionSidebar,
  expandSessionSidebar,
  getSessionSidebarState,
  openSessionSidebar,
  registerSidebarRenderer,
  setSessionSidebarUserWidth,
  sidebarRenderable,
  updateSessionSidebarOccupant,
  useSessionSidebar,
} from "@/features/session-kernel/shell/session-sidebar";
import { useCommandCenter } from "../use-command-center";
import { AttentionPanel, useAttentionCount } from "./attention-panel";
import type { OpenSessionFn } from "./step-actions";

/** 「需要你处理」作为右侧栏住户的 id（不是插件）。 */
export const ATTENTION_SIDEBAR_ID = "command-center.attention";

/**
 * 看板的能力中心浮在主区的哪个位置：和会话页的能力中心同一个屏幕位置（装包后第五轮反馈，用户：「能力中心
 * 同理，应该在右上角，和会话页面相同的位置」）。会话页的按钮浮在会话区右上角 `right-2 top-2`，而会话区在
 * 会话头下面（`chat-page.tsx`：`h-[44px]`，border-box，下边框算在这 44 里）；看板没有会话头那一行，所以补上
 * 这一段——44px + top-2。偏移跟着根字号走、不写死 rem：这台机器上根字号 15px，top-2 是 7.5px 不是 8px。
 * 画这一层的地方在 `main.tsx`（不随内容滚动、不跟着内容列走）。
 */
export const BOARD_HUB_POSITION_CLASS = "right-2 top-[calc(44px+0.5rem)]";

/** 能在看板上打开的会话插件：描述符声明了 `taskBoard` 且已启用。 */
export function boardPluginsOf(enabled: Set<string>): SessionPluginDescriptor[] {
  return listSessionPlugins().filter((plugin) => plugin.taskBoard === true && enabled.has(plugin.id));
}

/** 「需要你处理」作为右侧栏住户的信息（右侧栏与能力中心共用同一份）。 */
export function attentionOccupantOf(count: number) {
  return {
    id: ATTENTION_SIDEBAR_ID,
    titleKey: "commandCenter.attention.title",
    titleFallback: "需要你处理",
    icon: "bell",
    badge: count,
  };
}

function boardOccupantOf(plugin: SessionPluginDescriptor) {
  const mount = sidebarPanelsOf(plugin)[0] ?? dockPanelsOf(plugin)[0];
  return {
    id: plugin.id,
    titleKey: mount?.titleKey || plugin.displayNameKey,
    titleFallback: mount?.titleFallback || plugin.displayNameFallback,
    icon: plugin.icon,
  };
}

/**
 * 看板上打开的会话插件拿到的上下文：看板上没有会话——会话面的数据是空快照、命令是空操作，
 * 只有 `hub` 全局面是真的（同应用浮层形态；插件编写技能 API.md「六」）。面板不能只靠会话数据取数。
 */
export function buildBoardPluginContext(): SessionKernelContext {
  const noop = () => {};
  const unsubscribe = () => noop;
  return {
    ...buildOverlayPluginContext(),
    turns: [],
    activeTurnIndex: -1,
    sessionId: null,
    sessionTitle: null,
    messages: [],
    approvals: [],
    streamState: null,
    sessionMeta: {
      agentId: null,
      agentName: null,
      model: null,
      thinkingLevel: null,
      contextUsed: null,
      contextTotal: null,
      projectPath: null,
      projectEncodedName: null,
    },
    scrollToTurn: noop,
    searchMessages: () => [],
    scrollToMessage: noop,
    insertToComposer: noop,
    switchSession: noop,
    openFileViewer: noop,
    openPanel: noop,
    closePanel: noop,
    compactSession: noop,
    isCompacting: false,
    capabilities: { compact: false },
    autoCompaction: null,
    setAutoCompaction: noop,
    devLog: (message, data) => devLog("plugin", message, data),
    confirmDialog: async () => false,
    resolveSessionInfo: () => null,
    subscribe: {
      messages: unsubscribe,
      streamState: unsubscribe,
      sessionMeta: unsubscribe,
      turns: unsubscribe,
      approvals: unsubscribe,
      events: unsubscribe,
    },
  };
}

export function CommandCenterRightSidebar({ onOpenSession }: { onOpenSession?: OpenSessionFn }) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const enabled = useEnabledSessionPlugins();
  const sidebar = useSessionSidebar();
  const count = useAttentionCount();
  const taskId = cc.detail?.task.id ?? null;
  const boardPlugins = useMemo(() => boardPluginsOf(enabled), [enabled]);
  const boardCtx = useMemo(() => buildBoardPluginContext(), []);

  // 「需要你处理」的住户信息：条数变了就更新角标（只有它正开着才会被写进去）。
  const attention = attentionOccupantOf(count);
  useEffect(() => {
    updateSessionSidebarOccupant(attention);
  }, [count]);

  // 自动打开：选中的任务有要处理的事、右侧栏空着（或正开着它）→ 打开并展开。人把这一栏收起过的，
  // 这个任务期间不再自己弹开；换一个任务重新算。没有要处理的事了 → 关掉。
  const collapsedByUserFor = useRef<string | null>(null);
  useEffect(() => {
    // 新建任务表单打开期间选中任务没有被清掉（`startCreating` 只翻 creating，详情还在）：那时上一个任务的
    // 「需要你处理」不摆出来——展开着的收掉，表单才有整幅宽度（装包后第五轮回归 CC-10 时量出来的：以前它
    // 自动开着，表单被挤成一栏）；人收起成的胶囊不动，关掉表单还在。
    if (cc.creating) {
      if (sidebar.openId === ATTENTION_SIDEBAR_ID && collapsedByUserFor.current !== taskId) closeSessionSidebar();
      return;
    }
    if (count > 0) {
      if (collapsedByUserFor.current === taskId) return;
      if (sidebar.openId === null || sidebar.openId === ATTENTION_SIDEBAR_ID) {
        openSessionSidebar(attention);
      }
    } else if (sidebar.openId === ATTENTION_SIDEBAR_ID) {
      closeSessionSidebar();
    }
    // attention 每次渲染是新对象，不进依赖：只在条数 / 任务 / 开着谁 / 新建与否变化时跑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cc.creating, count, taskId, sidebar.openId]);

  // 向壳层登记「我能画哪些住户」（需要你处理 + 支持看板的插件）；离开指挥台时，正开着的自己人
  // 没人能画了才收掉，不跨页面残留。「会话」页签里那套会话页卸载时看同一个登记表：看板打开的
  // 插件它不会当成交接给别人的孤儿收掉。
  const boardPluginsRef = useRef(boardPlugins);
  boardPluginsRef.current = boardPlugins;
  const canRender = useCallback(
    (id: string) => id === ATTENTION_SIDEBAR_ID || boardPluginsRef.current.some((p) => p.id === id),
    [],
  );
  useEffect(() => {
    const unregister = registerSidebarRenderer("command-center", canRender);
    return () => {
      unregister();
      const openId = getSessionSidebarState().openId;
      if (openId !== null && canRender(openId) && !sidebarRenderable(openId)) closeSessionSidebar();
    };
  }, [canRender]);

  if (sidebar.collapsed) return null;
  const collapseAttention = () => {
    collapseSessionSidebar();
    collapsedByUserFor.current = taskId;
  };

  if (sidebar.openId === ATTENTION_SIDEBAR_ID) {
    return (
      <RightSidebar
        title={t(attention.titleKey, attention.titleFallback)}
        badge={count}
        width={sidebar.effectiveWidth ?? "50vw"}
        onResize={(px) => setSessionSidebarUserWidth(clampSidebarWidth(px, window.innerWidth))}
        onResizeReset={() => setSessionSidebarUserWidth(null)}
        onCollapse={collapseAttention}
        data={{ "data-command-center-sidebar": "attention" }}
      >
        <AttentionPanel onOpenSession={onOpenSession} />
      </RightSidebar>
    );
  }

  const plugin = sidebar.openId ? boardPlugins.find((p) => p.id === sidebar.openId) : null;
  if (!plugin) return null;
  // 「会话」页签里挂着的会话页也能画会话插件：同一个住户由它画，这里不重复画（否则两个外壳叠在一起）。
  if (sidebarRenderable(plugin.id, "command-center")) return null;
  const mount = sidebarPanelsOf(plugin)[0] ?? dockPanelsOf(plugin)[0];
  if (!mount) return null;
  const Body = mount.Component;
  const Icon = plugin.icon ? resolvePluginIcon(plugin.icon) : null;
  return (
    <RightSidebar
      title={t(mount.titleKey || plugin.displayNameKey, mount.titleFallback || plugin.displayNameFallback)}
      icon={Icon ? <Icon className="h-4 w-4" /> : undefined}
      width={sidebar.effectiveWidth ?? "50vw"}
      onResize={(px) => setSessionSidebarUserWidth(clampSidebarWidth(px, window.innerWidth))}
      onResizeReset={() => setSessionSidebarUserWidth(null)}
      onCollapse={collapseSessionSidebar}
      data={{ "data-command-center-sidebar": plugin.id }}
    >
      <Body ctx={boardCtx} />
    </RightSidebar>
  );
}

/**
 * 看板的能力中心（只画在看板上；「会话」页签里那套会话页有自己的）：收起中的右侧栏住户
 * 在这里显示胶囊；按钮弹出能在看板上打开的插件清单，点开一个 = 在右侧栏打开。
 * 画在主区右上角的浮层里（`main.tsx`，位置见 `BOARD_HUB_POSITION_CLASS`），不在任务详情的表头里。
 */
export function BoardHub() {
  const { t } = useTranslation();
  const enabled = useEnabledSessionPlugins();
  const sidebar = useSessionSidebar();
  const attentionCount = useAttentionCount();
  const [open, setOpen] = useState(false);
  const hubRef = useRef<HTMLDivElement>(null);
  const boardPlugins = useMemo(() => boardPluginsOf(enabled), [enabled]);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (hubRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, []);

  const occupantOpen = sidebar.openId !== null && sidebar.occupant !== null;
  const occupantTitle = sidebar.occupant ? t(sidebar.occupant.titleKey, sidebar.occupant.titleFallback) : null;
  const OccupantIcon = sidebar.occupant?.icon ? resolvePluginIcon(sidebar.occupant.icon) : null;
  const activePlugin = occupantOpen ? boardPlugins.find((p) => p.id === sidebar.openId) ?? null : null;
  const ActiveIcon = activePlugin?.icon ? resolvePluginIcon(activePlugin.icon) : LayoutGrid;
  // 「需要你处理」正展开着 → 它的事就在眼前，按钮上不用再报数；被插件顶掉或收起着 → 报数提醒。
  const attentionOpen = sidebar.openId === ATTENTION_SIDEBAR_ID;
  const attentionVisible = attentionOpen && !sidebar.collapsed;
  const attentionTitle = t("commandCenter.attention.title", "需要你处理");
  const pendingAttention = attentionCount > 0 && !attentionVisible ? attentionCount : 0;

  if (!occupantOpen && boardPlugins.length === 0) return null;
  return (
    <div ref={hubRef} className="relative flex shrink-0 items-center gap-2" data-board-hub="">
      {occupantOpen && sidebar.collapsed && occupantTitle && (
        <RightSidebarCapsule
          title={occupantTitle}
          icon={OccupantIcon ? <OccupantIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /> : undefined}
          badge={sidebar.occupant?.badge}
          onClick={expandSessionSidebar}
        />
      )}
      {boardPlugins.length > 0 && (
        <button
          type="button"
          title={activePlugin && occupantTitle ? occupantTitle : t("sessionPanels.hub.title", "能力中心")}
          aria-label={t("sessionPanels.hub.title", "能力中心")}
          data-board-hub-button=""
          onClick={() => {
            if (activePlugin && !sidebar.collapsed) {
              collapseSessionSidebar();
              setOpen(false);
              return;
            }
            setOpen((v) => !v);
          }}
          className={
            "relative flex h-8 w-8 items-center justify-center rounded-lg border border-border/60 bg-background/90 shadow-sm backdrop-blur transition-colors " +
            (activePlugin ? "border-primary/40 bg-primary/10 text-primary" : "text-muted-foreground hover:text-foreground")
          }
        >
          <ActiveIcon className="h-4 w-4" />
          {pendingAttention > 0 && (
            <span
              className="absolute -right-1.5 -top-1.5 rounded-full bg-primary px-1 text-[10px] font-semibold tabular-nums text-primary-foreground shadow"
              data-board-hub-pending={pendingAttention}
            >
              {pendingAttention}
            </span>
          )}
        </button>
      )}
      {open && (
        <div className="absolute right-0 top-10 z-30 w-60 rounded-xl border border-border/70 bg-popover/95 p-3 shadow-lg backdrop-blur">
          <div className="mb-1 text-[9px] font-medium text-muted-foreground">
            {t("sessionPanels.hub.title", "能力中心")}
          </div>
          {/* 右侧栏现在被别的面板占着（或收起着）：有待处理的事时第一张卡回到它 */}
          {attentionCount > 0 && (
            <button
              type="button"
              title={attentionTitle}
              data-board-hub-attention-entry=""
              onClick={() => {
                openSessionSidebar(attentionOccupantOf(attentionCount));
                setOpen(false);
              }}
              className={cn(
                "flex w-full items-center gap-2 rounded-lg border px-2 py-1.5 text-left transition-colors",
                attentionOpen
                  ? "border-primary/40 bg-primary/10 text-primary"
                  : "border-border/40 text-foreground hover:bg-accent/50",
              )}
            >
              <Bell className="h-3.5 w-3.5 shrink-0" />
              <span className="flex-1 text-[11px] font-medium">{attentionTitle}</span>
              <span className="rounded-full bg-primary/15 px-1.5 text-[10px] font-semibold tabular-nums text-primary">
                {attentionCount}
              </span>
            </button>
          )}
          {boardPlugins.length > 0 && (
            <>
              <div className="mb-1 mt-1.5 text-[9px] text-muted-foreground/70">
                {t("sessionPanels.hub.groupPanels", "面板 · 点击调度")}
              </div>
              <div className="grid grid-cols-4 gap-1.5" data-board-hub-list="">
                {boardPlugins.map((plugin) => {
                  const title = t(plugin.displayNameKey, plugin.displayNameFallback);
                  const Icon = plugin.icon ? resolvePluginIcon(plugin.icon) : LayoutGrid;
                  const isActive = activePlugin?.id === plugin.id;
                  return (
                    <button
                      key={plugin.id}
                      type="button"
                      title={title}
                      data-board-hub-entry={plugin.id}
                      onClick={() => {
                        openSessionSidebar(boardOccupantOf(plugin));
                        setOpen(false);
                      }}
                      className={cn(
                        "flex h-14 flex-col items-center justify-center gap-1 rounded-lg border px-0.5 transition-colors",
                        isActive
                          ? "border-primary/40 bg-primary/10 text-primary"
                          : "border-border/40 text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                      )}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      <span className="whitespace-nowrap text-[9px] font-medium leading-tight">
                        {title.length > 4 ? title.slice(0, 4) : title}
                      </span>
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
