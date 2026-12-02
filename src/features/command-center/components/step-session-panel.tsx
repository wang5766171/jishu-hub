/**
 * 任务导航面板（v0.10.0 需求2；装包实测反馈后改版）：会话右上角的悬浮「任务」面板。
 *
 * 它是会话插件（停靠面板挂载点）的内容件，只经受控上下文取会话号、发命令：
 * - 步骤会话里：任务名、本步骤（标题 / 状态 / 注意标记）、全部步骤（按批次分段，序号与
 *   详情一致）。带会话号的步骤都能直接点进去——跨项目也在这里切（和指挥台「进入会话」
 *   同一条路：经导航事件交给 App，面板自己不切项目）；
 * - 普通会话里打开：显示空态（这个会话不是任务的步骤）和带步骤会话的任务，不自动
 *   收起（用户：「非任务会话，打开会一闪而逝，应该是有一个空态的展示」）；
 * - 「其他任务」：带步骤会话的其他任务，点开就能进它的步骤会话（用户：「应该支持
 *   直接切换到不同任务的会话，而不是只显示出列表」）；没有这样的任务时整块不显示——
 *   连标题和「还没有…」的空话都不出（v0.10.0 公司实测反馈轮第 12 条）；
 * - 从步骤会话切到普通会话时仍自动收起：面板是因为那个步骤才出现的，缘由没了就收
 *   （面板外壳由宿主画，插件只能从里面收）；
 * - 数据直接取指挥台的查询命令；任务层每次变更后重查（状态跟着走）。
 *
 * 任务与步骤全部叫 command center 这一套词：本文件被会话内核的零任务语义
 * 守卫扫描，不得出现旧任务实现的任何标识符。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { openCommandCenter, openStepSession } from "@/lib/command-center-nav";
import { openCommandCenterAtAttention } from "../attention-jump";
import { cn } from "@/lib/utils";
import type { SessionKernelContext } from "@/features/session-kernel/plugins/types";
import { getCommandCenterTask, listCommandCenterTasks } from "../api";
import { groupTasks, STEP_STATUS_LABEL_KEY } from "../labels";
import { useCommandCenterEvents } from "../use-command-center-events";
import { useCommandCenterStepForSession } from "../use-command-center";
import type {
  Attention,
  CommandCenterStep,
  StepBrief,
  StepInfo,
  StepStatus,
  TaskListItem,
} from "../types";
import { AttentionBadge, StepStatusBadge, TaskStatusBadge } from "./status-badge";

/** 带步骤会话的一个任务：清单里的那一行 + 详情里带会话号的步骤 + 任务的默认执行智能体。 */
interface TaskWithSessions {
  task: TaskListItem;
  executorAgentId: string | null;
  steps: CommandCenterStep[];
}

/**
 * 带步骤会话的任务（不含 `excludeTaskId`）：需要你处理的在前、进行中、已结束；同组新的在前。
 * 没有步骤会话的任务不列（列了也点不进去）。面板打开着才挂这个钩子，关闭即卸载。
 */
function useTasksWithStepSessions(excludeTaskId: string | null) {
  const [items, setItems] = useState<TaskWithSessions[]>([]);
  const [loading, setLoading] = useState(true);
  const runRef = useRef(0);

  const load = useCallback(async () => {
    const run = ++runRef.current;
    try {
      const tasks = (await listCommandCenterTasks()).filter((task) => task.id !== excludeTaskId && task.total_steps > 0);
      const ordered = groupTasks(tasks).flatMap((group) => group.tasks);
      const details = await Promise.all(ordered.map((task) => getCommandCenterTask(task.id).catch(() => null)));
      if (run !== runRef.current) return;
      const next: TaskWithSessions[] = [];
      details.forEach((detail, index) => {
        if (!detail) return;
        const steps = detail.steps.filter((step) => step.session_id);
        if (steps.length === 0) return;
        next.push({ task: ordered[index], executorAgentId: detail.task.executor_agent_id, steps });
      });
      setItems(next);
    } catch {
      if (run === runRef.current) setItems([]);
    } finally {
      if (run === runRef.current) setLoading(false);
    }
  }, [excludeTaskId]);

  useEffect(() => {
    setLoading(true);
    void load();
  }, [load]);
  useCommandCenterEvents(() => void load());
  return { items, loading };
}

const ROW_CLASS = "flex w-full items-center gap-2 rounded-md px-2 py-1 text-left";

