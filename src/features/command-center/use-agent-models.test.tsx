/**
 * `useAgentModels`（v0.10.0 公司实测反馈轮第 3 条）：选哪一项的优先级——人亲手选的 → 上次新建任务
 * 选的 → 这个智能体此刻的激活模型 → 候选第一项；只读不写。
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAgentModels } from "./use-agent-models";
import { argsOf, commandsCalled, installBackend } from "./__fixtures__/mock-backend";
import type { ModelPickerOption } from "@/features/chat-core/use-model-picker";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));

const option = (value: string): ModelPickerOption => ({ value, label: value, thinking_levels: ["off"], reasoning: false });
// 三个智能体的候选故意互相有交集：a 的默认 a1 在 c 里也有、人选的 a2 在 b 里也有——这样
// 「按规则算出来的默认值」和「人亲手选的」换智能体之后走不走得通，结果不一样。
const A = [option("p/a1"), option("p/a2")];
const B = [option("p/b1"), option("p/a2")];
const C = [option("p/a1"), option("p/c1")];

function backend(active: Record<string, { provider: string; model: string } | null> = {}) {
  installBackend(invokeMock, { modelOptions: { a: A, b: B, c: C }, activeModels: active });
}

describe("useAgentModels：选哪一项", () => {
  beforeEach(() => {
    backend();
  });

  it("没有激活模型：默认候选的第一项", async () => {
    const { result } = renderHook(() => useAgentModels("a"));
    await waitFor(() => expect(result.current.value).toBe("p/a1"));
    expect(result.current.loading).toBe(false);
  });

  it("激活模型不是候选第一项时，默认是激活模型", async () => {
    backend({ a: { provider: "p", model: "a2" } });
    const { result } = renderHook(() => useAgentModels("a"));
    await waitFor(() => expect(result.current.value).toBe("p/a2"));
  });

  it("人亲手选过的优先：换了智能体、这一项还在候选里就保留", async () => {
    const { result, rerender } = renderHook(({ agent }: { agent: string }) => useAgentModels(agent), {
      initialProps: { agent: "a" },
    });
    await waitFor(() => expect(result.current.value).toBe("p/a1"));
    act(() => result.current.setValue("p/a2"));
    rerender({ agent: "b" });
    await waitFor(() => expect(result.current.options.map((o) => o.value)).toEqual(["p/b1", "p/a2"]));
    expect(result.current.value, "人选的 a2 在 b 的候选里也有：保留").toBe("p/a2");
    expect(result.current.chosen, "还是人选的").toBe("p/a2");
  });

  it("人选的模型换了智能体之后那边没有：就不算「选过」了（二轮评审 R2-A P2-6：不清的话表单草稿会把按规则带出来的记成人选的）", async () => {
    backend({ c: { provider: "p", model: "c1" } });
    const { result, rerender } = renderHook(({ agent }: { agent: string }) => useAgentModels(agent), {
      initialProps: { agent: "a" },
    });
    await waitFor(() => expect(result.current.value).toBe("p/a1"));
    act(() => result.current.setValue("p/a2"));
    expect(result.current.chosen).toBe("p/a2");
    // c 的候选里没有 a2：值按规则回落成 c 的激活模型，这一项不是人选的。
    rerender({ agent: "c" });
    await waitFor(() => expect(result.current.value).toBe("p/c1"));
    expect(result.current.chosen).toBeNull();
  });

  it("读候选失败是临时的：人亲手选的那一项不清，切回来读成了还找得回（三轮评审 R3：清掉的话这次失败会把人选的弄丢）", async () => {
    const base = invokeMock.getMockImplementation()!;
    let broken = true;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (broken && cmd === "get_model_picker_options" && args?.agentId === "b") throw new Error("读不到候选");
      return base(cmd, args);
    });
    const { result, rerender } = renderHook(({ agent }: { agent: string }) => useAgentModels(agent), {
      initialProps: { agent: "a" },
    });
    await waitFor(() => expect(result.current.value).toBe("p/a1"));
    act(() => result.current.setValue("p/a2"));
    rerender({ agent: "b" });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.options).toEqual([]);
    expect(result.current.value).toBe("");
    expect(result.current.chosen, "读失败不清人选的").toBe("p/a2");

    broken = false;
    rerender({ agent: "a" });
    await waitFor(() => expect(result.current.value).toBe("p/a2"));
    expect(result.current.chosen).toBe("p/a2");
  });

  it("暂时没有智能体（选择被清空）也不清人选的：再选回原来的智能体，人选的模型还在", async () => {
    const { result, rerender } = renderHook(({ agent }: { agent: string | null }) => useAgentModels(agent), {
      initialProps: { agent: "a" as string | null },
    });
    await waitFor(() => expect(result.current.value).toBe("p/a1"));
    act(() => result.current.setValue("p/a2"));
    rerender({ agent: null });
    await waitFor(() => expect(result.current.value).toBe(""));
    expect(result.current.options).toEqual([]);
    expect(result.current.chosen, "没有智能体不清人选的").toBe("p/a2");

    rerender({ agent: "a" });
    await waitFor(() => expect(result.current.value).toBe("p/a2"));
    expect(result.current.chosen).toBe("p/a2");
  });

  it("按规则算出来的默认值不算「选过」：换了智能体就按新智能体重新算，哪怕原来的那一项也在新候选里", async () => {
    const { result, rerender } = renderHook(({ agent }: { agent: string }) => useAgentModels(agent), {
      initialProps: { agent: "a" },
    });
    await waitFor(() => expect(result.current.value).toBe("p/a1"));
    rerender({ agent: "b" });
    await waitFor(() => expect(result.current.options.map((o) => o.value)).toEqual(["p/b1", "p/a2"]));
    expect(result.current.value).toBe("p/b1");
  });

  it("默认值不算「选过」（续）：原来的默认值也在新智能体的候选里，照样按新智能体的规则重新算", async () => {
    backend({ c: { provider: "p", model: "c1" } });
    const { result, rerender } = renderHook(({ agent }: { agent: string }) => useAgentModels(agent), {
      initialProps: { agent: "a" },
    });
    await waitFor(() => expect(result.current.value).toBe("p/a1"));
    // a 的默认 a1 在 c 的候选里也有：没亲手选过，所以不沿用 a1。
    rerender({ agent: "c" });
    await waitFor(() => expect(result.current.options.map((o) => o.value)).toEqual(["p/a1", "p/c1"]));
    expect(result.current.value, "取 c 的激活模型").toBe("p/c1");
  });

  it("上次新建任务选的（initial）还在候选里就带出；不在就用默认", async () => {
    const remembered = renderHook(() => useAgentModels("c", "p/c1"));
    // c1 既不是第一项、c 也没有激活模型：选它只可能是因为上次选的是它。
    await waitFor(() => expect(remembered.result.current.value).toBe("p/c1"));
    const notOffered = renderHook(() => useAgentModels("b", "p/c1"));
    await waitFor(() => expect(notOffered.result.current.value).toBe("p/b1"));
  });

  it("人亲手选过之后，不再被「上次选的」覆盖", async () => {
    const { result } = renderHook(() => useAgentModels("a", "p/a2"));
    await waitFor(() => expect(result.current.value).toBe("p/a2"));
    act(() => result.current.setValue("p/a1"));
    expect(result.current.value).toBe("p/a1");
  });

  it("没有候选：值为空、不报错；没有智能体：不读", async () => {
    installBackend(invokeMock, { modelOptions: { a: [] } });
    const { result } = renderHook(() => useAgentModels("a"));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.value).toBe("");
    expect(result.current.options).toEqual([]);
    invokeMock.mockClear();
    const none = renderHook(() => useAgentModels(null));
    await waitFor(() => expect(none.result.current.loading).toBe(false));
    expect(argsOf(invokeMock, "get_model_picker_options")).toEqual([]);
  });

  it("只读：绝不调用 set_active / session_model_set", async () => {
    const { result } = renderHook(() => useAgentModels("a"));
    await waitFor(() => expect(result.current.value).toBe("p/a1"));
    act(() => result.current.setValue("p/a2"));
    await waitFor(() => expect(result.current.value).toBe("p/a2"));
    expect(commandsCalled(invokeMock)).not.toContain("set_active");
    expect(commandsCalled(invokeMock)).not.toContain("session_model_set");
  });
});
