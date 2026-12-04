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
 *   「都开在右侧栏」）。产物中心（会话页那一个）也在其中：看板上点一个产物 = 在这里打开它
 *   （`useBoardArtifactCenter`），不另做一套预览。
 * 一次只显示一个住户；「会话」页签里那套会话页自己的侧边栏面板（产物中心等）与本侧共用同一个位置
 * （同一个壳层状态）。看板与「会话」页签里这一栏都在。
 *
 * 这里是指挥台自己的特性目录：谁能在看板上开、怎么开由这里决定；会话内核只提供描述符上的声明
 * （`taskBoard`）与公共外壳（架构文档 §8.2 / §8.4：宿主通用，任务不进内核）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Bell, LayoutGrid, Settings } from "lucide-react";
import { RightSidebar, RightSidebarCapsule } from "@/components/sidebar/right-sidebar";
import { cn } from "@/lib/utils";
import { resolvePluginIcon } from "@/components/ui/icon-picker";
import { buildOverlayPluginContext } from "@/features/session-kernel/plugins/hub-capabilities";
import { devLog } from "@/lib/dev-log";
import { ARTIFACTS_PLUGIN_ID, previewArtifact } from "@/features/session-kernel/plugins/builtin/artifacts";
import { listSessionPlugins, useEnabledSessionPlugins } from "@/features/session-kernel/plugins/registry";
import {
  dockPanelsOf,
  sidebarPanelsOf,
  type ArtifactFilesLabels,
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
import { openCommandCenterSettings } from "../open-settings";
import { taskArtifactFiles, taskArtifactOwner, useTaskArtifactsContext } from "../use-task-artifacts";
import { AttentionPanel, useAttentionCount } from "./attention-panel";
import type { OpenSessionFn } from "./step-actions";

/** 「需要你处理」作为右侧栏住户的 id（不是插件）。 */
export const ATTENTION_SIDEBAR_ID = "command-center.attention";

/** 看板上交给产物中心的清单文案：这批产物是「任务」的（键在 `sessionPlugins.artifacts` 下；键没登记时显示原话）。 */
const TASK_ARTIFACT_LABELS: ArtifactFilesLabels = {
  listKey: "sessionPlugins.artifacts.taskFiles",
  listFallback: "任务产出",
  emptyKey: "sessionPlugins.artifacts.noFilesTask",
  emptyFallback: "这个任务还没有产出文件",
};

/**
 * 看板右上角这一排（能力中心、设置）浮在主区的哪个位置：贴主区右上角，和任务详情第一行的操作按钮
 * （重新分派 / 取消任务，`task-detail.tsx`：看板根 `py-4`，按钮高 `h-8`）中心对齐——用户 2026-12-04：
 * 「任务指挥台的能力中心位置没有贴右上角」。此前按装包后第五轮反馈「和会话页相同的位置」补了 44px
 * （会话页的按钮在会话头下面），结果比详情第一行低了一截、悬在中间。
 * 偏移跟着根字号走、不写死像素：这台机器上根字号 15px，top-4 是 15px。画这一层的地方在 `main.tsx`
 * （不随内容滚动、不跟着内容列走）。真实像素对齐由场景包 FB-26 量。
 */
export const BOARD_HUB_POSITION_CLASS = "right-2 top-4";

/**
 * 主区不够宽时，看板的内容列要让出能力中心这一排（评审修复）：这一排浮在主区右上角，内容列居中、
 * 最宽 `max(820px, 70%)`——主区越窄，列的右缘离主区右缘越近，窄到一定程度就和详情第一行右端的
 * 操作按钮（取消任务 / 删除任务）叠在一起（1440 宽的窗口开着右侧栏时实测叠上了）。
 * 做法：主区（= 看板根这个容器）不到「820px + 34rem」时，内容列顶部多留 2.5rem，第一行落到这一排下面。
 * 这个数是算出来的，并且跟着根字号走（设置里字号有 15 / 19 / 23 / 27px 几档，这一排的宽度全是 rem，
 * 列的 820px 不随字号变）：
 * - 列右缘到主区右缘的距离 = `(主区宽 − 列宽) / 2 + 1rem`，列宽 820px 时 = `(主区宽 − 820px) / 2 + 1rem`；
 * - 要让开的是这一排的宽度 + 离右缘 0.5rem + 0.5rem 间隙：最宽是收起成的胶囊 11rem + 0.5rem 间距 +
 *   两个按钮 4rem + 0.5rem 间距 = 16rem，加起来 17rem；
 * - 即 `(主区宽 − 820px) / 2 ≥ 16rem` → 主区宽 ≥ 820px + 32rem，取 34rem 留一点余量
 *  （15px 字号下是 1330px）。按最宽算、不按「有没有胶囊」分档：胶囊一出一收，内容不会上下跳。
 * 让出的量 = 这一排的下沿（1rem + 2rem）+ 0.5rem 间隙 − 看板根自己的上内边距 1rem = 2.5rem。
 * （列宽到 70% 那一档要主区 2733px 以上，那时列右缘离主区右缘 0.15 × 2733px ≈ 410px，远够。）
 */
export const BOARD_HUB_CLEAR_CLASS = "@max-[calc(820px_+_34rem)]:pt-10";

/** 这排按钮共用的外观（30px 见方、和会话页能力中心按钮同款）。 */
const BOARD_HUB_BUTTON_CLASS =
  "relative flex h-8 w-8 items-center justify-center rounded-lg border border-border/60 bg-background/90 shadow-sm backdrop-blur transition-colors text-muted-foreground hover:text-foreground";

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
 * 看板上的产物中心入口：开的就是会话页那一个产物中心面板（用户 2026-12-04：「应该将会话的产物中心引进来
 * 进行使用，不要单独实现」）。点产物列表里的一个文件 = 在右侧栏里打开产物中心、先看这个文件；
 * 不给文件 = 打开看这个任务的全部产物。产物中心插件停用着（或没选中任务）时是 null——那时看板的
 * 产物区不提供预览。
 */
export function useBoardArtifactCenter(): ((file: string | null) => void) | null {
  const enabled = useEnabledSessionPlugins();
  const cc = useCommandCenter();
  const taskId = cc.detail?.task.id ?? null;
  const plugin = useMemo(
    () => boardPluginsOf(enabled).find((p) => p.id === ARTIFACTS_PLUGIN_ID) ?? null,
    [enabled],
  );
  return useMemo(() => {
    if (plugin === null || taskId === null) return null;
    const occupant = boardOccupantOf(plugin);
    return (file: string | null) => {
      // 先定看哪个文件再开面板：面板挂上来时预览已经归这个任务，直接落到标签上。
      if (file !== null) previewArtifact(taskArtifactOwner(taskId), file);
      openSessionSidebar(occupant);
    };
  }, [plugin, taskId]);
}

/**
 * 看板上打开的会话插件拿到的上下文：看板上没有会话——会话面的数据是空快照、命令是空操作，
 * 只有 `hub` 全局面是真的（同应用浮层形态；插件编写技能 API.md「六」）。面板不能只靠会话数据取数。
 * 例外两处（v0.10.0，用户：「应该将会话的产物中心引进来进行使用，不要单独实现」）：
 * - `artifactFiles`：给了就把这批文件交给产物中心列出来（当前任务的产物，调用方算好）；
 * - `closePanel`：面板自己要关（产物中心关掉最后一个标签）= 收掉右侧栏。
 */
export function buildBoardPluginContext(
  artifactFiles: SessionKernelContext["artifactFiles"] = null,
): SessionKernelContext {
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
    artifactFiles,
    scrollToTurn: noop,
    searchMessages: () => [],
    scrollToMessage: noop,
    insertToComposer: noop,
    switchSession: noop,
    openFileViewer: noop,
    openPanel: noop,
    closePanel: closeSessionSidebar,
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
  // 看板上打开的产物中心列的是当前任务的产物（同一份读取，和看板的产物区共用）。
  const { groups: artifactGroups } = useTaskArtifactsContext();
  const artifactFiles = useMemo(
    () =>
      taskId !== null
        ? {
            owner: taskArtifactOwner(taskId),
            files: taskArtifactFiles(artifactGroups),
            // 清单上的两句由这边给：这批产物是任务的，产物中心自己不知道、也不写死。
            labels: TASK_ARTIFACT_LABELS,
          }
        : null,
    [taskId, artifactGroups],
  );
  const boardCtx = useMemo(() => buildBoardPluginContext(artifactFiles), [artifactFiles]);

  // 「需要你处理」的住户信息：条数变了就更新角标（只有它正开着才会被写进去）。
  const attention = attentionOccupantOf(count);
  useEffect(() => {
    updateSessionSidebarOccupant(attention);
  }, [count]);

  // 自动打开：选中的任务有要处理的事、右侧栏空着（或正开着它）→ 打开并展开。人把这一栏收起过的，
  // 这个任务期间不再自己弹开；换一个任务重新算。没有要处理的事了 → 关掉。
  const collapsedByUserFor = useRef<string | null>(null);
  // 正在新建（没选任务：「会话」页签是新会话页、「看板」页签是新建表单）时不摆「需要你处理」：这时本来就没有选中的
  // 任务，这一栏没有内容——开着的、人收起成的胶囊都收掉，表单才有整幅宽度（装包后第五轮回归 CC-10 时量出来的：
  // 以前它自动开着，表单被挤成一栏）。「给哪个任务收起的」照旧记着：回到那个任务时不自己弹开，把胶囊摆回来。
  //（第八轮反馈第 4 条起「新建」= 什么都不选：不收的话新会话页上会留一个不属于任何任务、角标是 0 的胶囊。）
  const creating = cc.selectedTaskId === null;
  // 「新建期间把胶囊收掉了，还没摆回去」：回到任务、它的事到了（条数 > 0）那一刻才摆——刚点回来时详情还在读，
  // 条数先是 0。只在右侧栏空着时摆：人开着别的面板，不能被它顶掉。
  const capsuleToRestoreRef = useRef(false);
  useEffect(() => {
    if (creating) {
      capsuleToRestoreRef.current = true;
      if (sidebar.openId === ATTENTION_SIDEBAR_ID) closeSessionSidebar();
      return;
    }
    if (count > 0) {
      const restoreCapsule = capsuleToRestoreRef.current && sidebar.openId === null;
      capsuleToRestoreRef.current = false;
      if (collapsedByUserFor.current === taskId) {
        if (restoreCapsule) {
          openSessionSidebar(attention);
          collapseSessionSidebar();
        }
        return;
      }
      if (sidebar.openId === null || sidebar.openId === ATTENTION_SIDEBAR_ID) {
        openSessionSidebar(attention);
      }
    } else if (sidebar.openId === ATTENTION_SIDEBAR_ID) {
      closeSessionSidebar();
    }
    // attention 每次渲染是新对象，不进依赖：只在条数 / 任务 / 开着谁 / 是否在新建变化时跑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creating, count, taskId, sidebar.openId]);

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
 * 看板右上角这一排（只画在看板上；「会话」页签里那套会话页有自己的）：
 * - 设置：直达插件中心「任务指挥台」卡的设置（v0.10.0 一页纸批注第 5 条，用户：「任务指挥台看板增加设置
 *   按钮，点击之后跳转到插件中心进行设置」）；
 * - 能力中心：收起中的右侧栏住户在这里显示胶囊；按钮弹出能在看板上打开的插件清单，点开一个 = 在右侧栏打开。
 *   按钮上不再报「还有几件要处理」——旁边的胶囊和标题栏的任务条已经报了，同一件事不在一处以上重复
 *   （用户 2026-12-04：「很多重复信息显示，比如标题，需要你处理，这些优化下，不要重复显示」）。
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
  const attentionOpen = sidebar.openId === ATTENTION_SIDEBAR_ID;
  const attentionTitle = t("commandCenter.attention.title", "需要你处理");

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
      <button
        type="button"
        title={t("commandCenter.settings.title")}
        aria-label={t("commandCenter.settings.title")}
        data-board-settings-button=""
        onClick={openCommandCenterSettings}
        className={BOARD_HUB_BUTTON_CLASS}
      >
        <Settings className="h-4 w-4" />
      </button>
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
          className={cn(
            BOARD_HUB_BUTTON_CLASS,
            activePlugin && "border-primary/40 bg-primary/10 text-primary"
          )}
        >
          <ActiveIcon className="h-4 w-4" />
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
