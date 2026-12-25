/**
 * 批次折叠与进度口径的共用模块（v0.10.3 需求25）：任务模式三处呈现（看板、会话正上方的方案卡、右上角任务卡）
 * 共用的三件事——
 * - 「批次是否全部完成」的判定：按批次自己的步骤推，结果对齐后端 `batch_status_of`
 *   （`rust:command_center/batches.rs`；后端每次写步骤重算、事务内写档案库）。前端不读后端
 *   批次状态：方案卡与任务卡拿到的只有步骤（`StepBrief` 上只有 `batch_no`），看板徽标照旧画
 *   后端写的 `batch.status`——徽标与折叠判定同一套口径，结果一致。
 * - 手动展开 / 收起的记忆：模块级单例、按任务记（Map<taskId, Map<batchNo, expanded>>），
 *   本次应用会话内有效、不落盘（纯显示层缓存，代定 E(需求25)-2：localStorage 新使用点会添
 *   guard 新违规；指挥台「看板 / 会话模式」也是会话级不落盘的既定先例）。重启回到默认——
 *   已完成批次收起、其余展开；任务所有批次都完成时最后一批保持展开（批次02，用户 2026-12-24
 *   晚反馈：「如果所有批次都完成了，则最后一个完成批次不要折叠」）。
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

/**
 * 批次02（用户 2026-12-24 晚反馈）：任务所有批次都已全部完成时，最后一个（最后完成的）批次默认保持
 * 展开——默认折叠不该把最后的结果也收掉；返回该保持展开的那一批的批次号。
 * 「最后一个完成批次」的认定：批次是顺序执行的（安排下一批的前提是上一批走完），全部完成时排在
 * 最后的那一批就是最后完成的批次，按批次顺序取最后一段即可。
 * 任一批未完成（进行中 / 待开始 / 空批次 / 带注意标记 / 失败受阻，即 `isBatchCompleted` 不过）→
 * 返回 `null`，规则不触发，三处照批次01 默认。`sections` 按批次顺序（看板按批次号升序、方案卡 /
 * 任务卡按步骤首次出现顺序，同一顺序）。
 */
export function lastBatchNoIfAllCompleted(sections: readonly BatchSectionLike[]): number | null {
  if (sections.length === 0) return null;
  if (!sections.every((section) => isBatchCompleted(section.steps))) return null;
  return sections[sections.length - 1]!.no;
}

// ── 进度口径（批次03，用户 2026-12-25 反馈：「70/76 给人感觉还有6个步骤要做」）──────────────

/**
 * 三处呈现共用的进度计数（纯计数，不含文案）。
 * 批次03 的口径：已跳过（连同已取消——封存的取消等同跳过，对齐 `isBatchCompleted` 规则 5）
 * 算「已了结」，进度显示「已了结 / 总数」，让人一眼看出剩余 = 进行中 + 排队；
 * 状态数列全：进行中 / 排队（含就绪）/ 暂缓 / 跳过 / 需要你处理，有才显示。
 */
export interface StepProgressCounts {
  /** 全部步骤数。 */
  total: number;
  /** 已了结 = 已完成 + 已跳过 + 已取消。 */
  settled: number;
  /** 执行中。 */
  running: number;
  /** 排队 = 排队中 + 就绪（还没开跑的）。 */
  waiting: number;
  /** 已暂缓（有意压住的，单列一段）。 */
  paused: number;
  /** 跳过段 = 已跳过 + 已取消。 */
  skipped: number;
  /** 带注意标记（attention ≠ none）。 */
  attention: number;
}

export function stepProgressCounts(steps: readonly BatchStepLike[]): StepProgressCounts {
  const counts: StepProgressCounts = {
    total: steps.length,
    settled: 0,
    running: 0,
    waiting: 0,
    paused: 0,
    skipped: 0,
    attention: 0,
  };
  for (const s of steps) {
    switch (s.status) {
      case "completed":
        counts.settled += 1;
        break;
      case "skipped":
      case "cancelled":
        // 封存的取消等同跳过（E(需求25)-k-a，对齐 isBatchCompleted 规则 5）。
        counts.settled += 1;
        counts.skipped += 1;
        break;
      case "running":
        counts.running += 1;
        break;
      case "queued":
      case "ready":
        counts.waiting += 1;
        break;
      case "paused":
        counts.paused += 1;
        break;
      default:
        // 失败 / 停住 / 受阻不设段（E(需求25)-k-b）：带注意标记时走「需要你处理」，不带时步骤行自会显示状态字。
        break;
    }
    if (s.attention !== "none") counts.attention += 1;
  }
  return counts;
}

