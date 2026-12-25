/**
 * 任务导航面板（v0.10.0 需求2；装包实测反馈后改版；装包后第九轮反馈只显示当前任务）：会话右上角的悬浮「任务」面板。
 *
 * 它是会话插件（停靠面板挂载点）的内容件，只经受控上下文取会话号、发命令。任务的两种会话形态都认
 * （用户：「主会话和步骤会话均能识别到当前任务情况」）：
 * - 步骤会话里：任务名、本步骤（标题 / 状态 / 注意标记）、全部步骤（按批次分段，序号与详情一致）；
 * - 主会话（分派者的会话）里：任务名、全部步骤——主会话不是某一步，没有「本步骤」；
 * - 带会话号的步骤都能直接点进去——跨项目也在这里切（和指挥台「进入会话」同一条路：经导航事件
 *   交给 App，面板自己不切项目）；
 * - 普通会话里打开：显示空态（这个会话不属于任务的步骤），不自动收起（用户：「非任务会话，打开会
 *   一闪而逝，应该是有一个空态的展示」）；
 * - 只显示当前任务，不列别的任务（用户：「去除其他任务的情况显示，只显示当前任务的情况」）——
 *   所以面板只需要读它所在会话的那一份结论；
 * - 右上角是进这个任务看板的图标按钮（用户：「改成进入任务看板，呈现效果就是一个看板指挥部效果的图标，
 *   鼠标放上显示进入任务看板。点击后进入任务看板页面」）：两种会话形态里都有；换页由 App 做（经导航
 *   事件），请求里带上「落在看板」；
 * - 从任务的会话切到普通会话时仍自动收起：面板是因为那个任务才出现的，缘由没了就收（面板外壳
 *   由宿主画，插件只能从里面收）；
 * - 数据直接取指挥台的查询命令；任务层每次变更后重查（状态跟着走）。
 *
 * 任务与步骤全部叫 command center 这一套词：本文件被会话内核的零任务语义
 * 守卫扫描，不得出现旧任务实现的任何标识符。
 */
import { useEffect, useRef } from "react";
import { ChevronDown, MessagesSquare, SquareKanban } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { openCommandCenter, openStepSession } from "@/lib/command-center-nav";
import { openCommandCenterAtAttention } from "../attention-jump";
import { cn } from "@/lib/utils";
import { groupByBatchNo, stepProgressSummary, useBatchExpandedState } from "../batch-collapse";
import type { SessionKernelContext } from "@/features/session-kernel/plugins/types";
import { STEP_STATUS_LABEL_KEY } from "../labels";
import { isStepInfo, useCommandCenterStepForSession } from "../use-command-center";
import type { Attention, StepBrief, StepInfo, StepStatus } from "../types";
import { AttentionBadge, StepStatusBadge } from "./status-badge";
import { StepRunningPulse } from "./step-running-pulse";
import { StepExecutorText } from "./step-executor";
// v0.10.1 需求6：这一步换过执行者时写着之前是谁（没换过的不画）。
import { StepPreviousExecutor } from "@/features/session-handoff/components/step-handoff";

const ROW_CLASS = "flex w-full items-center gap-2 rounded-md px-2 py-1 text-left";

/** 一行步骤：带会话号的可点（进去）。 */
function StepRow({
  label,
  status,
  attention,
  executorId = null,
  active = false,
  onOpen,
}: {
  label: string;
  status: StepStatus;
  attention: Attention;
  /** 这一步由谁执行（智能体 id；分步指定的任务才有，统一执行者的任务不显示，决策清单 E27）。 */
  executorId?: string | null;
  /** 当前所在的步骤：高亮。 */
  active?: boolean;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className={cn(ROW_CLASS, "hover:bg-hover", active && "bg-active")}
      title={t("commandCenter.step.enterSession")}
      onClick={onOpen}
    >
      <StepRowLabel label={label} executorId={executorId} active={active} />
      <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
        {/* 执行中带呼吸点（需求25，三处同一套）；其它状态只有文字，照旧。 */}
        {status === "running" && <StepRunningPulse className="bg-primary" />}
        {t(STEP_STATUS_LABEL_KEY[status] ?? "commandCenter.unknown.status")}
      </span>
      {attention !== "none" && <AttentionBadge attention={attention} />}
    </button>
  );
}

