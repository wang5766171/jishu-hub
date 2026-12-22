/**
 * v0.10.0 需求6-A：思考等级按会话记。
 * 用户原话：「jishu agent 思考等级只影响会话内，新会话默认取模型配置（缺陷）」
 * 对应用例 CU-10（真实模型链路是 CM-1 / CM-2）。
 * v0.10.3 需求23：新会话继承「最近一次选择」——新对话页显示后端回的继承值（CU-23a）、
 * 选档带 persistLast（CU-23b）、发起页模式不落这份默认（CU-23c）。
 */
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: vi.fn() }));

import { invokeCommand } from "@/hooks/use-invoke";
import {
  markThinkingLevelHandedToLaunch,
  resetThinkingHandoverForTests,
  startComposerThinkingLevels,
  useSessionThinkingLevel,
} from "./use-thinking-level";

type Call = { command: string; args: Record<string, unknown> | undefined };

/** 假后端：记下每次调用；session_thinking_level 按 readBack 应答（可以是挂起的 promise）。 */
function fakeBackend(readBack: Record<string, () => Promise<unknown> | unknown> = {}) {
  const calls: Call[] = [];
  vi.mocked(invokeCommand).mockImplementation(async (command, args) => {
    calls.push({ command, args });
    if (command === "session_thinking_level") {
      const key = String((args?.sessionId as string | null) ?? "draft");
      const answer = readBack[key];
      return answer ? answer() : null;
    }
    return null;
  });
  const of = (command: string) => calls.filter((c) => c.command === command).map((c) => c.args);
  return { calls, of };
}

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

function setup(readBack: Parameters<typeof fakeBackend>[0] = {}, extra: { persistLastSelected?: boolean } = {}) {
  const backend = fakeBackend(readBack);
  let selected: string | null = null;
  const hook = renderHook(
    (
      { agentId, selectedSession, scopeKey }: { agentId: string | null; selectedSession: string | null; scopeKey?: string | null },
    ) => {
      selected = selectedSession;
      return useSessionThinkingLevel({
        agentId,
        selectedSession,
        getSelectedSession: () => selected,
        scopeKey,
        ...(extra.persistLastSelected === undefined ? {} : { persistLastSelected: extra.persistLastSelected }),
      });
    },
    {
      initialProps: {
        agentId: "jishu-self" as string | null,
        selectedSession: null as string | null,
        scopeKey: null as string | null,
      },
    },
  );
  const switchTo = async (selectedSession: string | null, agentId: string | null = "jishu-self") => {
    await act(async () => {
      hook.rerender({ agentId, selectedSession, scopeKey: null });
    });
    await flush();
  };
  // 换项目（停在新对话页）
  const rescope = async (scopeKey: string | null) => {
    await act(async () => {
      hook.rerender({ agentId: "jishu-self", selectedSession: null, scopeKey });
    });
    await flush();
  };
  return { hook, switchTo, rescope, backend };
}

