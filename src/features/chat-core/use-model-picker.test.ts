import { describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import {
  modelControlStateOf,
  modelSendNeedsPick,
  useModelPicker,
} from "./use-model-picker";

// mock invokeCommand：options 返回聚合形态，get_active 返回当前模型
const calls: string[] = [];
// v0.10.2 需求8：带参数的调用记录（断言 set_active 写了哪个模型用）。
const callsWithArgs: Array<{ cmd: string; args: Record<string, unknown> }> = [];
const callsOf = (cmd: string) => callsWithArgs.filter((c) => c.cmd === cmd);
// P2-10 测试开关：set_active 可注入失败（乐观回滚断言用）。
const failSetActive = { active: false };
// 读清单这一次的结果：ok（两条）/ empty（一条都没有）/ fail（报错）/ hold（先不回，等放行——「后端还没回」）。
const pickup = vi.hoisted(() => ({ mode: "ok" as "ok" | "empty" | "fail" | "hold", release: null as null | (() => void) }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: async (cmd: string, args: Record<string, unknown>) => {
    calls.push(cmd);
    callsWithArgs.push({ cmd, args });
    if (cmd === "get_model_picker_options") {
      if (pickup.mode === "empty") return [];
      if (pickup.mode === "fail") throw new Error("model list boom");
      if (pickup.mode === "hold") {
        await new Promise<void>((resolve) => {
          pickup.release = resolve;
        });
      }
      return [
        {
          value: "zhipu/glm-5.3",
          label: "智谱 · glm-5.3",
          thinking_levels: ["off", "low", "medium", "high"],
          reasoning: true,
        },
        {
          value: "zhipu/flash",
          label: "智谱 · flash",
          thinking_levels: ["off"],
          reasoning: false,
        },
      ];
    }
    if (cmd === "get_active") {
      return { provider: "zhipu", model: "glm-5.3" };
    }
    if (cmd === "set_active") {
      if (failSetActive.active) throw new Error("set_active boom");
      return { provider: (args.active as { provider: string }).provider };
    }
    return null;
  },
}));


describe("use-model-picker（v0.8.0 需求3）", () => {
  it("聚合 IPC 加载 options 并派生激活模型档位", async () => {
    const { result } = renderHook(() => useModelPicker("jishu-self", true));
    await waitFor(() => {
      expect(result.current.options).toHaveLength(2);
    });
    expect(result.current.activeValue).toBe("zhipu/glm-5.3");
    expect(result.current.thinkingLevels).toEqual(["off", "low", "medium", "high"]);
    expect(result.current.reasoning).toBe(true);
    expect(result.current.labelFor("zhipu/glm-5.3")).toBe("智谱 · glm-5.3");
  });

  it("禁用（非 model-store surface）时清空不取数", async () => {
    calls.length = 0;
    const { result } = renderHook(() => useModelPicker("codex", false));
    expect(result.current.options).toEqual([]);
    expect(result.current.activeValue).toBeNull();
    expect(result.current.thinkingLevels).toEqual([
      "off", "minimal", "low", "medium", "high",
    ]);
  });

  it("选择经 set_active 写入并更新激活值", async () => {
    const { result } = renderHook(() => useModelPicker("jishu-self", true));
    await waitFor(() => expect(result.current.options).toHaveLength(2));
    await result.current.select("zhipu/flash");
    await waitFor(() => {
      expect(result.current.activeValue).toBe("zhipu/flash");
      expect(result.current.thinkingLevels).toEqual(["off"]);
      expect(result.current.reasoning).toBe(false);
    });
  });

  it("pending- 临时会话不写会话锁，回落全局（评审 P2-7）", async () => {
    calls.length = 0;
    const { result } = renderHook(() => useModelPicker("jishu-self", true, undefined, "pending-42"));
    await waitFor(() => expect(result.current.options).toHaveLength(2));
    await result.current.select("zhipu/flash");
    await waitFor(() => expect(result.current.activeValue).toBe("zhipu/flash"));
    expect(calls).toContain("set_active");
    expect(calls).not.toContain("session_model_set");
  });

  it("已有会话里选模型：会话锁照写，全局默认同时跟着换（v0.10.2 需求8）", async () => {
    calls.length = 0;
    const { result } = renderHook(() => useModelPicker("jishu-self", true, undefined, "s1"));
    await waitFor(() => expect(result.current.options).toHaveLength(2));
    await result.current.select("zhipu/flash");
    await waitFor(() => expect(result.current.activeValue).toBe("zhipu/flash"));
    // 会话锁：本会话用它。
    expect(calls).toContain("session_model_set");
    // 全局默认：以后的新会话也默认用它——输入框里选的即默认。
    expect(calls).toContain("set_active");
    const setActiveCalls = callsOf("set_active");
    expect(setActiveCalls[setActiveCalls.length - 1]?.args.active).toEqual({
      provider: "zhipu",
      model: "flash",
    });
  });

  it("写入失败回滚乐观显示值（评审 P2-10）", async () => {
    const { result } = renderHook(() => useModelPicker("jishu-self", true));
    await waitFor(() => expect(result.current.options).toHaveLength(2));
    failSetActive.active = true;
    await result.current.select("zhipu/flash");
    await waitFor(() => expect(result.current.activeValue).toBe("zhipu/glm-5.3"));
    failSetActive.active = false;
  });
});

