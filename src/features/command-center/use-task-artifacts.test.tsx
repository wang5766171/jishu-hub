/**
 * 产物页签的数据（v0.10.0 公司实测反馈轮第 13 条）：进来立刻读一次；时间线条数变了自动重读（等事件落定）；
 * 「刷新」再读一次；换任务不带上一个任务的结果。
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { argsOf, installBackend } from "./__fixtures__/mock-backend";
import { makeDetail, makeEvent, makeStep } from "./__fixtures__/test-data";
import type { StepToolCalls, TaskDetail } from "./types";
import { RELOAD_DELAY_MS, useTaskArtifacts } from "./use-task-artifacts";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));

const callsFor = (taskId: string): StepToolCalls[] => [
  {
    step_id: `${taskId}-s1`,
    agent_id: "jishu-self",
    project_path: "D:\\work\\jishu-hub",
    session_id: "sess-1",
    error: null,
    calls: [{ name: "write", input: { path: `${taskId}.md`, content: "x" } }],
  },
];
const detailOf = (taskId: string, eventCount: number): TaskDetail =>
  makeDetail({
    task: { ...makeDetail().task, id: taskId },
    steps: [makeStep({ id: `${taskId}-s1`, task_id: taskId, session_id: "sess-1" })],
    events: Array.from({ length: eventCount }, (_, index) => makeEvent({ seq: index + 1, task_id: taskId })),
  });

describe("useTaskArtifacts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    installBackend(invokeMock, {
      artifacts: { "task-1": callsFor("task-1"), "task-2": callsFor("task-2") },
    });
  });
  afterEach(() => vi.useRealTimers());

  const reads = (taskId: string) =>
    argsOf(invokeMock, "command_center_artifacts").filter((a) => a?.taskId === taskId).length;

  it("进来立刻读一次；时间线条数变了等事件落定再读；刷新再读一次", async () => {
    const { result, rerender } = renderHook(({ detail }) => useTaskArtifacts(detail), {
      initialProps: { detail: detailOf("task-1", 1) },
    });
    // 第一次立刻读（不等）。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(reads("task-1")).toBe(1);
    expect(result.current.groups).toHaveLength(1);
    expect(result.current.groups[0].steps[0].files[0].name).toBe("task-1.md");
    expect(result.current.loading).toBe(false);

    // 时间线没变（只是详情重查）：不重读。
    rerender({ detail: detailOf("task-1", 1) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RELOAD_DELAY_MS * 2);
    });
    expect(reads("task-1")).toBe(1);

    // 多了一条时间线：等事件落定（RELOAD_DELAY_MS）再读；连着变只跟最后一次。
    rerender({ detail: detailOf("task-1", 2) });
    rerender({ detail: detailOf("task-1", 3) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RELOAD_DELAY_MS / 2);
    });
    expect(reads("task-1")).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RELOAD_DELAY_MS);
    });
    expect(reads("task-1")).toBe(2);

    // 刷新。
    act(() => result.current.reload());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RELOAD_DELAY_MS);
    });
    expect(reads("task-1")).toBe(3);
  });

  it("换任务：立刻读新任务，列表先是空的（不带上一个任务的结果），到了再换", async () => {
    const { result, rerender } = renderHook(({ detail }) => useTaskArtifacts(detail), {
      initialProps: { detail: detailOf("task-1", 1) },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.groups[0].steps[0].files[0].name).toBe("task-1.md");
    let release: (value: StepToolCalls[]) => void = () => undefined;
    invokeMock.mockImplementation(async (_cmd: string, args?: Record<string, unknown>) =>
      args?.taskId === "task-2"
        ? new Promise<StepToolCalls[]>((resolve) => {
            release = resolve;
          })
        : [],
    );
    rerender({ detail: detailOf("task-2", 1) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(reads("task-2")).toBe(1);
    expect(result.current.groups).toEqual([]);
    expect(result.current.loading).toBe(true);
    await act(async () => {
      release(callsFor("task-2"));
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.groups[0].steps[0].files[0].name).toBe("task-2.md");
  });

  it("读失败：错误给出来，列表空", async () => {
    installBackend(invokeMock, { artifacts: {}, fail: { command_center_artifacts: "任务不存在" } });
    const { result } = renderHook(() => useTaskArtifacts(detailOf("task-1", 1)));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.error).toBe("任务不存在");
    expect(result.current.groups).toEqual([]);
    expect(result.current.loading).toBe(false);
  });

  it("看不到的地方不读（「会话」页签里没有看板产物区、右侧栏也没开产物中心）：回到看得到的地方才读；不读时点刷新也不读", async () => {
    const detail = detailOf("task-1", 3);
    const { result, rerender } = renderHook(({ active }: { active: boolean }) => useTaskArtifacts(detail, active), {
      initialProps: { active: false },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RELOAD_DELAY_MS * 2);
    });
    expect(reads("task-1")).toBe(0);
    expect(result.current.loading).toBe(false);
    act(() => result.current.reload());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RELOAD_DELAY_MS * 2);
    });
    expect(reads("task-1")).toBe(0);

    rerender({ active: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(reads("task-1")).toBe(1);
    expect(result.current.groups[0].steps[0].files[0].name).toBe("task-1.md");

    // 看不到的时候上一次的结果留着（列表不清空）；再看得到时重读一次（这期间时间线可能已经变了）。
    rerender({ active: false });
    expect(result.current.groups[0].steps[0].files[0].name).toBe("task-1.md");
    rerender({ active: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RELOAD_DELAY_MS * 2);
    });
    expect(reads("task-1")).toBe(2);
  });
});
