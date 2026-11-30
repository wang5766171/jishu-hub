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
 * 只看最新批次的步骤（加上任何批次里还没结束的），见 [`attentionScopeSteps`]。
 */
import { isAnswerable, isLiveStep, lastProgressOf, minutesSince } from "./labels";
import type { CommandCenterStep, RequestRecord, TaskBatch, TaskDetail } from "./types";

export interface AttentionStepItem {
  type: "step";
  key: string;
  step: CommandCenterStep;
  /** 疑似卡住时：多少分钟没有新进展；其余为 null。 */
  minutesStuck: number | null;
  /** 用户已经答复、正在转达执行者（此时只是告知，不需要人做什么）。 */
  relaying: boolean;
}

export interface AttentionRequestItem {
  type: "request";
  key: string;
  request: RequestRecord;
  /** 请求所属的步骤；档案里对不上时为 null。 */
  step: CommandCenterStep | null;
}

export type AttentionItem = AttentionStepItem | AttentionRequestItem;

/**
 * 「需要你处理」面板该看的步骤（需求3）：**最新批次**的，加上任何批次里还没结束的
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
    });
  }

  const requestItems: AttentionItem[] = answerable.map((request) => ({
    type: "request",
    key: `request:${request.id}`,
    request,
    step: detail.steps.find((step) => step.id === request.step_id) ?? null,
  }));

  return [...stepItems, ...requestItems];
}
