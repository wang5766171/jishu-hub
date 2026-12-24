/**
 * 批次折叠的共用模块（需求25）：「批次是否全部完成」的判定 + 手动展开 / 收起的记忆（按任务记）。
 * 用例 R25-1 / R25-2。
 */
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Attention, StepStatus } from "./types";
import {
  getBatchExpanded,
  isBatchCompleted,
  lastBatchNoIfAllCompleted,
  resetBatchCollapseForTests,
  setBatchExpanded,
  toggleBatchExpanded,
  useBatchExpanded,
  useBatchExpandedState,
} from "./batch-collapse";

const step = (overrides: { id?: string; status?: StepStatus; attention?: Attention } = {}) => ({
  id: overrides.id ?? "task-1-s1",
  status: overrides.status ?? ("completed" as StepStatus),
  attention: overrides.attention ?? ("none" as Attention),
});

describe("isBatchCompleted：按批次自己的步骤推，结果对齐后端 batch_status_of（R25-1）", () => {
  it("全部已完成 → 完成；没有步骤 → 不算完成（安排中的空批次保持展开）", () => {
    expect(isBatchCompleted([step(), step({ id: "s2" })])).toBe(true);
    expect(isBatchCompleted([])).toBe(false);
  });

  it("已完成 + 已跳过 / 已取消（封存）的混合 → 完成", () => {
    expect(isBatchCompleted([step(), step({ id: "s2", status: "skipped" }), step({ id: "s3", status: "cancelled" })])).toBe(true);
  });

  it("注意标记的先后与后端一致：全完成（含残留标记）→ 完成；混合跳过时带标记 → 未完成", () => {
    // 后端规则 3（全完成）在规则 4（注意标记）之前：全完成带残留标记也是完成。
    expect(isBatchCompleted([step(), step({ id: "s2", status: "completed", attention: "stuck" })])).toBe(true);
    // 混了跳过的批次带注意标记 → 后端规则 4 →「需要处理」，不是完成。
    expect(isBatchCompleted([step(), step({ id: "s2", status: "skipped", attention: "stuck" })])).toBe(false);
    expect(isBatchCompleted([step({ attention: "stuck" })])).toBe(true);
  });

  it("有未结束的步骤（排队中 / 就绪 / 执行中 / 已暂缓）→ 未完成", () => {
    for (const status of ["queued", "ready", "running", "paused"] as const) {
      expect(isBatchCompleted([step(), step({ id: "s2", status })])).toBe(false);
    }
  });

  it("失败 / 停住 / 受阻 → 未完成", () => {
    for (const status of ["failed", "interrupted", "blocked"] as const) {
      expect(isBatchCompleted([step(), step({ id: "s2", status })])).toBe(false);
    }
  });
});

describe("折叠记忆：覆盖默认、按任务记（R25-2）", () => {
  it("没动过时跟随默认：已完成批次收起、未完成批次展开", () => {
    resetBatchCollapseForTests();
    expect(getBatchExpanded("task-1", 1, [step()])).toBe(false);
    expect(getBatchExpanded("task-1", 2, [step({ status: "running" })])).toBe(true);
  });

  it("手动展开 / 收起覆盖默认；再点一次回到另一边", () => {
    resetBatchCollapseForTests();
    setBatchExpanded("task-1", 1, true);
    expect(getBatchExpanded("task-1", 1, [step()])).toBe(true);
    toggleBatchExpanded("task-1", 1, [step()]);
    expect(getBatchExpanded("task-1", 1, [step()])).toBe(false);
    // 未完成批次手动收起同理。
    setBatchExpanded("task-2", 1, false);
    expect(getBatchExpanded("task-2", 1, [step({ status: "running" })])).toBe(false);
  });

  it("按任务记：这个任务的手动选择不影响别的任务", () => {
    resetBatchCollapseForTests();
    setBatchExpanded("task-1", 1, true);
    expect(getBatchExpanded("task-2", 1, [step()])).toBe(false);
    expect(getBatchExpanded("task-1", 2, [step()])).toBe(false);
  });

  it("正看的步骤所在批次默认强制展开（人手动收的仍算数）", () => {
    resetBatchCollapseForTests();
    const steps = [step({ id: "s1" }), step({ id: "s2" })];
    expect(getBatchExpanded("task-1", 1, steps, "s2")).toBe(true);
    setBatchExpanded("task-1", 1, false);
    expect(getBatchExpanded("task-1", 1, steps, "s2")).toBe(false);
    // 不在这一批里的步骤不算「正看」。
    expect(getBatchExpanded("task-1", 2, steps, "s9")).toBe(false);
  });

  it("同一个 (taskId, no) 重复写不重复通知，reset 清空", () => {
    resetBatchCollapseForTests();
    setBatchExpanded("task-1", 1, true);
    setBatchExpanded("task-1", 1, true);
    expect(getBatchExpanded("task-1", 1, [step()])).toBe(true);
    resetBatchCollapseForTests();
    expect(getBatchExpanded("task-1", 1, [step()])).toBe(false);
  });
});