/** 行首的标题；给了执行者时在标题下面再写一行「执行：X」（v0.10.1 需求4 S7）。 */
function StepRowLabel({ label, executorId, active = false }: { label: string; executorId: string | null; active?: boolean }) {
  const titleClass = active ? "font-medium text-foreground" : "text-foreground/90";
  if (executorId === null) {
    return <span className={cn("min-w-0 flex-1 truncate", titleClass)}>{label}</span>;
  }
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className={cn("truncate", titleClass)}>{label}</span>
      <span className="truncate text-2xs font-normal text-muted-foreground" data-panel-step-executor="">
        <StepExecutorText executorId={executorId} />
      </span>
    </span>
  );
}

/** 还没有会话号的步骤：只是列着，点不进去。 */
function PendingStepRow({
  label,
  status,
  attention,
  executorId = null,
}: {
  label: string;
  status: StepStatus;
  attention: Attention;
  executorId?: string | null;
}) {
  const { t } = useTranslation();
  return (
    <div className={cn(ROW_CLASS, "cursor-default text-muted-foreground")} title={t("commandCenter.stepSessionPanel.noSessionYet")}>
      {executorId === null ? (
        <span className="min-w-0 flex-1 truncate">{label}</span>
      ) : (
        <StepRowLabel label={label} executorId={executorId} />
      )}
      <span className="flex shrink-0 items-center gap-1">
        {status === "running" && <StepRunningPulse className="bg-primary" />}
        {t(STEP_STATUS_LABEL_KEY[status] ?? "commandCenter.unknown.status")}
      </span>
      {attention !== "none" && <AttentionBadge attention={attention} />}
    </div>
  );
}

