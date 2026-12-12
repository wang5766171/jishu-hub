/**
 * 会话左侧栏（v0.9.3 需求10 收官刀①，chat-page 拆解）：项目卡/新建/菜单形式
 * 插件入口/搜索导航/会话列表（含右键菜单与流式/刷新态）整体组件化。
 * 页面经 props 注入数据与 handlers，交互语义零变化。
 *
 * v0.10.0 用户实测反馈轮：外壳与各行改用 components/sidebar 的共用件——与任务指挥台
 * 的左栏是同一副骨架，这里只决定放什么（空间名 / 新对话 / 会话列表）。
 *
 * v0.10.1 需求1 E-2：会话列表分区——置顶在前，其余按 今天 / 昨天 / 本周 / 更早（session-list-sections）；
 * 行的右键菜单里有「置顶 / 取消置顶」，置顶记在本机。
 *
 * v0.10.1 需求11：外面那层「常规会话」的标题去掉了（会话只有这一类），打开就是各个分区；右键可以
 * 「归档 / 取消归档」（归档的收在最后默认收起的「已归档」里，标记在档案库里）；右键 →「多选」进入多选态，
 * 勾完一键归档 / 取消归档 / 删除（规矩和长相在 components/sidebar/sidebar-multi-select）。
 */
import { useTranslation } from "react-i18next";
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  FolderOpen,
  GitBranch,
  ListChecks,
  LogIn,
  PanelLeftClose,
  Pencil,
  PictureInPicture2,
  Pin,
  RotateCw,
  Settings,
  SquarePen,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { invokeCommand } from "@/hooks/use-invoke";
