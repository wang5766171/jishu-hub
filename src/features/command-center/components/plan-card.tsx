/**
 * 会话里的方案卡片（v0.10.0 装包后第四轮反馈，用户：「进入会话页签，也应该能看到之前创建方案的历史
 * 会话记录。方案应该在会话中直接渲染出来，这样调整好后的方案也直接在会话中直接渲染出来，用户可以在
 * 会话中直接确认方案没有问题，开始执行」）。
 *
 * 它是会话插件 `session.command-center-plan-card` 的内容件（内核里只放描述符）：接管代码块语言
 * `jishu-plan`。这种代码块不是模型写的——读分派者会话时，引擎把**最后一版落了地的方案**换成一条只有
 * 这种代码块的助手消息（`rust:command_center/talk.rs` `project_lead_engine_turns`），内容是落地时
 * 记下的那一笔（`plan_adopted` 事件的 data）：`{ latest, batch_no, reason, adjusted, plan }`。
 *
 * 卡片上画的步骤不取代码块里那一版，取**任务当前的步骤**（v0.10.0 装包后第七轮反馈第 7 条，用户：
 * 「这个任务经过多次调整，但是会话中的卡片应该和右上角的任务卡片一致才对」）：和右上角「任务」面板
 * 同一份数据、同一套序号和状态说法（`step-session-panel.tsx`），方案每调整一次、步骤每走一步，
 * 卡片跟着变。旧版方案不留卡片（用户：「不留」）——卡片画的是当前步骤，留几张也是同一份内容。
 *
 * v0.10.2 需求15 批次03：主会话里这张卡不再铺在消息列末尾，收进输入框上方的方案胶囊（`plan-capsule.tsx`），
 * 点开居中展开的面板里画的就是这里的 `PlanCardBody`。任务详情取得到时，这条会话里的 `jishu-plan`
 * 代码块不再重复渲染（`LeadTaskContext.detailReady`）；取不到（不在指挥台里、或任务已删）照旧按代码块画。
 * 卡上有版本行「第 N 版 · 时间 · 谁改的」和折叠的「调整记录」（`plan-revisions.tsx`）。
 *
 * 批次03 的三件（用户 2026-12-19 上午的反馈）：
 * - 每张步骤卡固定「执行智能体」「模型」两栏（分步指定的任务），所有卡高度一致；没开始的步骤两栏可以直接改
 *   （改了就是一次直接调整），已经开始了的只读——不再出现「方案待确认时一高一矮两副样子」。
 * - 「…」调整菜单在卡片右下角（两栏下面那一行的最右），不再和被截断的标题挤在右上角。
 * - 改一步只重画那一张卡：每张卡是 memo 件，方案重读回来后内容没变的步骤沿用旧对象（按字段比较），
 *   别的卡不重画（`data-tile-renders` 记着每张卡画了几次，测试与排障看它）。
 *
 * 待确认方案时卡上有「开始执行」，在会话里就能确认。已经有会话的步骤点标题那一段就进它的会话
 * （v0.10.0 需求2 装包后第九轮反馈，用户：「方案卡片，会话里的方案卡片，支持点击快速进入步骤会话」）。
 */
import { createContext, memo, useCallback, useContext, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, MessageSquareMore } from "lucide-react";
import { Button } from "@/components/ui/button";
import { openStepSession } from "@/lib/command-center-nav";
import { cn } from "@/lib/utils";
import { setBatchExpanded, groupByBatchNo, stepProgressSummary, useBatchExpandedState } from "../batch-collapse";
import { CommandCenterContext } from "../use-command-center";
import type { CommandCenterStep, CommandCenterTask } from "../types";
import { canAdjustStep, canSwitchExecutor } from "../executor-mode";
import { STEP_STATUS_LABEL_KEY } from "../labels";
import { useActionState } from "../use-action-state";
import { AttentionBadge } from "./status-badge";
import { StepRunningPulse } from "./step-running-pulse";
import { PlanRevisionsArea } from "./plan-revisions";
import { AppendStepControl, StepAdjustMenu } from "./step-adjust";
import { StepEditor } from "./step-editor";
import { StepExecutorPicker } from "./step-executor";
// v0.10.1 需求6：这一步换过执行者时写着之前是谁（没换过的不画）。
import { StepPreviousExecutor } from "@/features/session-handoff/components/step-handoff";

