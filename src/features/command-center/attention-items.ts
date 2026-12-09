/**
 * 任务指挥台——从任务详情算出「需要你处理」的清单（纯函数）。
 *
 * 处理面板只放需要人决定的事，每件一张卡：
 * - 步骤带着注意标记（疑似卡住 / 受阻 / 失败 / 需你答复）；
 * - 等用户答复的执行者请求（已转述给用户，或处理失败后由用户直接答复）。
 *
 * 某一步已有等答复的请求时，只出请求那一张卡（答复就是人对这一步的决定），
 * 不再重复出一张步骤卡。
 *
 * 步骤卡上带一条「分派者的判断」（v0.10.0 公司实测反馈轮第 9 条后半、第 14 条）：引擎在步骤出状况后请
 * 分派者看过一眼，它推进了 / 调整了方案 / 认为要你来决定 / 只给了建议——取时间线里这一步最新的那一条。
 *
 * 只看最新批次的步骤（加上任何批次里还没结束的），见 [`attentionScopeSteps`]。
 */
import { isAnswerable, isLiveStep, lastProgressOf, minutesSince } from "./labels";
import { planFailureOf } from "./executor-mode";
import type { CommandCenterStep, RequestRecord, TaskBatch, TaskDetail } from "./types";

export interface AttentionStepItem {
  type: "step";
  key: string;
  step: CommandCenterStep;
  /** 疑似卡住时：多少分钟没有新进展；其余为 null。 */
  minutesStuck: number | null;
  /** 用户已经答复、正在转达执行者（此时只是告知，不需要人做什么）。 */
  relaying: boolean;
  /** 分派者对这一步出状况后的判断（时间线里最新的那一条；没有 → null）。 */
  dispatcherNote: string | null;
}

export interface AttentionRequestItem {
  type: "request";
  key: string;
  request: RequestRecord;
  /** 请求所属的步骤；档案里对不上时为 null。 */
  step: CommandCenterStep | null;
}

/**
 * 出方案没拿到、任务停在「需要你处理」而且一个步骤都没有（v0.10.1 需求4 L3 / L4：超时 / 连续几次都没
 * 拿到 / 人点了停止）。卡上给重试 / 调整方案 / 取消任务。`reason` 是时间线上放弃的那一句。
 */
export interface AttentionPlanItem {
  type: "plan";
  key: string;
  reason: string;
}

export type AttentionItem = AttentionStepItem | AttentionRequestItem | AttentionPlanItem;

/**
 * 「需要你处理」面板该看的步骤（任务批次）：**最新批次**的，加上任何批次里还没结束的
 * （上一批里被人重新执行的）。前面批次里的失败、打断是历史——任务走完那一批之后就不再
 * 报「需要你处理」，与后端推任务状态的口径一致（列表行首灯同理）。
 */
export function attentionScopeSteps(
  batches: readonly TaskBatch[],
  steps: readonly CommandCenterStep[],
): CommandCenterStep[] {
  const latest = Math.max(0, ...batches.map((batch) => batch.no), ...steps.map((step) => step.batch_no));
  return steps.filter((step) => step.batch_no === latest || isLiveStep(step.status));
}

/** 时间线里以 `step_auto_` 开头的事件种类就是分派者处置留下的（见后端 handle.rs）。 */
const DISPATCHER_NOTE_EVENT_PREFIX = "step_auto_";

/** 这一步时间线里分派者最新的一条判断。 */
export function dispatcherNoteOf(detail: TaskDetail, stepId: string): string | null {
  let latest: string | null = null;
  for (const event of detail.events) {
    if (event.step_id === stepId && event.kind.startsWith(DISPATCHER_NOTE_EVENT_PREFIX) && event.text.trim() !== "") {
      latest = event.text.trim();
    }
  }
  return latest;
}

export function deriveAttentionItems(detail: TaskDetail, now: number): AttentionItem[] {
  const answerable = detail.open_requests.filter((request) => isAnswerable(request.state));
  const requestOf = (stepId: string) => answerable.find((request) => request.step_id === stepId) ?? null;

  const stepItems: AttentionItem[] = [];
  for (const step of attentionScopeSteps(detail.batches, detail.steps)) {
    if (step.attention === "none") continue;
    const pendingRequest = requestOf(step.id);
    // 需你答复的步骤：有等答复的请求时由请求卡代表；没有（答复正在转达等）只留一条说明。
    if (step.attention === "manual_review" && pendingRequest) continue;
    stepItems.push({
      type: "step",
      key: `step:${step.id}`,
      step,
      minutesStuck: step.attention === "stuck" ? minutesSince(lastProgressOf(step), now) : null,
      relaying:
        step.attention === "manual_review" &&
        detail.open_requests.some(
          (request) => request.step_id === step.id && request.state === "answered",
        ),
      dispatcherNote: dispatcherNoteOf(detail, step.id),
    });
  }

  const requestItems: AttentionItem[] = answerable.map((request) => ({
    type: "request",
    key: `request:${request.id}`,
    request,
    step: detail.steps.find((step) => step.id === request.step_id) ?? null,
  }));

  // 出方案没拿到（超时 / 连续几次都没拿到 / 人点了停止），任务停在「需要你处理」、还没有方案：
  // 排最前面（v0.10.1 需求4 L3 / L4）——任务连第一步都还没开始，这是最先要人决定的事。
  const planFailure = planFailureOf(detail);
  const planItems: AttentionItem[] =
    planFailure === null ? [] : [{ type: "plan", key: "plan", reason: planFailure }];

  return [...planItems, ...stepItems, ...requestItems];
}
