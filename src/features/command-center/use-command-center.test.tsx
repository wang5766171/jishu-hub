/**
 * 任务指挥台数据钩子（v0.10.0 需求2）：变更事件去抖重查、晚到结果不串台、动作透传。
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pickNeighborTask, useCommandCenterState, useCommandCenterStepForSession } from "./use-command-center";
import { COMMAND_CENTER_EVENT } from "./use-command-center-events";
import { argsOf, installBackend } from "./__fixtures__/mock-backend";
import { makeDetail, makeStepInfo, makeTask } from "./__fixtures__/test-data";
import type { TaskDetail } from "./types";

const { invokeMock, eventMock } = vi.hoisted(() => {
  const handlers = new Map<string, (event: { payload: unknown }) => void>();
  return {
    invokeMock: vi.fn(),
    eventMock: {
      handlers,
      listen: vi.fn(async (name: string, cb: (event: { payload: unknown }) => void) => {
        handlers.set(name, cb);
        return () => {
          handlers.delete(name);
        };
      }),
    },
  };
});

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: eventMock.listen }));

function emit(payload: { task_id?: string } | null) {
  act(() => {
    eventMock.handlers.get(COMMAND_CENTER_EVENT)?.({ payload });
  });
}

async function waitForListener() {
  await waitFor(() => expect(eventMock.handlers.has(COMMAND_CENTER_EVENT)).toBe(true));
}

describe("useCommandCenterState", () => {
  beforeEach(() => {
    eventMock.handlers.clear();
    installBackend(invokeMock, {
      tasks: [makeTask(), makeTask({ id: "task-2", title: "另一个任务" })],
      details: {
        "task-1": makeDetail(),
        "task-2": makeDetail({ task: makeTask({ id: "task-2", title: "另一个任务" }) }),
      },
    });
  });

  it("挂载即读列表 / 设置 / 候选项；选中的任务读详情", async () => {
    const { result } = renderHook(() => useCommandCenterState({ initialTaskId: "task-1" }));
    await waitFor(() => expect(result.current.tasks).toHaveLength(2));
    await waitFor(() => expect(result.current.detail?.task.id).toBe("task-1"));
    expect(result.current.settings?.stuck_threshold_secs).toBe(600);
    expect(result.current.agents.map((agent) => agent.id)).toEqual(["jishu-self", "claude_code"]);
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-1" }]);
    expect(result.current.detailLoading).toBe(false);
  });

  it("变更事件去抖后重查：短时间内连发三条只重查一次", async () => {
    const { result } = renderHook(() => useCommandCenterState({ initialTaskId: "task-1" }));
    await waitFor(() => expect(result.current.detail?.task.id).toBe("task-1"));
    await waitForListener();
    const listBefore = argsOf(invokeMock, "command_center_list_tasks").length;
    const detailBefore = argsOf(invokeMock, "command_center_get_task").length;

    act(() => {
      emit({ task_id: "task-1" });
      emit({ task_id: "task-1" });
      emit({ task_id: "task-1" });
    });
    // 去抖窗口内还没重查。
    expect(argsOf(invokeMock, "command_center_list_tasks").length).toBe(listBefore);

    await waitFor(() => expect(argsOf(invokeMock, "command_center_list_tasks").length).toBe(listBefore + 1));
    await waitFor(() => expect(argsOf(invokeMock, "command_center_get_task").length).toBe(detailBefore + 1));
    // 再等过去两个去抖窗口：没有多余的重查。
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(argsOf(invokeMock, "command_center_list_tasks").length).toBe(listBefore + 1);
    expect(argsOf(invokeMock, "command_center_get_task").length).toBe(detailBefore + 1);
    expect(result.current.detail?.task.id).toBe("task-1");
  });

  it("事件属于别的任务：只重查列表，不重查当前选中任务的详情", async () => {
    const { result } = renderHook(() => useCommandCenterState({ initialTaskId: "task-1" }));
    await waitFor(() => expect(result.current.detail?.task.id).toBe("task-1"));
    await waitForListener();
    const listBefore = argsOf(invokeMock, "command_center_list_tasks").length;
    const detailBefore = argsOf(invokeMock, "command_center_get_task").length;

    emit({ task_id: "task-2" });
    await waitFor(() => expect(argsOf(invokeMock, "command_center_list_tasks").length).toBe(listBefore + 1));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(argsOf(invokeMock, "command_center_get_task").length).toBe(detailBefore);
  });

  it("切换选中任务：先发后到的旧详情不覆盖新的", async () => {
    let releaseOld: (detail: TaskDetail) => void = () => undefined;
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
      cmd === "command_center_get_task" && args?.taskId === "task-1"
        ? new Promise<TaskDetail>((resolve) => {
            releaseOld = resolve;
          })
        : base(cmd, args),
    );
    const { result } = renderHook(() => useCommandCenterState({ initialTaskId: "task-1" }));
    await waitFor(() => expect(result.current.detailLoading).toBe(true));

    act(() => {
      result.current.selectTask("task-2");
    });
    await waitFor(() => expect(result.current.detail?.task.id).toBe("task-2"));

    // 旧任务（task-1）的详情这时才到。
    await act(async () => {
      releaseOld(makeDetail());
    });
    expect(result.current.detail?.task.id).toBe("task-2");
    expect(result.current.detailLoading).toBe(false);
  });

  it("动作把命令发出去，成功后立刻重查", async () => {
    const { result } = renderHook(() => useCommandCenterState({ initialTaskId: "task-1" }));
    await waitFor(() => expect(result.current.detail?.task.id).toBe("task-1"));
    const listBefore = argsOf(invokeMock, "command_center_list_tasks").length;

    await act(async () => {
      await result.current.interruptStep("task-1-s1");
      await result.current.advanceStep("task-1-s1", "继续");
      await result.current.retryStep("task-1-s1");
      await result.current.skipStep("task-1-s1");
      await result.current.cancelTask("task-1");
      await result.current.replanTask("task-1", "先做登录页");
      await result.current.setTier("task-1", "manual_review");
      await result.current.answerRequest("req-1", { kind: "option", value: "a" });
      await result.current.saveSettings({
        stuck_threshold_secs: 120,
        max_parallel_steps: 2,
        dispatch_timeout_secs: 600,
        confirm_plan: true,
      });
    });

    expect(argsOf(invokeMock, "command_center_interrupt_step")).toEqual([{ stepId: "task-1-s1" }]);
    expect(argsOf(invokeMock, "command_center_advance_step")).toEqual([{ stepId: "task-1-s1", message: "继续" }]);
    expect(argsOf(invokeMock, "command_center_retry_step")).toEqual([{ stepId: "task-1-s1" }]);
    expect(argsOf(invokeMock, "command_center_skip_step")).toEqual([{ stepId: "task-1-s1" }]);
    expect(argsOf(invokeMock, "command_center_cancel_task")).toEqual([{ taskId: "task-1" }]);
    expect(argsOf(invokeMock, "command_center_replan_task")).toEqual([{ taskId: "task-1", instruction: "先做登录页" }]);
    expect(argsOf(invokeMock, "command_center_set_tier")).toEqual([{ taskId: "task-1", tier: "manual_review" }]);
    expect(argsOf(invokeMock, "command_center_answer_request")).toEqual([
      { requestId: "req-1", answer: { kind: "option", value: "a" } },
    ]);
    expect(argsOf(invokeMock, "command_center_settings_set")).toEqual([
      {
        settings: {
          stuck_threshold_secs: 120,
          max_parallel_steps: 2,
          dispatch_timeout_secs: 600,
          confirm_plan: true,
        },
      },
    ]);
    // 每个动作后都紧跟一次列表重查（8 个动作）。
    expect(argsOf(invokeMock, "command_center_list_tasks").length).toBe(listBefore + 8);
    expect(result.current.settings?.stuck_threshold_secs).toBe(120);
  });

  it("动作失败时原样抛出，由调用方决定在哪里提示", async () => {
    installBackend(invokeMock, { fail: { command_center_interrupt_step: "只有执行中的步骤可以打断" } });
    const { result } = renderHook(() => useCommandCenterState());
    await waitFor(() => expect(result.current.listLoading).toBe(false));

    await expect(result.current.interruptStep("task-1-s9")).rejects.toBe("只有执行中的步骤可以打断");
    // 等挂载时的读取全部落定再卸载。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("新建任务：发出去的入参形状（任务 id 以外不加工），成功后选中新任务", async () => {
    installBackend(invokeMock, {
      tasks: [],
      createTask: (input) => makeTask({ id: "task-new", title: input.goal, goal: input.goal }),
    });
    const { result } = renderHook(() => useCommandCenterState());
    await waitFor(() => expect(result.current.listLoading).toBe(false));

    await act(async () => {
      await result.current.createTask({
        goal: "给登录页加验证码",
        acceptance: null,
        projectScope: ["D:\\work\\alpha"],
        tier: "full_auto",
        dispatcherAgentId: "jishu-self",
        dispatcherProvider: null,
        dispatcherModel: null,
        executorAgentId: "claude_code",
      });
    });

    expect(argsOf(invokeMock, "command_center_create_task")).toEqual([
      {
        goal: "给登录页加验证码",
        acceptance: null,
        projectScope: ["D:\\work\\alpha"],
        tier: "full_auto",
        dispatcherAgentId: "jishu-self",
        dispatcherProvider: null,
        dispatcherModel: null,
        executorAgentId: "claude_code",
      },
    ]);
    expect(result.current.selectedTaskId).toBe("task-new");
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-new" }]);
  });
});

describe("useCommandCenterStepForSession", () => {
  it("会话属于某个步骤 → 给出全貌；普通会话 → null；没有会话 → 不查询且为 null", async () => {
    installBackend(invokeMock, { stepForSession: { "sess-step": makeStepInfo() } });
    const { result, rerender } = renderHook(
      ({ sessionId }: { sessionId: string | null }) => useCommandCenterStepForSession(sessionId),
      { initialProps: { sessionId: null } as { sessionId: string | null } },
    );
    expect(argsOf(invokeMock, "command_center_step_for_session")).toEqual([]);
    expect(result.current.info).toBeNull();

    rerender({ sessionId: "sess-step" });
    await waitFor(() => expect(result.current.info?.task_title).toBe("给登录页加验证码"));
    expect(result.current.loading).toBe(false);

    rerender({ sessionId: "sess-plain" });
    await waitFor(() => expect(result.current.info).toBeNull());
    expect(argsOf(invokeMock, "command_center_step_for_session")).toEqual([
      { sessionId: "sess-step" },
      { sessionId: "sess-plain" },
    ]);
  });

  it("查询失败按「不属于任何步骤」处理：不抛出、不打扰会话", async () => {
    installBackend(invokeMock);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "command_center_step_for_session") throw new Error("boom");
      return null;
    });
    const { result } = renderHook(() => useCommandCenterStepForSession("sess-x"));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.info).toBeNull();
  });

  it("任务层变更后重查（步骤状态跟着走）", async () => {
    let current = makeStepInfo({ step_status: "running" });
    installBackend(invokeMock);
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
      cmd === "command_center_step_for_session" ? Promise.resolve(current) : base(cmd, args),
    );
    const { result } = renderHook(() => useCommandCenterStepForSession("sess-step"));
    await waitFor(() => expect(result.current.info?.step_status).toBe("running"));
    await waitForListener();

    current = makeStepInfo({ step_status: "completed" });
    const before = argsOf(invokeMock, "command_center_step_for_session").length;
    emit({ task_id: "task-1" });
    await waitFor(() => expect(result.current.info?.step_status).toBe("completed"));
    expect(argsOf(invokeMock, "command_center_step_for_session").length).toBe(before + 1);
  });
});

describe("useCommandCenterState：开始执行与删除任务（v0.10.0 评审 R1 / R4 ③）", () => {
  const T = 1_764_400_000_000;

  function twoTasks() {
    const first = makeTask({ id: "task-1", title: "做完的", status: "done", created_at: T + 5 });
    const second = makeTask({ id: "task-2", title: "取消的", status: "cancelled", created_at: T + 1 });
    const third = makeTask({ id: "task-3", title: "进行中的", status: "active", created_at: T + 9 });
    const details: Record<string, TaskDetail> = {
      "task-1": makeDetail({ task: first, steps: [] }),
      "task-2": makeDetail({ task: second, steps: [] }),
      "task-3": makeDetail({ task: third, steps: [] }),
    };
    return { tasks: [first, second, third], details };
  }

  it("startTask：发命令，成功后重查该任务", async () => {
    const { tasks, details } = twoTasks();
    installBackend(invokeMock, { tasks, details });
    const { result } = renderHook(() => useCommandCenterState({ initialTaskId: "task-3" }));
    await waitFor(() => expect(result.current.detail?.task.id).toBe("task-3"));
    const readsBefore = argsOf(invokeMock, "command_center_get_task").length;

    await act(async () => {
      await result.current.startTask("task-3");
    });
    expect(argsOf(invokeMock, "command_center_start_task")).toEqual([{ taskId: "task-3" }]);
    expect(argsOf(invokeMock, "command_center_get_task").length).toBe(readsBefore + 1);
  });

  it("startTask 失败时原样抛出（前缀留给界面处理）", async () => {
    const { tasks, details } = twoTasks();
    installBackend(invokeMock, {
      tasks,
      details,
      fail: { command_center_start_task: "TASK_NOT_CONFIRMABLE:这个任务不在待确认状态" },
    });
    const { result } = renderHook(() => useCommandCenterState({ initialTaskId: "task-3" }));
    await waitFor(() => expect(result.current.detail?.task.id).toBe("task-3"));
    await expect(result.current.startTask("task-3")).rejects.toBe("TASK_NOT_CONFIRMABLE:这个任务不在待确认状态");
  });

  it("删掉当前选中的任务：从列表缓存移除、改选相邻的一个、被删的任务不再被读", async () => {
    const { tasks, details } = twoTasks();
    installBackend(invokeMock, { tasks, details });
    const { result } = renderHook(() => useCommandCenterState({ initialTaskId: "task-1" }));
    await waitFor(() => expect(result.current.detail?.task.id).toBe("task-1"));
    await waitFor(() => expect(result.current.tasks).toHaveLength(3));
    const readsBefore = argsOf(invokeMock, "command_center_get_task").length;

    await act(async () => {
      await result.current.deleteTask("task-1");
    });
    expect(argsOf(invokeMock, "command_center_delete_task")).toEqual([{ taskId: "task-1" }]);
    expect(result.current.tasks.map((task) => task.id)).toEqual(["task-2", "task-3"]);
    // 分组顺序里 task-1（已结束组）后面是 task-2。
    expect(result.current.selectedTaskId).toBe("task-2");
    expect(result.current.detail?.task.id).toBe("task-2");
    const laterReads = argsOf(invokeMock, "command_center_get_task").slice(readsBefore);
    expect(laterReads.some((args) => args?.taskId === "task-1")).toBe(false);
    expect(laterReads).toContainEqual({ taskId: "task-2" });
  });

  it("删掉的是没选中的任务：选中与详情都不动，也不读被删的任务", async () => {
    const { tasks, details } = twoTasks();
    installBackend(invokeMock, { tasks, details });
    const { result } = renderHook(() => useCommandCenterState({ initialTaskId: "task-3" }));
    await waitFor(() => expect(result.current.detail?.task.id).toBe("task-3"));
    await waitFor(() => expect(result.current.tasks).toHaveLength(3));
    const readsBefore = argsOf(invokeMock, "command_center_get_task").length;

    await act(async () => {
      await result.current.deleteTask("task-1");
    });
    expect(result.current.selectedTaskId).toBe("task-3");
    expect(result.current.detail?.task.id).toBe("task-3");
    expect(result.current.tasks.map((task) => task.id)).toEqual(["task-2", "task-3"]);
    const laterReads = argsOf(invokeMock, "command_center_get_task").slice(readsBefore);
    expect(laterReads.some((args) => args?.taskId === "task-1")).toBe(false);
  });

  it("删掉列表里的最后一个任务：回到没有选中", async () => {
    const only = makeTask({ id: "task-1", status: "done" });
    installBackend(invokeMock, { tasks: [only], details: { "task-1": makeDetail({ task: only, steps: [] }) } });
    const { result } = renderHook(() => useCommandCenterState({ initialTaskId: "task-1" }));
    await waitFor(() => expect(result.current.detail?.task.id).toBe("task-1"));
    const readsBefore = argsOf(invokeMock, "command_center_get_task").length;

    await act(async () => {
      await result.current.deleteTask("task-1");
    });
    expect(result.current.selectedTaskId).toBeNull();
    expect(result.current.detail).toBeNull();
    expect(result.current.tasks).toEqual([]);
    expect(argsOf(invokeMock, "command_center_get_task").slice(readsBefore)).toEqual([]);
  });

  it("pickNeighborTask：按分组顺序取后面最近的那一个，没有就取前面的", () => {
    const list = [
      makeTask({ id: "att", status: "attention", created_at: 1 }),
      makeTask({ id: "run", status: "active", created_at: 2 }),
      makeTask({ id: "done", status: "done", created_at: 3 }),
      makeTask({ id: "gone", status: "cancelled", created_at: 4 }),
    ];
    // 分组顺序：需要你处理（att）→ 进行中（run）→ 已结束（新的在前：gone、done）。
    expect(pickNeighborTask(list, "run")?.id).toBe("gone");
    expect(pickNeighborTask(list, "att")?.id).toBe("run");
    expect(pickNeighborTask(list, "gone")?.id).toBe("done");
    expect(pickNeighborTask(list, "done")?.id).toBe("gone");
    expect(pickNeighborTask([list[0]], "att")).toBeNull();
    expect(pickNeighborTask([], "att")).toBeNull();
  });

  it("projectLabel：按路径取候选清单里的显示名；对不上退回路径最后一段", async () => {
    installBackend(invokeMock, {
      tasks: [],
      projects: [{ path: "D:\\work\\test", name: "test", display_name: "test（work）" }],
    });
    const { result } = renderHook(() => useCommandCenterState());
    await waitFor(() => expect(result.current.projects).toHaveLength(1));
    expect(result.current.projectLabel("D:\\work\\test")).toBe("test（work）");
    expect(result.current.projectLabel("d:/work/test/")).toBe("test（work）");
    expect(result.current.projectLabel("/home/me/other")).toBe("other");
    expect(result.current.projectLabel(null)).toBeNull();
  });
});
