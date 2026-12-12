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
 * 与会话列表的右键菜单同一套共用件。取消只对没结束的任务可用；删除只对已结束的
 * 任务可用（进行中的要先取消——菜单项禁用并把原因写在项里，禁用的项收不到悬浮），
 * 点了先弹二次确认，确认后才走现有的删除逻辑（`command_center_delete_task`），
 * 不另造一套。
 *
 * 归档与多选（v0.10.1 需求11）：右键可以「归档 / 取消归档」——归档的收在最后默认收起的「已归档」里，
 * 不看状态（归档只是为了把不重要的内容从眼前收起来，任务自己照常跑）；右键 →「多选」进入多选态，
 * 勾完一键归档 / 取消归档 / 删除。规矩和长相与会话列表是同一套
 * （components/sidebar/sidebar-multi-select）。批量删除沿用单个删除的限制：只能删已结束的。
 */
import { useTranslation } from "react-i18next";
import { useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { Archive, ArchiveRestore, ListChecks, Trash2 } from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useConfirmDialog, type ConfirmDialogOptions } from "@/components/ui/confirm-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import {
  SidebarGroupHeader,
  SidebarListRow,
  SidebarRowCheck,
  SidebarRowLight,
} from "@/components/sidebar/workspace-sidebar";
import { SidebarSelectionBar, groupCheckState, useSidebarSelection } from "@/components/sidebar/sidebar-multi-select";
import {
  groupTasks,
  isEndedTask,
  involvesLabel,
  taskGroupOf,
  TASK_GROUP_LABEL_KEY,
  TASK_STATUS_LABEL_KEY,
} from "../labels";
import type { TaskGroup } from "../labels";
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

/** 行首灯：需要你处理 > 正在执行 > 不亮。 */
export function taskLight(task: Pick<TaskListItem, "status" | "running_steps" | "attention_steps">) {
  if (task.attention_steps > 0 || task.status === "attention") return "attention" as const;
  if (task.running_steps > 0 || task.status === "dispatching") return "running" as const;
  return "none" as const;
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
}) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const involves = involvesLabel(task.project_paths, cc.projectLabel, t);
  const light = taskLight(task);
  const needsAttention = light === "attention";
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
  const cancelTask = async () => {
    onActionError(null);
    try {
      await cc.cancelTask(task.id);
    } catch (err) {
      onActionError(err instanceof Error ? err.message : String(err));
    }
  };
  const deleteTask = async () => {
    const ok = await confirm({
      title: t("commandCenter.list.deleteConfirmTitle"),
      description: t("commandCenter.list.deleteConfirmBody", { title: task.title }),
      confirmText: t("commandCenter.list.deleteConfirmGo"),
      variant: "destructive",
    });
    if (!ok) return;
    onActionError(null);
    try {
      await cc.deleteTask(task.id);
    } catch (err) {
      onActionError(err instanceof Error ? err.message : String(err));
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
            <ContextMenuItem disabled={ended} onSelect={() => void cancelTask()}>
              {t("commandCenter.detail.cancelTask")}
              {ended && (
                <span className="block text-2xs font-normal text-muted-foreground">
                  {t("commandCenter.list.cancelEndedHint")}
                </span>
              )}
            </ContextMenuItem>
            <ContextMenuItem disabled={!ended} onSelect={() => void deleteTask()}>
              {t("commandCenter.detail.deleteTask")}
              {!ended && (
                <span className="block text-2xs font-normal text-muted-foreground">
                  {t("commandCenter.list.deleteBlockedHint")}
                </span>
              )}
            </ContextMenuItem>
            <ContextMenuSeparator />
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
  // 分组可折叠；默认都展开。「已归档」例外（v0.10.1 需求11）：每次进指挥台都是收起的。
  const [closedGroups, setClosedGroups] = useState<ReadonlySet<TaskGroup>>(() => new Set());
  const [archivedOpen, setArchivedOpen] = useState(false);
  // 右键菜单里的取消 / 删除失败时的话：浮在列表顶上（详情页的动作提示在详情里，这里在列表里）。
  const [actionError, setActionError] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const needle = query.trim().toLowerCase();
  const visible = useMemo(
    () => (needle === "" ? tasks : tasks.filter((task) => taskMatchesQuery(task, needle, projectLabel))),
    [tasks, needle, projectLabel],
  );
  const groups = groupTasks(visible);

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
  /** 勾着的里面能删的（已结束的）有几个——批量删除只删这些。 */
  const deletable = useMemo(
    () => [...selection.selected].filter((id) => { const task = byId.get(id); return task !== undefined && isEndedTask(task.status); }),
    [selection.selected, byId],
  );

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
   * 批量删除：确认框写明删几个；勾了的里面还没结束的不删，确认框里一并说清有几个不删、为什么。
   */
  const bulkDelete = async () => {
    const skipped = selection.selected.size - deletable.length;
    const ok = await confirm({
      title: t("commandCenter.list.deleteManyTitle"),
      description:
        t("commandCenter.list.deleteManyBody", { count: deletable.length }) +
        (skipped > 0 ? " " + t("commandCenter.list.deleteManySkipped", { count: skipped }) : ""),
      confirmText: t("commandCenter.list.deleteManyGo", { count: deletable.length }),
      variant: "destructive",
    });
    if (!ok) return;
    setBulkBusy(true);
    try {
      await cc.deleteTasks(deletable);
    } catch (err) {
      report(err);
    } finally {
      setBulkBusy(false);
    }
    selection.exit();
    window.requestAnimationFrame(focusTaskList);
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
        {deletable.length > 0 && (
          <ContextMenuItem onClick={() => void bulkDelete()}>
            <Trash2 className="h-3.5 w-3.5 mr-2 text-(--state-err-ink)" />
            {t("commandCenter.list.deleteCount", { count: deletable.length })}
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
          deleteHint={deletable.length === 0 ? t("commandCenter.list.deleteBlockedHint") : null}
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
        groups.map(({ group, tasks: groupTasksInGroup }) => {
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
                    />
                  ))}
                </ul>
              )}
            </section>
          );
        })
      )}
      {dialogNode}
    </nav>
  );
}
