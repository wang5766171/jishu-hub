/**
 * 会话列表的一行（v0.10.2 需求10 第二层）：由 chat-sidebar 的行渲染抽出、`memo` 包装。
 * 列表数据行级补丁时其余行的 session 引用不变、数据 props 都是原始值 → memo 挡住重渲染，
 * 一行变了别的行不重画。渲染输出与抽出前逐字节一致（DOM 结构、类名、锚点都不变）。
 *
 * 行上可触发的动作经 `actions`（ref）调用：引用稳定、闭包永远最新（chat-sidebar 每次渲染
 * 同步一次）——直接当 props 传的话每次渲染都是新函数引用，memo 就拦不住了。
 */
import { useTranslation } from "react-i18next";
import { memo, type RefObject } from "react";
import {
  Archive,
  ArchiveRestore,
  GitBranch,
  ListChecks,
  LogIn,
  Pencil,
  PictureInPicture2,
  Pin,
  RotateCw,
  Trash2,
} from "lucide-react";
import { streamStore } from "@/hooks/use-stream-store";
import { cn } from "@/lib/utils";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  SidebarListRow,
  SidebarRowCheck,
  SidebarRowLight,
} from "@/components/sidebar/workspace-sidebar";
import { SessionPinMark } from "@/components/sidebar/session-list-sections";
import { TerminalIcon } from "./chat-page-utils";
import type { Session } from "@/types";

/**
 * 行上可触发的动作。ChatSidebar 每次渲染把它们同步进一个 ref（引用稳定、闭包永远最新），
 * 行组件经 ref 调用——如果直接当 props 传，每次渲染都是新函数引用，行的 memo 就拦不住
 * 别的行的重渲染了。
 */
export interface SessionRowActions {
  /** 点行：多选态是勾/不勾，平时是打开这个会话。 */
  rowClick: (sessionId: string) => void;
  /** 搜索态下进入会话（双击 / 右键菜单）。 */
  enterSession: (sessionId: string) => void;
  /** 置顶 / 取消置顶（含把焦点跟到落进去的分区）。 */
  togglePin: (sessionId: string) => void;
  /** 归档 / 取消归档（右键单个）。 */
  archiveOne: (session: Session) => void;
  floatSession: (sessionId: string) => void;
  resumeSession: (sessionId: string) => void;
  /** 重命名（先打开这个会话再弹重命名框）。 */
  rename: (sessionId: string) => void;
  fork: (sessionId: string) => void;
  remove: (sessionId: string) => void;
  refresh: (sessionId: string) => void;
  /** 进入多选态（右键菜单「多选」）：进去以后这一行已勾上。 */
  enterMulti: (sessionId: string) => void;
  /** 多选态右键菜单：归档已勾的里面没归档的那些 / 取消归档已勾的里面归档了的 / 删除已勾的整批。 */
  bulkArchiveSelected: () => void;
  bulkUnarchiveSelected: () => void;
  bulkDeleteSelected: () => void;
}

export interface SessionSidebarRowProps {
  session: Session;
  pinned: boolean;
  tabIndex: number;
  selected: boolean;
  /** 行名（sessionNames 优先，回退 display_name、会话号前 8 位）。按值传——memo 才挡得住。 */
  name: string;
  /** 行尾时间（无活跃与开始时间为 null）。 */
  timeStr: string | null;
  /** 搜索命中：命中数与预览文本按值传（无命中都是 null）。 */
  hitCount: number | null;
  hitPreview: string | null;
  refreshing: boolean;
  streaming: boolean;
  waiting: boolean;
  /** 未读灯："failed" 红点 / "done" 绿点；不亮为 null（正看着的会话不亮）。 */
  unread: "failed" | "done" | null;
  multi: boolean;
  checked: boolean;
  canForkSession: boolean;
  canDeleteSession: boolean;
  forking: boolean;
  isSearching: boolean;
  /** 多选态右键菜单的三个数量（v0.10.1 需求11：归档已勾里没归档的 / 取消归档已勾里归档了的 / 删除已勾的整批）。 */
  plainCount: number;
  archivedCount: number;
  totalCount: number;
  actions: RefObject<SessionRowActions | null>;
}