describe("hooks：订阅记忆变化（R25-2）", () => {
  it("useBatchExpanded：开合跟随 store，toggle 走 toggleBatchExpanded", () => {
    resetBatchCollapseForTests();
    const steps = [step()];
    const { result } = renderHook(() => useBatchExpanded("task-1", 1, steps));
    expect(result.current.open).toBe(false);
    act(() => result.current.toggle());
    expect(result.current.open).toBe(true);
    act(() => result.current.toggle());
    expect(result.current.open).toBe(false);
  });

  it("useBatchExpandedState：一次拿整张展开表，toggle 只动自己那一批", () => {
    resetBatchCollapseForTests();
    const sections = [
      { no: 1, steps: [step()] },
      { no: 2, steps: [step({ id: "s3", status: "running" })] },
    ];
    const { result } = renderHook(() => useBatchExpandedState("task-1", sections));
    expect(result.current.expanded.get(1)).toBe(false);
    expect(result.current.expanded.get(2)).toBe(true);
    act(() => result.current.toggle(1));
    expect(result.current.expanded.get(1)).toBe(true);
    expect(result.current.expanded.get(2)).toBe(true);
    // 正看步骤所在批次强制展开。
    const { result: withActive } = renderHook(() => useBatchExpandedState("task-1", sections, { activeStepId: "s1" }));
    expect(withActive.current.expanded.get(1)).toBe(true);
  });
});

describe("全部完成时最后一批默认展开（R25B-1 / R25B-2，批次02）", () => {
  // 两批都已完成（第 2 批混了一个已跳过，仍是完成）；按批次顺序第 2 批排最后。
  const allDone = [
    { no: 1, steps: [step()] },
    { no: 2, steps: [step({ id: "s2" }), step({ id: "s3", status: "skipped" })] },
  ];

  it("lastBatchNoIfAllCompleted：全部批次完成 → 最后一批的批次号；有空批次 / 进行中 / 待开始 / 未完成批任一 → null", () => {
    expect(lastBatchNoIfAllCompleted(allDone)).toBe(2);
    expect(lastBatchNoIfAllCompleted([])).toBe(null);
    // 有未完成的批次：规则不触发（空批次、未结束步骤、混跳过带标记、失败分别验；
    // 注意全完成带残留标记仍算完成——E102 口径，不算「未完成」）。
    expect(lastBatchNoIfAllCompleted([...allDone, { no: 3, steps: [] }])).toBe(null);
    expect(lastBatchNoIfAllCompleted([...allDone, { no: 3, steps: [step({ id: "s4", status: "queued" })] }])).toBe(null);
    expect(lastBatchNoIfAllCompleted([...allDone, { no: 3, steps: [step({ id: "s4", status: "paused" })] }])).toBe(null);
    expect(lastBatchNoIfAllCompleted([{ no: 1, steps: [step({ status: "skipped", attention: "stuck" })] }, { no: 2, steps: [step({ id: "s2" })] }])).toBe(null);
    expect(lastBatchNoIfAllCompleted([{ no: 1, steps: [step({ status: "failed" })] }, { no: 2, steps: [step({ id: "s2" })] }])).toBe(null);
  });

  it("getBatchExpanded：全完成时最后一批默认展开、其余已完成批次照旧收起；手动收掉最后一批照旧算数", () => {
    resetBatchCollapseForTests();
    // allDoneLastNo = 2：第 2 批是最后一批 → 展开；第 1 批已完成照批次01 收起。
    expect(getBatchExpanded("task-1", 2, allDone[1]!.steps, null, 2)).toBe(true);
    expect(getBatchExpanded("task-1", 1, allDone[0]!.steps, null, 2)).toBe(false);
    // 手动收掉最后一批：记忆优先于新默认。
    setBatchExpanded("task-1", 2, false);
    expect(getBatchExpanded("task-1", 2, allDone[1]!.steps, null, 2)).toBe(false);
    // allDoneLastNo 为 null（规则不触发）时照批次01：已完成批次收起。
    expect(getBatchExpanded("task-1", 2, allDone[1]!.steps, null, null)).toBe(false);
  });

  it("正看步骤所在批强制展开照旧（E104 在新优先级里）：与 allDoneLastNo 同给时不冲突", () => {
    resetBatchCollapseForTests();
    // 正看的步骤在第 1 批（已完成、非最后一批）：E104 强制展开，与全完成规则互不干扰。
    expect(getBatchExpanded("task-1", 1, allDone[0]!.steps, "task-1-s1", 2)).toBe(true);
    expect(getBatchExpanded("task-1", 2, allDone[1]!.steps, "s9", 2)).toBe(true);
  });

  it("useBatchExpandedState：全完成 → 最后一批 true、其余 false；toggle 最后一批能收起；有进行中批次 → 规则不触发", () => {
    resetBatchCollapseForTests();
    const { result } = renderHook(() => useBatchExpandedState("task-1", allDone));
    expect(result.current.expanded.get(1)).toBe(false);
    expect(result.current.expanded.get(2)).toBe(true);
    // 手动收起最后一批能记住。
    act(() => result.current.toggle(2));
    expect(result.current.expanded.get(2)).toBe(false);
    // 有进行中的批次：规则不触发，照批次01 默认（已完成收、其余开）。
    const live = [...allDone, { no: 3, steps: [step({ id: "s4", status: "running" })] }];
    const { result: withLive } = renderHook(() => useBatchExpandedState("task-1", live));
    expect(withLive.current.expanded.get(1)).toBe(false);
    expect(withLive.current.expanded.get(2)).toBe(false);
    expect(withLive.current.expanded.get(3)).toBe(true);
  });

  it("useBatchExpanded（看板单批入口）：全完成时最后一批 open=true；toggle 走覆盖", () => {
    resetBatchCollapseForTests();
    const steps = [step()];
    const { result } = renderHook(() => useBatchExpanded("task-1", 2, steps, null, 2));
    expect(result.current.open).toBe(true);
    act(() => result.current.toggle());
    expect(result.current.open).toBe(false);
    // 非最后一批照旧收起。
    const { result: other } = renderHook(() => useBatchExpanded("task-1", 1, steps, null, 2));
    expect(other.current.open).toBe(false);
  });
});
