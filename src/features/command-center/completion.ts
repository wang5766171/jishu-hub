/**
 * 任务完成后的主会话汇报（v0.10.2 需求15 批次08，02 的 25 节）——跨端结构镜像与读取。
 *
 * 后端 `rust:command_center/completion.rs` 在任务**首次**完成且至少跑过一个步骤时生成保底
 * 摘要、问主会话一回合，把结果（主会话的话或失败说明）连摘要写进时间线事件
 * `task_completion_reported` 的 `data`。「已汇报」记事件、不升档案库版本——前端从这里读
 * 最新一笔画「主会话的汇报」卡片（`components/lead-completion-report.tsx`）。
 *
 * 字段名与后端 serde 序列化逐字对齐（snake_case 冻结口径，`cross-boundary-contract`
 * 的对照测试锚定；P1-2 的教训：tsc 管不到跨端，漂移要靠契约测试变成红灯）。
 */

/** 汇报事件的时间线种类（与后端 `COMPLETION_REPORTED_EVENT` 一致）。 */
export const COMPLETION_REPORTED_EVENT = "task_completion_reported";

/** 一步的事实（后端 `CompletionStepSummary` 的镜像）。 */
export interface CompletionStepSummary {
  position: number;
  title: string;
  /** 执行者（步骤没指定的用任务默认；null = 用任务默认）。 */
  agent_id: string | null;
  /** 这一步实际用的模型；没有为 null。 */
  agent_model: string | null;
  /** 步骤状态（落库名，如 `completed`；产品的词走 `STEP_STATUS_LABEL_KEY`）。 */
  status: string;
  started_at: number | null;
  finished_at: number | null;
  /** 起止都齐才算得出（秒）。 */
  duration_secs: number | null;
  /** 产出提交号（有则带；后端数据面暂无来源，当前为 null）。 */
  commit: string | null;
  /** 跳过 / 失败说明；没有为 null。 */
  note: string | null;
}

/** 一份任务的完成摘要（保底事实；后端 `CompletionSummary` 的镜像）。 */
export interface CompletionSummary {
  task_id: string;
  task_title: string;
  goal: string;
  /** 任务跑过几批（安排下一批一次就 +1）。 */
  batch_count: number;
  steps: CompletionStepSummary[];
  finished_at: number;
}

/** 汇报事件的 `data`（后端 `CompletionReportData` 的镜像）。 */
export interface CompletionReportData {
  summary: CompletionSummary;
  /** 主会话的话；没回成（超时 / 失败）为 null。 */
  report: string | null;
  /** 主会话这一轮回成了没有；false = 卡片显示保底摘要加一句说明。 */
  ok: boolean;
}

/** 事件 data 的守门：形状不对（旧数据、空 data）当没有，不把半截对象端上卡片。 */
function isCompletionReportData(data: unknown): data is CompletionReportData {
  if (data === null || typeof data !== "object") return false;
  const candidate = data as CompletionReportData;
  return (
    typeof candidate.summary === "object" &&
    candidate.summary !== null &&
    Array.isArray(candidate.summary.steps) &&
    typeof candidate.ok === "boolean"
  );
}

/**
 * 这个任务时间线里最新一笔完成汇报（没有 → null）。事件旧的在前、新的在后——顺序找
 * 最后一笔形状完整的。
 */
export function completionReportOf(
  detail: { task: { id: string }; events: Array<{ kind: string; data?: unknown }> } | null | undefined,
  taskId: string,
): CompletionReportData | null {
  if (!detail || detail.task.id !== taskId) return null;
  let found: CompletionReportData | null = null;
  for (const event of detail.events) {
    if (event.kind !== COMPLETION_REPORTED_EVENT) continue;
    if (isCompletionReportData(event.data)) found = event.data;
  }
  return found;
}
