/**
 * 任务列表（v0.10.0 需求2，指挥台左栏）：全部任务，不限项目——任务指挥台是
 * 与项目并列的顶级区域，入口不挂在项目下。
 *
 * 按状态分组（评审 R4 ①）：需要你处理 → 进行中 → 已结束，组内新的在前，
 * 空组不出现。外观取共用件（v0.10.0 用户实测反馈轮）：分组标题条、行、行首灯
 * 都与会话列表是同一副样子——
 * - 行首灯：红点 = 需要你处理；蓝呼吸 = 正在执行（含分派中）；其余不亮。
 * - 第一行：标题 + 右侧「已完成步骤/总步骤」（会话行那个位置放的是时间）。
 * - 第二行：状态 +「N 个批次」（多于一个批次才显示，任务批次）+「涉及：…」（评审 R4-bis ①）。
 *
 * 右键菜单（2026-12-10 第四个测试包反馈第 12 条）：「取消任务」「删除任务」两项，
 * 与会话列表的右键菜单同一套共用件。取消只对没结束的任务可用——灰掉的那一项不把原因写在项上，
 * 标签后面是一个小问号，点问号才在菜单里展开说明。删除点了先弹二次确认，确认后才走现有的删除逻辑
 * （`command_center_delete_task`），不另造一套。**没结束的任务也能删**（2026-12-12 晚用户裁决，改掉了
 * 原来「进行中的要先取消」）：确认框写明「还没结束，会先取消它，再删除」，确认后先取消（和人点
 * 「取消任务」是同一个动作）再删除。
 *
 * 归档与多选（v0.10.1 需求11）：右键可以「归档 / 取消归档」——归档的收在最后默认收起的「已归档」里，
 * 不看状态（归档只是为了把不重要的内容从眼前收起来，任务自己照常跑）；右键 →「多选」进入多选态，
 * 勾完一键归档 / 取消归档 / 删除。规矩和长相与会话列表是同一套
 * （components/sidebar/sidebar-multi-select）。批量删除和单个删除同一条路：没结束的先取消再删除。
 *
 * 自己建的任务分组（v0.10.3 需求19）：右键任务 →「加入分组」▸ 子菜单列已有的分组（再选别的分组就是
 * 挪过去，一个任务只在一个分组里）+「新建分组…」（弹个起名框；建满 5 个灰掉写着「最多 5 个分组」），
 * 已在分组里的还有「移出分组」。有分组的任务在列表**最上面**按分组显示——按建的先后从上到下，
 * 空分组也显示（不然没法往里加）；分组标题条能收起 / 展开、显示名字和任务数，右键它「重命名分组」
 * （行内编辑，与任务改名同一套）「删除分组」（不删任务，里面的任务回到普通列表）。归档优先：
 * 归档了的照旧只在「已归档」里、不占分组的位置，取消归档回分组（数据不动，显示层收）。搜索照样
 * 搜得到分组里的任务；多选态不加「加入分组」（确认86）。
 */
import { useTranslation } from "react-i18next";
import { useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  Archive,
  ArchiveRestore,
  Ban,
  Folder,
  FolderMinus,
  FolderPlus,
  ListChecks,
  Pencil,
  PictureInPicture2,
  Trash2,
} from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuHelp,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useConfirmDialog, type ConfirmDialogOptions } from "@/components/ui/confirm-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { AgentContext } from "@/agents/AgentContext";
import { devLog } from "@/lib/dev-log";
import { openFloatingSession } from "@/lib/floating-window";
import { cn } from "@/lib/utils";
import {
  SidebarGroupHeader,
  SidebarListRow,
  SidebarRowCheck,
  SidebarRowLight,
} from "@/components/sidebar/workspace-sidebar";
import { SidebarSelectionBar, groupCheckState, useSidebarSelection } from "@/components/sidebar/sidebar-multi-select";
import {
  groupTasksWithUserGroups,
  isEndedTask,
  isTaskAlreadyEndedError,
  involvesLabel,
  taskGroupOf,
  TASK_GROUP_LABEL_KEY,
  TASK_GROUP_LIMIT,
  TASK_STATUS_LABEL_KEY,
} from "../labels";
import type { TaskGroup } from "../labels";
import type { TaskGroupInfo } from "../types";
import { GroupNameInput, TaskGroupCreateDialog } from "./task-groups";
import { getLeadSession } from "../api";
import { PartialDeleteError, useCommandCenter } from "../use-command-center";
import type { TaskListItem } from "../types";
import { InlineNotice } from "./inline-notice";

/** 搜索框里的字能不能命中这个任务：标题、要做成什么、涉及的空间名（不分大小写）。 */
export function taskMatchesQuery(
  task: TaskListItem,
  needle: string,
  labelOf: (path: string) => string | null,
): boolean {
  if (task.title.toLowerCase().includes(needle)) return true;
  if (task.goal.toLowerCase().includes(needle)) return true;
  return task.project_paths.some((path) => (labelOf(path) ?? path).toLowerCase().includes(needle));
}

/** 名字的上限：与建任务时一致——取目标第一行截 40 个字（确认88；v0.10.3 需求20）。 */
export const TASK_TITLE_MAX_CHARS = 40;