describe("思考等级按会话记（需求6-A）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("CU-10a 新对话页选的档位记给「下一个新会话」；离开新对话页就撤掉，已有会话读它自己的", async () => {
    const { hook, switchTo, backend } = setup();
    await flush();
    expect(hook.result.current.value).toBeNull();
    expect(backend.of("set_agent_thinking_level")).toEqual([]);
    await act(async () => {
      await hook.result.current.handleChange("high");
    });
    expect(hook.result.current.value).toBe("high");
    expect(backend.of("set_agent_thinking_level")).toEqual([
      { agentId: "jishu-self", sessionId: null, level: "high", persistLast: true },
    ]);

    await switchTo("sess-a");
    expect(hook.result.current.value).toBeNull();
    expect(backend.of("set_agent_thinking_level")[1]).toEqual({ agentId: "jishu-self", sessionId: null, level: null });
    expect(backend.of("session_thinking_level").slice(-1)[0]).toEqual({ agentId: "jishu-self", sessionId: "sess-a" });
  });

  it("CU-10b 两个会话各读各的：A 是 high、B 是 low，来回切显示跟着各自走", async () => {
    const { hook, switchTo } = setup({
      "sess-a": () => "high",
      "sess-b": () => "low",
    });
    await switchTo("sess-a");
    expect(hook.result.current.value).toBe("high");
    await switchTo("sess-b");
    expect(hook.result.current.value).toBe("low");
    await switchTo("sess-a");
    expect(hook.result.current.value).toBe("high");
  });

  it("CU-10c 会话内回传的值不跟到别的会话：A 里回到 max，切到 B 清空，切回 A 是 A 自己记录里的值", async () => {
    const { hook, switchTo } = setup({ "sess-a": () => "high" });
    await switchTo("sess-a");
    act(() => hook.result.current.setLiveLevel("max"));
    expect(hook.result.current.value).toBe("max");
    await switchTo("sess-b");
    expect(hook.result.current.value).toBeNull();
    await switchTo("sess-a");
    expect(hook.result.current.value).toBe("high");
  });

  it("CU-10d 在没在跑的旧会话里选档位 → 记给这个会话（带它的会话号）", async () => {
    const { hook, switchTo, backend } = setup({ "sess-a": () => "low" });
    await switchTo("sess-a");
    await act(async () => {
      await hook.result.current.handleChange("max");
    });
    expect(hook.result.current.value).toBe("max");
    expect(backend.of("set_agent_thinking_level").slice(-1)[0]).toEqual({
      agentId: "jishu-self",
      sessionId: "sess-a",
      level: "max",
      persistLast: true,
    });
  });

  it("CU-10e 读回慢的会话切走后晚到，不覆盖当前会话的值", async () => {
    let resolveA: (level: unknown) => void = () => {};
    const { hook, switchTo } = setup({
      "sess-a": () => new Promise((resolve) => (resolveA = resolve)),
      "sess-b": () => "low",
    });
    await switchTo("sess-a");
    await switchTo("sess-b");
    expect(hook.result.current.value).toBe("low");
    await act(async () => {
      resolveA("high");
    });
    expect(hook.result.current.value).toBe("low");
  });

  it("CU-10f 后端给的不是字符串 / 读失败 / 没有智能体 → 显示「默认」，不报错", async () => {
    const { hook, switchTo } = setup({
      "sess-a": () => undefined,
      "sess-b": () => Promise.reject(new Error("boom")),
    });
    await switchTo("sess-a");
    expect(hook.result.current.value).toBeNull();
    await switchTo("sess-b");
    expect(hook.result.current.value).toBeNull();
    await switchTo("sess-b", null);
    expect(hook.result.current.value).toBeNull();
    const before = vi.mocked(invokeCommand).mock.calls.length;
    await act(async () => {
      await hook.result.current.handleChange("high");
    });
    expect(vi.mocked(invokeCommand).mock.calls.length).toBe(before);
  });

  it("CU-10g 切换智能体：离开的是上一个智能体的新对话页 → 撤的是上一个智能体那份；新智能体的会话读它自己的", async () => {
    const { hook, switchTo, backend } = setup();
    await flush();
    await act(async () => {
      await hook.result.current.handleChange("high");
    });
    await switchTo(null, "codex");
    expect(backend.of("set_agent_thinking_level").slice(-1)[0]).toEqual({ agentId: "jishu-self", sessionId: null, level: null });
    expect(backend.of("session_thinking_level").slice(-1)[0]).toEqual({ agentId: "codex", sessionId: null });
    expect(hook.result.current.value).toBeNull();
  });

  it("CU-10j 页面用 \"new\" 占位表示新对话：当新对话页处理（不发会话号；\"new\" 与 null 来回切不算切换）", async () => {
    const { hook, switchTo, backend } = setup({ "sess-a": () => "high" });
    await switchTo("new");
    expect(hook.result.current.value).toBeNull();
    expect(backend.of("session_thinking_level").slice(-1)[0]).toEqual({ agentId: "jishu-self", sessionId: null });
    await act(async () => {
      await hook.result.current.handleChange("max");
    });
    expect(backend.of("set_agent_thinking_level").slice(-1)[0]).toEqual({ agentId: "jishu-self", sessionId: null, level: "max", persistLast: true });
    expect(hook.result.current.value).toBe("max");
    // null ↔ "new" 不算切换：值不重置、不撤选择
    await switchTo(null);
    expect(hook.result.current.value).toBe("max");
    expect(backend.of("set_agent_thinking_level")).toHaveLength(1);
    // 从 "new" 切到已有会话：撤掉新对话页的选择，读回已有会话自己的
    await switchTo("new");
    await switchTo("sess-a");
    expect(backend.of("set_agent_thinking_level").slice(-1)[0]).toEqual({ agentId: "jishu-self", sessionId: null, level: null });
    expect(hook.result.current.value).toBe("high");
  });

  it("CU-10k 点「新对话」（resetToDefault）：撤掉新对话页上还没生效的选择，显示值回落到后端读回的（这里后端没给 → 「默认」）", async () => {
    const { hook, backend } = setup();
    await flush();
    await act(async () => {
      await hook.result.current.handleChange("high");
    });
    expect(hook.result.current.value).toBe("high");
    await act(async () => {
      await hook.result.current.resetToDefault();
    });
    await flush();
    expect(hook.result.current.value).toBeNull();
    expect(backend.of("set_agent_thinking_level").slice(-1)[0]).toEqual({ agentId: "jishu-self", sessionId: null, level: null });
  });

  it("CU-10l 停在新对话页时页面卸载（切到管理页 / 换项目）→ 撤掉新对话页上还没生效的选择；停在已有会话上卸载则不发", async () => {
    const { hook, backend } = setup({ "sess-a": () => "high" });
    await flush();
    await act(async () => {
      await hook.result.current.handleChange("high");
    });
    expect(backend.of("set_agent_thinking_level")).toHaveLength(1);
    hook.unmount();
    await flush();
    expect(backend.of("set_agent_thinking_level").slice(-1)[0]).toEqual({ agentId: "jishu-self", sessionId: null, level: null });

    const second = setup({ "sess-a": () => "high" });
    await second.switchTo("sess-a");
    const before = second.backend.of("set_agent_thinking_level").length;
    second.hook.unmount();
    await flush();
    expect(second.backend.of("set_agent_thinking_level")).toHaveLength(before);
  });

  it("CU-10m 换项目（两边都停在新对话页）：重置成「默认」，撤掉上一个项目新对话页上还没生效的选择", async () => {
    const { hook, rescope, backend } = setup();
    await flush();
    await act(async () => {
      await hook.result.current.handleChange("high");
    });
    expect(hook.result.current.value).toBe("high");
    await rescope("D:/other-project");
    expect(hook.result.current.value).toBeNull();
    expect(backend.of("set_agent_thinking_level").slice(-1)[0]).toEqual({ agentId: "jishu-self", sessionId: null, level: null });
  });

  it("CU-10n 发首条消息的过程中页面先记临时号（new_session_… / pending-…）：仍是新对话页，不撤掉给下一个新会话记的选择；真会话号到了才撤", async () => {
    // 场景包 R6-CM1 实测：新对话选「高」→ 发送 → 页面先把选中会话记成临时号，旧逻辑当成「切到了别的会话」，
    // 立刻撤掉了新对话页的选择——后端起会话时已经取不到了，会话跑在模型默认档位上。
    const { hook, switchTo, backend } = setup({ "sess-real": () => "high" });
    await flush();
    await act(async () => {
      await hook.result.current.handleChange("high");
    });
    expect(hook.result.current.value).toBe("high");

    await switchTo("new_session_1733123456789");
    expect(hook.result.current.value).toBe("high");
    expect(backend.of("set_agent_thinking_level")).toHaveLength(1);
    expect(backend.of("session_thinking_level").slice(-1)[0]).toEqual({ agentId: "jishu-self", sessionId: null });

    await switchTo("pending-36336");
    expect(hook.result.current.value).toBe("high");
    expect(backend.of("set_agent_thinking_level")).toHaveLength(1);

    // 真会话号到了（后端已经取走选择）：这时才撤——撤的是「下一个新会话」那份，对这个会话没有影响
    await switchTo("sess-real");
    expect(backend.of("set_agent_thinking_level").slice(-1)[0]).toEqual({ agentId: "jishu-self", sessionId: null, level: null });
    expect(backend.of("session_thinking_level").slice(-1)[0]).toEqual({ agentId: "jishu-self", sessionId: "sess-real" });
    expect(hook.result.current.value).toBe("high");
  });
});