export function CommandCenterStepPanelBody({ ctx }: { ctx: SessionKernelContext }) {
  const { t } = useTranslation();
  const sessionId = ctx.sessionId;
  const { info, loading } = useCommandCenterStepForSession(sessionId);
  // ctx 的命令面每次重建都是新函数：经 ref 取最新的，下面的收起效果只在结论变化时跑。
  const closePanelRef = useRef(ctx.closePanel);
  closePanelRef.current = ctx.closePanel;
  // 这个面板实例显示过任务的会话内容（步骤会话或主会话）。之后会话变成普通会话才自动收起（面板是因为
  // 那个任务才出现的）；一打开就是普通会话的不收——显示空态（用户：「打开会一闪而逝，应该是有一个空态的展示」）。
  const shownTaskRef = useRef(false);
  useEffect(() => {
    if (info !== null) shownTaskRef.current = true;
  }, [info]);

  // 普通会话（不属于任务的步骤、也不是任务的主会话）。还没选中会话时不下结论。
  const ordinary = sessionId !== null && !loading && info === null;
  useEffect(() => {
    if (ordinary && shownTaskRef.current) closePanelRef.current();
  }, [ordinary]);

  if (loading) return <p className="p-2 text-xs text-muted-foreground">{t("commandCenter.loading")}</p>;
  if (sessionId === null) return null;
  if (info === null) {
    // 空态：普通会话里打开。不收起，也不列别的任务（只显示当前任务）。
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
      </div>
    );
  }

  const step = isStepInfo(info) ? info : null;
  // 每一步写「执行：X」，「本步骤」也写（v0.10.1 需求4 S7；v0.10.3 需求1：执行者方式退休，每个任务都写）。
  // 步骤自己没记执行者的用任务的默认执行者。
  const executorIdOfLine = (ownAgent: string | null): string | null => {
    if (info === null) return null;
    return ownAgent?.trim() || info.executor_agent_id;
  };
  return (
    <div
      className="flex flex-col gap-3 p-1 text-xs"
      data-panel="command-center-step"
      data-panel-state={step !== null ? "task" : "lead"}
      data-panel-role={step !== null ? "step" : "lead"}
      data-panel-task={info.task_id}
    >
      <div className="flex items-start justify-between gap-2">
        <h3 className="min-w-0 break-words text-sm font-semibold text-foreground" title={info.task_title}>
          {info.task_title}
        </h3>
        <div className="flex shrink-0 items-center gap-0.5">
          {/* 步骤会话里：进这个任务的主会话（v0.10.2 需求15 第 6 条，E3）——落在指挥台的「会话」页签。
              主会话里自己就是主会话，不出这一枚。 */}
          {step !== null && (
            <Button
              variant="ghost"
              size="icon-xs"
              className="-mt-0.5 text-muted-foreground hover:text-foreground"
              title={t("commandCenter.stepSessionPanel.openLead")}
              aria-label={t("commandCenter.stepSessionPanel.openLead")}
              data-panel-lead-link
              onClick={() => openCommandCenter(info.task_id, "chat")}
            >
              <MessagesSquare className="size-4" aria-hidden />
            </Button>
          )}
          {/* 进这个任务的看板：图标钮，悬停提示与读屏名字同一个文案。 */}
          <Button
            variant="ghost"
            size="icon-xs"
            className="-mt-0.5 text-muted-foreground hover:text-foreground"
            title={t("commandCenter.stepSessionPanel.openBoard")}
            aria-label={t("commandCenter.stepSessionPanel.openBoard")}
            data-panel-board-link
            onClick={() => openCommandCenter(info.task_id, "board")}
          >
            <SquareKanban className="size-4" aria-hidden />
          </Button>
        </div>
      </div>

      {step !== null && (
        <section className="flex flex-col gap-1.5">
          <h4 className="text-2xs font-medium text-muted-foreground">{t("commandCenter.stepSessionPanel.currentStep")}</h4>
          <CurrentStep
            info={step}
            executorId={executorIdOfLine(step.steps.find((brief) => brief.id === step.step_id)?.agent_id ?? null)}
          />
        </section>
      )}

      <section className="flex flex-col gap-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <h4 className="text-2xs font-medium text-muted-foreground">{t("commandCenter.stepSessionPanel.allSteps")}</h4>
          {/* 统一进度串（批次03，R25C-5）：跳过算了结、状态数列全，与胶囊 / 看板同一份计算同一串。 */}
          {info.steps.length > 0 && (
            <span className="shrink-0 text-2xs tabular-nums text-muted-foreground" data-panel-progress="">
              {stepProgressSummary(t, info.steps)}
            </span>
          )}
        </div>
        <StepList
          taskId={info.task_id}
          steps={info.steps}
          activeId={step?.step_id ?? null}
          executorAgentId={info.executor_agent_id}
          showExecutors
          executorIdOfLine={executorIdOfLine}
        />
      </section>
    </div>
  );
}

/**
 * 一个任务的全部步骤。序号用档案里的显示序号（批次之后序号跨批次连续，不能按行号数）；
 * 任务安排过多个批次时，批次之间有一行「第 N 批」分段（任务批次）——批次行可折叠（需求25）：
 * 全部完成的批次默认收起，点开才展开；正看的步骤所在批次强制展开（人手动收的仍算数）。
 * `activeId`：当前所在的步骤（主会话里没有，传 null）。
 */