describe("读清单的三种状态：还在读 / 读出来了 / 没读出来（v0.10.1 需求1 A2-3）", () => {
  // 每条用例自己复位：后面别读到「先不回」
  const settle = () => {
    pickup.release?.();
    pickup.release = null;
    pickup.mode = "ok";
  };

  it("后端还没回：状态是「还在读」，清单是空的——空清单不等于一个都没配", async () => {
    pickup.mode = "hold";
    const { result, unmount } = renderHook(() => useModelPicker("jishu-self", true));
    expect(result.current.status).toBe("loading");
    expect(result.current.options).toEqual([]);
    await waitFor(() => expect(pickup.release).toBeTruthy());
    act(() => settle());
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.options).toHaveLength(2);
    unmount();
  });

  it("读出来确实一条都没有：「读出来了」+ 空清单", async () => {
    pickup.mode = "empty";
    const { result } = renderHook(() => useModelPicker("jishu-self", true));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.options).toEqual([]);
    pickup.mode = "ok";
  });

  it("没读出来：「没读出来」；再读一次成功了就变回「读出来了」", async () => {
    pickup.mode = "fail";
    const { result } = renderHook(() => useModelPicker("jishu-self", true));
    await waitFor(() => expect(result.current.status).toBe("error"));
    pickup.mode = "ok";
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.status).toBe("ready");
    expect(result.current.options).toHaveLength(2);
  });

  it("上一次读到的清单，这一次没读出来：清单留着不动", async () => {
    const { result } = renderHook(() => useModelPicker("jishu-self", true));
    await waitFor(() => expect(result.current.options).toHaveLength(2));
    pickup.mode = "fail";
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.status).toBe("error");
    expect(result.current.options).toHaveLength(2);
    pickup.mode = "ok";
  });

  it("禁用时不去读，状态算「读出来了」（没有东西在等）", async () => {
    const { result } = renderHook(() => useModelPicker("codex", false));
    expect(result.current.status).toBe("ready");
  });

  it("页面该画什么（纯计算）：有清单就是菜单；没清单时只有「读出来了」才画「前往配置」", () => {
    expect(modelControlStateOf([1, 2], "loading")).toBe("menu");
    expect(modelControlStateOf([1], "error")).toBe("menu");
    expect(modelControlStateOf([], "loading")).toBe("pending");
    expect(modelControlStateOf([], "error")).toBe("failed");
    expect(modelControlStateOf([], "ready")).toBe("configure");
  });
});

describe("发送前模型护栏（v0.10.2 需求8）", () => {
  it("清单读出来了、有候选、没选也没默认 → 要拦", () => {
    expect(
      modelSendNeedsPick({ status: "ready", options: ["zhipu/glm-5.3"], shownValue: null }),
    ).toBe(true);
  });

  it("有会话锁或有默认 → 放行", () => {
    expect(
      modelSendNeedsPick({ status: "ready", options: ["zhipu/glm-5.3"], shownValue: "zhipu/glm-5.3" }),
    ).toBe(false);
  });

  it("清单没读到 / 还在读 / 一个都没配 → 不拦（后端按会话锁与默认解析）", () => {
    expect(
      modelSendNeedsPick({ status: "error", options: ["zhipu/glm-5.3"], shownValue: null }),
    ).toBe(false);
    expect(modelSendNeedsPick({ status: "loading", options: [], shownValue: null })).toBe(false);
    expect(modelSendNeedsPick({ status: "ready", options: [], shownValue: null })).toBe(false);
  });
});
