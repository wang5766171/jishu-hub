/**
 * 任务指挥台数据钩子（v0.10.0 需求2）：变更事件去抖重查、晚到结果不串台、动作透传。
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  isStepInfo,
  pickMostRecentTask,
  pickNeighborTask,
  useCommandCenterState,
  useCommandCenterStepForSession,
} from "./use-command-center";
import { lastViewedTask, leftOnNewTask, rememberViewedTask } from "@/lib/command-center-nav";
import { getTaskBarSnapshot, getViewMode, resetCenterViewForTests, setViewMode } from "./command-center-view";
import { getPendingLeadFirstMessage, resetLeadFirstMessageForTests } from "./lead-first-message";
import { COMMAND_CENTER_EVENT } from "./use-command-center-events";
import { argsOf, installBackend } from "./__fixtures__/mock-backend";
import { makeDetail, makeLeadInfo, makeStepInfo, makeTask } from "./__fixtures__/test-data";
import type { LeadInfo, TaskDetail } from "./types";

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

  it("挂载即读列表 / 候选项；选中的任务读详情", async () => {
    const { result } = renderHook(() => useCommandCenterState({ initialTaskId: "task-1" }));
    await waitFor(() => expect(result.current.tasks).toHaveLength(2));
    await waitFor(() => expect(result.current.detail?.task.id).toBe("task-1"));
    expect(result.current.agents.map((agent) => agent.id)).toEqual(["jishu-self", "claude_code"]);
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-1" }]);
    expect(result.current.detailLoading).toBe(false);
  });

  it("需求31 B4（R31-8）：选中变化那一拍 get_task 与 lead_session 同帧并行各发一次；换任务各再发一次", async () => {
    const { result } = renderHook(() => useCommandCenterState({}));
    await waitFor(() => expect(result.current.tasks).toHaveLength(2));
    // 默认落点会先选一个任务（那是另一条用例的事）：等它落完，数「这次换任务」的两条
    await waitFor(() => expect(result.current.selectedTaskId).not.toBeNull());
    const getTaskBefore = argsOf(invokeMock, "command_center_get_task").length;
    const leadBefore = argsOf(invokeMock, "command_center_lead_session").length;
    // 落点已经选了一个任务（默认落点，另条用例的事）：换到「不是它」的那个任务，选中值才真的变化
    const other = result.current.selectedTaskId === "task-1" ? "task-2" : "task-1";
    act(() => {
      result.current.selectTask(other);
    });
    // 同一拍（不等详情回来）两条都已发出——串行四跳（清单→详情→会话信息→消息）就是这么来的
    expect(argsOf(invokeMock, "command_center_get_task").length).toBe(getTaskBefore + 1);
    expect(argsOf(invokeMock, "command_center_lead_session").length).toBe(leadBefore + 1);
    await waitFor(() => expect(result.current.leadSession?.task_id).toBe(other));
    expect(result.current.leadSessionLoading).toBe(false);
    // 再换一次任务：各再一次（各一次，不是两遍）
    const first = other === "task-1" ? "task-2" : "task-1";
    act(() => {
      result.current.selectTask(first);
    });
    expect(argsOf(invokeMock, "command_center_get_task").length).toBe(getTaskBefore + 2);
    expect(argsOf(invokeMock, "command_center_lead_session").length).toBe(leadBefore + 2);
    await waitFor(() => expect(result.current.leadSession?.task_id).toBe(first));
    // 没选任务（新建）：会话信息那份不留在屏幕上
    act(() => {
      result.current.selectTask(null);
    });
    await waitFor(() => expect(result.current.leadSession).toBeNull());
  });

  it("VW-G4 点过「新建任务」、之后又点了一个任务：那个任务从清单里没了时，照常改选到最近的任务", async () => {
    const { result } = renderHook(() => useCommandCenterState({}));
    await waitFor(() => expect(result.current.tasks).toHaveLength(2));
    await waitFor(() => expect(result.current.selectedTaskId).toBe("task-1"));
    act(() => {
      result.current.startFromConversation();
    });
    expect(result.current.selectedTaskId).toBeNull();
    act(() => {
      result.current.selectTask("task-1");
    });
    await waitForListener();

    // 清单里只剩 task-2（task-1 在别处被删了）：变更事件到了，重查。
    const installed = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "command_center_list_tasks") {
        return [makeTask({ id: "task-2", title: "另一个任务" })];
      }
      return installed(cmd, args);
    });
    emit({});
    await waitFor(() => expect(result.current.selectedTaskId).toBe("task-2"));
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
    // 每个动作后都紧跟一次列表重查（8 个动作）。
    expect(argsOf(invokeMock, "command_center_list_tasks").length).toBe(listBefore + 8);
  });

  it("右键「重命名」（需求20）：改名命令发出去后重查，清单与选中详情里的名字跟着变", async () => {
    const { result } = renderHook(() => useCommandCenterState({ initialTaskId: "task-1" }));
    await waitFor(() => expect(result.current.detail?.task.title).toBe("给登录页加验证码"));
    const listBefore = argsOf(invokeMock, "command_center_list_tasks").length;
    const detailBefore = argsOf(invokeMock, "command_center_get_task").length;

    await act(async () => {
      await result.current.renameTask("task-1", "登录页验证码");
    });

    // 命令入参形状；返回的改完任务不加工。
    expect(argsOf(invokeMock, "command_center_rename_task")).toEqual([{ taskId: "task-1", title: "登录页验证码" }]);
    // 成功后重查列表与选中详情（afterChange）：数据层刷新后各显示处（列表、会话头、方案摘要、
    // 任务面板——都读 task.title）拿到的就是新名字。
    expect(argsOf(invokeMock, "command_center_list_tasks").length).toBe(listBefore + 1);
    expect(argsOf(invokeMock, "command_center_get_task").length).toBe(detailBefore + 1);
    expect(result.current.tasks.find((task) => task.id === "task-1")?.title).toBe("登录页验证码");
    expect(result.current.detail?.task.title).toBe("登录页验证码");
  });

  it("任务分组（需求19）：清单同一路重查带上分组；建 / 改名 / 删除 / 任务进出分组后重查，替身里的分组跟着变", async () => {
    const group = { id: "g1", name: "常看", created_at: 1000 };
    installBackend(invokeMock, {
      tasks: [makeTask({ id: "task-1", group_id: null })],
      groups: [group],
    });
    const { result } = renderHook(() => useCommandCenterState());
    await waitFor(() => expect(result.current.listLoading).toBe(false));
    expect(result.current.groups).toEqual([group]);

    const listBefore = argsOf(invokeMock, "command_center_list_tasks").length;
    // 建分组：入参原样；重查后清单里多了它。
    await act(async () => {
      await result.current.createTaskGroup("下一个");
    });
    expect(argsOf(invokeMock, "command_center_create_group")).toEqual([{ name: "下一个" }]);
    expect(result.current.groups).toHaveLength(2);
    // 任务放进分组：入参原样；重查后清单行带上了分组号。
    await act(async () => {
      await result.current.setTaskGroup("task-1", "g1");
    });
    expect(argsOf(invokeMock, "command_center_set_task_group")).toEqual([{ taskId: "task-1", groupId: "g1" }]);
    expect(result.current.tasks.find((task) => task.id === "task-1")?.group_id).toBe("g1");
    // 改名：重查后分组节的名字跟着变。
    await act(async () => {
      await result.current.renameTaskGroup("g1", "要紧的");
    });
    expect(result.current.groups.find((item) => item.id === "g1")?.name).toBe("要紧的");
    // 删除分组：任务回到普通列表（group_id 清空）。
    await act(async () => {
      await result.current.deleteTaskGroup("g1");
    });
    expect(result.current.groups).toHaveLength(1);
    expect(result.current.tasks.find((task) => task.id === "task-1")?.group_id).toBeNull();
    // 每个分组动作后都紧跟一次重查（4 个动作）。
    expect(argsOf(invokeMock, "command_center_list_tasks").length).toBe(listBefore + 4);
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
        executorProvider: null,
        executorModel: null,
        autoRun: false,

        worktreeMode: false,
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
        executorProvider: null,
        executorModel: null,
        autoRun: false,

        worktreeMode: false,
        // 看板表单发起走同一条路的那句整理话由表单给；钩子只透传，没给就是 null。
        firstMessage: null,
      },
    ]);
    expect(result.current.selectedTaskId).toBe("task-new");
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-new" }]);
    // 没带整理好的那句话（后端照旧直接出考卷，会话里没有这一句）：不记「待交接的第一句」。
    expect(getPendingLeadFirstMessage("task-new")).toBeNull();
  });

  it("新建任务带了整理好的那句话（看板发起）：那句话记成「待交接的第一句」，会话页签先把它画出来", async () => {
    installBackend(invokeMock, {
      tasks: [],
      createTask: (input) => makeTask({ id: "task-new", title: input.goal, goal: input.goal, status: "pending" }),
    });
    const { result } = renderHook(() => useCommandCenterState());
    await waitFor(() => expect(result.current.listLoading).toBe(false));
    const input = {
      goal: "给登录页加验证码",
      acceptance: "必须先过验证码",
      projectScope: [],
      tier: "full_auto" as const,
      dispatcherAgentId: "jishu-self",
      dispatcherProvider: "zhipu",
      dispatcherModel: "glm-5.3",
      executorAgentId: "jishu-self",
      executorProvider: null,
      executorModel: null,
      autoRun: false,
      worktreeMode: false,
    };
    const words = "请安排这个任务。\n要做成什么：给登录页加验证码\n验收标准：必须先过验证码";
    try {
      await act(async () => {
        await result.current.createTask(input, words);
      });
      expect(argsOf(invokeMock, "command_center_create_task")).toEqual([{ ...input, firstMessage: words }]);
      expect(getPendingLeadFirstMessage("task-new")).toBe(words);
    } finally {
      resetLeadFirstMessageForTests();
    }
  });

  it("新建任务失败：不记「待交接的第一句」", async () => {
    installBackend(invokeMock, { fail: { command_center_create_task: "所选的项目范围里没有可用的项目" } });
    const { result } = renderHook(() => useCommandCenterState());
    await waitFor(() => expect(result.current.listLoading).toBe(false));
    await expect(
      result.current.createTask(
        {
          goal: "给登录页加验证码",
          acceptance: null,
          projectScope: [],
          tier: "full_auto",
          dispatcherAgentId: "jishu-self",
          dispatcherProvider: null,
          dispatcherModel: null,
          executorAgentId: "jishu-self",
          executorProvider: null,
          executorModel: null,
          autoRun: false,

          worktreeMode: false,
        },
        "请安排这个任务。",
      ),
    ).rejects.toBe("所选的项目范围里没有可用的项目");
    expect(getPendingLeadFirstMessage("task-new")).toBeNull();
    // 等挂载时的读取全部落定再卸载。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("在会话里发起任务：走自己的命令（不是新建任务那条），入参形状相同，成功后选中新任务（ST-G2）", async () => {
    installBackend(invokeMock, {
      tasks: [],
      startFromConversation: (input) => makeTask({ id: "task-new", title: input.goal, goal: input.goal, status: "pending" }),
    });
    const { result } = renderHook(() => useCommandCenterState());
    await waitFor(() => expect(result.current.listLoading).toBe(false));

    const input = {
      goal: "给登录页加验证码",
      acceptance: null,
      projectScope: [],
      tier: "full_auto" as const,
      dispatcherAgentId: "jishu-self",
      dispatcherProvider: "zhipu",
      dispatcherModel: "glm-5.3",
      executorAgentId: "jishu-self",
      executorProvider: null,
      executorModel: null,
      autoRun: false,
      worktreeMode: false,
      // 没另外给第一句话：下发空，后端拿目标当第一句（第八轮反馈第 3 条）。
      firstMessage: null,
    };
    await act(async () => {
      await result.current.startTaskFromConversation(input);
    });

    expect(argsOf(invokeMock, "command_center_start_task_from_conversation")).toEqual([{ ...input, pendingKey: null }]);
    expect(argsOf(invokeMock, "command_center_create_task")).toEqual([]);
    expect(result.current.selectedTaskId).toBe("task-new");
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-new" }]);
  });

  it("在会话里发起任务时带了第一句话（附件说明、点名的技能在里面）：原样下发给后端，目标还是目标", async () => {
    installBackend(invokeMock, {
      tasks: [],
      startFromConversation: (input) => makeTask({ id: "task-new", title: input.goal, goal: input.goal, status: "pending" }),
    });
    const { result } = renderHook(() => useCommandCenterState());
    await waitFor(() => expect(result.current.listLoading).toBe(false));
    const input = {
      goal: "给登录页加验证码",
      acceptance: null,
      projectScope: [],
      tier: "full_auto" as const,
      dispatcherAgentId: "jishu-self",
      dispatcherProvider: "zhipu",
      dispatcherModel: "glm-5.3",
      executorAgentId: "jishu-self",
      executorProvider: null,
      executorModel: null,
      autoRun: false,
      worktreeMode: false,
    };
    const first = "@[代码评审] 给登录页加验证码\n\n<!--JISHU_HUB_IMAGES_BEGIN-->\n图片1（批次 7）: D:\\hub\\uploads\\shot.png\n<!--JISHU_HUB_IMAGES_END-->";
    await act(async () => {
      await result.current.startTaskFromConversation(input, first);
    });
    expect(argsOf(invokeMock, "command_center_start_task_from_conversation")).toEqual([{ ...input, firstMessage: first, pendingKey: null }]);
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-new" }]);
    // 那句话是引擎替人发的：记成「待交接的第一句」，主智能体的会话页签先画出来（2026-12-10 反馈第 4 条）。
    expect(getPendingLeadFirstMessage("task-new")).toBe(first.trim());
  });

  it("在会话里发起任务没带第一句话：投影记的是目标（与后端 lead_first_message 同一条回落）", async () => {
    installBackend(invokeMock, {
      tasks: [],
      startFromConversation: (input) => makeTask({ id: "task-new", title: input.goal, goal: input.goal, status: "pending" }),
    });
    const { result } = renderHook(() => useCommandCenterState());
    await waitFor(() => expect(result.current.listLoading).toBe(false));
    const input = {
      goal: "给登录页加验证码",
      acceptance: null,
      projectScope: [],
      tier: "full_auto" as const,
      dispatcherAgentId: "jishu-self",
      dispatcherProvider: null,
      dispatcherModel: null,
      executorAgentId: "jishu-self",
      executorProvider: null,
      executorModel: null,
      autoRun: false,
      worktreeMode: false,
    };
    await act(async () => {
      await result.current.startTaskFromConversation(input);
    });
    expect(getPendingLeadFirstMessage("task-new")).toBe("给登录页加验证码");
    resetLeadFirstMessageForTests();
  });

  it("在会话里发起带了直播编号（v0.10.2 需求2 第 3 件）：随发起命令下发——主智能体那一轮用它，前端起的直播才接得上事件", async () => {
    installBackend(invokeMock, {
      tasks: [],
      startFromConversation: (input) => makeTask({ id: "task-new", title: input.goal, goal: input.goal, status: "pending" }),
    });
    const { result } = renderHook(() => useCommandCenterState());
    await waitFor(() => expect(result.current.listLoading).toBe(false));
    const input = {
      goal: "给登录页加验证码",
      acceptance: null,
      projectScope: [],
      tier: "full_auto" as const,
      dispatcherAgentId: "jishu-self",
      dispatcherProvider: null,
      dispatcherModel: null,
      executorAgentId: "jishu-self",
      executorProvider: null,
      executorModel: null,
      autoRun: false,
      worktreeMode: false,
      firstMessage: null,
    };
    await act(async () => {
      await result.current.startTaskFromConversation(input, null, "pending-1700000000000");
    });
    expect(argsOf(invokeMock, "command_center_start_task_from_conversation")).toEqual([
      { ...input, pendingKey: "pending-1700000000000" },
    ]);
    resetLeadFirstMessageForTests();
  });

  it("在会话里发起任务失败：原样抛出，不选中任何任务", async () => {
    installBackend(invokeMock, { fail: { command_center_start_task_from_conversation: "所选的项目范围里没有可用的项目" } });
    const { result } = renderHook(() => useCommandCenterState());
    await waitFor(() => expect(result.current.listLoading).toBe(false));

    await expect(
      result.current.startTaskFromConversation({
        goal: "给登录页加验证码",
        acceptance: null,
        projectScope: [],
        tier: "full_auto",
        dispatcherAgentId: "jishu-self",
        dispatcherProvider: null,
        dispatcherModel: null,
        executorAgentId: "jishu-self",
        executorProvider: null,
        executorModel: null,
        autoRun: false,

        worktreeMode: false,
      }),
    ).rejects.toBe("所选的项目范围里没有可用的项目");
    expect(result.current.selectedTaskId).toBeNull();
  });

  it("左栏「新建任务」：什么都不选、落回会话页签；之后任务清单再刷新（任何动作后的重查）也不把最近的任务选回来（ST-G9 / ED-G5）", async () => {
    resetCenterViewForTests();
    installBackend(invokeMock, { tasks: [makeTask()] });
    const { result } = renderHook(() => useCommandCenterState());
    await waitFor(() => expect(result.current.listLoading).toBe(false));
    // 进来先落在最近有动静的那个任务上。
    await waitFor(() => expect(result.current.selectedTaskId).toBe("task-1"));

    act(() => result.current.startFromConversation());
    expect(result.current.selectedTaskId).toBeNull();
    expect(getViewMode()).toBe("chat");

    // 一个动作后的重查（清单换了新的一份数组）：默认落点不抢。
    await act(async () => {
      await result.current.setTier("task-1", "full_auto");
    });
    expect(result.current.selectedTaskId).toBeNull();
    resetCenterViewForTests();
  });

  it("ED-G4 表单上的「取消」：回「会话」页签的新会话页，还是什么都不选；之后清单再刷新也不把最近的任务选回来", async () => {
    resetCenterViewForTests();
    installBackend(invokeMock, { tasks: [makeTask()] });
    const { result } = renderHook(() => useCommandCenterState());
    await waitFor(() => expect(result.current.selectedTaskId).toBe("task-1"));
    act(() => result.current.startFromConversation());
    // 人在看板页签上（那里是新建任务表单），点「取消」。
    act(() => setViewMode("board"));
    expect(getViewMode()).toBe("board");

    act(() => result.current.closeCreateForm());
    expect(result.current.selectedTaskId).toBeNull();
    expect(getViewMode()).toBe("chat");

    await waitForListener();
    emit({});
    await waitFor(() => expect(argsOf(invokeMock, "command_center_list_tasks").length).toBeGreaterThan(1));
    expect(result.current.selectedTaskId).toBeNull();

    // 之后点任务行照常落到那个任务上（新建状态结束）。
    act(() => result.current.selectTask("task-1"));
    expect(result.current.selectedTaskId).toBe("task-1");
    resetCenterViewForTests();
  });
});

describe("useCommandCenterStepForSession", () => {
  /** 结论里这一步的状态；主会话的结论 / 还没有结论 → null。 */
  const stepStatusOf = (info: ReturnType<typeof useCommandCenterStepForSession>["info"]) =>
    info !== null && isStepInfo(info) ? info.step_status : null;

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
    // 是某一步就不用再问主会话（装包后第九轮反馈：两种会话形态都认，但步骤会话只问一次）。
    expect(argsOf(invokeMock, "command_center_lead_task_for_session")).toEqual([]);

    rerender({ sessionId: "sess-plain" });
    await waitFor(() => expect(result.current.info).toBeNull());
    expect(argsOf(invokeMock, "command_center_step_for_session")).toEqual([
      { sessionId: "sess-step" },
      { sessionId: "sess-plain" },
    ]);
    // 不是任何一步，才问是不是主会话。
    expect(argsOf(invokeMock, "command_center_lead_task_for_session")).toEqual([{ sessionId: "sess-plain" }]);
  });

  it("PT-F4 主会话（分派者的会话）：不是任何一步，但认得出任务（用户：「主会话和步骤会话均能识别到当前任务情况」）", async () => {
    installBackend(invokeMock, {
      stepForSession: { "sess-lead": null },
      leadTaskForSession: { "sess-lead": makeLeadInfo({ task_title: "重构设置页" }) },
    });
    const { result } = renderHook(() => useCommandCenterStepForSession("sess-lead"));
    await waitFor(() => expect(result.current.info?.task_title).toBe("重构设置页"));
    expect(isStepInfo(result.current.info!)).toBe(false);
    expect(result.current.info?.steps.map((step) => step.id)).toEqual(["task-1-s1", "task-1-s2"]);
    expect(result.current.loading).toBe(false);
  });

  it("PT-F4 主会话的答复还在路上时换到了别的会话：旧答复不写进来", async () => {
    let answerLead: ((info: LeadInfo) => void) | null = null;
    installBackend(invokeMock);
    const base = invokeMock.getMockImplementation()!;
    let firstAsk = true;
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd !== "command_center_lead_task_for_session") return base(cmd, args);
      // 只有主会话那一次问悬着；之后别的会话的问照常立刻回「不是」。
      if (!firstAsk) return Promise.resolve(null);
      firstAsk = false;
      return new Promise<LeadInfo>((resolve) => {
        answerLead = resolve;
      });
    });
    const { result, rerender } = renderHook(
      ({ sessionId }: { sessionId: string | null }) => useCommandCenterStepForSession(sessionId),
      { initialProps: { sessionId: "sess-lead" } as { sessionId: string | null } },
    );
    await waitFor(() => expect(answerLead).not.toBeNull());
    expect(result.current.loading).toBe(true);

    // 人切到了一个普通会话：结论是「不属于任务」。
    rerender({ sessionId: "sess-plain" });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.info).toBeNull();

    // 这时主会话那一问才回来：不许把任务写到普通会话头上。
    await act(async () => {
      answerLead!(makeLeadInfo());
      await Promise.resolve();
    });
    expect(result.current.info).toBeNull();
    // 旧答复也没有被留下来顶数：马上切回主会话，先按「还没读到」等新的一份（新的一份这次回「不是」）。
    rerender({ sessionId: "sess-lead" });
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.info).toBeNull();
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

  it("主会话那一问失败：按普通会话处理，不抛出", async () => {
    installBackend(invokeMock);
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
      cmd === "command_center_lead_task_for_session" ? Promise.reject(new Error("boom")) : base(cmd, args),
    );
    const { result } = renderHook(() => useCommandCenterStepForSession("sess-lead"));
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
    await waitFor(() => expect(stepStatusOf(result.current.info)).toBe("running"));
    await waitForListener();

    current = makeStepInfo({ step_status: "completed" });
    const before = argsOf(invokeMock, "command_center_step_for_session").length;
    emit({ task_id: "task-1" });
    await waitFor(() => expect(stepStatusOf(result.current.info)).toBe("completed"));
    expect(argsOf(invokeMock, "command_center_step_for_session").length).toBe(before + 1);
  });

  it("主会话里任务层变更后也重查（步骤状态跟着走）", async () => {
    let current = makeLeadInfo();
    installBackend(invokeMock);
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
      cmd === "command_center_lead_task_for_session" ? Promise.resolve(current) : base(cmd, args),
    );
    const { result } = renderHook(() => useCommandCenterStepForSession("sess-lead"));
    await waitFor(() => expect(result.current.info?.task_title).toBe("给登录页加验证码"));
    await waitForListener();

    current = makeLeadInfo({
      steps: [{ ...makeLeadInfo().steps[0], status: "completed" }, makeLeadInfo().steps[1]],
    });
    const before = argsOf(invokeMock, "command_center_lead_task_for_session").length;
    emit({ task_id: "task-1" });
    await waitFor(() => expect(result.current.info?.steps[0].status).toBe("completed"));
    expect(argsOf(invokeMock, "command_center_lead_task_for_session").length).toBe(before + 1);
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

  it("pickNeighborTask：按分组顺序取后面最近的那一个，没有就取前面的（分组节在最前面）", () => {
    const list = [
      makeTask({ id: "att", status: "attention", created_at: 1 }),
      makeTask({ id: "run", status: "active", created_at: 2 }),
      makeTask({ id: "done", status: "done", created_at: 3 }),
      makeTask({ id: "gone", status: "cancelled", created_at: 4 }),
    ];
    // 分组顺序：需要你处理（att）→ 进行中（run）→ 已结束（新的在前：gone、done）。
    expect(pickNeighborTask(list, [], "run")?.id).toBe("gone");
    expect(pickNeighborTask(list, [], "att")?.id).toBe("run");
    expect(pickNeighborTask(list, [], "gone")?.id).toBe("done");
    expect(pickNeighborTask(list, [], "done")?.id).toBe("gone");
    expect(pickNeighborTask([list[0]], [], "att")).toBeNull();
    expect(pickNeighborTask([], [], "att")).toBeNull();
    // 有分组的任务排在最前面的分组节里（v0.10.3 需求19）：删它时相邻位也按这份顺序算。
    const groups = [{ id: "g1", name: "常看", created_at: 1 }];
    const withGroup = [
      makeTask({ id: "in-group", status: "active", created_at: 9, group_id: "g1" }),
      ...list,
    ];
    expect(pickNeighborTask(withGroup, groups, "in-group")?.id).toBe("att");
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

describe("useCommandCenterState：默认落点（v0.10.0 公司实测反馈轮第 11 条，用户裁决「甲」）", () => {
  /** task-2 比 task-1 晚 5 秒有动静。 */
  const twoTasks = () => [
    makeTask(),
    makeTask({ id: "task-2", title: "另一个任务", updated_at: makeTask().updated_at + 5000 }),
  ];

  beforeEach(() => {
    eventMock.handlers.clear();
    rememberViewedTask(null);
    installBackend(invokeMock, {
      tasks: twoTasks(),
      details: {
        "task-1": makeDetail(),
        "task-2": makeDetail({ task: makeTask({ id: "task-2", title: "另一个任务" }) }),
      },
    });
  });

  it("没带任务进入：任务清单到了就落在最近有动静的那个任务上（updated_at 最大），并记为「看过」", async () => {
    const { result } = renderHook(() => useCommandCenterState());

    await waitFor(() => expect(result.current.selectedTaskId).toBe("task-2"));
    expect(lastViewedTask()).toBe("task-2");
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-2" }]);
    expect(result.current.detail?.task.id).toBe("task-2");
  });

  it("带着任务 id 进入：照旧落它（哪怕别的任务更有动静）", async () => {
    const { result } = renderHook(() => useCommandCenterState({ initialTaskId: "task-1" }));

    await waitFor(() => expect(result.current.tasks).toHaveLength(2));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.selectedTaskId).toBe("task-1");
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-1" }]);
  });

  it("带的任务 id 已经不在清单里（比如被删了）→ 落到最近有动静的，不对着「任务不存在」", async () => {
    const { result } = renderHook(() => useCommandCenterState({ initialTaskId: "task-gone" }));

    await waitFor(() => expect(result.current.selectedTaskId).toBe("task-2"));
    await waitFor(() => expect(result.current.detail?.task.id).toBe("task-2"));
    expect(result.current.detailError).toBeNull();
  });

  it("带着「落在新建任务页」进入：清单到了也不把最近的任务选回来，什么都不选", async () => {
    const { result } = renderHook(() => useCommandCenterState({ initialNewTask: true }));

    await waitFor(() => expect(result.current.tasks).toHaveLength(2));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.selectedTaskId).toBeNull();
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([]);
  });

  it("点「新建任务」记下「停在新建任务页」；再选中一个任务，记的就换成那个任务", async () => {
    const { result } = renderHook(() => useCommandCenterState());

    await waitFor(() => expect(result.current.selectedTaskId).toBe("task-2"));
    act(() => {
      result.current.startFromConversation();
    });
    expect(result.current.selectedTaskId).toBeNull();
    expect(leftOnNewTask()).toBe(true);
    expect(lastViewedTask()).toBeNull();
    act(() => {
      result.current.selectTask("task-1");
    });
    expect(leftOnNewTask()).toBe(false);
    expect(lastViewedTask()).toBe("task-1");
  });

  it("任务清单到之前人已经点了「新建任务」→ 不抢：什么都不选，不把最近的任务选回来", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = invokeMock.getMockImplementation()!;
    const rows = twoTasks();
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "command_center_list_tasks") {
        await gate;
        return rows;
      }
      return base(cmd, args);
    });
    const { result } = renderHook(() => useCommandCenterState());

    act(() => {
      result.current.startFromConversation();
    });
    expect(result.current.selectedTaskId).toBeNull();
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.tasks).toHaveLength(2);
    expect(result.current.selectedTaskId).toBeNull();
  });

  it("任务清单到之前人已经点了自己想看的任务 → 不抢", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = invokeMock.getMockImplementation()!;
    const rows = twoTasks();
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "command_center_list_tasks") {
        await gate;
        return rows;
      }
      return base(cmd, args);
    });
    const { result } = renderHook(() => useCommandCenterState());

    act(() => {
      result.current.selectTask("task-1");
    });
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current.selectedTaskId).toBe("task-1");
  });

  it("清单第一次读失败：不落地；之后读成功了再落", async () => {
    const good = installBackend;
    installBackend(invokeMock, { tasks: twoTasks(), fail: { command_center_list_tasks: "库被占用" } });
    const { result } = renderHook(() => useCommandCenterState());

    await waitFor(() => expect(result.current.listLoading).toBe(false));
    expect(result.current.selectedTaskId).toBeNull();

    good(invokeMock, {
      tasks: twoTasks(),
      details: { "task-2": makeDetail({ task: makeTask({ id: "task-2", title: "另一个任务" }) }) },
    });
    emit({});
    await waitFor(() => expect(result.current.selectedTaskId).toBe("task-2"));
    expect(result.current.listError).toBeNull();
  });

  it("人选了自己想看的任务之后清单再变：不动人的选中（落点只在「没有选中的任务」时才定）", async () => {
    const { result } = renderHook(() => useCommandCenterState());
    await waitFor(() => expect(result.current.selectedTaskId).toBe("task-2"));

    act(() => {
      result.current.selectTask("task-1");
    });
    // 模拟 task-2 又有动静之后任务层发来变更事件。
    installBackend(invokeMock, {
      tasks: [
        makeTask(),
        makeTask({ id: "task-2", title: "另一个任务", updated_at: makeTask().updated_at + 50_000 }),
      ],
      details: { "task-1": makeDetail() },
    });
    emit({ task_id: "task-2" });
    await waitFor(() => expect(result.current.tasks[1]?.updated_at).toBe(makeTask().updated_at + 50_000));
    expect(result.current.selectedTaskId).toBe("task-1");
  });

  it("顶部任务条的镜像跟着选中任务走：选中谁就是谁、状态变了跟着变、点「新建任务」（什么都不选）就清空，点回任务又有（v0.10.0 公司实测反馈轮第 8 条）", async () => {
    resetCenterViewForTests();
    installBackend(invokeMock, {
      tasks: [
        makeTask({ status: "attention", running_steps: 2, attention_steps: 1 }),
        makeTask({ id: "task-2", title: "另一个任务", status: "done", running_steps: 0, attention_steps: 0 }),
      ],
      details: { "task-1": makeDetail(), "task-2": makeDetail({ task: makeTask({ id: "task-2", status: "done" }), steps: [] }) },
    });
    const { result } = renderHook(() => useCommandCenterState({ initialTaskId: "task-1" }));
    await waitFor(() => expect(getTaskBarSnapshot()?.taskId).toBe("task-1"));
    expect(getTaskBarSnapshot()).toMatchObject({ status: "attention", running: 2, attention: 1, totalSteps: 2, completedSteps: 0 });
    act(() => result.current.selectTask("task-2"));
    await waitFor(() => expect(getTaskBarSnapshot()?.taskId).toBe("task-2"));
    expect(getTaskBarSnapshot()).toMatchObject({ status: "done", running: 0, attention: 0 });
    act(() => result.current.startFromConversation());
    await waitFor(() => expect(getTaskBarSnapshot()).toBeNull());
    act(() => result.current.selectTask("task-2"));
    await waitFor(() => expect(getTaskBarSnapshot()?.taskId).toBe("task-2"));
    resetCenterViewForTests();
  });

  it("pickMostRecentTask：updated_at 最大的；一样新时取清单里靠前的；空清单给 null", () => {
    const a = makeTask({ id: "a", updated_at: 10 });
    const b = makeTask({ id: "b", updated_at: 30 });
    const c = makeTask({ id: "c", updated_at: 30 });
    expect(pickMostRecentTask([a, b, c])?.id).toBe("b");
    expect(pickMostRecentTask([b, c, a])?.id).toBe("b");
    expect(pickMostRecentTask([a])?.id).toBe("a");
    expect(pickMostRecentTask([])).toBeNull();
  });
});