function StepList({
  taskId,
  steps,
  activeId,
  executorAgentId,
  showExecutors = false,
  executorIdOfLine,
}: {
  taskId: string;
  steps: StepBrief[];
  activeId: string | null;
  /** 任务定格的执行智能体：步骤自己没记执行者时用它。 */
  executorAgentId: string | null;
  /** 分步指定的任务：每一步写「执行：X」（v0.10.1 需求4 S7）；统一执行者的任务不写（E27）。 */
  showExecutors?: boolean;
  /** 一步的执行者（智能体 id）；`ownAgent` 是步骤自己记的执行者（没记 = 用任务的默认）。 */
  executorIdOfLine: (ownAgent: string | null) => string | null;
}) {
  const { t } = useTranslation();
  const multiBatch = new Set(steps.map((brief) => brief.batch_no)).size > 1;
  // 批次开合走三处共用的判定 + 记忆（需求25）；开合表与渲染用同一份分段（按首次出现顺序）。
  const sections = groupByBatchNo(steps);
  const { expanded, toggle } = useBatchExpandedState(taskId, sections, { activeStepId: activeId });
  // 旧步骤可能没记显示序号：按整份清单里的行号兑一下（和以前按整表下标算同一个口径）。
  const fallbackNoOf = new Map(steps.map((brief, index) => [brief.id, brief.position || index + 1]));
  return (
    <ul className="flex flex-col gap-0.5" data-panel-step-list>
      {sections.flatMap((section) => {
        // 单批次不出批次行、也不折叠：没有批次行就没有展开入口，行照常全列（需求25 口径）。
        const isOpen = multiBatch ? (expanded.get(section.no) ?? true) : true;
        return [
          ...(multiBatch
            ? [
                <li key={`batch-${section.no}`}>
                  <button
                    type="button"
                    data-panel-batch={section.no}
                    data-panel-batch-toggle={section.no}
                    aria-expanded={isOpen}
                    onClick={() => toggle(section.no)}
                    className="flex w-full items-center gap-1.5 rounded px-2 pt-1 text-left text-2xs font-medium text-muted-foreground transition-fast hover:text-foreground"
                  >
                    <ChevronDown
                      aria-hidden
                      className={cn("size-3 shrink-0 transition-transform", !isOpen && "-rotate-90")}
                    />
                    <span>{t("commandCenter.batch.named", { no: section.no })}</span>
                    <span className="tabular-nums">{t("commandCenter.batch.stepCount", { count: section.steps.length })}</span>
                  </button>
                </li>,
              ]
            : []),
          // 收起的批次只留批次行；步骤行（连同「之前是谁」那行）不渲染。
          ...(isOpen
            ? section.steps.map((brief) => {
                const label = `${t("commandCenter.step.position", { n: fallbackNoOf.get(brief.id) ?? brief.position })} · ${brief.title}`;
                const executorId = showExecutors ? executorIdOfLine(brief.agent_id) : null;
                return (
                  <li key={brief.id} className="flex flex-col gap-0.5">
                    {brief.session_id ? (
                      <StepRow
                        label={label}
                        status={brief.status}
                        attention={brief.attention}
                        executorId={executorId}
                        active={brief.id === activeId}
                        // 带上这一步的执行智能体（v0.10.0 终审 Z-P1-4）：步骤自己没记的用任务定格的那家，和看板
                        // 「进入会话」、方案卡片同一条规则。不带的话按会话区当前的那家去读，别家智能体执行的步骤
                        // 读出来是一段空会话。
                        onOpen={() =>
                          openStepSession({
                            projectPath: brief.project_path,
                            sessionId: brief.session_id ?? "",
                            agentId: brief.agent_id ?? executorAgentId ?? null,
                          })
                        }
                      />
                    ) : (
                      <PendingStepRow label={label} status={brief.status} attention={brief.attention} executorId={executorId} />
                    )}
                    <StepPreviousExecutor
                      stepId={brief.id}
                      version={`${brief.status}:${brief.session_id ?? ""}`}
                      className="px-2"
                    />
                  </li>
                );
              })
            : []),
        ];
      })}
    </ul>
  );
}

function CurrentStep({ info, executorId = null }: { info: StepInfo; executorId?: string | null }) {
  const { t } = useTranslation();
  // 这一步沿用了谁的会话（v0.10.3 需求10）：同一条会话上比它早、离它最近的那一步。
  const inheritSource = info.steps
    .filter(
      (brief) =>
        brief.id !== info.step_id &&
        brief.session_id !== null &&
        brief.session_id === info.session_id,
    )
    .sort((a, b) => a.position - b.position)
    .pop();
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-l2 bg-card p-2">
      <span className="break-words text-sm font-medium text-foreground">{info.step_title}</span>
      {inheritSource !== undefined && (
        <span className="text-2xs text-muted-foreground" data-panel-session-from="">
          {t("commandCenter.step.sessionFrom", { n: inheritSource.position })}
        </span>
      )}
      <span className="flex flex-wrap items-center gap-1.5">
        <StepStatusBadge status={info.step_status} />
        <AttentionBadge attention={info.attention} />
      </span>
      {executorId !== null && (
        <span className="break-words text-2xs text-muted-foreground" data-panel-step-executor-current="">
          <StepExecutorText executorId={executorId} />
        </span>
      )}
      <StepPreviousExecutor stepId={info.step_id} version={`${info.step_status}:${info.session_id ?? ""}`} />
    </div>
  );
}
