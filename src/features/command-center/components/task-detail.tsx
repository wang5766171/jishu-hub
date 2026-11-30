/**
 * 任务详情（v0.10.0 需求2，指挥台右栏）：目标与验收标准、审批档、分派模型、
 * 步骤列表、分派者对话、动态，以及任务级的动作。
 *
 * 排法（v0.10.0 用户实测反馈轮，用户：「两侧空白太多，内容都靠下滑」）：两栏——
 * 左栏放主体（要做成什么 / 验收标准、步骤、分派者对话、动态），右栏放这一任务的
 * 设置（项目范围 / 审批方式 / 分派模型 / 执行智能体）与动态。
 * 按容器宽度切换（不按窗口）：窗口窄、或右边出现了「需要你处理」栏把地方挤掉时，
 * 退回一栏，顺序与原先相同（方案确认块 → 要做成什么 / 验收标准 → 设置 → 步骤 → …）。
 * 容器查询的档位：@5xl = 64rem（内容区不到 1024px 时一栏——两栏时左栏不足 600px，文字折得厉害）。
 *
 * 表头上的动作按任务状态给（评审 R1 / R4 ③ / S7）：
 * - 待确认方案：动作都在「分派方案」那一块里（开始执行 / 取消任务 / 以后不再确认）；
 * - 进行中（含待分派 / 分派中 / 需要你处理）：重新分派 + 取消任务；
 * - 已结束（已完成 / 已取消）：只有删除任务。
 */
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useActionState } from "../use-action-state";
import { useAgentLabel } from "../use-agent-label";
import { useCommandCenter } from "../use-command-center";
import { useModelLabel } from "../use-model-label";
import { isEndedTask } from "../labels";
import type { Tier } from "../types";
import { DispatcherTranscript } from "./dispatcher-transcript";
import { InlineNotice } from "./inline-notice";
import { PlanConfirmPanel } from "./plan-confirm-panel";
import { StepCard } from "./step-card";
import type { OpenSessionFn } from "./step-actions";
import { TaskStatusBadge } from "./status-badge";
import { TierSelector } from "./tier-selector";
import { Timeline } from "./timeline";
import { TwoStepButton } from "./two-step-button";

/** 一栏时的先后（设置块排在「要做成什么」后面）；两栏时左栏自成一组，顺序归零。 */
const NARROW_ORDER_RESET = "@5xl:order-none";

export interface TaskDetailProps {
  onOpenSession?: OpenSessionFn;
}