import { streamStore } from "@/hooks/use-stream-store";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  SidebarActionsRow,
  SidebarCollapsedRail,
  SidebarEntriesBlock,
  SidebarHeaderBlock,
  SidebarIconButton,
  SidebarListPanel,
  SidebarListRow,
  SidebarPrimaryAction,
  SidebarRailActionButton,
  SidebarRailSearchButton,
  SidebarRowCheck,
  SidebarRowLight,
  SidebarSearchBox,
  SidebarTitleRow,
  WorkspaceSidebarRoot,
} from "@/components/sidebar/workspace-sidebar";
import {
  SidebarSelectionBar,
  splitByArchived,
  useSidebarSelection,
} from "@/components/sidebar/sidebar-multi-select";
import { openManagePage } from "@/lib/app-nav";
import { useSessionUnread } from "@/features/session-kernel/session-unread";
import { useSessionWaiting } from "@/features/session-kernel/session-waiting";
import { useEnabledSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { requestMenuPage } from "@/features/session-kernel/shell/menu-page";
import { composedPlugins, composedVersion, subscribeComposed } from "@/features/session-kernel/capabilities/composition/loader";
import { Zap } from "lucide-react";
// v0.10.1 需求1 E-2：会话列表的置顶与日期分区（分区、开合、键盘在 session-list-sections；置顶记在本机）。
import { SessionListSections, SessionPinMark, focusArchivedGroupHeader, focusSessionList, moveSessionToSection } from "@/components/sidebar/session-list-sections";
import { toggleSessionPin } from "@/components/sidebar/session-list-prefs";
import { formatRelativeTime, TerminalIcon } from "./chat-page-utils";
import { useToolNames } from "@/components/sessions/embedded-tools";
import { CommandCenterSidebarEntry } from "@/features/command-center/components/sidebar-entry";
import type { Project, Session, SessionSearchResult } from "@/types";

export interface ChatSidebarProps {
  currentProject: Project | null;
  projectDisplayName: string;
  projectId: string | null;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (v: boolean) => void;
  // 搜索
  searchQuery: string;
  setSearchQuery: (v: string) => void;
  showMessageSearchControls: boolean;
  messageSearchLabel: string;
  messageSearchTotal: number;
  requestMessageSearchNavigation: (direction: 1 | -1) => void;
  searchResults: SessionSearchResult[];
  // 会话列表
  displaySessions: Session[];
  /** 会话清单读到过没有（第一次读到之前是「还没读到」）。缺省当读到了。 */
  sessionsLoaded?: boolean;
  sessionNames: Record<string, string> | null;
  selectedSession: string | null;
  streamingSessionIds: readonly string[];
  refreshingSessionId: string | null;
  /**
   * 这是哪一份清单（项目 + 智能体）：换了就退出多选（v0.10.1 需求11）。侧栏收起也算换。
   * 不给就只跟着项目和侧栏开合走。
   */
  selectionScope?: string;
  canForkSession: boolean;
  canDeleteSession: boolean;
  forking: boolean;
  // 动作
  handleNewSession: () => void;
  handleRefresh: () => void | Promise<void>;
  /** 需求7 修1d：菜单形式插件入口（新对话下方，≤5）——点击=新会话预填
   *  该插件 [menu].prompt 发起。 */
  onLaunchMenuPlugin: (prompt: string) => void;
  /** v0.10.0 需求2（评审 S1）：侧栏的「任务指挥台」入口——点击打开指挥台
   *  （落到第一个需要你处理的任务）。缺省不显示入口。 */
  onOpenCommandCenter?: () => void;
  handleSelectSession: (sessionId: string) => void;
  /** v0.9.8 需求23 补充轮：「进入会话」——退出搜索并按平时的方式打开该会话（搜索结果行的双击 / 右键菜单）。 */
  onEnterSession: (sessionId: string) => void;
  handleFloatSession: (sessionId: string) => void;
  handleResumeSession: (sessionId: string) => void | Promise<void>;
  handleForkSession: (sessionId: string) => void | Promise<void>;
  handleDeleteSession: (sessionId: string) => void | Promise<void>;
  handleRefreshSession: (sessionId: string) => void | Promise<void>;
  setRenameOpen: (v: boolean) => void;
  /**
   * v0.10.1 需求11：归档 / 取消归档一批会话（右键单个和多选共用）。出了错由页面那边告诉人；
   * 这里拿到「这次改了几条」，一条都没改就留在多选态里。
   */
  onArchiveSessions: (sessionIds: string[], archived: boolean) => Promise<number>;
  /** v0.10.1 需求11：批量删除。确认框由页面那边问；返回真删掉了哪些（点了取消就是空）。 */
  handleDeleteSessions: (sessionIds: string[]) => Promise<{ deleted: string[] }>;
}

export function ChatSidebar(props: ChatSidebarProps) {
  // v0.9.6 补充⑨：会话未读快照（绿/红点）——选中会话即已读清除。
  const sessionUnread = useSessionUnread();
  // v0.10.1 需求1 C-8：哪个会话里有事等用户回答（黄点）。
  const sessionWaiting = useSessionWaiting();
  const {
    currentProject,
    projectDisplayName,
    projectId,
    sidebarCollapsed,
    setSidebarCollapsed,
    searchQuery,
    setSearchQuery,
    showMessageSearchControls,
    messageSearchLabel,
    messageSearchTotal,
    requestMessageSearchNavigation,
    searchResults,
    displaySessions,
    sessionsLoaded = true,
    sessionNames,
    selectedSession,
    streamingSessionIds,
    refreshingSessionId,
    selectionScope,
    canForkSession,
    canDeleteSession,
    forking,
    handleNewSession,
    handleRefresh,
    onLaunchMenuPlugin,
    onOpenCommandCenter,
    handleSelectSession,
    onEnterSession,
    handleFloatSession,
    handleResumeSession,
    handleForkSession,
    handleDeleteSession,
    handleDeleteSessions,
    handleRefreshSession,
    onArchiveSessions,
    setRenameOpen,
  } = props;
  const { t } = useTranslation();
  // v0.9.8 评审修复轮 R2：会话搜索把消息里的工具标签按显示名算进命中，显示名取自
  // 工具目录。侧栏常驻，目录在这里最早加载——会话没打开过也认得出标签。
  useToolNames();
  // v0.9.8 需求23 补充轮：搜索态下才有「进入会话」（双击结果行 / 右键菜单）；平时双击只是打开会话。
  const isSearching = searchQuery.trim().length > 0;

  // ── v0.10.1 需求11：归档与多选 ──
  /** 现在这一份清单里的行（搜索时就是搜出来的这些）：多选只在这些里面选。 */
  const displayedIds = useMemo(() => displaySessions.map((session) => session.id), [displaySessions]);
  const archivedIds = useMemo(
    () => new Set(displaySessions.filter((session) => session.archived).map((session) => session.id)),
    [displaySessions],
  );
  const selection = useSidebarSelection(
    sidebarCollapsed ? "collapsed" : `sessions:${selectionScope ?? projectId ?? "-"}`,
    displayedIds,
  );
  const [bulkBusy, setBulkBusy] = useState(false);
  /** 勾着的里面已归档的和没归档的各有几个：操作栏上的按钮据此写「归档」还是「取消归档」。 */
  const split = useMemo(() => splitByArchived(selection.selected, (id) => archivedIds.has(id)), [selection.selected, archivedIds]);
  const bulkArchiveLabel =
    split.plain === 0 && split.archived > 0 ? t("sessions.unarchive", "取消归档") : t("sessions.archive", "归档");
  /** 归档 / 取消归档一批：做完退出多选；一条都没改（出了错，页面那边已经告诉人）就留在多选态里。 */
  const archiveMany = async (ids: string[], archived: boolean) => {
    setBulkBusy(true);
    let changed = 0;
    try {
      changed = await onArchiveSessions(ids, archived);
    } finally {
      setBulkBusy(false);
    }
    if (changed > 0) {
      selection.exit();
      window.requestAnimationFrame(focusSessionList);
    }
  };
  /** 操作栏上那一个按钮：勾的全是已归档的 → 取消归档；否则归档其中没归档的那些（已经归档的不动）。 */
  const bulkArchive = () => {
    const ids = [...selection.selected];
    if (split.plain > 0) return archiveMany(ids.filter((id) => !archivedIds.has(id)), true);
    if (split.archived > 0) return archiveMany(ids, false);
    return Promise.resolve();
  };
  const bulkDelete = async () => {
    setBulkBusy(true);
    let deleted: string[] = [];
    try {
      deleted = (await handleDeleteSessions([...selection.selected])).deleted;
    } finally {
      setBulkBusy(false);
    }
    if (deleted.length > 0) {
      selection.exit();
      window.requestAnimationFrame(focusSessionList);
    }
  };
  /** 右键单个归档 / 取消归档：这一行会挪分区。归档的不替人展开「已归档」，焦点挪到它的标题上；
   * 取消归档的按置顶那一条的老规矩——落进去的分区要是收着的就展开，焦点跟过去。 */
  const archiveOne = async (session: Session) => {
    const changed = await onArchiveSessions([session.id], !session.archived);
    if (changed === 0) return;
    if (session.archived) {
      // 这时清单还是旧的（重读在后面）：按「这一条已经不归档」算它会落进哪个分区
      const next = displaySessions.map((other) => (other.id === session.id ? { ...other, archived: false } : other));
      moveSessionToSection(next, session.id);
    } else {
      window.requestAnimationFrame(focusArchivedGroupHeader);
    }
  };
  /** 收起来的「已归档」里有东西要看（没读的结果、等你处理、还在跑）：标题上点一个小圆点。 */
  const archivedHasActivity = displaySessions.some(
    (session) =>
      session.archived &&
      (sessionWaiting[session.id] || streamingSessionIds.includes(session.id) || sessionUnread[session.id]),
  );
  // v0.9.7 需求5 E3（Q12）：当前空间是默认工作空间时，左上角空间名旁展示
  // 「默认」徽标（判定单源在后端 is_default_workspace——与 E5 会话子目录共用）。
  const [isDefaultWorkspace, setIsDefaultWorkspace] = useState(false);
  const projectPathForBadge = currentProject?.path ?? null;
  useEffect(() => {
    let cancelled = false;
    if (!projectPathForBadge) {
      setIsDefaultWorkspace(false);
      return;
    }
    invokeCommand<boolean>("is_default_workspace", { path: projectPathForBadge })
      .then((result) => {
        if (!cancelled) setIsDefaultWorkspace(Boolean(result));
      })
      .catch(() => {
        if (!cancelled) setIsDefaultWorkspace(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectPathForBadge]);
  return (
    <WorkspaceSidebarRoot collapsed={sidebarCollapsed} mode="sessions">
      <SidebarHeaderBlock>
        {/* Project card */}
        {/* v0.7.3 需求2：项目切换移至输入区 footer（目录旁左右箭头），左上角仅展示项目名 */}
        <SidebarTitleRow
          icon={
            <FolderOpen
              className={cn("h-5 w-5 shrink-0 ml-1", currentProject ? "text-[var(--icon-folder)]" : "text-muted-foreground/40")}
            />
          }
          label={currentProject ? projectDisplayName : t("sessions.noProject")}
          labelTitle={currentProject ? projectDisplayName : undefined}
          muted={!currentProject}
          badge={isDefaultWorkspace ? t("sessions.defaultWorkspaceBadge") : null}
          badgeTitle={isDefaultWorkspace ? t("sessions.defaultWorkspaceBadge") : undefined}
        />
        {/* Actions */}
        <SidebarActionsRow>
          <SidebarPrimaryAction
            icon={<SquarePen className="h-3.5 w-3.5 shrink-0 text-[var(--icon-action)]" />}
            label={t("sessions.startNewChat")}
            title={projectId ? t("sessions.newSession") : t("sessions.selectProject")}
            onClick={handleNewSession}
            disabled={!projectId}
          />
          <SidebarIconButton title={t("sessions.refresh")} onClick={handleRefresh}>
            <RotateCw className="h-3.5 w-3.5" />
          </SidebarIconButton>
          <SidebarIconButton title={t("nav.collapseSidebar")} onClick={() => setSidebarCollapsed(true)}>
            <PanelLeftClose className="h-3.5 w-3.5" />
          </SidebarIconButton>
        </SidebarActionsRow>
        <SidebarEntriesBlock>
          {/* v0.10.0 需求2（评审 S1）：任务指挥台的带字入口，紧挨「新对话」、在菜单形式插件入口之上。 */}
          {onOpenCommandCenter && (
            <div className="mt-1 pb-0.5">
              <CommandCenterSidebarEntry onOpen={onOpenCommandCenter} />
            </div>
          )}
          <MenuPluginEntries onLaunch={onLaunchMenuPlugin} enabled={Boolean(projectId)} />
        </SidebarEntriesBlock>
        {/* Search */}
        <SidebarSearchBox value={searchQuery} onChange={setSearchQuery} placeholder={t("sessions.searchAll")}>
          {showMessageSearchControls && (
            <div className="absolute left-[calc(100%+0.42rem)] top-1/2 z-30 flex h-[2.55rem] -translate-y-1/2 overflow-hidden rounded-[12px] border border-l2 bg-background/95 shadow-[0_0.45rem_1.25rem_rgba(0,0,0,0.16)] backdrop-menu">
              <span className="flex min-w-[2.85rem] items-center justify-center px-[0.65rem] text-2xs font-medium tabular-nums text-muted-foreground leading-none">
                {messageSearchLabel}
              </span>
              <div className="flex h-full w-[1.55rem] flex-col border-l border-l1">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  disabled={messageSearchTotal === 0}
                  onClick={() => requestMessageSearchNavigation(-1)}
                  title={t("sessions.previousMatch")}
                  className="h-1/2 w-full rounded-none px-0 hover:bg-hover disabled:opacity-30"
                >
                  <ChevronUp className="size-[0.85rem]" strokeWidth={3} />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  disabled={messageSearchTotal === 0}
                  onClick={() => requestMessageSearchNavigation(1)}
                  title={t("sessions.nextMatch")}
                  className="h-1/2 w-full rounded-none border-t border-l1 px-0 hover:bg-hover disabled:opacity-30"
                >
                  <ChevronDown className="size-[0.85rem]" strokeWidth={3} />
                </Button>
              </div>
            </div>
          )}
        </SidebarSearchBox>
      </SidebarHeaderBlock>

      {/* 收起态的图标栏：展开（空间图标）/ 新对话 / 任务指挥台 / 搜索 / 管理 */}
      <SidebarCollapsedRail
        icon={
          <FolderOpen
            className={cn("h-4 w-4", currentProject ? "text-[var(--icon-folder)]" : "text-muted-foreground/40")}
          />
        }
        onExpand={() => setSidebarCollapsed(false)}
      >
        <SidebarRailActionButton
          onClick={handleNewSession}
          disabled={!projectId}
          title={projectId ? t("sessions.newSession") : t("sessions.selectProject")}
        >
          <SquarePen className="h-4 w-4 text-[var(--icon-action)]" />
        </SidebarRailActionButton>
        {onOpenCommandCenter && (
          <SidebarRailActionButton title={t("commandCenter.title")} onClick={onOpenCommandCenter}>
            <ClipboardList className="h-4 w-4" />
          </SidebarRailActionButton>
        )}
        <SidebarRailSearchButton onExpand={() => setSidebarCollapsed(false)} />
        <SidebarRailActionButton title={t("nav.config")} onClick={() => openManagePage()}>
          <Settings className="h-4 w-4" />
        </SidebarRailActionButton>
      </SidebarCollapsedRail>

      {/* Session list: expanded */}
      <SidebarListPanel>
        {/* v0.10.1 需求11：原来外面那层「常规会话 (N)」的标题去掉了（会话只有这一类），
            打开就是 置顶 / 今天 / 昨天 / 本周 / 更早，最下面是「已归档」。 */}
        {selection.active && (
          <SidebarSelectionBar
            count={selection.selected.size}
            allSelected={displayedIds.length > 0 && selection.selected.size === displayedIds.length}
            onToggleAll={selection.toggleAll}
            archiveLabel={bulkArchiveLabel}
            onArchive={() => void bulkArchive()}
            onDelete={canDeleteSession ? () => void bulkDelete() : undefined}
            onExit={selection.exit}
            busy={bulkBusy}
          />
        )}
        <SessionListSections
          sessions={displaySessions}
          selectedSession={selectedSession}
          searching={isSearching}
          selection={selection}
          loaded={sessionsLoaded}
          archivedBadge={
            archivedHasActivity ? (
              <span
                data-archived-activity=""
                title={t("sessions.archivedHasActivity", "里面有没读的结果、在等你处理或还在跑的会话")}
                className="ml-0.5 h-1.5 w-1.5 shrink-0 rounded-full bg-(--attention-waiting)"
              />
            ) : null
          }
        >
          {(session, pinned, rowProps) => {
            const isActive = session.id === selectedSession;
            const name = sessionNames?.[session.id] || session.display_name || session.id.slice(0, 8);
            const timeStr = session.last_active
              ? formatRelativeTime(session.last_active, t)
              : session.started_at
                ? formatRelativeTime(session.started_at, t)
                : null;
            const searchHit = searchResults.find((r: SessionSearchResult) => r.sessionId === session.id);
            // v0.8.0 需求5：该会话刷新中（右键/头部刷新）——行图标转圈 + 高亮，
            // 让「点击过了」在非选中会话上同样可感知。
            const rowRefreshing = refreshingSessionId === session.id;
            // v0.8.0 需求6：该会话正在流式输出（含后台输出）——行图标换为
            // 加载中动效，无需选中即可从列表分辨哪些会话仍在生成。
            const rowStreaming = streamingSessionIds.includes(session.id);
            const multi = selection.active;
            const checked = multi && selection.selected.has(session.id);
            return (
            <ContextMenu key={session.id}>
              <ContextMenuTrigger asChild>
                <SidebarListRow
                  {...rowProps}
                  selected={isActive}
                  onClick={() => (multi ? selection.toggle(session.id) : handleSelectSession(session.id))}
                  onDoubleClick={isSearching && !multi ? () => onEnterSession(session.id) : undefined}
                  leading={
                    multi ? (
                      /* v0.10.1 需求11：多选态里行首是勾选框（状态灯不显示）。勾没勾由按钮的 aria-pressed 说 */
                      <SidebarRowCheck checked={checked} />
                    ) : rowRefreshing ? (
                      <RotateCw className="h-3 w-3 shrink-0 animate-spin text-[var(--icon-action)]" />
                    ) : sessionWaiting[session.id] ? (
                      /* v0.10.1 需求1 C-8：这个会话里有事等你回答（权限审批 / 智能体的提问）= 黄点，
                         比「进行中」的蓝点要紧——回合正卡在你这儿；正在看的会话也点着。点这一行就到那个会话。 */
                      <SidebarRowLight kind="waiting" title={t("sessions.waitingOnYou", "有事项等你处理")} />
                    ) : rowStreaming ? (
                      /* v0.9.6 补充⑨：进行中=蓝色呼吸点（原加载动效改统一灯语言） */
                      <SidebarRowLight kind="running" />
                    ) : !isActive && sessionUnread[session.id] ? (
                      /* 补充⑫（2026-11-07 用户裁决）：未读绿/红点统一移到行首
                         （原在标题后，与进行中蓝点位置不一致）；行首三态互斥——
                         流式蓝呼吸 / 未读绿红 / 空闲占位，宽度恒定。 */
                      <SidebarRowLight
                        kind={sessionUnread[session.id] === "failed" ? "unread-failed" : "unread-done"}
                        title={sessionUnread[session.id] === "failed" ? t("sessions.unreadFailed", "有失败结果未读") : t("sessions.unreadDone", "有完成结果未读")}
                      />
                    ) : (
                      /* 补充⑩（2026-11-06 用户裁决）：空闲态去掉气泡图标——
                         保留固定占位（与呼吸点同尺寸），状态圆点更突出且行宽不跳 */
                      <SidebarRowLight kind="none" />
                    )
                  }
                  title={name}
                  trailing={
                    <>
                      {/* v0.10.1 需求1 E-2：置顶的行带一枚图钉。排在标题后面、不给读屏念——行的名字还是「标题 时间」 */}
                      {pinned && <SessionPinMark />}
                      {/* v0.10.1 需求11：搜索结果不分分区，归档的行在这里带一个小标 */}
                      {isSearching && session.archived && (
                        <span
                          data-session-archived=""
                          className="shrink-0 rounded-full border border-l3 px-1.5 py-0.5 text-2xs leading-none text-muted-foreground"
                        >
                          {t("sessions.groupArchived", "已归档")}
                        </span>
                      )}
                      {searchHit ? (
                        <span className="shrink-0 rounded-full bg-primary/20 text-primary-ink px-1.5 py-0.5 text-2xs font-medium leading-none">
                          {searchHit.matchCount}
                        </span>
                      ) : timeStr ? (
                        <span className={cn(
                          "text-2xs shrink-0 tabular-nums",
                          isActive ? "text-accent-foreground/40" : "text-muted-foreground/40"
                        )}>{timeStr}</span>
                      ) : null}
                    </>
                  }
                  /* v0.9.8 需求23 补充轮：行高等于字号 + 超出隐藏，裁切线就是行框底边，比字形的
                     实际高度矮——字的下沿会被裁掉（微软雅黑带下伸的字母 p/j/g/y、部分汉字；150% 缩放
                     下肉眼可见）。裁切盒子底部留 2 像素；侧栏里同一写法的 6 处都留了。 */
                  secondLine={searchHit && searchHit.previewText ? searchHit.previewText : undefined}
                  secondLineLines={2}
                />
              </ContextMenuTrigger>
              <ContextMenuContent>
                {multi ? (
                  /* v0.10.1 需求11：多选态里右键只列对已勾的这些生效的三项，后面跟数量 */
                  <>
                    {split.plain > 0 && (
                      <ContextMenuItem onClick={() => void archiveMany([...selection.selected].filter((id) => !archivedIds.has(id)), true)}>
                        <Archive className="h-3.5 w-3.5 mr-2" />
                        {t("sessions.archiveCount", "归档 {{count}} 项", { count: split.plain })}
                      </ContextMenuItem>
                    )}
                    {split.archived > 0 && (
                      <ContextMenuItem onClick={() => void archiveMany([...selection.selected], false)}>
                        <ArchiveRestore className="h-3.5 w-3.5 mr-2" />
                        {t("sessions.unarchiveCount", "取消归档 {{count}} 项", { count: split.archived })}
                      </ContextMenuItem>
                    )}
                    {canDeleteSession && (
                      <ContextMenuItem onClick={() => void bulkDelete()}>
                        <Trash2 className="h-3.5 w-3.5 mr-2 text-(--state-err-ink)" />
                        {t("sessions.deleteCount", "删除 {{count}} 项", { count: selection.selected.size })}
                      </ContextMenuItem>
                    )}
                  </>
                ) : (
                  <>
                    {/* v0.10.1 需求1 E-2：置顶 / 取消置顶。置顶的会话排在列表最前面的「置顶」分区里。
                        点了以后这一行会挪到别的分区（按钮重新挂上）：把焦点跟过去，键盘操作不至于掉到页面上；
                        落进去的那个分区要是收着的，连焦点一起把它展开（v0.10.1 评审 ⑳）。 */}
                    <ContextMenuItem
                      onClick={() => {
                        toggleSessionPin(session.id);
                        moveSessionToSection(displaySessions, session.id);
                      }}
                    >
                      <Pin className={cn("h-3.5 w-3.5 mr-2", pinned && "fill-current")} />
                      {pinned ? t("sessions.unpin") : t("sessions.pin")}
                    </ContextMenuItem>
                    {/* v0.10.1 需求11：归档 / 取消归档。归档只是清单上的一个标记，会话照常能看能聊。 */}
                    <ContextMenuItem onClick={() => void archiveOne(session)}>
                      {session.archived ? (
                        <ArchiveRestore className="h-3.5 w-3.5 mr-2" />
                      ) : (
                        <Archive className="h-3.5 w-3.5 mr-2" />
                      )}
                      {session.archived ? t("sessions.unarchive", "取消归档") : t("sessions.archive", "归档")}
                    </ContextMenuItem>
                    {isSearching && (
                      <ContextMenuItem onClick={() => onEnterSession(session.id)}>
                        <LogIn className="h-3.5 w-3.5 mr-2" />
                        {t("sessions.enterSession")}
                      </ContextMenuItem>
                    )}
                    <ContextMenuItem onClick={() => handleFloatSession(session.id)}>
                      <PictureInPicture2 className="h-3.5 w-3.5 mr-2" />
                      {t("sessions.float", "悬浮窗口")}
                    </ContextMenuItem>
                    <ContextMenuItem onClick={() => handleResumeSession(session.id)}>
                      <TerminalIcon className="h-3.5 w-3.5 mr-2" />
                      {t("sessions.openTerminal")}
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem onClick={() => { handleSelectSession(session.id); setRenameOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5 mr-2" />
                      {t("sessions.rename")}
                    </ContextMenuItem>
                    {canForkSession && (
                      <ContextMenuItem
                        disabled={forking || streamStore.isStreaming(session.id)}
                        onClick={() => void handleForkSession(session.id)}
                      >
                        <GitBranch className="h-3.5 w-3.5 mr-2" />
                        {t("sessions.fork", "创建分支")}
                      </ContextMenuItem>
                    )}
                    {canDeleteSession && (
                      <ContextMenuItem onClick={() => void handleDeleteSession(session.id)}>
                        <Trash2 className="h-3.5 w-3.5 mr-2 text-(--state-err-ink)" />
                        {t("sessions.delete")}
                      </ContextMenuItem>
                    )}
                    <ContextMenuItem
                      disabled={streamStore.hasState(session.id) || refreshingSessionId === session.id}
                      onClick={() => void handleRefreshSession(session.id)}
                    >
                      <RotateCw className={cn("h-3.5 w-3.5 mr-2", refreshingSessionId === session.id && "animate-spin")} />
                      {t("sessions.refreshSession", "刷新会话")}
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    {/* v0.10.1 需求11：进多选的唯一入口（用户裁决 D36 乙）；进去以后这一行已经勾上 */}
                    <ContextMenuItem onClick={() => selection.enter(session.id)}>
                      <ListChecks className="h-3.5 w-3.5 mr-2" />
                      {t("sessions.multiSelect", "多选")}
                    </ContextMenuItem>
                  </>
                )}
              </ContextMenuContent>
            </ContextMenu>
            );
          }}
        </SessionListSections>
      </SidebarListPanel>

      {/* Collapsed: empty body */}
      <div className={cn("flex-1", !sidebarCollapsed && "hidden")} />
    </WorkspaceSidebarRoot>
  );
}


/** 需求7 修1d：菜单形式插件入口——启用中的 [menu] 声明组合插件（≤5，
 * 保存期已校验上限，此处只渲染）。点击 = 新会话预填该插件的 prompt。 */
function MenuPluginEntries({
  onLaunch,
  enabled,
}: {
  onLaunch: (prompt: string) => void;
  enabled: boolean;
}) {
  const { t } = useTranslation();
  const enabledIds = useEnabledSessionPlugins();
  const composedRev = useSyncExternalStore(subscribeComposed, composedVersion, () => 0);
  const entries = useMemo(() => {
    // 描述符透传 [menu] 段（engine 装配）；与启用集取交集。
    // 二十二轮（用户裁决 2026-11-15）：菜单件带面板挂载（dock/sidebar）
    // → 点击**直接打开独立面板**（requestPanelActivation 通道，能力中心
    // 同款调度）；纯菜单件维持原语义（新会话预填 prompt）。
    return composedPlugins()
      .filter((p) => p.menu && enabledIds.has(p.id))
      .slice(0, 5)
      .map((p) => ({
        id: p.id,
        label: p.menu!.label,
        prompt: p.menu!.prompt,
        // 二十二轮：menu 挂载件（代码实现的独立页面）点击开页；
        // 纯 [menu] 件维持预填开会话（需求7 修1d 原语义兼容）。
        hasPage: p.mounts.some((m) => m.kind === "menu"),
      }));
    // composedRev 进依赖：清单装载/启停变化后重算。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabledIds, composedRev]);
  if (entries.length === 0) return null;
  return (
    <div className="mt-1 space-y-0.5 pb-2">
      {entries.map((e) => (
        <button
          key={e.id}
          type="button"
          disabled={!enabled}
          onClick={() => {
            if (!enabled) return;
            if (e.hasPage) {
              requestMenuPage(e.id);
              return;
            }
            onLaunch(e.prompt);
          }}
          className={cn(
            // 与上方「新对话」按钮、列表里的行同一套几何（32px 行、圆角 10px、图标 3.5）。
            "flex h-(--row-h) w-full items-center gap-2.5 rounded-md pl-2.5 pr-2 text-xs transition-fast",
            enabled
              ? "text-foreground/80 hover:bg-hover"
              : "opacity-40 cursor-not-allowed"
          )}
          title={e.hasPage ? `${e.label}${t("plugins.menuOpenPage", "（打开页面）")}` : e.label}
        >
          <Zap className="h-3.5 w-3.5 shrink-0 text-[var(--icon-action)]" />
          <span className="truncate leading-none pt-[1px] pb-[2px]">{e.label}</span>
        </button>
      ))}
    </div>
  );
}
