/**
 * 访问/权限模式域（v0.10.0 D5）：入口显示的必须是后端读回来的真实模式。
 *
 * 修前：hub_tool_mode 提供方的值还没读到（或读失败）时，`externalPermissionMode ?? "full"`
 * 把入口显示成最宽松的「完全访问」——实测后端是「变更前审批」时入口曾两次显示「完全访问」，
 * 流式 / 恢复期间文字也会经过这个占位值。
 *
 * 修后：值只有后端读回来的那一个；读回来之前 status 是 "loading"、文字「读取中…」，
 * 读失败是 "error"、文字「未知」，两种状态都不显示任何一档模式的名字。
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAccessMode } from "./use-access-mode";
import type { ProjectSettings } from "@/types";

const { invokeMock, projectSettingsStub } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  projectSettingsStub: {
    current: { data: null as unknown, loading: true, error: null as string | null } as {
      data: unknown;
      loading: boolean;
      error: string | null;
    },
  },
}));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
  useInvoke: () => projectSettingsStub.current,
}));

const MODES = ["full", "full-approve", "smart-approve", "readonly"];

/** 一个可以由测试决定何时落定的读取。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function deps(provider: string | null, activeId: string | null = "jishu-self", taskMode = false) {
  return { activeId, permissionModes: provider ? MODES : [], permissionModeProvider: provider, projectPath: "D:\work\alpha", taskMode };
}

/** 让某个命令的每次调用各返回一个 deferred，按调用顺序取。 */
function deferCommand(cmd: string) {
  const queue: Array<ReturnType<typeof deferred<string | null>>> = [];
  invokeMock.mockImplementation((c: string) => {
    if (c !== cmd) return Promise.resolve(null);
    const d = deferred<string | null>();
    queue.push(d);
    return d.promise;
  });
  return queue;
}