/** 分派者那条会话属于哪个任务、任务现在什么状态（`LeadConversation` 给；不在那里面时为空）。 */
export interface LeadTaskContextValue {
  taskId: string | null;
  taskStatus: CommandCenterTask["status"] | null;
  /**
   * 任务详情取得到（v0.10.2 需求15）：主会话视图已在消息列最后面固定画了一张当前方案卡，
   * 代码块渲染件不再画，免得同一张卡出现两次。缺省 false = 照旧按代码块画。
   */
  detailReady?: boolean;
}

export const LeadTaskContext = createContext<LeadTaskContextValue>({ taskId: null, taskStatus: null });

interface PlanStep {
  id: string;
  title: string;
  instruction: string;
  project: string;
  depends_on: string[];
  agent?: string | null;
}

/** 代码块里的那份数据（见文件头）。`plan` 是落地那一版的快照，卡片不拿它画步骤，只认得出它是方案。 */
export interface PlanCardData {
  latest: boolean;
  batch_no: number;
  reason: string | null;
  adjusted: boolean;
  plan: { title: string | null; steps: PlanStep[] };
}

/** 卡片的状态：跟着任务状态走（只有最新一版方案有卡片）。 */
export type PlanCardState = "awaiting" | "adjusting" | "running" | "done" | "cancelled";