describe("发起页：档位随这次发起走", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetThinkingHandoverForTests();
  });

  it("已随发起交出去的档位，离开新对话页不撤（一次性：只让一回，之后照常撤）", async () => {
    const { hook, switchTo, backend } = setup();
    await flush();
    await act(async () => {
      await hook.result.current.handleChange("high");
    });
    expect(backend.of("set_agent_thinking_level")).toHaveLength(1);
    // 发起建成任务（发起页随即卸载）：交出去的档位让卸载时的撤除让路——撤了的话，
    // 后端起会话时就取不到它了（发起是后台任务，晚于页面卸载才起会话）。
    markThinkingLevelHandedToLaunch("jishu-self");
    await switchTo("sess-a");
    expect(backend.of("set_agent_thinking_level")).toHaveLength(1); // 交出去的不撤
    // 一次性：让过这一回，之后离开新对话页的撤除照常。
    await switchTo(null);
    await act(async () => {
      await hook.result.current.handleChange("low");
    });
    await switchTo("sess-a");
    expect(backend.of("set_agent_thinking_level").slice(-1)[0]).toEqual({
      agentId: "jishu-self",
      sessionId: null,
      level: null,
    });
  });

  it("交接标记按智能体认：换了智能体再来一次「离开新对话页」，让路只留给交出去的那家", async () => {
    const { hook, switchTo, backend } = setup();
    await flush();
    await act(async () => {
      await hook.result.current.handleChange("high");
    });
    markThinkingLevelHandedToLaunch("jishu-self");
    // 标记还挂着（发起的后台任务还没把档位取走）：这一回清理对它让路，不撤。
    await switchTo(null, "codex");
    expect(backend.of("set_agent_thinking_level")).toHaveLength(1); // 交出去的不撤
    // 让过这一回之后回到常态：codex 的新对话页选择照常撤（撤的是 codex 那份）。
    await act(async () => {
      await hook.result.current.handleChange("low");
    });
    await switchTo("sess-a");
    expect(backend.of("set_agent_thinking_level").slice(-1)[0]).toEqual({
      agentId: "codex",
      sessionId: null,
      level: null,
    });
  });

  it("发起页的档位候选跟分派模型走：换模型换清单；没有分派模型就不给候选（不画控件）", () => {
    const options = [
      { value: "zhipu/glm-5.3", thinking_levels: ["off", "low", "medium", "high"] },
      { value: "zhipu/flash", thinking_levels: ["off"] },
    ];
    expect(startComposerThinkingLevels(options, "zhipu/glm-5.3")).toEqual(["off", "low", "medium", "high"]);
    expect(startComposerThinkingLevels(options, "zhipu/flash")).toEqual(["off"]);
    expect(startComposerThinkingLevels(options, "")).toEqual([]);
    expect(startComposerThinkingLevels([], "zhipu/glm-5.3")).toEqual([]);
  });
});