/**
 * 重命名的名字截断：超过 40 个字时截到 39 个字 + 省略号，与建任务时的初始标题同一条口径
 * （后端 `truncate_chars`；两边一致，方案落地的「改过没有」判断也按同一条口径重算）。
 * 按字（码点）截，不切坏多字节字符。
 */
export function truncateTaskTitle(text: string, maxChars = TASK_TITLE_MAX_CHARS): string {
  let total = 0;
  for (const _ of text) {
    total += 1;
    if (total > maxChars) break;
  }
  if (total <= maxChars) return text;
  const chars: string[] = [];
  let index = 0;
  for (const ch of text) {
    if (index >= maxChars - 1) break;
    chars.push(ch);
    index += 1;
  }
  return chars.join("") + "…";
}

/**
 * 重命名的行内输入框（v0.10.3 需求20）：回车保存、Esc 取消、点别处（失焦）也算保存；空名字、
 * 只有空格的名字存不了——回车时留着让人接着写，失焦时放弃恢复原名。挂上就聚焦并全选，一次。
 */
function TaskRenameInput({
  initial,
  onCommit,
  onCancel,
}: {
  initial: string;
  /** 提交改名；返回 false = 空白存不了，编辑框留着（失焦时由调用方收起恢复原名）。 */
  onCommit: (draft: string) => boolean;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initial);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    // Radix 关菜单时会把焦点还原给触发行（同步动作，跑在本组件的被动效果前后不定）；
    // 等它还原完再聚焦输入框——同步聚焦会被还原动作抢走，抢走那一刻的 blur 会被当成
    // 「点别处」把还没改过的名字提交上去（2026-12-23 单测抓到的真 bug）。
    const timer = window.setTimeout(() => {
      node.focus();
      node.select();
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <input
      data-task-rename-input
      ref={inputRef}
      value={draft}
      maxLength={TASK_TITLE_MAX_CHARS}
      title={t("commandCenter.list.renameHint")}
      aria-label={t("commandCenter.list.renameInputAria")}
      onChange={(event) => setDraft(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          onCommit(draft);
        } else if (event.key === "Escape") {
          // 取消：不存，恢复显示原来的名字。
          event.preventDefault();
          onCancel();
        }
      }}
      onBlur={() => {
        // 点别处也算保存；空白（存不了的那类）就放弃，恢复显示原来的名字。
        if (!onCommit(draft)) onCancel();
      }}
      className="w-full min-w-0 bg-transparent text-left text-xs text-foreground outline-none"
    />
  );
}

/** 行首灯：需要你处理 > 正在执行 > 不亮。 */
export function taskLight(task: Pick<TaskListItem, "status" | "running_steps" | "attention_steps">) {
  if (task.attention_steps > 0 || task.status === "attention") return "attention" as const;
  if (task.running_steps > 0 || task.status === "dispatching") return "running" as const;
  return "none" as const;
}

/**
 * 行数据里的主会话号能不能直接开悬浮窗（v0.10.3 需求18）：档案里写的是真实会话号（追踪到之后才由
 * 巡检落库），但更早的写法放过临时号（`pending-…` / `new_session_…`，与后端 `is_transient_session_id`
 * 同一条规则）——空、临时号都算「会话还没开始」。这只是菜单项的先判：点开时还会问一次权威值
 * （`command_center_lead_session`，行数据是清单快照、可能滞后一拍）。
 */
export function usableLeadSessionId(sessionId: string | null | undefined): string | null {
  if (!sessionId) return null;
  if (sessionId.startsWith("pending-") || sessionId.startsWith("new_session_")) return null;
  return sessionId;
}

/** 清单里这一行的按钮（归档 / 取消归档以后焦点跟过去用）。 */
function taskRowButton(taskId: string): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(`button[data-task-id="${taskId.replace(/"/g, '\\"')}"]`);
}

/** 把焦点放到整份清单上（多选做完一批以后操作栏没有了，焦点得有处落脚）。 */
export function focusTaskList(): void {
  document.querySelector<HTMLElement>("[data-task-list]")?.focus();
}

