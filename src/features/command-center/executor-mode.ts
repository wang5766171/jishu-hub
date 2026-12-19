/**
 * 按步骤指定执行智能体（v0.10.1 需求4）——界面这边的纯规则，和后端 `executor_mode.rs` 同口径。
 *
 * - 统一执行者的任务：各处不多显示执行者，行为和以前完全一样（决策清单 E27）；
 * - 分步指定的任务：每一步都显示执行者（E27）；只有还没开始的步骤能换（E26）；换了执行者的步骤
 *   不带任务定格的模型（E28，后端发起回合时就不带，这里只管显示）。
 *
 * 建任务方式二选一、建好后不改（E25）：要换方式就新建任务。
 */
import type { ReactNode } from "react";
import type { CommandCenterAgent, CommandCenterStep, CommandCenterTask, TaskDetail } from "./types";

/** 这个任务是不是分步指定执行者。没给任务（别的任务的步骤凑在一起列）按统一算。 */
export function isPerStep(task: Pick<CommandCenterTask, "executor_mode"> | null | undefined): boolean {
  return task?.executor_mode === "per_step";
}

/** 这一步用的执行者：步骤自己指定的，否则是任务的默认执行者。 */
export function executorIdOf(step: CommandCenterStep, task: Pick<CommandCenterTask, "executor_agent_id">): string | null {
  const own = step.agent_id?.trim();
  return own ? own : task.executor_agent_id;
}

/** 这一步是不是换了执行者（步骤自己记了、而且不是任务默认的那一个）。 */
export function switchedExecutor(step: CommandCenterStep, task: Pick<CommandCenterTask, "executor_agent_id">): boolean {
  const own = step.agent_id?.trim();
  if (!own) return false;
  return own !== task.executor_agent_id?.trim();
}

/** 这一步现在能不能换执行者：只有还没开始的能换（排队中 / 就绪 / 已暂缓，和后端 `can_switch_executor` 同口径）。 */
export function canSwitchExecutor(step: Pick<CommandCenterStep, "status">): boolean {
  return step.status === "queued" || step.status === "ready" || step.status === "paused";
}

// ── 直接调整方案（v0.10.2 需求15 批次01 第 2、4 条）──────────────────────
//
// 小调整不经过主智能体：追加 / 插入 / 编辑 / 挪动 / 删除。能不能用按任务状态与步骤状态两道门，
// 和后端那几个 `command_center_*_step` 命令的守卫同一口径：这边放行的步骤状态，后端不会驳。

/**
 * 任务的直接调整现在能不能用：主智能体正在出方案或调整方案（分派中）时不可用——避免和落地撞车；
 * 已完成 / 已取消（那是「安排下一批」的事）、方案待确认（步骤卡只读）也不可用。
 */
export function directAdjustBlocked(task: Pick<CommandCenterTask, "status">): boolean {
  return (
    task.status === "dispatching" || task.status === "done" || task.status === "cancelled" || task.status === "confirming"
  );
}

/** 直接调整不可用的那半句原因（`directAdjustBlocked` 为真才有意义）。 */
export function directAdjustBlockedKey(task: Pick<CommandCenterTask, "status">): string {
  switch (task.status) {
    case "dispatching":
      return "commandCenter.stepAdjust.blockedDispatching";
    case "confirming":
      return "commandCenter.stepAdjust.blockedConfirming";
    default:
      return "commandCenter.stepAdjust.blockedEnded";
  }
}

/** 这一步现在能不能直接编辑 / 挪动 / 删除：排队中 / 就绪 / 已暂缓（已开跑的要先打断，已结束的不改）。 */
export function canAdjustStep(step: Pick<CommandCenterStep, "status">): boolean {
  return step.status === "queued" || step.status === "ready" || step.status === "paused";
}

/** 「取消暂缓」对哪些步骤可用：已暂缓（回到排队中）；「暂缓」对排队中 / 就绪（canAdjustStep 里必居其一）。 */
export function canReleaseStep(step: Pick<CommandCenterStep, "status">): boolean {
  return step.status === "paused";
}

