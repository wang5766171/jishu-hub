/**
 * 任务列表（v0.10.0 需求2，指挥台左栏）：全部任务，不限项目——任务指挥台是
 * 与项目并列的顶级区域，入口不挂在项目下。
 *
 * 按状态分三组（评审 R4 ①）：需要你处理 → 进行中 → 已结束，组内新的在前，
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
 */
import { useTranslation } from "react-i18next";
import { useMemo, useState, type ReactNode } from "react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useConfirmDialog, type ConfirmDialogOptions } from "@/components/ui/confirm-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import {
  SidebarGroupHeader,
  SidebarListRow,
  SidebarRowLight,
} from "@/components/sidebar/workspace-sidebar";
import { groupTasks, isEndedTask, involvesLabel, TASK_GROUP_LABEL_KEY, TASK_STATUS_LABEL_KEY } from "../labels";
import type { TaskGroup } from "../labels";
import { useCommandCenter } from "../use-command-center";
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

function TaskRow({
  task,
  selected,
  onSelect,
  onActionError,
  confirm,
}: {
  task: TaskListItem;
  selected: boolean;
  onSelect: () => void;
  /** 右键菜单里的取消 / 删除出了错时把话浮到列表顶上（`null` = 收起：上一次的话不带到下一次）。 */
  onActionError: (message: string | null) => void;
  /** 删除前的二次确认。确认框整张列表只有一份（挂在 `TaskList` 上）：行里各挂一份的话，一百多行就是一百多个弹层根节点。 */
  confirm: (opts: ConfirmDialogOptions) => Promise<boolean>;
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
            selected={selected}
            onClick={onSelect}
            leading={
              <SidebarRowLight
                kind={light}
                data-attention={needsAttention ? "true" : undefined}
                title={needsAttention ? t("commandCenter.list.attention") : undefined}
              />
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
        </ContextMenuContent>
      </ContextMenu>
    </li>
  );
}

export function TaskList({ query = "" }: { query?: string }) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const { confirm, dialogNode } = useConfirmDialog();
  const { tasks, listLoading, listError, selectedTaskId, selectTask, projectLabel } = cc;
  // 分组可折叠（与会话列表的「常规会话」一样带箭头）；默认都展开。
  const [closedGroups, setClosedGroups] = useState<ReadonlySet<TaskGroup>>(() => new Set());
  // 右键菜单里的取消 / 删除失败时的话：浮在列表顶上（详情页的动作提示在详情里，这里在列表里）。
  const [actionError, setActionError] = useState<string | null>(null);
  const needle = query.trim().toLowerCase();
  const visible = useMemo(
    () => (needle === "" ? tasks : tasks.filter((task) => taskMatchesQuery(task, needle, projectLabel))),
    [tasks, needle, projectLabel],
  );
  const groups = groupTasks(visible);

  return (
    <nav aria-label={t("commandCenter.list.title")} data-task-list>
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
          const open = !closedGroups.has(group);
          return (
            <section key={group} aria-label={t(TASK_GROUP_LABEL_KEY[group])} data-task-group={group}>
              <SidebarGroupHeader
                dataAttr={group}
                label={t(TASK_GROUP_LABEL_KEY[group])}
                count={groupTasksInGroup.length}
                open={open}
                onToggle={() =>
                  setClosedGroups((prev) => {
                    const next = new Set(prev);
                    if (next.has(group)) next.delete(group);
                    else next.add(group);
                    return next;
                  })
                }
              />
              {open && (
                <ul>
                  {groupTasksInGroup.map((task) => (
                    <TaskRow
                      key={task.id}
                      task={task}
                      selected={task.id === selectedTaskId}
                      onSelect={() => selectTask(task.id)}
                      onActionError={setActionError}
                      confirm={confirm}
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