describe("新会话继承最近选择的思考等级（v0.10.3 需求23）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetThinkingHandoverForTests();
  });

  it("CU-23a 新对话页显示后端回的继承值；切走再切回来还是它；点「新对话」撤掉没生效的选择后回落到它", async () => {
    // 假后端：新对话页（draft）读回 "max"（= 后端「一次性选择 → 继承最近一次选择」的落点）
    const { hook, switchTo, backend } = setup({ draft: () => "max" });
    await flush();
    expect(hook.result.current.value).toBe("max");
    // 已有会话读它自己的（继承值不进已有会话）
    await switchTo("sess-a");
    expect(hook.result.current.value).toBeNull();
    // 回到新对话页：又是继承值
    await switchTo(null);
    expect(hook.result.current.value).toBe("max");
    // 选了别的 → 显示刚选的（后端记一次性意图 + 落最近一次选择）
    await act(async () => {
      await hook.result.current.handleChange("low");
    });
    expect(hook.result.current.value).toBe("low");
    // 点「新对话」：撤一次性选择，重读回落到后端给的值（这里后端仍回 max）
    await act(async () => {
      await hook.result.current.resetToDefault();
    });
    await flush();
    expect(hook.result.current.value).toBe("max");
    expect(backend.of("set_agent_thinking_level").slice(-1)[0]).toEqual({ agentId: "jishu-self", sessionId: null, level: null });
  });

  it("CU-23b 在已有会话里选档位也带 persistLast（最近一次选择跟着更新，不管会话在不在新对话页）", async () => {
    const { hook, switchTo, backend } = setup({ "sess-a": () => "high" });
    await switchTo("sess-a");
    await act(async () => {
      await hook.result.current.handleChange("max");
    });
    expect(backend.of("set_agent_thinking_level").slice(-1)[0]).toEqual({
      agentId: "jishu-self",
      sessionId: "sess-a",
      level: "max",
      persistLast: true,
    });
  });

  it("CU-23c 发起页模式（persistLastSelected: false）：选档不带 persistLast，显示仍读后端（继承值）", async () => {
    const { hook, backend } = setup({ draft: () => "max" }, { persistLastSelected: false });
    await flush();
    expect(hook.result.current.value).toBe("max");
    await act(async () => {
      await hook.result.current.handleChange("low");
    });
    expect(hook.result.current.value).toBe("low");
    expect(backend.of("set_agent_thinking_level").slice(-1)[0]).toEqual({
      agentId: "jishu-self",
      sessionId: null,
      level: "low",
      persistLast: false,
    });
  });
});