/**
 * 主会话这一轮是不是引擎正让主智能体出方案 / 调整方案（v0.10.2 需求15 批次02 E48，17.4）：任务在
 * 「分派中」算；「待分派」也算——除非这一轮是主智能体在等用户接话（`lead_no_plan` 的 waiting_user：
 * 那时人在主会话里说话不受阻，拦了就没人能开口）。和方案卡「正在调整方案」那一句同一个来源
 * （`planCardStateOf` 把 pending / dispatching 都算 adjusting；这里再剔掉等用户接话的那一种）。
 * 人在主会话里发的话排在这一轮后面：进待发送区，那一轮结束由 Route 2 送出。
 */
export function leadPlanTurnActiveOf(detail: Pick<TaskDetail, "task" | "events"> | null | undefined): boolean {
  if (!detail) return false;
  if (detail.task.status === "dispatching") return true;
  if (detail.task.status !== "pending") return false;
  return planStatusOf(detail)?.kind !== "waiting_user";
}

/** 换执行者的下拉里第一项：改回任务的默认执行者。值为空串（= 不指定，用默认）。 */
export const DEFAULT_EXECUTOR_OPTION = "";

export interface ExecutorOption {
  value: string;
  label: string;
  disabled?: boolean;
  title?: string;
  icon?: ReactNode;
}

/**
 * 换执行者的候选：第一项是「默认（任务默认执行者）」，其后是全部智能体——能用的可选，不能用的
 * 照常列出、写明原因并禁用（和新建任务表单同一个规矩：打开下拉就看得见装没装）。
 * `labelOf` 给智能体的显示名，`unusableOf` 给「为什么不能用」那半句，`iconOf` 给头像，`defaultLabel` 是
 * 「默认（X）」的整句。
 */
export function executorOptions(args: {
  agents: CommandCenterAgent[];
  defaultLabel: string;
  labelOf: (id: string) => string;
  unusableOf: (agent: CommandCenterAgent) => string;
  iconOf: (id: string) => ReactNode;
}): ExecutorOption[] {
  const { agents, defaultLabel, labelOf, unusableOf, iconOf } = args;
  return [
    { value: DEFAULT_EXECUTOR_OPTION, label: defaultLabel, title: defaultLabel },
    ...agents.map((agent) => {
      const usable = agent.usable !== false;
      const label = usable ? labelOf(agent.id) : unusableOf(agent);
      return {
        value: agent.id,
        label,
        disabled: !usable,
        title: label,
        icon: iconOf(agent.id),
      };
    }),
  ];
}

/** 下拉当前选中的值：步骤自己指定了就是它，否则是「默认」那一项。 */
export function executorOptionOf(step: CommandCenterStep): string {
  return step.agent_id?.trim() || DEFAULT_EXECUTOR_OPTION;
}

// ── 「没拿到方案」的状态行（L3 / L4）────────────────────────────────────────
//
// 会话页签里的那一行状态不靠前端计时，照任务时间线写：出方案这一轮**最近一次**「没拿到」是哪一笔
// （第 k 次没拿到、正在重试；或者放弃：超时 / 三次都没拿到 / 人点了停止）。之后方案落了地、或者人又
// 发起了新的一轮，这一笔就作废。
//
// 「出方案改成一段」（v0.10.1）另有一种记录 `lead_no_plan`：任务还没有方案、这一轮结束了却没交方案
// （正常结束没交，或人点了停止）。它**不算出方案失败**——任务还停在「待分派」，主智能体多半在等用户
// 到会话页签接着说；状态行照记录上的那句话写，等用户接话，不催不报警（任务也不转「需要你处理」）。