export function TaskDetail({ onOpenSession }: TaskDetailProps) {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const action = useActionState();
  // 智能体写名字不写标识：与聊天页智能体切换器同一来源；分派模型显示模型选择器里的那一项。
  const agentLabelOf = useAgentLabel();
  const taskNow = cc.detail?.task ?? null;
  const dispatcherModelLabel = useModelLabel(
    taskNow?.dispatcher_agent_id ?? null,
    taskNow?.dispatcher_provider ?? null,
    taskNow?.dispatcher_model ?? null,
  );
  const [replanOpen, setReplanOpen] = useState(false);
  const [replanText, setReplanText] = useState("");
  // 审批档的乐观值：点下去立刻高亮；成功后数据接管，失败则撤回。
  const [tierOverride, setTierOverride] = useState<{ taskId: string; tier: Tier } | null>(null);
  const tierSeqRef = useRef(0);

  const detail = cc.detail;
  if (!detail) return null;
  const { task, steps, events } = detail;

  const busy = action.pending !== null;
  const ended = isEndedTask(task.status);
  const confirming = task.status === "confirming";
  const shownTier = tierOverride && tierOverride.taskId === task.id ? tierOverride.tier : task.tier;
  const completed = steps.filter((step) => step.status === "completed").length;
  // 查不到显示名时用中性占位——绝不回落成智能体的内部标识。
  const agentLabel = (id: string | null) =>
    id ? (agentLabelOf(id) ?? t("commandCenter.unknown.agent")) : null;
  const modelLabel = task.dispatcher_model
    ? (dispatcherModelLabel ?? t("commandCenter.loading"))
    : t("commandCenter.detail.modelDefault");
  // 项目范围写候选清单里的显示名（同名项目带上级目录），完整路径放在 title 里。
  const scopeNames = task.project_scope.map((path) => ({ path, name: cc.projectLabel(path) ?? path }));
  const dispatcherLabel = agentLabel(task.dispatcher_agent_id);

  const submitReplan = () => {
    const instruction = replanText.trim();
    void action.run("replan", async () => {
      if (!instruction) throw new Error(t("commandCenter.error.replanEmpty"));
      await cc.replanTask(task.id, instruction);
      setReplanOpen(false);
      setReplanText("");
    });
  };

  const changeTier = (tier: Tier) => {
    if (tier === shownTier) return;
    // 连点两档：只有最后一次的收尾才清乐观值（前一次晚到的收尾不把后一次的高亮抹掉）。
    const seq = ++tierSeqRef.current;
    setTierOverride({ taskId: task.id, tier });
    void action.run("tier", async () => {
      try {
        await cc.setTier(task.id, tier);
      } finally {
        if (seq === tierSeqRef.current) setTierOverride(null);
      }
    });
  };

  const closeReplan = () => {
    setReplanOpen(false);
    setReplanText("");
    action.clearError();
  };


  return (
    <div className="@container h-full overflow-y-auto px-5 py-4" data-task-id={task.id} data-task-status={task.status}>
      <div className="mx-auto flex max-w-[96rem] flex-col gap-5">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
            <h2 className="break-words text-base font-semibold text-foreground">{task.title}</h2>
            <TaskStatusBadge status={task.status} />
          </div>
          {/* 待确认方案：表头不放操作，动作都在下面的「分派方案」里。 */}
          {!confirming && !ended && (
            <div className="flex shrink-0 items-center gap-2" data-task-actions="running">
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                aria-expanded={replanOpen}
                onClick={() => setReplanOpen((open) => !open)}
              >
                {t("commandCenter.detail.replan")}
              </Button>
              <TwoStepButton
                label={t("commandCenter.detail.cancelTask")}
                title={t("commandCenter.detail.cancelTaskHint")}
                onConfirm={() => void action.run("cancel", () => cc.cancelTask(task.id))}
                disabled={busy}
              />
            </div>
          )}
          {/* 已结束的任务只能删除（评审 S7 / R4 ③）。 */}
          {ended && (
            <div className="flex shrink-0 items-center gap-2" data-task-actions="ended">
              <TwoStepButton
                label={t("commandCenter.detail.deleteTask")}
                title={t("commandCenter.detail.deleteTaskHint")}
                onConfirm={() => void action.run("delete", () => cc.deleteTask(task.id))}
                disabled={busy}
              />
            </div>
          )}
        </header>

        {!confirming && replanOpen && !ended && (
          <div className="flex items-center gap-1.5">
            <Input
              value={replanText}
              onChange={(e) => setReplanText(e.target.value)}
              placeholder={t("commandCenter.detail.replanPlaceholder")}
              aria-label={t("commandCenter.detail.replanInstruction")}
              className="h-8 flex-1 text-sm"
              disabled={busy}
            />
            <TwoStepButton
              label={t("commandCenter.detail.replanConfirm")}
              onConfirm={submitReplan}
              disabled={busy}
            />
            <Button variant="ghost" size="sm" disabled={busy} onClick={closeReplan}>
              {t("common.cancel")}
            </Button>
          </div>
        )}
        {!confirming && action.error !== null && <InlineNotice tone="error">{action.error}</InlineNotice>}

        {/*
          两栏：左 = 主体，右 = 这一任务的设置。窄容器下左栏这层「拆开」（display: contents），
          它的几块各自成为网格项，靠 order 排出原先的先后。
        */}
        <div
          className="grid grid-cols-1 gap-5 @5xl:grid-cols-[minmax(0,1fr)_22rem]"
          data-detail-layout="task-detail"
        >
          <div className="contents @5xl:order-none @5xl:flex @5xl:min-w-0 @5xl:flex-col @5xl:gap-5">
            {confirming && (
              <PlanConfirmPanel
                task={task}
                steps={steps}
                executorAgentId={task.executor_agent_id}
                className={`order-first ${NARROW_ORDER_RESET}`}
              />
            )}

            <section className={`flex flex-col gap-3 order-1 ${NARROW_ORDER_RESET}`} data-detail-info>
              <div>
                <h3 className="text-xs font-medium text-muted-foreground">{t("commandCenter.detail.goal")}</h3>
                <p className="mt-1 whitespace-pre-wrap break-words text-sm text-foreground">{task.goal}</p>
              </div>
              <div>
                <h3 className="text-xs font-medium text-muted-foreground">{t("commandCenter.detail.acceptance")}</h3>
                <p className="mt-1 whitespace-pre-wrap break-words text-sm text-foreground">
                  {task.acceptance ?? t("commandCenter.detail.noAcceptance")}
                </p>
              </div>
            </section>

            {!confirming && (
              <section className={`flex flex-col gap-2 order-3 ${NARROW_ORDER_RESET}`}>
                <div className="flex items-center gap-2">
                  <h3 className="text-xs font-medium text-muted-foreground">{t("commandCenter.detail.steps")}</h3>
                  {steps.length > 0 && (
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {t("commandCenter.list.progress", { completed, total: steps.length })}
                    </span>
                  )}
                </div>
                {steps.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {task.status === "pending" || task.status === "dispatching"
                      ? t("commandCenter.detail.stepsPending")
                      : t("commandCenter.detail.noSteps")}
                  </p>
                ) : (
                  <ol className="flex flex-col gap-2.5">
                    {steps.map((step) => (
                      <StepCard
                        key={step.id}
                        step={step}
                        executorAgentId={task.executor_agent_id}
                        onOpenSession={onOpenSession}
                      />
                    ))}
                  </ol>
                )}
              </section>
            )}

            {/* 待确认方案时步骤卡片在「分派方案」里，这里不再重复一遍。 */}
            <DispatcherTranscript className={`order-4 ${NARROW_ORDER_RESET}`} />
          </div>

          {/* 右栏：这一任务的设置与动态。窄容器时设置块排到「要做成什么」后面、动态排在最后。 */}
          <div className="contents @5xl:order-none @5xl:flex @5xl:min-w-0 @5xl:flex-col @5xl:gap-5 @5xl:col-start-2 @5xl:row-start-1">
          <aside
            className={`order-2 @5xl:order-none`}
            aria-label={t("commandCenter.detail.settings")}
            data-task-settings
          >
            <div className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4">
              <div>
                <h3 className="text-xs font-medium text-muted-foreground">{t("commandCenter.detail.projectScope")}</h3>
                <div className="mt-1.5 flex flex-wrap gap-1.5 text-sm text-foreground">
                  {scopeNames.length === 0 ? (
                    <span className="rounded-md bg-muted px-2 py-0.5 text-xs">{t("commandCenter.detail.scopeUnlimited")}</span>
                  ) : (
                    scopeNames.map(({ path, name }) => (
                      <span key={path} className="rounded-md bg-muted px-2 py-0.5 text-xs" title={path}>
                        {name}
                      </span>
                    ))
                  )}
                </div>
              </div>
              <div className="flex flex-col gap-2">
                <h3 className="text-xs font-medium text-muted-foreground">{t("commandCenter.detail.tier")}</h3>
                <TierSelector
                  stacked
                  value={shownTier}
                  onChange={changeTier}
                  label={t("commandCenter.detail.tier")}
                  disabled={busy || ended}
                />
                <p id="command-center-tier-hint" className="text-xs text-muted-foreground">
                  {t("commandCenter.detail.tierHint")}
                </p>
              </div>
              <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
                <span className="text-xs font-medium leading-5 text-muted-foreground">{t("commandCenter.detail.dispatcher")}</span>
                <span className="min-w-0 break-words text-foreground">
                  {dispatcherLabel ? `${dispatcherLabel} · ` : ""}
                  {modelLabel}
                </span>
                <span className="text-xs font-medium leading-5 text-muted-foreground">{t("commandCenter.detail.executor")}</span>
                <span className="min-w-0 break-words text-foreground">
                  {agentLabel(task.executor_agent_id) ?? t("commandCenter.detail.executorUnspecified")}
                </span>
              </div>
            </div>
          </aside>
          <Timeline events={events} className={`order-5 ${NARROW_ORDER_RESET}`} />
          </div>
        </div>
      </div>
    </div>
  );
}
