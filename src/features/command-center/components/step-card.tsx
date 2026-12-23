/**
 * 步骤卡片（v0.10.0 需求2）：一步在哪个项目做、进展如何、能对它做什么。
 * 完整指令可展开看（评审 S2）；方案待确认时卡片只读（评审 R1）。
 * 标题下写明这一步实际用的「执行者 · 模型」（v0.10.0 公司实测反馈轮第 7 条）；旧任务没有 → 不出这一行。
 *
 * 分步指定执行者的任务（v0.10.1 需求4）：每一步都写「执行：X」。还没开始的步骤右上角有「…」。
 * v0.10.2 需求15 第 4、5 条：「…」对排队中 / 就绪 / 已暂缓的步骤都有（统一执行者的任务也能改内容、
 * 顺序、删除），里面是编辑 / 上移 / 下移 / 在后面插入 / 删除 / 暂缓（或取消暂缓）；编辑和插入的表单
 * （`step-editor`）画在卡片底部。原来那项「换执行者」并进了「编辑」。
 *
 * v0.10.2 需求15 批次02：停下等人的步骤带着「停下的说明」（`stop_note`）——状态下面一行「为什么停 /
 * 建议」，另有可展开的「这一步的动态」（`step-stop.tsx`，处理面板里的步骤卡共用）。
 */
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { canAdjustStep, isPerStep, switchedExecutor } from "../executor-mode";
import { isSamePath, lastProgressOf, minutesSince } from "../labels";
import { useActiveModel } from "../use-active-model";
import { useAgentLabel } from "../use-agent-label";
import { useCommandCenter } from "../use-command-center";
import { useModelLabel } from "../use-model-label";
import { useNow } from "../use-now";
import type { CommandCenterStep, CommandCenterTask, InteractionCardDoc, TaskEvent } from "../types";
import { RecentProgress } from "./recent-progress";
import { StepAdjustMenu } from "./step-adjust";
import { StepEditor } from "./step-editor";
import { StepActivityDetails, StepStopNote } from "./step-stop";
import { InteractionCard } from "./interaction-card";
import { AttentionBadge, StepStatusBadge } from "./status-badge";
import { StepActions, type OpenSessionFn } from "./step-actions";
// v0.10.1 需求6：换过执行者的步骤有执行历史（第几次、谁做的、查看会话）。
import { StepExecutionHistory } from "@/features/session-handoff/components/step-handoff";

export interface StepCardProps {
  step: CommandCenterStep;
  executorAgentId: string | null;
  /**
   * 这一步所属的任务。给了的话，任务设置里已经写着的信息不再在每张卡上各写一遍
   * （用户 2026-12-04：「很多重复信息显示…不要重复显示」）：项目范围只有这一个项目时省掉「项目」行；
   * 这一步用的智能体和模型就是任务定格的那一套时省掉「执行」行（会话里手动切过模型的照样写出来）。
   * 不给（别的任务的步骤凑在一起列，没有任务设置可比）照旧都写。
   */
  task?: CommandCenterTask | null;
  /** 任务的全部步骤：「…」里上移 / 下移按当前次序算；编辑 / 插入的表单要用。 */
  steps?: readonly CommandCenterStep[];
  onOpenSession?: OpenSessionFn;
  /** 方案待确认：步骤还没开始跑，卡片上不给任何动作。 */
  locked?: boolean;
  /** 卡片右上角的执行者选择（分步指定的任务、方案待确认时由方案确认面板给；不给就没有）。 */
  executorPicker?: ReactNode;
  /** 任务的全部时间线（v0.10.2 需求15 批次02）：给了才有「这一步的动态」那一块（按步骤过滤）。 */
  events?: readonly TaskEvent[];
  /**
   * 任务的往来卡片（v0.10.3 需求2 后半，看板上的往来）：给了才有「最近一条往来」那一行——
   * 条目带这一步序号的卡片里落库最晚的一张；与会话里同一份数据、同一个卡片组件。
   */
  interactionCards?: readonly InteractionCardDoc[];
}

/** 这一步的「最近一条往来」：条目带这一步显示序号的卡片里落库最晚的一张；没有则 null。 */
export function latestInteractionOf(
  cards: readonly InteractionCardDoc[] | undefined,
  step: CommandCenterStep,
): InteractionCardDoc | null {
  let latest: InteractionCardDoc | null = null;
  let latestAt = -1;
  for (const card of cards ?? []) {
    const at = card.entries?.[0]?.at ?? 0;
    if (card.entries?.some((entry) => entry.stepNo === step.position) && at >= latestAt) {
      latest = card;
      latestAt = at;
    }
  }
  return latest;
}

/** 「…」里开了哪一张小表单（编辑这一步 / 在它后面插入一步）；null = 没开。 */
type OpenEditor = { kind: "edit" } | { kind: "insert" } | null;