export function parsePlanCard(code: string): PlanCardData | null {
  let raw: unknown;
  try {
    raw = JSON.parse(code);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const plan = value.plan as { title?: unknown; steps?: unknown } | undefined;
  if (!plan || !Array.isArray(plan.steps)) return null;
  const steps: PlanStep[] = [];
  for (const item of plan.steps) {
    if (!item || typeof item !== "object") continue;
    const step = item as Record<string, unknown>;
    steps.push({
      id: typeof step.id === "string" ? step.id : "",
      title: typeof step.title === "string" ? step.title : "",
      instruction: typeof step.instruction === "string" ? step.instruction : "",
      project: typeof step.project === "string" ? step.project : "",
      depends_on: Array.isArray(step.depends_on) ? step.depends_on.filter((d): d is string => typeof d === "string") : [],
      agent: typeof step.agent === "string" ? step.agent : null,
    });
  }
  return {
    latest: value.latest === true,
    batch_no: typeof value.batch_no === "number" ? value.batch_no : 1,
    reason: typeof value.reason === "string" ? value.reason : null,
    adjusted: value.adjusted === true,
    plan: { title: typeof plan.title === "string" ? plan.title : null, steps },
  };
}

/** 卡片该显示成什么状态（纯计算，单测直接测它）。 */
export function planCardStateOf(taskStatus: CommandCenterTask["status"] | null): PlanCardState {
  switch (taskStatus) {
    case "confirming":
      return "awaiting";
    case "active":
    case "attention":
      return "running";
    case "done":
      return "done";
    case "cancelled":
      return "cancelled";
    default:
      return "adjusting";
  }
}

const basename = (path: string) => {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : path;
};

/** 方案卡片内容件：代码块语言 `jishu-plan`。主会话里详情取得到时不再画（方案另有胶囊那一份）。 */
export function CommandCenterPlanCard({ code }: { code: string }) {
  const { detailReady, t } = useLeadCardTranslate();
  const data = useMemo(() => parsePlanCard(code), [code]);
  // 任务详情取得到：主会话里方案收在输入框上方的胶囊里（`plan-capsule.tsx`），这里不再重复出现
  // （读不出来的那一份也一样——胶囊那张的数据不靠代码块）。
  if (detailReady === true) return null;
  // 读不出来：不画一个只有角标的空壳。写明读不出来，原文收在下面、展开能看（走查「状态缺失」：以前什么都不画，
  // 代码块被这个渲染件接管了又不回落成普通代码块，内容就看不见了）。
  if (!data) return <PlanCardUnreadable code={code} />;
  // 旧版方案不留卡片（读会话时引擎只留最后一版；这里再挡一道）。
  if (!data.latest) return null;
  return <PlanCardBody title={planCardTitleOf(t, { adjusted: data.adjusted, batchNo: data.batch_no })} />;
}

/** 卡片标题：调整过的写「调整后的方案」，第 2 批起写「第 N 批方案」，其余「分派方案」。 */
export function planCardTitleOf(
  t: (key: string, options?: Record<string, string>) => string,
  { adjusted, batchNo }: { adjusted: boolean; batchNo: number },
): string {
  return adjusted
    ? t("commandCenter.planCard.adjustedTitle")
    : batchNo > 1
      ? t("commandCenter.batch.planTitle", { no: String(batchNo) })
      : t("commandCenter.plan.title");
}

/** 渲染件自己的翻译钩子（内容件都要 i18n；抽出来是让早退分支也用同一个 t）。 */
function useLeadCardTranslate() {
  const { t } = useTranslation();
  const lead = useContext(LeadTaskContext);
  return { t, detailReady: lead.detailReady };
}

function PlanCardUnreadable({ code }: { code: string }) {
  const { t } = useTranslation();
  return (
    <div data-plan-card-broken="" className="rounded-lg border border-l2 p-3 text-xs">
      <p className="text-muted-foreground">{t("commandCenter.planCard.broken")}</p>
      <details className="mt-2">
        <summary className="cursor-pointer text-muted-foreground transition-fast hover:text-foreground">
          {t("commandCenter.planCard.raw")}
        </summary>
        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md bg-fill p-2 font-mono text-2xs leading-relaxed">
          {code}
        </pre>
      </details>
    </div>
  );
}

/**
 * 方案卡的身体（胶囊展开的面板里画的就是它，v0.10.2 需求15 批次03）：数据取任务当前的步骤，
 * 状态跟着任务走（活的）；「主智能体正在调整方案…」「已开始执行」这些和代码块那张同一套。
 * 头（标题、版本行、调整记录）、步骤卡网格、底部的「追加步骤」和待确认时的「开始执行」都在这里。
 */
export function PlanCardBody({ title }: { title: string }) {
  const { t } = useTranslation();
  const cc = useContext(CommandCenterContext);
  const { taskId, taskStatus } = useContext(LeadTaskContext);
  const action = useActionState();
  // 这个任务的详情：步骤和任务设置都从这里取（指挥台的数据层；任务每有变化它就更新）。
  const detail = cc !== null && cc.detail !== null && cc.detail.task.id === taskId ? cc.detail : null;
  // 步骤取任务当前的，不取代码块里落地那一版的快照。
  const steps: readonly CommandCenterStep[] | null = detail?.steps ?? null;
  const task = detail?.task ?? null;
  // 点一步进它的会话时，步骤没单独指定智能体就用任务的执行智能体（和看板「进入会话」同一个规矩）。
  const executorAgentId = task?.executor_agent_id ?? null;
  // 不在任何任务里（没给任务号）：不报任务状态，也不给「开始执行」。
  const state = taskId !== null ? planCardStateOf(taskStatus) : null;
  const busy = action.pending !== null;
  const stateText: Record<PlanCardState, string | null> = {
    adjusting: t("commandCenter.planCard.adjusting"),
    running: t("commandCenter.planCard.running"),
    done: t("commandCenter.planCard.done"),
    cancelled: t("commandCenter.planCard.cancelled"),
    awaiting: null,
  };
  const canStart = state === "awaiting" && cc !== null && taskId !== null;
  // 方案修订（v0.10.2 需求15 第 7 条）：版本行 + 折叠的「调整记录」；详情取不到（任务已删）时没有版本号，不画。
  const revision = detail !== null ? detail.task.plan_revision : null;
  // 上次的调整没成功（v0.10.2 需求15 批次02 17.3）：方案卡上也显示同一句（主会话里那条小条带「重试」）。
  const planIssue = detail !== null ? detail.task.last_plan_issue : null;

  return (
    <section
      aria-label={title}
      data-plan-card=""
      data-plan-card-latest="true"
      data-plan-card-state={state ?? "none"}
      className="flex w-full flex-col gap-2 rounded-lg border border-primary/40 bg-card p-3 text-left @container"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
          <MessageSquareMore className="h-3.5 w-3.5 text-primary-ink" aria-hidden="true" />
          {title}
        </h4>
        {/* 拿不到任务详情时（这张卡片出现在指挥台之外）不写进度——那是永远等不到的状态。头部是统一进度串
           （批次03，R25C-6）：与胶囊收起行同源同串，展开里的文字口径一致。 */}
        {steps !== null && steps.length > 0 && (
          <span className="text-xs tabular-nums text-muted-foreground" data-plan-card-progress="">
            {stepProgressSummary(t, steps)}
          </span>
        )}
      </div>
      {/* 版本行 + 调整记录（v0.10.2 需求15 第 7 条第 3 点）。 */}
      <PlanRevisionsArea taskId={taskId} revision={revision} />
      {planIssue !== null && (
        <p className="text-xs text-(--state-err-ink)" data-plan-card-issue="">
          {t("commandCenter.lead.planIssueLine", { text: planIssue.text })}
        </p>
      )}
      {/* 窄卡片 + 多列（用户：「太丑了，优化下，应该窄一些，有效区域占比大一些，可以多列展示」）。列数跟卡片自己的宽度走
         （容器查询，和新建表单同一个写法）：右侧栏打开把卡片挤窄时列数跟着减。两列的门槛是内容宽 42rem——胶囊的面板
         按方案给宽度、再被会话区域截住（`plan-capsule.tsx`），窗口不宽的时候面板落在 600 ~ 700px 之间，这时候
         两列比一列省地方。同一行的卡按行拉伸等高（批次03 F1：不再出现一高一矮、矮卡下面空出一大块）。 */}
      <PlanCardStepGrid steps={steps} task={task} executorAgentId={executorAgentId} />
      {state !== null && stateText[state] !== null && <p className="text-xs text-muted-foreground">{stateText[state]}</p>}
      {canStart && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            disabled={busy || steps === null || steps.length === 0}
            onClick={() => void action.run("start", () => cc.startTask(taskId))}
          >
            {t("commandCenter.plan.start")}
          </Button>
          <span className="text-xs text-muted-foreground">{t("commandCenter.planCard.startHint")}</span>
        </div>
      )}
      {action.error !== null && <p className="text-xs text-(--state-err-ink)">{action.error}</p>}
    </section>
  );
}

