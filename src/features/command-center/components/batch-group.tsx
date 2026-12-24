/**
 * 批次分组（v0.10.0 任务批次（原「需求3」））：任务详情「步骤」区里的一批——可折叠的标题行 + 这一批的
 * 步骤卡片。
 *
 * 标题行：折叠箭头 +「第 N 批」+ 状态徽标（最新一批不画，见 `latest`）+ 这一批的要求（第 2 批起；单行截断，悬停看
 * 全文）+ 步数。只有一个批次的任务也显示这一行——安排第 2 批时版式不跳，也让人一眼
 * 知道这个任务可以往下安排。外观复用任务状态徽标与任务列表分组标题的样子。
 */
import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { useBatchExpanded } from "../batch-collapse";
import { TASK_STATUS_LABEL_KEY } from "../labels";
import type { CommandCenterStep, CommandCenterTask, InteractionCardDoc, TaskBatch, TaskEvent } from "../types";
import { StepCard } from "./step-card";
import type { OpenSessionFn } from "./step-actions";
import { TaskStatusBadge } from "./status-badge";

export interface BatchGroupViewProps {
  batch: TaskBatch;
  steps: CommandCenterStep[];
  executorAgentId: string | null;
  /** 这一批所属的任务（给到步骤卡：任务设置里已有的信息，卡上不再重复写）。 */
  task?: CommandCenterTask | null;
  /** 任务的全部步骤（v0.10.2 需求15：步骤卡「…」里的上移 / 下移和编辑表单按整个任务的次序算）。 */
  allSteps?: readonly CommandCenterStep[];
  /** 任务的全部时间线（v0.10.2 需求15 批次02）：给到步骤卡的「这一步的动态」。 */
  events?: readonly TaskEvent[];
  /** 任务的往来卡片（v0.10.3 需求2 后半）：透传给步骤卡的「最近一条往来」。 */
  interactionCards?: readonly InteractionCardDoc[];
  /**
   * 任务所有批次都已完成时该保持展开的那一批的批次号（批次02，`lastBatchNoIfAllCompleted` 的结果；
   * `null` / 缺省 = 规则不触发）。本组件只看得到自己那批，判定由调用方用任务的全部批次算好传来，
   * 默认口径不各算一套。
   */
  allDoneLastNo?: number | null;
  /**
   * 是不是最新的一批。最新一批的状态和任务状态是同一个写点写出来的、永远一样，所以不再画状态徽标——
   * 标题栏的任务条上已经写着任务状态（用户 2026-12-04：「很多重复信息显示…不要重复显示」）。
   * 前面的批次是它们还是最新批次时的状态，和现在的任务状态不是一回事，照画。必填：由调用方按
   * 「步骤区里哪一批算最新」给（待确认方案时步骤区列的都是前面的批次，见 `task-detail.tsx`）。
   */
  latest: boolean;
  onOpenSession?: OpenSessionFn;
}

export function BatchGroupView({
  batch,
  steps,
  executorAgentId,
  task = null,
  allSteps,
  events,
  interactionCards,
  allDoneLastNo = null,
  latest,
  onOpenSession,
}: BatchGroupViewProps) {
  const { t } = useTranslation();
  // 开合走三处共用的判定 + 记忆（需求25）：全部完成的批次默认收起，点开才展开；手动选择按任务记。
  // 任务所有批次都完成时最后一批保持展开（批次02）：allDoneLastNo 由 task-detail 用任务全部批次算好传下来。
  const { open, toggle } = useBatchExpanded(task?.id ?? batch.task_id, batch.no, steps, null, allDoneLastNo);
  const label = t("commandCenter.batch.named", { no: batch.no });
  return (
    <div
      className="flex flex-col gap-2"
      data-batch={batch.no}
      data-batch-status={batch.status}
      aria-label={`${label} · ${t(TASK_STATUS_LABEL_KEY[batch.status])}`}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        data-batch-toggle={batch.no}
        className="group flex min-h-(--row-h) w-full items-center gap-2 rounded-md px-2 text-left hover:bg-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <ChevronDown
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform",
            !open && "-rotate-90",
          )}
        />
        <span className="shrink-0 text-xs font-medium text-foreground">{label}</span>
        {!latest && <TaskStatusBadge status={batch.status} />}
        {batch.instruction && (
          <span
            className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
            title={batch.instruction}
            data-batch-instruction={batch.no}
          >
            {t("commandCenter.batch.instruction", { text: batch.instruction })}
          </span>
        )}
        <span
          className={cn(
            "shrink-0 text-xs tabular-nums text-muted-foreground",
            !batch.instruction && "ml-auto",
          )}
        >
          {t("commandCenter.batch.stepCount", { count: steps.length })}
        </span>
      </button>
      {open && steps.length === 0 && (
        <p className="pl-6 text-xs text-muted-foreground" data-batch-empty={batch.no}>
          {t("commandCenter.batch.noSteps")}
        </p>
      )}
      {open && steps.length > 0 && (
        <ol className="flex flex-col gap-2.5 pl-1">
          {steps.map((step) => (
            <StepCard
              key={step.id}
              step={step}
              executorAgentId={executorAgentId}
              task={task}
              steps={allSteps}
              onOpenSession={onOpenSession}
              events={events}
              interactionCards={interactionCards}
            />
          ))}
        </ol>
      )}
    </div>
  );
}