function TaskRow({
  task,
  selected,
  onSelect,
  onActionError,
  confirm,
  checked,
  multiMenu,
  onArchive,
  onEnterMulti,
  groups,
  onSetGroup,
  onCreateGroup,
}: {
  task: TaskListItem;
  selected: boolean;
  onSelect: () => void;
  /** 右键菜单里的取消 / 删除出了错时把话浮到列表顶上（`null` = 收起：上一次的话不带到下一次）。 */
  onActionError: (message: string | null) => void;
  /** 删除前的二次确认。确认框整张列表只有一份（挂在 `TaskList` 上）：行里各挂一份的话，一百多行就是一百多个弹层根节点。 */
  confirm: (opts: ConfirmDialogOptions) => Promise<boolean>;
  /** 多选态：这一行勾着没有。给了（不是 null）行首就是勾选框、状态灯不显示。 */
  checked: boolean | null;
  /** 多选态里右键菜单的内容（对已勾的这些生效）；给了就取代单个的那几项。 */
  multiMenu: ReactNode | null;
  /** 右键「归档 / 取消归档」这一个任务。 */
  onArchive: () => void;
  /** 右键「多选」：进多选态并勾上这一行。 */
  onEnterMulti: () => void;
  /** 自己建的全部分组，按建的先后（「加入分组」子菜单按它列）。 */
  groups: TaskGroupInfo[];
  /** 右键「加入分组」选了哪个（`null` = 移出分组）。 */
  onSetGroup: (groupId: string | null) => void;
  /** 右键「新建分组…」：弹出起名框（建完这个任务就进那个分组）。 */
  onCreateGroup: () => void;
}) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const agentsApi = useContext(AgentContext);
  const involves = involvesLabel(task.project_paths, cc.projectLabel, t);
  const light = taskLight(task);
  const needsAttention = light === "attention";
  // v0.10.3 需求20：右键「重命名」的名字原地编辑——编辑中与否。
  const [renaming, setRenaming] = useState(false);
  /** 提交改名：空白存不了（返回 false，编辑框留着）；超长截到 40 个字；后端报错浮到列表顶上。 */
  const commitRename = (draft: string): boolean => {
    const trimmed = draft.trim();
    if (!trimmed) return false;
    if (trimmed === task.title.trim()) {
      // 名字没变（点开又点别处）：不调命令，只收起编辑框。
      setRenaming(false);
      return true;
    }
    setRenaming(false);
    cc.renameTask(task.id, truncateTaskTitle(trimmed)).catch((err: unknown) => {
      onActionError(err instanceof Error ? err.message : String(err));
    });
    return true;
  };
  // 第二行由哪几段拼成。画出来用下面的 JSX，悬浮全文用这几段拼成的字符串——两处必须一样。
  const statusText = t(TASK_STATUS_LABEL_KEY[task.status]);
  const batchesText = task.batch_count > 1 ? t("commandCenter.list.batches", { count: task.batch_count }) : null;
  const secondLineParts = [statusText, batchesText, involves].filter((part): part is string => part !== null);
  const secondLine: ReactNode = (
    <>
      <span data-task-status={task.status}>{statusText}</span>
      {batchesText !== null && (
        <>
          <span> · </span>
          <span data-task-batches={task.id}>{batchesText}</span>
        </>
      )}
      {involves !== null && (
        <>
          <span> · </span>
          <span data-task-involves={task.id}>{involves}</span>
        </>
      )}
    </>
  );
  // 已结束（已完成 / 已取消）的任务不能再取消，也只能删这一种；还在走的任务要先取消。
  const ended = isEndedTask(task.status);
  // 需求18：主会话建出来了没有——行数据先判（清单快照可能滞后一拍，点开了再问一次权威值）。
  const leadReady = usableLeadSessionId(task.dispatcher_session_id) !== null;
  /**
   * 右键「悬浮窗口」（v0.10.3 需求18）：开任务主会话的悬浮窗——同一个任务只开一个、再点聚焦都在
   * openFloatingSession 里；开窗要的四样（会话号、智能体、目录）从 `command_center_lead_session` 来，
   * 窗口名用任务标题（与指挥台「会话」页签里悬浮主会话的同一口径）；任务号带在 URL 上，「恢复」
   * 才回得来指挥台。会话号还没落下来（刚发起）不开窗，照实说。
   */
  const floatLeadSession = async () => {
    onActionError(null);
    const info = await getLeadSession(task.id).catch((err: unknown) => {
      onActionError(err instanceof Error ? err.message : String(err));
      return null;
    });
    if (!info) return;
    if (!info.session_id) {
      // 行数据说有、权威值说还没有（清单快照滞后一拍）：不开窗，把原因浮到列表顶上。
      onActionError(t("commandCenter.list.floatNoSession"));
      return;
    }
    const agentName = agentsApi?.agents?.find((candidate) => candidate.id === info.agent_id)?.display_name;
    devLog("session", `[task-list]「悬浮窗口」开任务主会话：任务 ${task.id} → 会话 ${info.session_id}`,
      { taskId: task.id, sessionId: info.session_id, agentId: info.agent_id });
    void openFloatingSession(info.session_id, task.title, info.agent_id, info.project_encoded, agentName, task.id);
  };
  const cancelTask = async () => {
    onActionError(null);
    try {
      await cc.cancelTask(task.id);
    } catch (err) {
      onActionError(err instanceof Error ? err.message : String(err));
    }
  };
  /** 右键「加入分组」选了某个分组 / 「移出分组」：挪过去就是同一个动作，出了错浮到列表顶上。 */
  const setGroup = (groupId: string | null) => {
    onActionError(null);
    onSetGroup(groupId);
  };
  const deleteTask = async () => {
    // 没结束的先取消再删除：确认框把「还没结束、会先取消」说清楚，按钮也写成「取消并删除」。
    const ok = await confirm(
      ended
        ? {
            title: t("commandCenter.list.deleteConfirmTitle"),
            description: t("commandCenter.list.deleteConfirmBody", { title: task.title }),
            confirmText: t("commandCenter.list.deleteConfirmGo"),
            variant: "destructive",
          }
        : {
            title: t("commandCenter.list.deleteConfirmTitle"),
            description: t("commandCenter.list.deleteRunningConfirmBody", { title: task.title }),
            confirmText: t("commandCenter.list.deleteRunningConfirmGo"),
            variant: "destructive",
          },
    );
    if (!ok) return;
    onActionError(null);
    if (!ended) {
      try {
        await cc.cancelTask(task.id);
      } catch (err) {
        // 点删除的那一下任务恰好自己结束了（列表里还是没结束的状态）：取消那步报
        // 「已完成，不能再取消」——它已经结束了，当取消成了，接着删（评审遗留第 2 条）。
        if (!isTaskAlreadyEndedError(err)) {
          onActionError(err instanceof Error ? err.message : String(err));
          return;
        }
      }
    }
    try {
      await cc.deleteTask(task.id);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // 取消已经成了、没删掉：任务停在「已取消」，照实说，别让人以为还是没结束
      onActionError(ended ? reason : t("commandCenter.list.cancelledButNotDeleted", { reason }));
    }
  };
  return (
    <li>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <SidebarListRow
            data-task-id={task.id}
            data-selected={selected ? "true" : undefined}
            data-task-archived={task.archived ? "true" : undefined}
            aria-pressed={checked ?? undefined}
            selected={selected}
            onClick={onSelect}
            leading={
              checked !== null ? (
                /* v0.10.1 需求11：多选态里行首是勾选框（状态灯不显示）。勾没勾由按钮的 aria-pressed 说 */
                <SidebarRowCheck checked={checked} />
              ) : (
                <SidebarRowLight
                  kind={light}
                  data-attention={needsAttention ? "true" : undefined}
                  title={needsAttention ? t("commandCenter.list.attention") : undefined}
                />
              )
            }
            title={task.title}
            // 重命名中：标题原地变成输入框（回车保存 / Esc 取消 / 点别处保存；空名存不了）。
            titleNode={
              renaming ? (
                <TaskRenameInput initial={task.title} onCommit={commitRename} onCancel={() => setRenaming(false)} />
              ) : undefined
            }
            // 标题被截断时悬浮要能看到完整的标题；要做成什么行上不显示，也放在这里（第二行）。
            titleAttr={`${task.title}\n${task.goal}`}
            trailing={
              <span
                className={cn(
                  "text-2xs shrink-0 tabular-nums",
                  selected ? "text-accent-foreground/40" : "text-muted-foreground/40",
                )}
              >
                {t("commandCenter.list.progress", { completed: task.completed_steps, total: task.total_steps })}
              </span>
            }
            secondLine={secondLine}
            secondLineTitle={secondLineParts.join(" · ")}
          />
        </ContextMenuTrigger>
        {multiMenu ?? (
          <ContextMenuContent>
            {/* v0.10.3 需求20：名字原地编辑。任何状态都能改（名字只是元数据，已结束的也能改）。 */}
            <ContextMenuItem
              onSelect={() => {
                setRenaming(true);
              }}
            >
              <Pencil className="h-3.5 w-3.5 mr-2" />
              {t("commandCenter.list.rename")}
            </ContextMenuItem>
            <ContextMenuItem
              // 已结束的不能取消。不用 `disabled`（禁用的项整项收不到点击，问号也点不到）：
              // 用 aria-disabled 表示不能点、自己补上灰掉的样子，在 onSelect 里把选中挡回去。
              aria-disabled={ended || undefined}
              className={cn("gap-1.5 flex-wrap", ended && "opacity-50")}
              onSelect={(event) => {
                if (ended) {
                  event.preventDefault();
                  return;
                }
                void cancelTask();
              }}
            >
              {/* 需求16：每一项都带图标——中止（仓库里工具状态「已中止」的同一枚，图标规矩见需求16 批次01 的 02） */}
              <Ban className="h-3.5 w-3.5 mr-2" />
              {t("commandCenter.detail.cancelTask")}
              {ended && <ContextMenuHelp text={t("commandCenter.list.cancelEndedHint")} />}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => void deleteTask()}>
              {/* 需求16：删除是危险动作，沿两个多选菜单删除项的同一写法（图标规矩见需求16 批次01 的 02） */}
              <Trash2 className="h-3.5 w-3.5 mr-2 text-(--state-err-ink)" />
              {t("commandCenter.detail.deleteTask")}
            </ContextMenuItem>
            <ContextMenuSeparator />
            {/* v0.10.3 需求18：开任务主会话的悬浮窗。主会话还没建出来（刚发起、会话号还没落下来）时
                灰掉、旁边写原因——不用 `disabled`（灰项收不到点击，原因也不藏在问号里：验收要求「写着
                原因」），照取消任务那项的写法用 aria-disabled 自己补灰的样子、把选中挡回去。 */}
            <ContextMenuItem
              aria-disabled={!leadReady || undefined}
              className={cn("gap-1.5 flex-wrap", !leadReady && "opacity-50")}
              onSelect={(event) => {
                if (!leadReady) {
                  event.preventDefault();
                  return;
                }
                void floatLeadSession();
              }}
            >
              <PictureInPicture2 className="h-3.5 w-3.5 mr-2" />
              {t("sessions.float", "悬浮窗口")}
              {!leadReady && (
                <span className="text-2xs text-muted-foreground">· {t("commandCenter.list.floatNoSession")}</span>
              )}
            </ContextMenuItem>
            {/* v0.10.3 需求19：「加入分组」子菜单——列已有的分组（再选别的分组就是挪过去，一个任务
                只在一个分组里），最下面「新建分组…」起个名（弹个起名框，建完这个任务就进那个分组）；
                建满 5 个灰掉、写着「最多 5 个分组」（不用 disabled：灰项收不到点击也看不到原因，
                照取消任务那项的写法用 aria-disabled 自己补灰的样子、把选中挡回去）。 */}
            <ContextMenuSub>
              <ContextMenuSubTrigger>
                <FolderPlus className="h-3.5 w-3.5 mr-2" />
                {t("commandCenter.list.addToGroup")}
              </ContextMenuSubTrigger>
              <ContextMenuSubContent>
                {groups.map((group) => (
                  <ContextMenuItem key={group.id} onSelect={() => setGroup(group.id)}>
                    <Folder className="h-3.5 w-3.5 mr-2" />
                    {group.name}
                  </ContextMenuItem>
                ))}
                {groups.length > 0 && <ContextMenuSeparator />}
                <ContextMenuItem
                  aria-disabled={groups.length >= TASK_GROUP_LIMIT || undefined}
                  className={cn("gap-1.5 flex-wrap", groups.length >= TASK_GROUP_LIMIT && "opacity-50")}
                  onSelect={(event) => {
                    if (groups.length >= TASK_GROUP_LIMIT) {
                      event.preventDefault();
                      return;
                    }
                    onCreateGroup();
                  }}
                >
                  <FolderPlus className="h-3.5 w-3.5 mr-2" />
                  {t("commandCenter.list.newGroup")}
                  {groups.length >= TASK_GROUP_LIMIT && (
                    <span className="text-2xs text-muted-foreground">· {t("commandCenter.list.groupLimitHint")}</span>
                  )}
                </ContextMenuItem>
              </ContextMenuSubContent>
            </ContextMenuSub>
            {/* 已在分组里的：可以移出去（回到普通列表）。没进分组的没有这项——移无可移。 */}
            {task.group_id != null && (
              <ContextMenuItem onSelect={() => setGroup(null)}>
                <FolderMinus className="h-3.5 w-3.5 mr-2" />
                {t("commandCenter.list.removeFromGroup")}
              </ContextMenuItem>
            )}
            {/* v0.10.1 需求11：归档 / 取消归档（只是清单上的标记，任务自己照常跑）和多选的入口 */}
            <ContextMenuItem onSelect={onArchive}>
              {task.archived ? <ArchiveRestore className="h-3.5 w-3.5 mr-2" /> : <Archive className="h-3.5 w-3.5 mr-2" />}
              {task.archived ? t("commandCenter.list.unarchive") : t("commandCenter.list.archive")}
            </ContextMenuItem>
            <ContextMenuItem onSelect={onEnterMulti}>
              <ListChecks className="h-3.5 w-3.5 mr-2" />
              {t("commandCenter.list.multiSelect")}
            </ContextMenuItem>
          </ContextMenuContent>
        )}
      </ContextMenu>
    </li>
  );
}