// ── 卡片上的步骤格（批次03 F1 / F2 / F4）───────────────────────────────────

/** 卡上两栏暂时不能改的任务状态：主智能体正在出方案（避免和落地撞车）、任务已结束（那是「安排下一批」的事）。
 *  方案待确认不算——那时候选执行者本来就是这一格的事。 */
const PICK_LOCKED_TASK: ReadonlySet<CommandCenterTask["status"]> = new Set(["dispatching", "done", "cancelled"]);

/** 两个步骤对象字段是不是全一样（方案重读回来后沿用旧对象的判据）。 */
function planStepEqual(a: CommandCenterStep, b: CommandCenterStep): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 卡片上用得到的任务字段（两栏的默认值与文案、可调的门、确认面板的开关）：这些没变，卡就不必重画。 */
function planTaskEqual(a: CommandCenterTask, b: CommandCenterTask): boolean {
  return (
    a.id === b.id &&
    a.status === b.status &&
    a.executor_mode === b.executor_mode &&
    a.executor_agent_id === b.executor_agent_id &&
    a.executor_provider === b.executor_provider &&
    a.executor_model === b.executor_model
  );
}

interface PlanCardStepTileProps {
  step: CommandCenterStep;
  task: CommandCenterTask;
  /** 任务的全部步骤：「…」里上移 / 下移按当前次序算。内容没变时这里是旧数组也不碍事（只用 id 和次序）。 */
  steps: readonly CommandCenterStep[];
  /** 全部步骤的「id:次序」清单：挪动 / 增删会变，只有内容变的步骤不算。 */
  orderKey: string;
  executorAgentId: string | null;
  onOpenEditor: (stepId: string, kind: "edit" | "insert", batchNo: number) => void;
}

