/**
 * 批次折叠的共用模块（v0.10.3 需求25）：任务模式三处呈现（看板、会话正上方的方案卡、右上角任务卡）
 * 共用的两件事——
 * - 「批次是否全部完成」的判定：按批次自己的步骤推，结果对齐后端 `batch_status_of`
 *   （`rust:command_center/batches.rs`；后端每次写步骤重算、事务内写档案库）。前端不读后端
 *   批次状态：方案卡与任务卡拿到的只有步骤（`StepBrief` 上只有 `batch_no`），看板徽标照旧画
 *   后端写的 `batch.status`——徽标与折叠判定同一套口径，结果一致。
 * - 手动展开 / 收起的记忆：模块级单例、按任务记（Map<taskId, Map<batchNo, expanded>>），
 *   本次应用会话内有效、不落盘（纯显示层缓存，代定 E(需求25)-2：localStorage 新使用点会添
 *   guard 新违规；指挥台「看板 / 会话模式」也是会话级不落盘的既定先例）。重启回到默认——
 *   已完成批次收起、其余展开。
 */
import { useCallback, useSyncExternalStore } from "react";
import { isLiveStep } from "./labels";
import type { Attention, StepStatus } from "./types";

/** 判定与折叠需要的最小步骤形状（`CommandCenterStep` 与 `StepBrief` 都满足）。 */
export interface BatchStepLike {
  id: string;
  status: StepStatus;
  attention: Attention;
}

/**
 * 这一批是不是「全部完成」了（纯函数，三处共用这一个事实）。
 *
 * 与后端 `derive_task_status` 的结果口径逐条对齐：
 * 1. 没有步骤 → 未完成（安排中的新批次保持展开，空态文字看得见）；
 * 2. 全部已完成 → 完成（后端规则 3，先于注意标记——残留过期标记不算）；
 * 3. 任一步骤带注意标记 → 未完成（后端规则 4）；
 * 4. 任一步骤未结束（排队中 / 就绪 / 执行中 / 已暂缓，`isLiveStep`）→ 未完成（后端规则 5；
 *    排队中依赖走死的局面后端落到规则 7 也是「需要处理」，两边结果一致）；
 * 5. 剩下的全部落在 已完成 / 已跳过 / 已取消（封存等同已跳过，`batch_status_of` 的映射）→ 完成（后端规则 6）；
 * 6. 其余（失败 / 停住 / 受阻）→ 未完成（后端规则 7 →「需要处理」）。
 */
export function isBatchCompleted(steps: readonly BatchStepLike[]): boolean {
  if (steps.length === 0) return false;
  if (steps.every((s) => s.status === "completed")) return true;
  if (steps.some((s) => s.attention !== "none")) return false;
  if (steps.some((s) => isLiveStep(s.status))) return false;
  return steps.every((s) => s.status === "completed" || s.status === "skipped" || s.status === "cancelled");
}

/** 这一批的默认开合：完成的收起、其余展开。 */
export function batchDefaultExpanded(steps: readonly BatchStepLike[]): boolean {
  return !isBatchCompleted(steps);
}

// ── 记忆（模块级单例，订阅式）──────────────────────────────────────────

const overrides = new Map<string, Map<number, boolean>>();
let version = 0;
const listeners = new Set<() => void>();

function emit(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getVersion(): number {
  return version;
}

/**
 * 这一批现在该不该展开：手动覆盖 ?? （正看的步骤在这一批里 → 强制展开）?? 默认。
 * `activeStepId` 是任务卡里「人正看着的那一步」——它所在的批次默认不能被收掉（E(需求25)-3）；
 * 人手动收过的仍算数（覆盖优先）。
 */
export function getBatchExpanded(
  taskId: string | null,
  no: number,
  steps: readonly BatchStepLike[],
  activeStepId?: string | null,
): boolean {
  if (taskId !== null) {
    const override = overrides.get(taskId)?.get(no);
    if (override !== undefined) return override;
  }
  if (activeStepId != null && steps.some((s) => s.id === activeStepId)) return true;
  return batchDefaultExpanded(steps);
}

/** 记下手动选择（同一值重复写不重复通知）。`taskId` 为空（还没拿到任务号）不记。 */
export function setBatchExpanded(taskId: string | null, no: number, expanded: boolean): void {
  if (taskId === null) return;
  const mine = overrides.get(taskId);
  if (mine === undefined) {
    overrides.set(taskId, new Map([[no, expanded]]));
    emit();
    return;
  }
  if (mine.get(no) === expanded) return;
  mine.set(no, expanded);
  emit();
}

/** 点一下：在「现在的开合」上翻转。 */
export function toggleBatchExpanded(
  taskId: string | null,
  no: number,
  steps: readonly BatchStepLike[],
  activeStepId?: string | null,
): void {
  setBatchExpanded(taskId, no, !getBatchExpanded(taskId, no, steps, activeStepId));
}

/** 测试复位。 */
export function resetBatchCollapseForTests(): void {
  overrides.clear();
  emit();
}

// ── hooks──────────────────────────────────────────────────────────────

/** 一批的分组形状（方案卡 / 任务卡按批次分段用）。 */
export interface BatchSectionLike {
  no: number;
  steps: readonly BatchStepLike[];
}

/**
 * 步骤按批次分段（按首次出现顺序）。方案卡的 `CommandCenterStep` 与任务卡的 `StepBrief`
 * 都适用——两处画批次行 / 收步骤时用同一份分组。
 */
export function groupByBatchNo<T extends BatchStepLike & { batch_no: number }>(steps: readonly T[]): Array<{ no: number; steps: T[] }> {
  const groups = new Map<number, { no: number; steps: T[] }>();
  for (const step of steps) {
    const mine = groups.get(step.batch_no);
    if (mine === undefined) groups.set(step.batch_no, { no: step.batch_no, steps: [step] });
    else mine.steps.push(step);
  }
  return [...groups.values()];
}

/**
 * 单批的开合与翻转（看板的 `BatchGroupView` 用）。订阅记忆：别处（另一个呈现）改了同一份记忆，
 * 这里也跟着更新——三处同一个事实的另一半。
 */
export function useBatchExpanded(
  taskId: string | null,
  no: number,
  steps: readonly BatchStepLike[],
  activeStepId?: string | null,
): { open: boolean; toggle: () => void } {
  useSyncExternalStore(subscribe, getVersion);
  const open = getBatchExpanded(taskId, no, steps, activeStepId);
  const toggle = useCallback(() => toggleBatchExpanded(taskId, no, steps, activeStepId), [taskId, no, steps, activeStepId]);
  return { open, toggle };
}

/**
 * 整张展开表 + 按批翻转（方案卡 / 任务卡一次拿全部批次用）。`sections` 是按批次分好段的步骤；
 * 每次渲染现算（批次数是个位数，不值得 memo）。
 */
export function useBatchExpandedState(
  taskId: string | null,
  sections: readonly BatchSectionLike[],
  options: { activeStepId?: string | null } = {},
): { expanded: ReadonlyMap<number, boolean>; toggle: (no: number) => void } {
  useSyncExternalStore(subscribe, getVersion);
  const expanded = new Map<number, boolean>();
  for (const section of sections) {
    expanded.set(section.no, getBatchExpanded(taskId, section.no, section.steps, options.activeStepId));
  }
  const toggle = useCallback(
    (no: number) => {
      const mine = sections.find((section) => section.no === no);
      if (mine === undefined) return;
      toggleBatchExpanded(taskId, no, mine.steps, options.activeStepId);
    },
    [taskId, sections, options.activeStepId],
  );
  return { expanded, toggle };
}