/** 这一步沿用了谁的会话（v0.10.3 需求10）：在步骤清单里找得到来源行就返回它，找不到（来源被调掉了）返回 null。 */
function sessionFromOf(steps: readonly CommandCenterStep[] | undefined, step: CommandCenterStep): CommandCenterStep | null {
  if (step.session_from === null || steps === undefined) return null;
  return steps.find((item) => item.id === step.session_from) ?? null;
}

/** 跳到那一步（看板上滚到它的卡片）。步骤 id 是引擎生成的（uuid / `任务号-s<N>` / `~n`），
 *  不会带引号或方括号，属性选择器直接内插即可。 */
function jumpToStep(stepId: string): void {
  document
    .querySelector(`[data-step-id="${stepId}"]`)
    ?.scrollIntoView({ block: "center", behavior: "smooth" });
}

export function StepCard({
  step,
  executorAgentId,
  task = null,
  steps,
  onOpenSession,
  locked = false,
  executorPicker,
  events,
  interactionCards,
}: StepCardProps) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const agentLabelOf = useAgentLabel();
  // 「…」里点了「编辑」或「在后面插入」：把表单画在卡片底部。
  const [editor, setEditor] = useState<OpenEditor>(null);
  const now = useNow(60_000);
  const projectLabel = cc.projectLabel(step.project_path);
  // 这一步的执行者：步骤自己指定的，否则是任务的默认执行者；模型是后端算好的「实际用的那个」。
  const executorId = step.agent_id ?? executorAgentId;
  const perStep = task !== null && isPerStep(task);
  const switched = task !== null && perStep && switchedExecutor(step, task);
  // 换了执行者、后端也没给出模型的步骤：它用的是那个智能体自己的模型，问一下它当前的激活模型。
  const ownModel = useActiveModel(switched && step.executor_model === null ? executorId : null);
  const modelRef = step.executor_model ?? ownModel;
  const modelLabel = useModelLabel(
    executorId,
    modelRef?.provider ?? null,
    modelRef?.model ?? null,
  );
  // 和任务设置里写的是不是同一件事。项目按路径比（不看显示名：显示名只是给人看的，同名项目、大小写、
  // 斜杠写法都会让名字和路径对不上）。只有「一样」才省，有一点不同就照写。
  const singleScopePath = task && task.project_scope.length === 1 ? task.project_scope[0] : null;
  const sameAsTaskScope = singleScopePath !== null && isSamePath(step.project_path, singleScopePath);
  const sameAsTaskExecutor =
    task !== null &&
    task.executor_agent_id !== null &&
    executorId === task.executor_agent_id &&
    task.executor_provider !== null &&
    task.executor_model !== null &&
    modelRef !== null &&
    modelRef.provider === task.executor_provider &&
    modelRef.model === task.executor_model;
  // 和任务定格的模型不同（或换了执行者）才写模型；分步指定的任务每一步都写执行者（决策清单 E27），
  // 统一执行者的任务只在和任务定格的那一套不同时才写「执行」行（原有规矩）。
  const showModel = modelRef !== null && !sameAsTaskExecutor;
  const showExecutor = perStep || showModel;
  // 直接调整的「…」：排队中 / 就绪 / 已暂缓的步骤才有；方案待确认时卡片只读（执行者由面板给的下拉负责）。
  const adjustable = !locked && task !== null && canAdjustStep(step);
  // 沿用了谁的会话（v0.10.3 需求10）：来源行在这份步骤清单里就能点过去看（找不到的不出这一行）。
  const inheritSource = sessionFromOf(steps, step);
  // 停下的说明（v0.10.2 需求15 批次02）：有它时优先——那一行已经写明为什么停，原来的错误 / 摘要不再重复出。
  const stopNote = step.stop_note;
  const note = stopNote === null ? (step.error ?? step.result_summary) : null;
  const stuck = step.attention === "stuck";
  const stuckMinutes = stuck ? minutesSince(lastProgressOf(step), now) : null;
  const hasSideControls = executorPicker !== undefined || adjustable;

  return (
    <li
      className="rounded-lg border border-l2 bg-card p-3"
      data-step-id={step.id}
      data-step-status={step.status}
    >
      {/* 带执行者选择 / 「…」时允许折行：卡片被右栏挤窄时，选择器占整行、自己不折。 */}
      <div className={cn("flex items-start justify-between gap-3", hasSideControls && "flex-wrap gap-y-2")}>
        <div className="min-w-0">
          <h4 className="text-sm font-medium text-foreground" title={step.instruction}>
            {t("commandCenter.step.position", { n: step.position })} · {step.title}
          </h4>
          {!sameAsTaskScope && (
            <p className="mt-0.5 text-xs text-muted-foreground" title={step.project_path}>
              {t("commandCenter.step.project")}：{projectLabel ?? t("commandCenter.step.noProject")}
            </p>
          )}
          {inheritSource !== null && (
            <button
              type="button"
              className="mt-0.5 block text-left text-xs text-muted-foreground underline decoration-dotted underline-offset-2 hover:text-foreground"
              data-step-session-from={step.id}
              title={t("commandCenter.step.sessionFromTitle")}
              onClick={() => jumpToStep(inheritSource.id)}
            >
              {t("commandCenter.step.sessionFrom", { n: inheritSource.position })}
            </button>
          )}
          {/* 这一步的工作树（v0.10.2 需求16）：备好了写树名（悬停看整棵树的路径），还没备只写「待备树」。 */}
          {step.worktree_branch !== null && (
            <p
              className="mt-0.5 text-xs text-muted-foreground"
              data-step-worktree={step.id}
              title={step.worktree_path ?? undefined}
            >
              {t("commandCenter.step.worktree", {
                branch:
                  step.worktree_path !== null
                    ? step.worktree_branch
                    : t("commandCenter.step.worktreePending"),
              })}
            </p>
          )}
          {showExecutor && (
            <p
              className="mt-0.5 text-xs text-muted-foreground"
              data-step-model={showModel ? step.id : undefined}
              data-step-executor={perStep ? step.id : undefined}
            >
              {showModel
                ? t("commandCenter.step.executorModel", {
                    agent: (executorId ? agentLabelOf(executorId) : null) ?? t("commandCenter.unknown.agent"),
                    model: modelLabel ?? t("commandCenter.loading"),
                  })
                : t("commandCenter.stepExecutors.executor", {
                    agent: (executorId ? agentLabelOf(executorId) : null) ?? t("commandCenter.unknown.agent"),
                  })}
            </p>
          )}
        </div>
        <div className="flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1.5">
          <StepStatusBadge status={step.status} />
          {executorPicker}
          {(adjustable || (task !== null && step.session_id !== null)) && (
            <StepAdjustMenu
              step={step}
              task={task}
              steps={steps ?? [step]}
              onEdit={() => setEditor((current) => (current?.kind === "edit" ? null : { kind: "edit" }))}
              onInsertAfter={() => setEditor((current) => (current?.kind === "insert" ? null : { kind: "insert" }))}
            />
          )}
        </div>
      </div>
      {step.attention !== "none" && (
        <p className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-(--state-err-ink)">
          <AttentionBadge attention={step.attention} />
          {stuckMinutes !== null && t("commandCenter.step.stuckMinutes", { minutes: stuckMinutes })}
        </p>
      )}
      {stopNote !== null && <StepStopNote note={stopNote} />}
      {/* 最近一条往来（v0.10.3 需求2 后半）：主智能体和执行者的往来，看板上是同一份记录的另一种看法；
          折叠行是后端合成好的那一句，点开看内容（与主会话里同一个卡片组件）。 */}
      {interactionCards !== undefined &&
        (() => {
          const latest = latestInteractionOf(interactionCards, step);
          return latest !== null ? (
            <div className="mt-2 min-w-0" data-step-interaction={step.id}>
              <p className="text-2xs font-medium text-muted-foreground">{t("commandCenter.step.lastInteraction")}</p>
              <InteractionCard code={JSON.stringify(latest)} />
            </div>
          ) : null;
        })()}
      {events !== undefined && <StepActivityDetails events={events} stepId={step.id} />}
      {/* 复核摘要最多两行（D27 甲）：摘要里常带着一长串项目路径，三步的任务因为
          它要滚屏。出错的说明照旧三行。全文在 title 里，悬浮看。 */}
      {note !== null && (
        <p
          className={cn(
            "mt-2 text-xs leading-snug",
            step.error ? "line-clamp-3 text-(--state-err-ink)" : "line-clamp-2 text-muted-foreground",
          )}
          title={note}
        >
          {note}
        </p>
      )}
      <details className="mt-2" data-step-instruction={step.id}>
        <summary className="cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground">
          {t("commandCenter.step.viewInstruction")}
        </summary>
        <p className="mt-1 whitespace-pre-wrap break-words rounded-md bg-fill p-2 text-xs leading-relaxed text-foreground/90">
          {step.instruction}
        </p>
      </details>
      <StepExecutionHistory step={step} onOpenSession={onOpenSession} />
      {stuck && (
        <RecentProgress
          className="mt-2"
          items={step.recent_progress}
          emptyText={t("commandCenter.step.noRecentProgress")}
        />
      )}
      <div className="mt-3">
        <StepActions
          step={step}
          executorAgentId={executorAgentId}
          onOpenSession={onOpenSession}
          locked={locked}
        />
      </div>
      {/* 「…」里开的表单（v0.10.2 需求15）：编辑这一步，或在它后面插入一步。 */}
      {editor !== null && task !== null && (
        <div className="mt-3">
          {editor.kind === "edit" ? (
            <StepEditor mode="edit" task={task} steps={steps ?? [step]} step={step} onDone={() => setEditor(null)} />
          ) : (
            <StepEditor mode="insert" task={task} steps={steps ?? [step]} afterStepId={step.id} onDone={() => setEditor(null)} />
          )}
        </div>
      )}
    </li>
  );
}