/**
 * 一张步骤卡。memo 件（批次03 F1）：内容没变的步骤沿用旧对象、次序没动、任务相关字段没变，就不重画——
 * 方案每读回来一次（任务每有变化详情就换一份新对象），只有动过的那一张卡重画。
 * `data-tile-renders` 是这张卡至今画了几次（排障与单测看它：改一步的模型，别的卡该是 1）。
 */
const PlanCardStepTile = memo(function PlanCardStepTile({
  step,
  task,
  steps,
  executorAgentId,
  onOpenEditor,
}: PlanCardStepTileProps) {
  const rendersRef = useRef(0);
  rendersRef.current += 1;
  const { t } = useTranslation();
  // 方案待确认：这一格是选执行者的地界（确认面板同款的下拉），「…」不给；其余状态对可调步骤都给。
  // v0.10.3 需求1：执行者方式退休，每个任务都画执行者下拉。
  const awaiting = task.status === "confirming";
  // 两栏（批次03 F2）：没开始的步骤（排队中 / 就绪 / 已暂缓）可以直接改——改了就是一次直接调整；
  // 已经开始的只读（禁用态，高度和样子一样）。
  const pickLocked = !canSwitchExecutor(step) || PICK_LOCKED_TASK.has(task.status);
  const adjustable = !awaiting && canAdjustStep(step);
  const header = (
    <>
      <p className="truncate text-sm text-foreground" title={step.title}>
        <span className="text-xs tabular-nums text-muted-foreground">
          {t("commandCenter.step.position", { n: step.position })} ·
        </span>{" "}
        {step.title}
      </p>
      <p className="mt-0.5 flex items-center gap-1.5 text-2xs text-muted-foreground">
        {/* 执行中带呼吸点（需求25，三处同一套）；其它状态只有文字，照旧。 */}
        {step.status === "running" && <StepRunningPulse className="bg-primary" />}
        <span className="shrink-0">{t(STEP_STATUS_LABEL_KEY[step.status] ?? "commandCenter.unknown.status")}</span>
        {step.attention !== "none" && <AttentionBadge attention={step.attention} />}
        <span className="truncate" title={step.project_path}>
          {basename(step.project_path)}
        </span>
        {/* 这一步的树（v0.10.2 需求16）：备好了写树名，悬停看整棵树的路径。 */}
        {step.worktree_path !== null && (
          <span className="truncate" title={step.worktree_path} data-plan-card-step-worktree={step.id}>
            {t("commandCenter.planCard.worktree", { branch: step.worktree_branch ?? "" })}
          </span>
        )}
      </p>
      {/* v0.10.1 需求6：这一步换过执行者时写着之前是谁（没换过的不画）。 */}
      <StepPreviousExecutor stepId={step.id} version={`${step.status}:${step.updated_at ?? ""}`} />
    </>
  );
  return (
    <div
      className="flex h-full min-w-0 flex-col rounded-lg border border-l2 bg-background/60 px-2.5 py-1.5 text-left"
      data-plan-card-step={step.id}
      data-step-status={step.status}
      data-tile-renders={rendersRef.current}
    >
      {step.session_id !== null ? (
        // 这一步已经有会话了：点头部那一段进它的会话（v0.10.0 需求2 装包后第九轮反馈）。两栏和「…」是按钮，
        // 不能包在按钮里，所以只有头部那一段是链接。和会话页「任务」面板点一步同一条路：经导航事件交给 App。
        <button
          type="button"
          className="min-w-0 cursor-pointer text-left transition-fast hover:text-primary-ink"
          title={t("commandCenter.step.enterSession")}
          data-plan-card-step-link={step.id}
          onClick={() =>
            openStepSession({
              projectPath: step.project_path,
              sessionId: step.session_id ?? "",
              agentId: step.agent_id ?? executorAgentId,
            })
          }
        >
          {header}
        </button>
      ) : (
        <div className="min-w-0">{header}</div>
      )}
      <div className="mt-1" data-plan-card-executor-picker={step.id}>
        <StepExecutorPicker step={step} task={task} picker="plan-card-agent" locked={pickLocked} className="w-full" />
      </div>
      {/* 「…」在右下角（批次03 F4）：两栏下面那一行的最右，不再和被截断的标题挤在右上角。 */}
      {adjustable && (
        <div className="mt-0.5 flex justify-end">
          <StepAdjustMenu
            step={step}
            task={task}
            steps={steps}
            onEdit={() => onOpenEditor(step.id, "edit", step.batch_no)}
            onInsertAfter={() => onOpenEditor(step.id, "insert", step.batch_no)}
          />
        </div>
      )}
    </div>
  );
}, tilePropsEqual);