/** `stepProgressSummary` 吃的翻译函数形状（react-i18next 的 t 满足）。 */
export type ProgressTranslate = (key: string, options?: Record<string, string>) => string;

/**
 * 进度串（一处拼文案，三处 + 展开面板同一串，代定 E(需求25)-k-c / k-d）：
 * 头段「已了结/总数」，全部了结时写「已完成」；后面按序接「进行中 N · 排队 N · 暂缓 N · 跳过 N · 需要你处理 N」
 * （为 0 的段不写）。空任务返回空串（各入口自己有 steps.length 门）。
 */
export function stepProgressSummary(t: ProgressTranslate, steps: readonly BatchStepLike[]): string {
  const c = stepProgressCounts(steps);
  if (c.total === 0) return "";
  const head =
    c.settled === c.total
      ? t("commandCenter.progress.allSettled")
      : t("commandCenter.progress.fraction", { done: String(c.settled), total: String(c.total) });
  return [
    head,
    ...(c.running > 0 ? [t("commandCenter.progress.running", { n: String(c.running) })] : []),
    ...(c.waiting > 0 ? [t("commandCenter.progress.queued", { n: String(c.waiting) })] : []),
    ...(c.paused > 0 ? [t("commandCenter.progress.paused", { n: String(c.paused) })] : []),
    ...(c.skipped > 0 ? [t("commandCenter.progress.skipped", { n: String(c.skipped) })] : []),
    ...(c.attention > 0 ? [t("commandCenter.progress.attention", { n: String(c.attention) })] : []),
  ].join(" · ");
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
 * 这一批现在该不该展开：手动覆盖 ?? （正看的步骤在这一批里 → 强制展开）?? （全完成时的最后一批 →
 * 保持展开）?? 默认。
 * `activeStepId` 是任务卡里「人正看着的那一步」——它所在的批次默认不能被收掉（E(需求25)-3）；
 * `allDoneLastNo` 是批次02 的任务级规则（`lastBatchNoIfAllCompleted` 的结果，`null` = 不触发）；
 * 人手动收过 / 展过的仍最优先（覆盖在最上面）。
 */
export function getBatchExpanded(
  taskId: string | null,
  no: number,
  steps: readonly BatchStepLike[],
  activeStepId?: string | null,
  allDoneLastNo?: number | null,
): boolean {
  if (taskId !== null) {
    const override = overrides.get(taskId)?.get(no);
    if (override !== undefined) return override;
  }
  if (activeStepId != null && steps.some((s) => s.id === activeStepId)) return true;
  if (allDoneLastNo != null && no === allDoneLastNo) return true;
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
  allDoneLastNo?: number | null,
): void {
  setBatchExpanded(taskId, no, !getBatchExpanded(taskId, no, steps, activeStepId, allDoneLastNo));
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
  allDoneLastNo?: number | null,
): { open: boolean; toggle: () => void } {
  useSyncExternalStore(subscribe, getVersion);
  const open = getBatchExpanded(taskId, no, steps, activeStepId, allDoneLastNo);
  const toggle = useCallback(
    () => toggleBatchExpanded(taskId, no, steps, activeStepId, allDoneLastNo),
    [taskId, no, steps, activeStepId, allDoneLastNo],
  );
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
  // 批次02：任务所有批次都完成时最后一批默认保持展开——hook 自己有全部批次，在这里算一次。
  const allDoneLastNo = lastBatchNoIfAllCompleted(sections);
  const expanded = new Map<number, boolean>();
  for (const section of sections) {
    expanded.set(section.no, getBatchExpanded(taskId, section.no, section.steps, options.activeStepId, allDoneLastNo));
  }
  const toggle = useCallback(
    (no: number) => {
      const mine = sections.find((section) => section.no === no);
      if (mine === undefined) return;
      toggleBatchExpanded(taskId, no, mine.steps, options.activeStepId, allDoneLastNo);
    },
    [taskId, sections, options.activeStepId, allDoneLastNo],
  );
  return { expanded, toggle };
}