/** 一行步骤：带会话号的可点（进去）。 */
function StepRow({
  label,
  status,
  attention,
  active = false,
  onOpen,
}: {
  label: string;
  status: StepStatus;
  attention: Attention;
  /** 当前所在的步骤：高亮。 */
  active?: boolean;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className={cn(ROW_CLASS, "hover:bg-accent/50", active && "bg-accent")}
      title={t("commandCenter.step.enterSession")}
      onClick={onOpen}
    >
      <span className={cn("min-w-0 flex-1 truncate", active ? "font-medium text-foreground" : "text-foreground/90")}>
        {label}
      </span>
      <span className="shrink-0 text-muted-foreground">
        {t(STEP_STATUS_LABEL_KEY[status] ?? "commandCenter.unknown.status")}
      </span>
      {attention !== "none" && <AttentionBadge attention={attention} />}
    </button>
  );
}

/** 还没有会话号的步骤：只是列着，点不进去。 */
function PendingStepRow({ label, status, attention }: { label: string; status: StepStatus; attention: Attention }) {
  const { t } = useTranslation();
  return (
    <div className={cn(ROW_CLASS, "cursor-default text-muted-foreground")} title={t("commandCenter.stepSessionPanel.noSessionYet")}>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="shrink-0">{t(STEP_STATUS_LABEL_KEY[status] ?? "commandCenter.unknown.status")}</span>
      {attention !== "none" && <AttentionBadge attention={attention} />}
    </div>
  );
}

/**
 * 带步骤会话的任务清单：点开一个任务，它的步骤会话都在里面，点一步进去。
 * 没有这样的任务时整块不显示（标题也不出）。`hint`：标题下多一行「点一步就能进它的会话」
 * （空态里用；步骤会话里的「其他任务」地方紧，不加）。
 */