describe("useAccessMode：hub_tool_mode 提供方", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("读回来之前：status 是 loading、值为 null、文字是「读取中…」——不是「完全访问」", async () => {
    const reads = deferCommand("get_agent_tool_mode");
    const { result } = renderHook(() => useAccessMode(deps("hub_tool_mode")));

    expect(result.current.status).toBe("loading");
    expect(result.current.value).toBeNull();
    expect(result.current.label).toBe("读取中…");
    expect(result.current.label).not.toBe("完全访问");
    expect(result.current.approvalAlwaysHidden).toBe(false);

    await act(async () => {
      reads[0].resolve("full-approve");
      await Promise.resolve();
    });
    expect(result.current.status).toBe("ready");
  });

  it("读回来之后：值与文字都是后端给的那一档", async () => {
    const reads = deferCommand("get_agent_tool_mode");
    const { result } = renderHook(() => useAccessMode(deps("hub_tool_mode")));
    await act(async () => {
      reads[0].resolve("full-approve");
      await Promise.resolve();
    });
    expect(result.current.value).toBe("full-approve");
    expect(result.current.status).toBe("ready");
    expect(result.current.label).toBe("变更前审批");
    expect(result.current.approvalAlwaysHidden).toBe(true);

    // 再读到别的档，文字跟着读回来的值走。
    await act(async () => {
      result.current.refresh();
    });
    await act(async () => {
      reads[1].resolve("readonly");
      await Promise.resolve();
    });
    expect(result.current.value).toBe("readonly");
    expect(result.current.label).toBe("只读模式");
    expect(result.current.approvalAlwaysHidden).toBe(false);
  });

  it("读失败：status 是 error、值为 null、文字是「未知」——不回落成「完全访问」", async () => {
    const reads = deferCommand("get_agent_tool_mode");
    const { result } = renderHook(() => useAccessMode(deps("hub_tool_mode")));
    await act(async () => {
      reads[0].reject("boom");
      await Promise.resolve();
    });
    expect(result.current.status).toBe("error");
    expect(result.current.value).toBeNull();
    expect(result.current.label).toBe("未知");
    expect(result.current.canSwitch).toBe(true);
  });

  it("后端没设过（返回 null）：显示「未设置」，不替它默认成「完全访问」", async () => {
    const reads = deferCommand("get_agent_tool_mode");
    const { result } = renderHook(() => useAccessMode(deps("hub_tool_mode")));
    await act(async () => {
      reads[0].resolve(null);
      await Promise.resolve();
    });
    expect(result.current.status).toBe("ready");
    expect(result.current.value).toBeNull();
    expect(result.current.label).toBe("未设置");
  });

  it("切换模式之后：文字跟的是读回来的值；读回来之前既不是乐观值也不是「完全访问」", async () => {
    const reads = deferCommand("get_agent_tool_mode");
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "set_agent_tool_mode") return Promise.resolve(null);
      if (cmd !== "get_agent_tool_mode") return Promise.resolve(null);
      const d = deferred<string | null>();
      reads.push(d);
      return d.promise;
    });
    const { result } = renderHook(() => useAccessMode(deps("hub_tool_mode")));
    await act(async () => {
      reads[0].resolve("full-approve");
      await Promise.resolve();
    });
    expect(result.current.label).toBe("变更前审批");

    await act(async () => {
      await result.current.handleChange("readonly");
    });
    // 保存成功 → 重读；读回来之前不显示乐观值。
    expect(invokeMock.mock.calls.some((call) => call[0] === "set_agent_tool_mode")).toBe(true);
    expect(result.current.label).not.toBe("只读模式");
    expect(result.current.label).not.toBe("完全访问");
    expect(result.current.value).toBeNull();

    await act(async () => {
      reads[reads.length - 1].resolve("readonly");
      await Promise.resolve();
    });
    expect(result.current.value).toBe("readonly");
    expect(result.current.label).toBe("只读模式");
  });

  it("换了智能体：上一个智能体的模式不会留在界面上，读到新的之前是「读取中…」", async () => {
    const reads = deferCommand("get_agent_tool_mode");
    const { result, rerender } = renderHook(({ id }) => useAccessMode(deps("hub_tool_mode", id)), {
      initialProps: { id: "jishu-self" },
    });
    await act(async () => {
      reads[0].resolve("full-approve");
      await Promise.resolve();
    });
    expect(result.current.label).toBe("变更前审批");

    rerender({ id: "claude_code" });
    expect(result.current.status).toBe("loading");
    expect(result.current.value).toBeNull();
    expect(result.current.label).toBe("读取中…");

    await act(async () => {
      reads[1].resolve("readonly");
      await Promise.resolve();
    });
    expect(result.current.label).toBe("只读模式");
  });

  it("晚到的旧读数不覆盖新智能体的状态", async () => {
    const reads = deferCommand("get_agent_tool_mode");
    const { result, rerender } = renderHook(({ id }) => useAccessMode(deps("hub_tool_mode", id)), {
      initialProps: { id: "jishu-self" },
    });
    rerender({ id: "claude_code" });
    await act(async () => {
      reads[0].resolve("full");
      await Promise.resolve();
    });
    // 第一次读属于上一个智能体：已取消，不上屏。
    expect(result.current.status).toBe("loading");
    expect(result.current.value).toBeNull();

    await act(async () => {
      reads[1].resolve("smart-approve");
      await Promise.resolve();
    });
    expect(result.current.label).toBe("智能审批");
  });
});