/** 时间线上「出方案这一轮没拿到」的几种记录。 */
const PLAN_FAILED_KINDS: ReadonlySet<string> = new Set(["dispatch_failed", "dispatch_gave_up"]);
/** 这一轮结束了却没交方案（不是失败：任务还没有方案，主智能体可能在等用户接着说）。 */
const LEAD_NO_PLAN_KIND = "lead_no_plan";
/** 这些记录比「没拿到」更晚 = 这件事已经翻篇：方案落地了 / 人又发起了新的一轮 / 任务重新建过。 */
const PLAN_MOVED_ON_KINDS: ReadonlySet<string> = new Set([
  "task_created",
  "dispatch_requested",
  "replan_requested",
  "talk_replan_requested",
  "plan_retry_requested",
  "plan_ready",
  "plan_awaiting_confirmation",
  "plan_confirmed",
  "plan_adopted",
]);

export interface PlanStatus {
  /** `retrying`：第 k 次没拿到，正在重试；`gave_up`：这一轮放弃，等人处理；`waiting_user`：这一轮结束了但没交方案——主智能体可能在等用户接着说（不算失败）。 */
  kind: "retrying" | "gave_up" | "waiting_user";
  text: string;
}

/** 会话页签里该写的那一行状态；没有在出方案、也没卡在「没拿到方案」上、主智能体也没在等人 → null。 */
export function planStatusOf(detail: Pick<TaskDetail, "task" | "events"> | null | undefined): PlanStatus | null {
  if (!detail) return null;
  let failedSeq = -1;
  let failed: PlanStatus | null = null;
  let noPlanSeq = -1;
  let noPlan: PlanStatus | null = null;
  let movedOnSeq = -1;
  for (const event of detail.events) {
    if (PLAN_FAILED_KINDS.has(event.kind) && event.seq > failedSeq) {
      failedSeq = event.seq;
      failed = { kind: event.kind === "dispatch_failed" ? "retrying" : "gave_up", text: event.text };
    }
    if (event.kind === LEAD_NO_PLAN_KIND && event.seq > noPlanSeq) {
      noPlanSeq = event.seq;
      noPlan = { kind: "waiting_user", text: event.text };
    }
    if (PLAN_MOVED_ON_KINDS.has(event.kind) && event.seq > movedOnSeq) movedOnSeq = event.seq;
  }
  // 「没拿到」与「没交方案」谁新听谁的；翻篇了（方案落地 / 人又发起了新的一轮）都不写。
  const latest = noPlan !== null && noPlanSeq > failedSeq ? noPlan : failed;
  const latestSeq = Math.max(failedSeq, noPlanSeq);
  if (!latest || latestSeq < movedOnSeq) return null;
  // 正在重试的那一笔只在任务确实还在出方案时写；放弃的那一笔只在任务停在「需要你处理」时写
  // （带步骤的任务放弃之后按步骤重算状态，方案没有改动，不必一直提醒）；「没交方案」只在任务还停在
  // 「待分派」时写（任务取消 / 结束后就不再是等用户接话的事了）。
  if (latest.kind === "retrying") return detail.task.status === "dispatching" ? latest : null;
  if (latest.kind === "gave_up") return detail.task.status === "attention" ? latest : null;
  return detail.task.status === "pending" ? latest : null;
}

/**
 * 「需要你处理」里「没有拿到方案」那一张卡该不该出（v0.10.1 需求4 L3 / L4）：任务停在「需要你处理」、
 * 当前这一批一个步骤都没有 = 方案从来没出来过。返回放弃的原因（时间线上最后那一句）；不是这种情况 → null。
 * 只认「放弃」那几笔（`dispatch_gave_up`）——`lead_no_plan`（这一轮没交方案、主智能体在等用户）不算
 * 出方案失败，任务也不转「需要你处理」，不落进这里。
 */
export function planFailureOf(detail: Pick<TaskDetail, "task" | "steps" | "batches" | "events"> | null | undefined): string | null {
  if (!detail || detail.task.status !== "attention" || detail.steps.length > 0) return null;
  let reason: string | null = null;
  for (const event of detail.events) {
    if (event.kind === "dispatch_gave_up" && event.text.trim()) reason = event.text.trim();
  }
  return reason ?? "";
}