function TasksWithSessions({
  excludeTaskId,
  title,
  hint = false,
}: {
  excludeTaskId: string | null;
  title: string;
  hint?: boolean;
}) {
  const { t } = useTranslation();
  const { items, loading } = useTasksWithStepSessions(excludeTaskId);
  if (!loading && items.length === 0) return null;
  return (
    <section className="flex flex-col gap-1.5" data-panel-other-tasks={excludeTaskId ?? "all"}>
      <h4 className="text-[11px] font-medium text-muted-foreground">{title}</h4>
      {loading && <p className="text-muted-foreground">{t("commandCenter.loading")}</p>}
      {!loading && hint && (
        <p className="text-muted-foreground">{t("commandCenter.stepSessionPanel.tasksWithSessionsHint")}</p>
      )}
      {!loading && (
        <ul className="flex flex-col gap-1">
          {items.map(({ task, executorAgentId, steps }) => (
            <li key={task.id}>
              <details data-task-nav={task.id} className="rounded-md border border-border/60">
                <summary className="flex w-full cursor-pointer list-none items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent/50 [&::-webkit-details-marker]:hidden">
                  <span className="min-w-0 flex-1 truncate text-foreground/90" title={task.title}>
                    {task.title}
                  </span>
                  <TaskStatusBadge status={task.status} />
                </summary>
                <ul className="flex flex-col gap-0.5 border-t border-border/40 p-1">
                  {steps.map((step) => (
                    <li key={step.id}>
                      <StepRow
                        label={`${t("commandCenter.step.position", { n: step.position })} · ${step.title}`}
                        status={step.status}
                        attention={step.attention}
                        onOpen={() =>
                          openStepSession({
                            projectPath: step.project_path,
                            sessionId: step.session_id ?? "",
                            agentId: step.agent_id ?? executorAgentId,
                          })
                        }
                      />
                    </li>
                  ))}
                </ul>
              </details>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function CommandCenterStepPanelBody({ ctx }: { ctx: SessionKernelContext }) {
  const { t } = useTranslation();
  const sessionId = ctx.sessionId;
  const { info, loading } = useCommandCenterStepForSession(sessionId);
  // ctx 的命令面每次重建都是新函数：经 ref 取最新的，下面的收起效果只在结论变化时跑。
  const closePanelRef = useRef(ctx.closePanel);
  closePanelRef.current = ctx.closePanel;
  // 这个面板实例显示过步骤内容。之后会话变成普通会话才自动收起（面板是因为那个步骤才出现的）；
  // 一打开就是普通会话的不收——显示空态（用户：「打开会一闪而逝，应该是有一个空态的展示」）。
  const shownStepRef = useRef(false);
  useEffect(() => {
    if (info !== null) shownStepRef.current = true;
  }, [info]);

  // 普通会话（不属于任何步骤）。还没选中会话时不下结论。
  const ordinary = sessionId !== null && !loading && info === null;
  useEffect(() => {
    if (ordinary && shownStepRef.current) closePanelRef.current();
  }, [ordinary]);

  if (loading) return <p className="p-2 text-xs text-muted-foreground">{t("commandCenter.loading")}</p>;
  if (sessionId === null) return null;
  if (info === null) {
    // 空态：普通会话里打开。不收起。
    return (
      <div className="flex flex-col gap-3 p-1 text-xs" data-panel="command-center-step" data-panel-state="empty">
        <p className="text-sm font-medium text-foreground">{t("commandCenter.stepSessionPanel.emptyTitle")}</p>
        <p className="leading-relaxed text-muted-foreground">{t("commandCenter.stepSessionPanel.emptyHint")}</p>
        <div>
          {/* 与左栏入口同一个落点：需要你处理的 → 上次看过的 → 最近有动静的（公司实测反馈轮第 11 条）。 */}
          <Button variant="outline" size="xs" onClick={() => void openCommandCenterAtAttention()}>
            {t("commandCenter.stepSessionPanel.openCommandCenter")}
          </Button>
        </div>
        <TasksWithSessions
          excludeTaskId={null}
          title={t("commandCenter.stepSessionPanel.tasksWithSessions")}
          hint
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 p-1 text-xs" data-panel="command-center-step" data-panel-state="task">
      <div className="flex items-start justify-between gap-2">
        <h3 className="min-w-0 break-words text-sm font-semibold text-foreground" title={info.task_title}>
          {info.task_title}
        </h3>
        <Button variant="outline" size="xs" className="shrink-0" onClick={() => openCommandCenter(info.task_id)}>
          {t("commandCenter.stepSessionPanel.back")}
        </Button>
      </div>

      <section className="flex flex-col gap-1.5">
        <h4 className="text-[11px] font-medium text-muted-foreground">{t("commandCenter.stepSessionPanel.currentStep")}</h4>
        <CurrentStep info={info} />
      </section>

      <section className="flex flex-col gap-1.5">
        <h4 className="text-[11px] font-medium text-muted-foreground">{t("commandCenter.stepSessionPanel.allSteps")}</h4>
        <StepList steps={info.steps} activeId={info.step_id} />
      </section>

      <TasksWithSessions excludeTaskId={info.task_id} title={t("commandCenter.stepSessionPanel.otherTasks")} />
    </div>
  );
}

/**
 * 一个任务的全部步骤。序号用档案里的显示序号（批次之后序号跨批次连续，不能按行号数）；
 * 任务安排过多个批次时，批次之间有一行「第 N 批」分段（任务批次）。
 */
function StepList({ steps, activeId }: { steps: StepBrief[]; activeId: string }) {
  const { t } = useTranslation();
  const multiBatch = new Set(steps.map((brief) => brief.batch_no)).size > 1;
  return (
    <ul className="flex flex-col gap-0.5" data-panel-step-list>
      {steps.map((brief: StepBrief, index: number) => {
        const label = `${t("commandCenter.step.position", { n: brief.position || index + 1 })} · ${brief.title}`;
        const startsBatch = index === 0 || steps[index - 1].batch_no !== brief.batch_no;
        return (
          <li key={brief.id} className="flex flex-col gap-0.5">
            {multiBatch && startsBatch && (
              <p className="px-2 pt-1 text-[11px] font-medium text-muted-foreground" data-panel-batch={brief.batch_no}>
                {t("commandCenter.batch.named", { no: brief.batch_no })}
              </p>
            )}
            {brief.session_id ? (
              <StepRow
                label={label}
                status={brief.status}
                attention={brief.attention}
                active={brief.id === activeId}
                onOpen={() =>
                  openStepSession({ projectPath: brief.project_path, sessionId: brief.session_id ?? "", agentId: null })
                }
              />
            ) : (
              <PendingStepRow label={label} status={brief.status} attention={brief.attention} />
            )}
          </li>
        );
      })}
    </ul>
  );
}

function CurrentStep({ info }: { info: StepInfo }) {
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-border bg-card p-2">
      <span className="break-words text-sm font-medium text-foreground">{info.step_title}</span>
      <span className="flex flex-wrap items-center gap-1.5">
        <StepStatusBadge status={info.step_status} />
        <AttentionBadge attention={info.attention} />
      </span>
    </div>
  );
}