describe("useAccessMode：其它提供方", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("agent_config：走 get_agent_permission_mode；读失败同样显示「未知」而不是具体模式", async () => {
    const reads = deferCommand("get_agent_permission_mode");
    const { result } = renderHook(() => useAccessMode(deps("agent_config")));
    expect(result.current.status).toBe("loading");
    await act(async () => {
      reads[0].reject("boom");
      await Promise.resolve();
    });
    expect(result.current.status).toBe("error");
    expect(result.current.value).toBeNull();
    expect(result.current.label).toBe("未知");
  });

  it("project_settings：读取中是「读取中…」；读到后是设置里的值（没设过 = 默认权限）；读失败是「未知」", async () => {
    projectSettingsStub.current = { data: null, loading: true, error: null };
    const { result, rerender } = renderHook(() => useAccessMode(deps("project_settings")));
    expect(result.current.status).toBe("loading");
    expect(result.current.label).toBe("读取中…");
    expect(result.current.label).not.toBe("默认权限");

    projectSettingsStub.current = {
      data: { permissions: { defaultMode: "readonly", allow: null, deny: null }, hooks: null, env: null, model: null } satisfies ProjectSettings,
      loading: false,
      error: null,
    };
    rerender();
    expect(result.current.status).toBe("ready");
    expect(result.current.value).toBe("readonly");
    expect(result.current.label).toBe("只读模式");

    // 读失败：即便留着上一次的数据，也不拿它当当前值。
    projectSettingsStub.current = { data: projectSettingsStub.current.data, loading: false, error: "boom" };
    rerender();
    expect(result.current.status).toBe("error");
    expect(result.current.value).toBeNull();
    expect(result.current.label).toBe("未知");
  });

  it("没有提供方：无从读取，显示「未设置」", async () => {
    const { result } = renderHook(() => useAccessMode(deps(null)));
    expect(result.current.status).toBe("ready");
    expect(result.current.value).toBeNull();
    expect(result.current.label).toBe("未设置");
    expect(result.current.canSwitch).toBe(false);
    await waitFor(() => expect(invokeMock).not.toHaveBeenCalled());
  });
});

describe("useAccessMode：任务模式（v0.10.2 需求15 批次04，D19——任务模式下不提供只读）", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("任务模式下：选项里没有「只读模式」", async () => {
    const reads = deferCommand("get_agent_tool_mode");
    const { result } = renderHook(() => useAccessMode(deps("hub_tool_mode", "jishu-self", true)));
    await act(async () => {
      reads[0].resolve("full");
      await Promise.resolve();
    });
    const values = result.current.options.map((option) => option.value);
    expect(values).toContain("full");
    expect(values).toContain("full-approve");
    expect(values).toContain("smart-approve");
    expect(values).not.toContain("readonly");
  });

  it("任务模式 + 全局只读：值与文字都按生效档位显示「完全访问」", async () => {
    const reads = deferCommand("get_agent_tool_mode");
    const { result } = renderHook(() => useAccessMode(deps("hub_tool_mode", "jishu-self", true)));
    await act(async () => {
      reads[0].resolve("readonly");
      await Promise.resolve();
    });
    expect(result.current.value).toBe("full");
    expect(result.current.label).toBe("完全访问");
    expect(result.current.status).toBe("ready");
  });

  it("非任务模式行为不变：选项里有只读、全局只读照实显示", async () => {
    const reads = deferCommand("get_agent_tool_mode");
    const { result } = renderHook(() => useAccessMode(deps("hub_tool_mode")));
    await act(async () => {
      reads[0].resolve("readonly");
      await Promise.resolve();
    });
    expect(result.current.value).toBe("readonly");
    expect(result.current.label).toBe("只读模式");
    expect(result.current.options.map((option) => option.value)).toContain("readonly");
  });

  it("任务模式下选别的档照旧写全局那一个设置", async () => {
    const reads = deferCommand("get_agent_tool_mode");
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "set_agent_tool_mode") return Promise.resolve(null);
      if (cmd !== "get_agent_tool_mode") return Promise.resolve(null);
      const d = deferred<string | null>();
      reads.push(d);
      return d.promise;
    });
    const { result } = renderHook(() => useAccessMode(deps("hub_tool_mode", "jishu-self", true)));
    await act(async () => {
      await result.current.handleChange("smart-approve");
    });
    const call = invokeMock.mock.calls.find((c) => c[0] === "set_agent_tool_mode");
    expect(call?.[1]).toEqual({ agentId: "jishu-self", mode: "smart-approve" });
  });
});
