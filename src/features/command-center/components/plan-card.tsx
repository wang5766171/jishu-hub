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
 * v0.10.2 需求15 第 7 条：卡片不再锚在「主智能体出方案的那条回复」上，由主会话视图在消息列的最后面
 * 固定画一张（`CurrentPlanCard`，挂在会话页的「消息之后」挂点上）。任务详情取得到时，这条会话里的
 * `jishu-plan` 代码块不再重复渲染（`LeadTaskContext.detailReady`）；取不到（不在指挥台里、或任务已删）
 * 照旧按代码块画。卡上另加版本行「第 N 版 · 时间 · 谁改的」和折叠的「调整记录」（`plan-revisions.tsx`）。
 *
 * 待确认方案时卡上有「开始执行」，在会话里就能确认。已经有会话的步骤点一下就进它的会话
 * （v0.10.0 需求2 装包后第九轮反馈，用户：「方案卡片，会话里的方案卡片，支持点击快速进入步骤会话」）。
 */
import { createContext, useContext, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { MessageSquareMore } from "lucide-react";
import { Button } from "@/components/ui/button";
import { openStepSession } from "@/lib/command-center-nav";
import { CommandCenterContext } from "../use-command-center";
import type { CommandCenterStep, CommandCenterTask } from "../types";
import { canAdjustStep, canSwitchExecutor, executorIdOf, isPerStep } from "../executor-mode";
import { STEP_STATUS_LABEL_KEY } from "../labels";
import { useActionState } from "../use-action-state";
import { AttentionBadge } from "./status-badge";
import { PlanRevisionsArea } from "./plan-revisions";
import { AppendStepControl, StepAdjustMenu } from "./step-adjust";
import { StepEditor } from "./step-editor";
import { StepExecutorPicker, StepExecutorText } from "./step-executor";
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

/** 方案卡片内容件：代码块语言 `jishu-plan`。主会话里详情取得到时不再画（末尾另有固定的一张）。 */
export function CommandCenterPlanCard({ code }: { code: string }) {
  const { detailReady, t } = useLeadCardTranslate();
  const data = useMemo(() => parsePlanCard(code), [code]);
  // 任务详情取得到：主会话视图在消息列最后面固定画着当前方案卡，这里不再重复出现
  // （读不出来的那一份也一样——固定那张的数据不靠代码块）。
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
 * 主会话消息列最后面固定的当前方案卡（v0.10.2 需求15 第 7 条）：数据取任务当前的步骤，
 * 状态跟着任务走（活的）；「主智能体正在调整方案…」「已开始执行」这些和代码块那张同一套。
 * 还没有方案（步骤数为 0）不画；任务详情取不到也不画（那时由代码块那张兜底）。
 */
export function CurrentPlanCard({ taskId }: { taskId: string }) {
  const { t } = useTranslation();
  const cc = useContext(CommandCenterContext);
  const detail = cc !== null && cc.detail !== null && cc.detail.task.id === taskId ? cc.detail : null;
  const steps = detail?.steps ?? null;
  if (detail === null || steps === null || steps.length === 0) return null;
  const latestBatchNo = Math.max(...steps.map((step) => step.batch_no), 0);
  const title = planCardTitleOf(t, { adjusted: detail.task.plan_revision > 1, batchNo: latestBatchNo });
  return <PlanCardBody title={title} />;
}

function PlanCardBody({ title }: { title: string }) {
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
  // 分步指定的任务（v0.10.1 需求4 S6）：每一步显示执行者；待确认时可以直接在卡片上切换（和看板
  // 「分派方案」面板同一份操作）。统一执行者的任务和以前一样，不显示执行者（决策清单 E27）。
  const perStep = task !== null && isPerStep(task);
  const switchable = perStep && state === "awaiting" && cc !== null;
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
      className="my-1 flex w-full max-w-5xl flex-col gap-2 rounded-lg border border-primary/40 bg-card p-3 text-left @container"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
          <MessageSquareMore className="h-3.5 w-3.5 text-primary-ink" aria-hidden="true" />
          {title}
        </h4>
        {/* 拿不到任务详情时（这张卡片出现在指挥台之外）不写「加载中」——那是永远等不到的状态，宁可不写步数。 */}
        {steps !== null && (
          <span className="text-xs text-muted-foreground">{t("commandCenter.plan.summaryCount", { n: steps.length })}</span>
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
         （容器查询，和新建表单同一个写法）：右侧栏打开把卡片挤窄时列数跟着减。 */}
      <PlanCardStepGrid steps={steps} task={task} executorAgentId={executorAgentId} switchable={switchable} />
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

/** 卡片上的步骤格：任务当前的步骤（序号、状态、项目，分步指定的任务带执行者、待确认时带切换下拉）。
 *  可直接调整的步骤（排队中 / 就绪 / 已暂缓）右上角有「…」（v0.10.2 需求15 第 2、4 条），编辑和插入的
 *  表单画在那一步的格子下面；卡片底部有「＋ 追加步骤」。 */
function PlanCardStepGrid({
  steps,
  task,
  executorAgentId,
  switchable,
}: {
  steps: readonly CommandCenterStep[] | null;
  task: CommandCenterTask | null;
  executorAgentId: string | null;
  switchable: boolean;
}) {
  const { t } = useTranslation();
  // 「…」里开了哪一张小表单（编辑哪一步 / 在哪一步后面插入）；null = 没开。
  const [editor, setEditor] = useState<{ kind: "edit" | "insert"; stepId: string } | null>(null);
  if (steps === null) return null;
  // 和右上角「任务」面板同一个规矩：安排过多个批次时，批次之间有一行「第 N 批」。
  const multiBatch = new Set(steps.map((step) => step.batch_no)).size > 1;
  return (
    <div className="flex w-full flex-col gap-2">
      <div className="grid grid-cols-1 gap-1.5 @3xl:grid-cols-2 @4xl:grid-cols-3" data-plan-card-steps="">
        {steps.flatMap((step, index, all) => {
          const startsBatch = index === 0 || all[index - 1].batch_no !== step.batch_no;
          // 这一步在卡片上能不能换执行者：只有还没开始的能换（决策清单 E26）。
          const pick = switchable && canSwitchExecutor(step);
          // 「…」菜单：待确认时这一格是切换执行者的地界（方案面板管确认），其余状态对可调步骤都给。
          const adjustable = task !== null && !switchable && canAdjustStep(step);
          const executorId = task !== null ? executorIdOf(step, task) : null;
          const lines = (
            <>
              <p className="truncate text-sm text-foreground" title={step.title}>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {t("commandCenter.step.position", { n: step.position })} ·
                </span>{" "}
                {step.title}
              </p>
              <p className="mt-0.5 flex items-center gap-1.5 text-2xs text-muted-foreground">
                <span className="shrink-0">{t(STEP_STATUS_LABEL_KEY[step.status] ?? "commandCenter.unknown.status")}</span>
                {step.attention !== "none" && <AttentionBadge attention={step.attention} />}
                <span className="truncate" title={step.project_path}>
                  {basename(step.project_path)}
                </span>
              </p>
              {task !== null && isPerStep(task) && executorId !== null && (
                <p className="mt-0.5 truncate text-2xs text-muted-foreground" data-plan-card-executor={step.id}>
                  <StepExecutorText executorId={executorId} />
                </p>
              )}
              {/* v0.10.1 需求6：这一步换过执行者时写着之前是谁（没换过的不画）。 */}
              <StepPreviousExecutor stepId={step.id} version={`${step.status}:${step.updated_at ?? ""}`} />
              {pick && task !== null && (
                <div className="mt-1 max-w-56" data-plan-card-executor-picker={step.id}>
                  <StepExecutorPicker step={step} task={task} picker="plan-card-agent" className="w-40" />
                </div>
              )}
            </>
          );
          return [
            ...(multiBatch && startsBatch
              ? [
                  <p
                    key={`batch-${step.batch_no}`}
                    className="col-span-full text-2xs font-medium text-muted-foreground"
                    data-plan-card-batch={step.batch_no}
                  >
                    {t("commandCenter.batch.named", { no: step.batch_no })}
                  </p>,
                ]
              : []),
            <div key={step.id} className="relative min-w-0">
              {/* 带执行者选择的那一格不能整个是按钮（按钮里不能再放按钮）：这时只列着，进会话走「任务」面板。 */}
              {step.session_id && !pick ? (
                // 这一步已经有会话了：点一下就进它的会话（v0.10.0 需求2 装包后第九轮反馈，用户：「方案卡片……支持
                // 点击快速进入步骤会话」）。和会话页「任务」面板点一步同一条路：经导航事件交给 App，卡片自己不切项目。
                <button
                  type="button"
                  className="min-w-0 w-full rounded-lg border border-l2 bg-background/60 px-2.5 py-1.5 text-left transition-fast hover:border-primary/50 hover:bg-hover"
                  title={t("commandCenter.step.enterSession")}
                  data-plan-card-step={step.id}
                  data-plan-card-step-link=""
                  data-step-status={step.status}
                  onClick={() =>
                    openStepSession({
                      projectPath: step.project_path,
                      sessionId: step.session_id ?? "",
                      agentId: step.agent_id ?? executorAgentId,
                    })
                  }
                >
                  {lines}
                </button>
              ) : (
                <div
                  className="min-w-0 rounded-lg border border-l2 bg-background/60 px-2.5 py-1.5"
                  data-plan-card-step={step.id}
                  data-step-status={step.status}
                >
                  {lines}
                </div>
              )}
              {adjustable && task !== null && (
                <div className="absolute right-1 top-1">
                  <StepAdjustMenu
                    step={step}
                    task={task}
                    steps={steps}
                    onEdit={() => setEditor((current) => (current?.kind === "edit" && current.stepId === step.id ? null : { kind: "edit", stepId: step.id }))}
                    onInsertAfter={() => setEditor((current) => (current?.kind === "insert" && current.stepId === step.id ? null : { kind: "insert", stepId: step.id }))}
                  />
                </div>
              )}
            </div>,
            // 「…」里开的表单：单独占一整行（这一步的下面）。
            ...(editor !== null && editor.stepId === step.id && task !== null
              ? [
                  <div key={`editor-${step.id}`} className="col-span-full">
                    {editor.kind === "edit" ? (
                      <StepEditor mode="edit" task={task} steps={steps} step={step} onDone={() => setEditor(null)} />
                    ) : (
                      <StepEditor mode="insert" task={task} steps={steps} afterStepId={step.id} onDone={() => setEditor(null)} />
                    )}
                  </div>,
                ]
              : []),
          ];
        })}
      </div>
      {/* 方案卡底部的「＋ 追加步骤」（v0.10.2 需求15 第 2 条）：和看板步骤区底部是同一个件。 */}
      {task !== null && <AppendStepControl task={task} steps={steps} />}
    </div>
  );
}