export const SessionSidebarRow = memo(function SessionSidebarRow({
  session,
  pinned,
  tabIndex,
  selected,
  name,
  timeStr,
  hitCount,
  hitPreview,
  refreshing,
  streaming,
  waiting,
  unread,
  multi,
  checked,
  canForkSession,
  canDeleteSession,
  forking,
  isSearching,
  plainCount,
  archivedCount,
  totalCount,
  actions,
}: SessionSidebarRowProps) {
  const { t } = useTranslation();
  const searchHit = hitCount != null || hitPreview != null;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <SidebarListRow
          tabIndex={tabIndex}
          data-session-id={session.id}
          aria-pressed={multi ? checked : undefined}
          selected={selected}
          onClick={() => actions.current?.rowClick(session.id)}
          onDoubleClick={isSearching && !multi ? () => actions.current?.enterSession(session.id) : undefined}
          leading={
            multi ? (
              /* v0.10.1 需求11：多选态里行首是勾选框（状态灯不显示）。勾没勾由按钮的 aria-pressed 说 */
              <SidebarRowCheck checked={checked} />
            ) : refreshing ? (
              /* v0.8.0 需求5：该会话刷新中（右键/头部刷新）——行图标转圈 + 高亮 */
              <RotateCw className="h-3 w-3 shrink-0 animate-spin text-[var(--icon-action)]" />
            ) : waiting ? (
              /* v0.10.1 需求1 C-8：这个会话里有事等你回答（权限审批 / 智能体的提问）= 黄点，
                 比「进行中」的蓝点要紧——回合正卡在你这儿；正在看的会话也点着。点这一行就到那个会话。 */
              <SidebarRowLight kind="waiting" title={t("sessions.waitingOnYou", "有事项等你处理")} />
            ) : streaming ? (
              /* v0.9.6 补充⑨：进行中=蓝色呼吸点（原加载动效改统一灯语言） */
              <SidebarRowLight kind="running" />
            ) : unread ? (
              /* 补充⑫（2026-11-07 用户裁决）：未读绿/红点统一移到行首（原在标题后，与进行中蓝点
                 位置不一致）；行首三态互斥——流式蓝呼吸 / 未读绿红 / 空闲占位，宽度恒定。 */
              <SidebarRowLight
                kind={unread === "failed" ? "unread-failed" : "unread-done"}
                title={unread === "failed" ? t("sessions.unreadFailed", "有失败结果未读") : t("sessions.unreadDone", "有完成结果未读")}
              />
            ) : (
              /* 补充⑩（2026-11-06 用户裁决）：空闲态去掉气泡图标——保留固定占位（与呼吸点同尺寸），
                 状态圆点更突出且行宽不跳 */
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
                  {hitCount}
                </span>
              ) : timeStr ? (
                <span className={cn(
                  "text-2xs shrink-0 tabular-nums",
                  selected ? "text-accent-foreground/40" : "text-muted-foreground/40",
                )}>{timeStr}</span>
              ) : null}
            </>
          }
          /* v0.9.8 需求23 补充轮：行高等于字号 + 超出隐藏，裁切线就是行框底边，比字形的
             实际高度矮——字的下沿会被裁掉（微软雅黑带下伸的字母 p/j/g/y、部分汉字；150% 缩放
             下肉眼可见）。裁切盒子底部留 2 像素；侧栏里同一写法的 6 处都留了。 */
          secondLine={hitPreview != null && hitPreview !== "" ? hitPreview : undefined}
          secondLineLines={2}
        />
      </ContextMenuTrigger>
      <ContextMenuContent>
        {multi ? (
          /* v0.10.1 需求11：多选态里右键只列对已勾的这些生效的三项，后面跟数量 */
          <MultiSelectMenuItems
            plainCount={plainCount}
            archivedCount={archivedCount}
            totalCount={totalCount}
            actions={actions}
            canDeleteSession={canDeleteSession}
          />
        ) : (
          <SingleRowMenuItems
            session={session}
            pinned={pinned}
            actions={actions}
            canForkSession={canForkSession}
            canDeleteSession={canDeleteSession}
            forking={forking}
            isSearching={isSearching}
            refreshing={refreshing}
          />
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
});

/** 多选态的右键菜单（v0.10.1 需求11）：三项都是对已勾的整批生效，后面跟数量。 */
function MultiSelectMenuItems({
  plainCount,
  archivedCount,
  totalCount,
  actions,
  canDeleteSession,
}: {
  plainCount: number;
  archivedCount: number;
  totalCount: number;
  actions: RefObject<SessionRowActions | null>;
  canDeleteSession: boolean;
}) {
  const { t } = useTranslation();
  return (
    <>
      {plainCount > 0 && (
        <ContextMenuItem onClick={() => void actions.current?.bulkArchiveSelected()}>
          <Archive className="h-3.5 w-3.5 mr-2" />
          {t("sessions.archiveCount", "归档 {{count}} 项", { count: plainCount })}
        </ContextMenuItem>
      )}
      {archivedCount > 0 && (
        <ContextMenuItem onClick={() => void actions.current?.bulkUnarchiveSelected()}>
          <ArchiveRestore className="h-3.5 w-3.5 mr-2" />
          {t("sessions.unarchiveCount", "取消归档 {{count}} 项", { count: archivedCount })}
        </ContextMenuItem>
      )}
      {canDeleteSession && (
        <ContextMenuItem onClick={() => void actions.current?.bulkDeleteSelected()}>
          <Trash2 className="h-3.5 w-3.5 mr-2 text-(--state-err-ink)" />
          {t("sessions.deleteCount", "删除 {{count}} 项", { count: totalCount })}
        </ContextMenuItem>
      )}
    </>
  );
}

/** 平时的右键菜单：置顶 / 归档 / 进入 / 悬浮 / 终端 / 重命名 / 分支 / 删除 / 刷新 / 多选。 */
function SingleRowMenuItems({
  session,
  pinned,
  actions,
  canForkSession,
  canDeleteSession,
  forking,
  isSearching,
  refreshing,
}: {
  session: Session;
  pinned: boolean;
  actions: RefObject<SessionRowActions | null>;
  canForkSession: boolean;
  canDeleteSession: boolean;
  forking: boolean;
  isSearching: boolean;
  refreshing: boolean;
}) {
  const { t } = useTranslation();
  const streamingThis = streamStore.isStreaming(session.id);
  return (
    <>
      {/* v0.10.1 需求1 E-2：置顶 / 取消置顶。置顶的会话排在列表最前面的「置顶」分区里。
          点了以后这一行会挪到别的分区（按钮重新挂上）：把焦点跟过去，键盘操作不至于掉到页面上；
          落进去的那个分区要是收着的，连焦点一起把它展开（v0.10.1 评审 ⑳）。 */}
      <ContextMenuItem onClick={() => actions.current?.togglePin(session.id)}>
        <Pin className={cn("h-3.5 w-3.5 mr-2", pinned && "fill-current")} />
        {pinned ? t("sessions.unpin") : t("sessions.pin")}
      </ContextMenuItem>
      {/* v0.10.1 需求11：归档 / 取消归档。归档只是清单上的一个标记，会话照常能看能聊。 */}
      <ContextMenuItem onClick={() => void actions.current?.archiveOne(session)}>
        {session.archived ? <ArchiveRestore className="h-3.5 w-3.5 mr-2" /> : <Archive className="h-3.5 w-3.5 mr-2" />}
        {session.archived ? t("sessions.unarchive", "取消归档") : t("sessions.archive", "归档")}
      </ContextMenuItem>
      {isSearching && (
        <ContextMenuItem onClick={() => actions.current?.enterSession(session.id)}>
          <LogIn className="h-3.5 w-3.5 mr-2" />
          {t("sessions.enterSession")}
        </ContextMenuItem>
      )}
      <ContextMenuItem onClick={() => actions.current?.floatSession(session.id)}>
        <PictureInPicture2 className="h-3.5 w-3.5 mr-2" />
        {t("sessions.float", "悬浮窗口")}
      </ContextMenuItem>
      <ContextMenuItem onClick={() => actions.current?.resumeSession(session.id)}>
        <TerminalIcon className="h-3.5 w-3.5 mr-2" />
        {t("sessions.openTerminal")}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onClick={() => actions.current?.rename(session.id)}>
        <Pencil className="h-3.5 w-3.5 mr-2" />
        {t("sessions.rename")}
      </ContextMenuItem>
      {canForkSession && (
        <ContextMenuItem
          disabled={forking || streamingThis}
          onClick={() => actions.current?.fork(session.id)}
        >
          <GitBranch className="h-3.5 w-3.5 mr-2" />
          {t("sessions.fork", "创建分支")}
        </ContextMenuItem>
      )}
      {canDeleteSession && (
        <ContextMenuItem onClick={() => void actions.current?.remove(session.id)}>
          <Trash2 className="h-3.5 w-3.5 mr-2 text-(--state-err-ink)" />
          {t("sessions.delete")}
        </ContextMenuItem>
      )}
      <ContextMenuItem
        disabled={streamStore.hasState(session.id) || refreshing}
        onClick={() => void actions.current?.refresh(session.id)}
      >
        <RotateCw className={cn("h-3.5 w-3.5 mr-2", refreshing && "animate-spin")} />
        {t("sessions.refreshSession", "刷新会话")}
      </ContextMenuItem>
      <ContextMenuSeparator />
      {/* v0.10.1 需求11：进多选的唯一入口（用户裁决 D36 乙）；进去以后这一行已经勾上 */}
      <ContextMenuItem onClick={() => actions.current?.enterMulti(session.id)}>
        <ListChecks className="h-3.5 w-3.5 mr-2" />
        {t("sessions.multiSelect", "多选")}
      </ContextMenuItem>
    </>
  );
}