/** memo 的比较：自己的步骤对象、任务相关字段、次序清单、进会话用的默认执行者、开表单的回调——都没变就不重画。 */
function tilePropsEqual(prev: PlanCardStepTileProps, next: PlanCardStepTileProps): boolean {
  return (
    prev.step === next.step &&
    prev.task === next.task &&
    prev.executorAgentId === next.executorAgentId &&
    prev.onOpenEditor === next.onOpenEditor &&
    prev.orderKey === next.orderKey
  );
}

/** 卡片上的步骤格。可直接调整的步骤（排队中 / 就绪 / 已暂缓）右下角有「…」（v0.10.2 需求15 第 2、4 条），
 *  编辑和插入的表单画在那一步的格子下面（「编辑」只管标题、内容和项目——执行者、模型在卡上改）；卡片
 *  底部有「追加步骤」。 */
function PlanCardStepGrid({
  steps,
  task,
  executorAgentId,
}: {
  steps: readonly CommandCenterStep[] | null;
  task: CommandCenterTask | null;
  executorAgentId: string | null;
}) {
  const { t } = useTranslation();
  // 「…」里开了哪一张小表单（编辑哪一步 / 在哪一步后面插入）；null = 没开。
  const [editor, setEditor] = useState<{ kind: "edit" | "insert"; stepId: string } | null>(null);
  // 批次开合走三处共用的判定 + 记忆（需求25）：全部完成的批次默认收起。Hook 放在提前返回之前：
  // 没有任务详情时同样占一个钩位。分组用原始步骤（判定只读状态与注意标记，不需要稳定引用）。
  const sections = groupByBatchNo(steps ?? []);
  const { expanded, toggle } = useBatchExpandedState(task?.id ?? null, sections);
  const openEditor = useCallback(
    (stepId: string, kind: "edit" | "insert", batchNo: number) => {
      // 开表单前先把那一步所在批次展开（E(需求25)-3 的同款保险）：批次在表单开着的时候被收掉、
      // 表单跟着消失，是没人预期的行为。
      setBatchExpanded(task?.id ?? null, batchNo, true);
      setEditor({ kind, stepId });
    },
    [task?.id],
  );
  // 上一次画网格时用的步骤与任务（批次03 F1）：详情每变一次都是新对象，但内容没变的步骤沿用旧对象，
  // memo 的卡就不会重画。写进 ref 而不是 state：这只是一份「上次用到哪份对象」的备忘。
  const lastRef = useRef<{ steps: readonly CommandCenterStep[]; task: CommandCenterTask } | null>(null);
  if (steps === null || task === null) {
    lastRef.current = null;
    return null;
  }
  const last = lastRef.current;
  // 挨个比：内容没变的那一步沿用旧对象（只有动过的换新引用）；全都沿用时连数组也沿用旧的。
  const reused =
    last !== null && last.steps.length === steps.length
      ? steps.map((one, i) => (planStepEqual(last.steps[i]!, one) ? last.steps[i]! : one))
      : steps;
  const stableSteps =
    last !== null && reused.length === last.steps.length && reused.every((one, i) => one === last.steps[i])
      ? last.steps
      : reused;
  const stableTask = last !== null && planTaskEqual(last.task, task) ? last.task : task;
  lastRef.current = { steps: stableSteps, task: stableTask };
  const orderKey = stableSteps.map((step) => `${step.id}:${step.position}`).join("|");
  // 和右上角「任务」面板同一个规矩：安排过多个批次时，批次之间有一行「第 N 批」；多批次时
  // 批次行是可折叠的（需求25）：全部完成的批次默认收起，点开才展开（渲染分组用稳定引用的步骤，
  // 开合表来自上面那个 hook——同一批原始步骤分出来的段，段序一致）。
  const multiBatch = new Set(stableSteps.map((step) => step.batch_no)).size > 1;
  const renderSections = groupByBatchNo(stableSteps);
  return (
    <div className="flex w-full flex-col gap-2">
      <div className="grid grid-cols-1 items-stretch gap-1.5 @2xl:grid-cols-2 @4xl:grid-cols-3" data-plan-card-steps="">
        {renderSections.flatMap((section) => {
          // 单批次不出批次行、也不折叠：没有批次行就没有展开入口，卡照常全列（需求25 口径）。
          const isOpen = multiBatch ? (expanded.get(section.no) ?? true) : true;
          return [
            ...(multiBatch
              ? [
                  <button
                    key={`batch-${section.no}`}
                    type="button"
                    data-plan-card-batch={section.no}
                    data-plan-card-batch-toggle={section.no}
                    aria-expanded={isOpen}
                    onClick={() => toggle(section.no)}
                    className="col-span-full flex items-center gap-1.5 rounded text-left text-2xs font-medium text-muted-foreground transition-fast hover:text-foreground"
                  >
                    <ChevronDown
                      aria-hidden
                      className={cn("size-3 shrink-0 transition-transform", !isOpen && "-rotate-90")}
                    />
                    <span>{t("commandCenter.batch.named", { no: section.no })}</span>
                    <span className="tabular-nums">{t("commandCenter.batch.stepCount", { count: section.steps.length })}</span>
                  </button>,
                ]
              : []),
            ...(isOpen
              ? section.steps.flatMap((step) => [
                  <PlanCardStepTile
                    key={step.id}
                    step={step}
                    task={stableTask}
                    steps={stableSteps}
                    orderKey={orderKey}
                    executorAgentId={executorAgentId}
                    onOpenEditor={openEditor}
                  />,
                  // 「…」里开的表单：单独占一整行（这一步的下面）。
                  ...(editor !== null && editor.stepId === step.id
                    ? [
                        <div key={`editor-${step.id}`} className="col-span-full">
                          {editor.kind === "edit" ? (
                            <StepEditor mode="edit" task={stableTask} steps={stableSteps} step={step} omitExecutor onDone={() => setEditor(null)} />
                          ) : (
                            <StepEditor mode="insert" task={stableTask} steps={stableSteps} afterStepId={step.id} onDone={() => setEditor(null)} />
                          )}
                        </div>,
                      ]
                    : []),
                ])
              : []),
          ];
        })}
      </div>
      {/* 方案卡底部的「追加步骤」（v0.10.2 需求15 第 2 条；加号由图标承担，文案不带字面「＋」——v0.10.3 需求3 批次03）：和看板步骤区底部是同一个件。 */}
      <AppendStepControl task={stableTask} steps={stableSteps} />
    </div>
  );
}