export function TaskList({ query = "" }: { query?: string }) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const { confirm, dialogNode } = useConfirmDialog();
  const { tasks, listLoading, listError, selectedTaskId, selectTask, projectLabel } = cc;
  // 自己建的分组（v0.10.3 需求19）：列表最上面的分组节、右键「加入分组」子菜单都按它画。
  const userGroups = useMemo(() => cc.groups ?? [], [cc.groups]);
  // 分组可折叠；默认都展开。「已归档」例外（v0.10.1 需求11）：每次进指挥台都是收起的。
  const [closedGroups, setClosedGroups] = useState<ReadonlySet<TaskGroup>>(() => new Set());
  const [archivedOpen, setArchivedOpen] = useState(false);
  // 自己建的分组节可折叠；正在改名的是哪一个（v0.10.3 需求19）。
  const [closedUserGroups, setClosedUserGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  // 「新建分组…」的起名框：为哪个任务开的（建完它就进那个分组）；建的那一下在途。
  const [createGroupFor, setCreateGroupFor] = useState<string | null>(null);
  const [groupCreateBusy, setGroupCreateBusy] = useState(false);
  // 右键菜单里的取消 / 删除失败时的话：浮在列表顶上（详情页的动作提示在详情里，这里在列表里）。
  const [actionError, setActionError] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const needle = query.trim().toLowerCase();
  const visible = useMemo(
    () => (needle === "" ? tasks : tasks.filter((task) => taskMatchesQuery(task, needle, projectLabel))),
    [tasks, needle, projectLabel],
  );
  // 有分组的任务收进列表最上面的分组节（按建的先后、空分组也显示），其余照旧走状态分组；
  // 搜索时没有命中任务的分组条不跟着出现（命中的照常落在它的分组节里，E(需求19)-3）。
  const { userSections, statusGroups } = useMemo(
    () => groupTasksWithUserGroups(visible, userGroups, { hideEmpty: needle !== "" }),
    [visible, userGroups, needle],
  );

  // ── v0.10.1 需求11：归档与多选 ──
  const visibleIds = useMemo(() => visible.map((task) => task.id), [visible]);
  const byId = useMemo(() => new Map(visible.map((task) => [task.id, task])), [visible]);
  const isArchived = (id: string) => byId.get(id)?.archived === true;
  const selection = useSidebarSelection("tasks", visibleIds);
  const multi = selection.active;
  /** 勾着的里面已归档的和没归档的各有几个：操作栏上的按钮据此写「归档」还是「取消归档」。 */
  const split = useMemo(() => {
    let archived = 0;
    let plain = 0;
    for (const id of selection.selected) {
      if (byId.get(id)?.archived === true) archived += 1;
      else plain += 1;
    }
    return { archived, plain };
  }, [selection.selected, byId]);
  /** 一批里还没结束的（删除时要先取消的那几个），照传进来的先后。 */
  const unfinishedOf = (ids: readonly string[]) =>
    ids.filter((id) => {
      const task = byId.get(id);
      return task !== undefined && !isEndedTask(task.status);
    });

  const report = (err: unknown) =>
    setActionError(
      err instanceof PartialDeleteError
        ? t("commandCenter.list.deleteSomeFailed", { failed: err.failedCount, total: err.totalCount })
        : err instanceof Error
          ? err.message
          : String(err),
    );

  /** 归档 / 取消归档一批；做成了回 true（出了错把话浮到列表顶上）。 */
  const runArchive = async (ids: string[], archived: boolean) => {
    setBulkBusy(true);
    try {
      await cc.archiveTasks(ids, archived);
      return true;
    } catch (err) {
      report(err);
      return false;
    } finally {
      setBulkBusy(false);
    }
  };
  /** 多选态里的一次归档 / 取消归档：做完退出多选。 */
  const archiveMany = async (ids: string[], archived: boolean) => {
    if (!(await runArchive(ids, archived))) return;
    selection.exit();
    window.requestAnimationFrame(focusTaskList);
  };
  /** 操作栏上那一个按钮：勾的全是已归档的 → 取消归档；否则归档其中没归档的那些（已经归档的不动）。 */
  const bulkArchive = () => {
    const ids = [...selection.selected];
    if (split.plain > 0) return archiveMany(ids.filter((id) => !isArchived(id)), true);
    if (split.archived > 0) return archiveMany(ids, false);
    return Promise.resolve();
  };
  /**
   * 右键单个归档 / 取消归档：这一行会挪分组。归档的不替人展开「已归档」，焦点挪到它的标题上；
   * 取消归档的把落进去的那一组展开（收着的话），焦点跟过去——不这样，键盘用户的焦点会掉到页面上。
   */
  const archiveOne = async (task: TaskListItem) => {
    if (!(await runArchive([task.id], !task.archived))) return;
    if (task.archived) {
      setClosedGroups((prev) => {
        const next = new Set(prev);
        next.delete(taskGroupOf(task.status));
        return next;
      });
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => taskRowButton(task.id)?.focus()));
    } else {
      window.requestAnimationFrame(() => {
        document.querySelector<HTMLButtonElement>('[data-sidebar-group="archived"]')?.focus();
      });
    }
  };
  /**
   * 批量删除：确认框写明删几个；里面有还没结束的，确认框一并说清有几个、会先取消再删除。
   * 做法和单个删除同一条路——先把没结束的逐个取消（和人点「取消任务」是同一个动作），再整批删除。
   * 取消哪一条出了错就停在那儿、什么都不删（任务都还在）。
   */
  const bulkDelete = async () => {
    const ids = [...selection.selected];
    const unfinished = unfinishedOf(ids);
    const ok = await confirm({
      title: t("commandCenter.list.deleteManyTitle"),
      description:
        t("commandCenter.list.deleteManyBody", { count: ids.length }) +
        (unfinished.length > 0 ? " " + t("commandCenter.list.deleteManyWillCancel", { count: unfinished.length }) : ""),
      confirmText: t("commandCenter.list.deleteManyGo", { count: ids.length }),
      variant: "destructive",
    });
    if (!ok) return;
    setBulkBusy(true);
    try {
      // 逐个取消没结束的。哪一条报「恰好已结束」（点删除之后它自己结束了），取消这步
      // 当成了、照删（评审遗留第 2 条）——不再因为这一条把整批停住；其余的取消错误
      // 还是停：一条都不删（没结束的任务的删除要过「先取消」这一关）。
      for (const id of unfinished) {
        try {
          await cc.cancelTask(id);
        } catch (err) {
          if (!isTaskAlreadyEndedError(err)) throw err;
        }
      }
      await cc.deleteTasks(ids);
    } catch (err) {
      report(err);
    } finally {
      setBulkBusy(false);
    }
    selection.exit();
    window.requestAnimationFrame(focusTaskList);
  };

  // ── v0.10.3 需求19：自己建的任务分组 ──
  /** 把任务放进 / 挪到 / 移出分组；出了错浮到列表顶上。 */
  const moveTaskToGroup = (taskId: string, groupId: string | null) => {
    cc.setTaskGroup(taskId, groupId).catch((err: unknown) => {
      setActionError(err instanceof Error ? err.message : String(err));
    });
  };
  /**
   * 「新建分组…」的起名框提交：建完当刻那个任务就进那个分组（右键本来就是要把这个任务加分组，
   * E(需求19)-2）；后端口径不成的（空白、满 5 个）把话浮上来。
   */
  const submitNewGroup = async (name: string) => {
    const taskId = createGroupFor;
    if (taskId === null) return;
    setGroupCreateBusy(true);
    try {
      const group = await cc.createTaskGroup(name);
      setCreateGroupFor(null);
      await cc.setTaskGroup(taskId, group.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setGroupCreateBusy(false);
    }
  };
  /** 分组标题条行内改名的提交：空白存不了（编辑框留着）；名字没变（点开又点别处）不调命令只收起。 */
  const commitGroupRename = (groupId: string, initial: string, draft: string): boolean => {
    const name = draft.trim();
    if (!name) return false;
    setRenamingGroupId(null);
    if (name === initial) return true;
    cc.renameTaskGroup(groupId, name).catch((err: unknown) => {
      setActionError(err instanceof Error ? err.message : String(err));
    });
    return true;
  };
  /** 删除分组：确认框写明里面的任务回到普通列表、任务不会删；确认后删除（删除分组不删任务）。 */
  const deleteGroup = async (group: TaskGroupInfo, count: number) => {
    const ok = await confirm({
      title: t("commandCenter.list.deleteGroupConfirmTitle"),
      description: t("commandCenter.list.deleteGroupConfirmBody", { name: group.name, count }),
      confirmText: t("commandCenter.list.deleteGroupGo"),
      variant: "destructive",
    });
    if (!ok) return;
    setActionError(null);
    try {
      await cc.deleteTaskGroup(group.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    // 多选态：Esc 退出；Ctrl / Cmd + A 把当前清单里的行全选上（不让浏览器把整页的字都选上）
    if (multi && event.key === "Escape") {
      event.preventDefault();
      selection.exit();
      return;
    }
    if (multi && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "a") {
      event.preventDefault();
      selection.toggleAll();
    }
  };

  const multiMenu =
    multi ? (
      <ContextMenuContent>
        {split.plain > 0 && (
          <ContextMenuItem onClick={() => void archiveMany([...selection.selected].filter((id) => !isArchived(id)), true)}>
            <Archive className="h-3.5 w-3.5 mr-2" />
            {t("commandCenter.list.archiveCount", { count: split.plain })}
          </ContextMenuItem>
        )}
        {split.archived > 0 && (
          <ContextMenuItem onClick={() => void archiveMany([...selection.selected], false)}>
            <ArchiveRestore className="h-3.5 w-3.5 mr-2" />
            {t("commandCenter.list.unarchiveCount", { count: split.archived })}
          </ContextMenuItem>
        )}
        {selection.selected.size > 0 && (
          <ContextMenuItem onClick={() => void bulkDelete()}>
            <Trash2 className="h-3.5 w-3.5 mr-2 text-(--state-err-ink)" />
            {t("commandCenter.list.deleteCount", { count: selection.selected.size })}
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    ) : null;

  return (
    <nav
      aria-label={t("commandCenter.list.title")}
      data-task-list
      data-multi-select={multi ? "" : undefined}
      // 这一份是个容器：多选做完一批以后焦点落到它上面；键盘的 Tab 不在它上面停
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      {listError !== null && (
        <InlineNotice tone="error" className="mx-3 my-2">
          {t("commandCenter.list.loadFailed")}：{listError}
        </InlineNotice>
      )}
      {actionError !== null && (
        <InlineNotice tone="error" className="mx-3 my-2">
          {actionError}
        </InlineNotice>
      )}
      {multi && (
        <SidebarSelectionBar
          count={selection.selected.size}
          allSelected={visibleIds.length > 0 && selection.selected.size === visibleIds.length}
          onToggleAll={selection.toggleAll}
          archiveLabel={
            split.plain === 0 && split.archived > 0 ? t("commandCenter.list.unarchive") : t("commandCenter.list.archive")
          }
          onArchive={() => void bulkArchive()}
          onDelete={() => void bulkDelete()}
          onExit={selection.exit}
          busy={bulkBusy}
        />
      )}
      {listLoading && tasks.length === 0 ? (
        // 占位画成任务行的样子（标题条 + 下面一行短条），不画成几块黑疙瘩；
        // 左边和任务行的标题对齐，行与行之间靠留白分开。
        <div className="px-2.5 py-2" aria-label={t("commandCenter.loading")} aria-busy="true" data-task-list-loading>
          {[0, 1, 2].map((index) => (
            <div key={index} className="flex flex-col gap-2 py-1.5 pl-6">
              <Skeleton className="h-3 w-2/3" />
              <Skeleton className="h-2 w-2/5" />
            </div>
          ))}
        </div>
      ) : visible.length === 0 ? (
        <p className="px-5 py-3 text-xs text-muted-foreground/70" data-task-list-empty>
          {tasks.length === 0 ? t("commandCenter.list.emptyShort") : t("commandCenter.list.noMatch")}
        </p>
      ) : (
        [
          // 自己建的分组节：列表最上面、按建的先后从上到下（v0.10.3 需求19）。标题条右键
          // 「重命名分组」（行内编辑，与任务改名同一套）「删除分组」（确认框写明任务不会删）。
          ...userSections.map(({ group, tasks: groupTasksInGroup }) => {
            const open = !closedUserGroups.has(group.id);
            const pickedInGroup = multi ? groupTasksInGroup.filter((task) => selection.selected.has(task.id)).length : 0;
            const renaming = renamingGroupId === group.id;
            const header = renaming ? (
              // 改名中：标题字原地变成输入框（不用 SidebarGroupHeader：输入框不能塞进按钮里）。
              <div
                className="flex w-full items-center gap-1.5 pr-2 pt-2.5 pb-1 text-2xs font-medium text-muted-foreground pl-[calc(0.75rem+0.625rem)]"
              >
                <GroupNameInput
                  initial={group.name}
                  onCommit={(draft) => commitGroupRename(group.id, group.name, draft)}
                  onCancel={() => setRenamingGroupId(null)}
                />
                <span className="tabular-nums">({groupTasksInGroup.length})</span>
              </div>
            ) : (
              <ContextMenu>
                {/* 右键处理器经 SidebarGroupHeader 递到内部按钮上（按钮本来就是交互元素，
                    不另套一层非交互的容器）。 */}
                <ContextMenuTrigger asChild>
                  <SidebarGroupHeader
                    dataAttr={group.id}
                    label={group.name}
                    count={groupTasksInGroup.length}
                    open={open}
                    onToggle={() =>
                      setClosedUserGroups((prev) => {
                        const next = new Set(prev);
                        if (next.has(group.id)) next.delete(group.id);
                        else next.add(group.id);
                        return next;
                      })
                    }
                    check={
                      multi
                        ? {
                            state: groupCheckState(groupTasksInGroup.length, pickedInGroup),
                            label: t("sidebarList.groupCheck"),
                            onToggle: () =>
                              selection.setMany(
                                groupTasksInGroup.map((task) => task.id),
                                pickedInGroup !== groupTasksInGroup.length,
                              ),
                          }
                        : undefined
                    }
                  />
                </ContextMenuTrigger>
                <ContextMenuContent>
                  <ContextMenuItem onSelect={() => setRenamingGroupId(group.id)}>
                    <Pencil className="h-3.5 w-3.5 mr-2" />
                    {t("commandCenter.list.renameGroup")}
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => void deleteGroup(group, groupTasksInGroup.length)}>
                    <Trash2 className="h-3.5 w-3.5 mr-2 text-(--state-err-ink)" />
                    {t("commandCenter.list.deleteGroup")}
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            );
            return (
              <section key={group.id} aria-label={group.name} data-task-group={group.id}>
                {header}
                {open && (
                  <ul>
                    {groupTasksInGroup.map((task) => (
                      <TaskRow
                        key={task.id}
                        task={task}
                        selected={task.id === selectedTaskId}
                        onSelect={() => (multi ? selection.toggle(task.id) : selectTask(task.id))}
                        onActionError={setActionError}
                        confirm={confirm}
                        checked={multi ? selection.selected.has(task.id) : null}
                        multiMenu={multiMenu}
                        onArchive={() => void archiveOne(task)}
                        onEnterMulti={() => selection.enter(task.id)}
                        groups={userGroups}
                        onSetGroup={(groupId) => moveTaskToGroup(task.id, groupId)}
                        onCreateGroup={() => setCreateGroupFor(task.id)}
                      />
                    ))}
                  </ul>
                )}
              </section>
            );
          }),
          // 状态分组（需要你处理 → 进行中 → 已结束 → 已归档）：没进分组的、归档了的都在这里。
          ...statusGroups.map(({ group, tasks: groupTasksInGroup }) => {
          const archived = group === "archived";
          const open = archived ? archivedOpen : !closedGroups.has(group);
          const pickedInGroup = multi ? groupTasksInGroup.filter((task) => selection.selected.has(task.id)).length : 0;
          return (
            <section key={group} aria-label={t(TASK_GROUP_LABEL_KEY[group])} data-task-group={group}>
              <SidebarGroupHeader
                dataAttr={group}
                label={t(TASK_GROUP_LABEL_KEY[group])}
                count={groupTasksInGroup.length}
                open={open}
                onToggle={() =>
                  archived
                    ? setArchivedOpen((prev) => !prev)
                    : setClosedGroups((prev) => {
                        const next = new Set(prev);
                        if (next.has(group)) next.delete(group);
                        else next.add(group);
                        return next;
                      })
                }
                check={
                  multi
                    ? {
                        state: groupCheckState(groupTasksInGroup.length, pickedInGroup),
                        label: t("sidebarList.groupCheck"),
                        onToggle: () =>
                          selection.setMany(
                            groupTasksInGroup.map((task) => task.id),
                            pickedInGroup !== groupTasksInGroup.length,
                          ),
                      }
                    : undefined
                }
              />
              {open && (
                <ul>
                  {groupTasksInGroup.map((task) => (
                    <TaskRow
                      key={task.id}
                      task={task}
                      selected={task.id === selectedTaskId}
                      onSelect={() => (multi ? selection.toggle(task.id) : selectTask(task.id))}
                      onActionError={setActionError}
                      confirm={confirm}
                      checked={multi ? selection.selected.has(task.id) : null}
                      multiMenu={multiMenu}
                      onArchive={() => void archiveOne(task)}
                      onEnterMulti={() => selection.enter(task.id)}
                      groups={userGroups}
                      onSetGroup={(groupId) => moveTaskToGroup(task.id, groupId)}
                      onCreateGroup={() => setCreateGroupFor(task.id)}
                    />
                  ))}
                </ul>
              )}
            </section>
          );
          }),
        ]
      )}
      {/* 「新建分组…」的起名框（v0.10.3 需求19）：整张列表一份；要开才挂（草稿从挂载起算），
          建完当刻那个任务就进那个分组。 */}
      {createGroupFor !== null && (
        <TaskGroupCreateDialog
          busy={groupCreateBusy}
          onCancel={() => setCreateGroupFor(null)}
          onSubmit={(name) => void submitNewGroup(name)}
        />
      )}
      {dialogNode}
    </nav>
  );
}
