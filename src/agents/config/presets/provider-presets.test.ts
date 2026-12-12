import { describe, expect, it, beforeEach, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import {
  PROVIDER_PRESETS,
  matchPresetByBaseUrl,
  presetModelToEntry,
  suggestProviderKey,
} from "./provider-presets";
import { applyProxyPresetToEnv, dedupeProxyEnvCase, removeProxyEnv, CLAUDE_PROXY_PRESETS } from "./claude-presets";
import {
  rememberCodexCustomModel,
  removeCodexCustomModel,
  resetCodexCustomModelsForTest,
  useCodexCustomModels,
} from "./codex-presets";

describe("PROVIDER_PRESETS registry", () => {
  it("contains custom fallback and at least four real providers", () => {
    const ids = PROVIDER_PRESETS.map((p) => p.id);
    expect(ids).toContain("custom");
    expect(PROVIDER_PRESETS.filter((p) => p.id !== "custom").length).toBeGreaterThanOrEqual(4);
  });

  it("every non-custom preset has baseUrl, api and at least one model", () => {
    for (const p of PROVIDER_PRESETS) {
      if (p.id === "custom") continue;
      expect(p.baseUrl).toMatch(/^https:\/\//);
      expect(p.api).toBeTruthy();
      expect(p.models.length).toBeGreaterThan(0);
    }
  });

  it("model ids are unique within a preset", () => {
    for (const p of PROVIDER_PRESETS) {
      const ids = p.models.map((m) => m.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });
});

describe("matchPresetByBaseUrl", () => {
  it("matches ignoring trailing slash and case", () => {
    expect(matchPresetByBaseUrl("https://open.bigmodel.cn/api/anthropic/")?.id).toBe("zhipu");
    expect(matchPresetByBaseUrl("HTTPS://API.DEEPSEEK.COM/ANTHROPIC")?.id).toBe("deepseek");
  });

  it("returns null for unknown or empty urls", () => {
    expect(matchPresetByBaseUrl("https://example.com/api")).toBeNull();
    expect(matchPresetByBaseUrl("")).toBeNull();
    expect(matchPresetByBaseUrl(undefined)).toBeNull();
  });
});

describe("suggestProviderKey", () => {
  it("uses preset id when free", () => {
    expect(suggestProviderKey(PROVIDER_PRESETS[0], ["other"])).toBe("zhipu");
  });

  it("appends a number on collision", () => {
    const zhipu = PROVIDER_PRESETS[0];
    expect(suggestProviderKey(zhipu, ["zhipu"])).toBe("zhipu2");
    expect(suggestProviderKey(zhipu, ["zhipu", "zhipu2"])).toBe("zhipu3");
  });

  it("returns empty for custom preset", () => {
    const custom = PROVIDER_PRESETS.find((p) => p.id === "custom")!;
    expect(suggestProviderKey(custom, [])).toBe("");
  });
});

describe("presetModelToEntry", () => {
  it("fills schema-required cost zeros and optional params", () => {
    const entry = presetModelToEntry({
      id: "glm-5.3",
      displayName: "GLM-5.3",
      contextWindow: 200000,
      maxTokens: 32768,
      reasoning: true,
    });
    expect(entry.id).toBe("glm-5.3");
    expect(entry.contextWindow).toBe(200000);
    expect(entry.maxTokens).toBe(32768);
    expect(entry.reasoning).toBe(true);
    expect(entry.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("omits optional params when absent", () => {
    const entry = presetModelToEntry({ id: "m", displayName: "M" });
    expect(entry.contextWindow).toBeUndefined();
    expect(entry.maxTokens).toBeUndefined();
    expect(entry.thinkingLevelMap).toBeUndefined();
  });

  it("carries thinkingLevelMap through to the models.json entry", () => {
    const entry = presetModelToEntry({
      id: "glm-5.3",
      displayName: "GLM-5.3",
      reasoning: true,
      thinkingLevelMap: { off: null },
    });
    expect(entry.thinkingLevelMap).toEqual({ off: null });
  });

  it("zhipu models use adaptive effort mapping without off (endpoint reality)", () => {
    // 端点实测：disabled/budget 被忽略，仅 adaptive+effort 生效（无关闭档）。
    const zhipu = PROVIDER_PRESETS.find((p) => p.id === "zhipu");
    for (const m of zhipu?.models ?? []) {
      expect(m.compat).toEqual({ forceAdaptiveThinking: true });
      expect(m.thinkingLevelMap?.off).toBeNull();
      expect(m.thinkingLevelMap?.minimal).toBe("low");
      expect(m.thinkingLevelMap?.max).toBe("max");
    }
  });

  it("presetModelToEntry carries compat through", () => {
    const entry = presetModelToEntry({
      id: "glm-5.2",
      displayName: "GLM-5.2",
      reasoning: true,
      compat: { forceAdaptiveThinking: true },
      thinkingLevelMap: { off: null },
    });
    expect(entry.compat).toEqual({ forceAdaptiveThinking: true });
  });
});

describe("claude proxy presets", () => {
  it("excludes official anthropic and custom, keeps custom entry last", () => {
    expect(CLAUDE_PROXY_PRESETS.some((p) => p.id === "anthropic")).toBe(false);
    expect(CLAUDE_PROXY_PRESETS[CLAUDE_PROXY_PRESETS.length - 1].id).toBe("custom");
  });

  it("all proxy endpoints are anthropic-compatible paths", () => {
    for (const p of CLAUDE_PROXY_PRESETS) {
      if (p.custom) continue;
      expect(p.baseUrl).toMatch(/\/anthropic\/?$/i);
    }
  });

  it("applyProxyPresetToEnv merges without touching unrelated keys", () => {
    const preset = CLAUDE_PROXY_PRESETS.find((p) => p.id === "zhipu")!;
    const env = applyProxyPresetToEnv(preset, "sk-test", {
      ANTHROPIC_BASE_URL: "https://old.example.com",
      MY_OTHER_VAR: "keep",
    });
    expect(env["ANTHROPIC_BASE_URL"]).toBe(preset.baseUrl);
    expect(env["ANTHROPIC_AUTH_TOKEN"]).toBe("sk-test");
    expect(env["ANTHROPIC_MODEL"]).toBe(preset.model);
    expect(env["MY_OTHER_VAR"]).toBe("keep");
  });

  it("custom preset is a no-op", () => {
    const custom = CLAUDE_PROXY_PRESETS.find((p) => p.custom)!;
    expect(applyProxyPresetToEnv(custom, "sk", { A: "1" })).toEqual({ A: "1" });
  });

  it("removeProxyEnv strips only proxy keys", () => {
    const next = removeProxyEnv({
      ANTHROPIC_BASE_URL: "x",
      ANTHROPIC_MODEL: "y",
      OTHER: "z",
    });
    expect(next).toEqual({ OTHER: "z" });
  });

  // v0.9.2 需求12-3 返工：Windows env 不区分大小写——小写变体（旧手工
  // 配置残留）会按序覆盖大写键，dedupe 在写入侧清除。
  it("dedupeProxyEnvCase removes case variants of proxy keys", () => {
    const next = dedupeProxyEnvCase({
      ANTHROPIC_MODEL: "glm-5.3-flash",
      anthropic_model: "glm-5.3",
      "Anthropic_Auth_Token": "sk",
      OTHER: "keep",
      anthropic_default_haiku_model: "keep2",
    });
    expect(next).toEqual({
      ANTHROPIC_MODEL: "glm-5.3-flash",
      OTHER: "keep",
      anthropic_default_haiku_model: "keep2",
    });
  });
});

// ── codex 自定义模型仓库（v0.10.1：localStorage → 后端 channel_custom_models 库）──
// codex-presets.ts 本身没有独立测试文件（本文件是 presets 家族共用的测试），
// 仓库与一次性搬迁的用例也放在这里。invokeCommand 用替身（模拟
// channel_custom_models 表），不碰真实后端、不碰真实用户数据。

const { invokeMock, backend } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  backend: {
    /** 模拟 channel_custom_models 表：渠道键 → 条目数组；undefined = 无记录。 */
    custom: new Map<string, Array<{ id: string }>>(),
    /** 让所有读失败。 */
    failGet: false,
    /** 让这些渠道的写失败。 */
    failSetChannels: new Set<string>(),
  },
}));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));

const LEGACY_KEY = "jishu-hub:codex-custom-models";

function installCustomModelsBackend() {
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
    switch (cmd) {
      case "channel_custom_models_get": {
        if (backend.failGet) throw "后端不可用";
        const rec = backend.custom.get(String(args.channelKey));
        return rec === undefined ? null : rec.map((e) => ({ ...e }));
      }
      case "channel_custom_models_set": {
        const key = String(args.channelKey);
        if (backend.failSetChannels.has(key)) throw "写不进去";
        const models = Array.isArray(args.models) ? args.models : [];
        backend.custom.set(key, models.map((m) => ({ id: String((m as { id: unknown }).id) })));
        return null;
      }
      default:
        return null;
    }
  });
}

const callsOf = (cmd: string) =>
  invokeMock.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1] as Record<string, unknown>);

beforeEach(() => {
  backend.custom.clear();
  backend.failGet = false;
  backend.failSetChannels.clear();
  localStorage.removeItem(LEGACY_KEY);
  resetCodexCustomModelsForTest();
  installCustomModelsBackend();
});

describe("codex 自定义模型仓库（后端 channel_custom_models）", () => {
  it("CM-U1 渠道首查：先按空列表画，读到后端清单以后重画（agentId=codex、channelKey=渠道id）", async () => {
    backend.custom.set("direct", [{ id: "gpt-5.1" }, { id: "gpt-5.1-turbo" }]);
    const { result } = renderHook(() => useCodexCustomModels("direct"));
    expect(result.current).toEqual([]);
    await waitFor(() => expect(result.current).toEqual(["gpt-5.1", "gpt-5.1-turbo"]));
    expect(callsOf("channel_custom_models_get")).toEqual([{ agentId: "codex", channelKey: "direct" }]);
  });

  it("CM-U2 追加：去重、保持先后顺序，每次追加整组落库；重复（含只差首尾空白）不发命令", async () => {
    const { result } = renderHook(() => useCodexCustomModels("direct"));
    await waitFor(() => expect(result.current).toEqual([]));
    act(() => rememberCodexCustomModel("direct", "b-model"));
    act(() => rememberCodexCustomModel("direct", "a-model"));
    act(() => rememberCodexCustomModel("direct", " b-model "));
    expect(result.current).toEqual(["b-model", "a-model"]);
    expect(callsOf("channel_custom_models_set")).toEqual([
      { agentId: "codex", channelKey: "direct", models: [{ id: "b-model" }] },
      { agentId: "codex", channelKey: "direct", models: [{ id: "b-model" }, { id: "a-model" }] },
    ]);
  });

  it("CM-U3 删除：清单同步更新并整组落库；删不存在的 id 不发命令", async () => {
    backend.custom.set("direct", [{ id: "m1" }, { id: "m2" }]);
    const { result } = renderHook(() => useCodexCustomModels("direct"));
    await waitFor(() => expect(result.current).toEqual(["m1", "m2"]));
    act(() => removeCodexCustomModel("direct", "gone"));
    expect(result.current).toEqual(["m1", "m2"]);
    expect(callsOf("channel_custom_models_set")).toEqual([]);
    act(() => removeCodexCustomModel("direct", "m1"));
    expect(result.current).toEqual(["m2"]);
    expect(callsOf("channel_custom_models_set")).toEqual([
      { agentId: "codex", channelKey: "direct", models: [{ id: "m2" }] },
    ]);
  });

  it("CM-U4 后端读不可用：降级为空列表，不抛到界面上", async () => {
    backend.failGet = true;
    const { result } = renderHook(() => useCodexCustomModels("direct"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current).toEqual([]);
  });

  it("CM-U5 一次性搬迁：后端没有记录的渠道写入，已有记录的不覆盖，全部处理完才删键", async () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify({ direct: ["d1", "d2"], zhipu: ["z1"] }));
    backend.custom.set("zhipu", [{ id: "z9" }]); // 后端已有记录
    const { result } = renderHook(() => useCodexCustomModels("direct"));
    await waitFor(() => expect(result.current).toEqual(["d1", "d2"]));
    await waitFor(() => expect(localStorage.getItem(LEGACY_KEY)).toBeNull());
    // 只有 direct（无记录）写入；zhipu 保持后端原样
    expect(callsOf("channel_custom_models_set")).toEqual([
      { agentId: "codex", channelKey: "direct", models: [{ id: "d1" }, { id: "d2" }] },
    ]);
    expect(backend.custom.get("zhipu")).toEqual([{ id: "z9" }]);
  });

  it("CM-U6 搬迁中途失败：留着键下次再试；后端恢复后搬完删键", async () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify({ direct: ["d1"] }));
    backend.failSetChannels.add("direct");
    const first = renderHook(() => useCodexCustomModels("direct"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(localStorage.getItem(LEGACY_KEY)).toBe(JSON.stringify({ direct: ["d1"] }));
    expect(backend.custom.get("direct")).toBeUndefined();
    act(() => first.unmount());
    // 下次触发（相当于下次启动模块重载）：后端恢复 → 搬完删键
    backend.failSetChannels.clear();
    resetCodexCustomModelsForTest();
    const { result } = renderHook(() => useCodexCustomModels("direct"));
    await waitFor(() => expect(result.current).toEqual(["d1"]));
    await waitFor(() => expect(localStorage.getItem(LEGACY_KEY)).toBeNull());
    expect(backend.custom.get("direct")).toEqual([{ id: "d1" }]);
  });

  it("CM-U7 搬完之后这个键不再读写", async () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify({ direct: ["d1"] }));
    renderHook(() => useCodexCustomModels("direct"));
    await waitFor(() => expect(localStorage.getItem(LEGACY_KEY)).toBeNull());
    const readSpy = vi.spyOn(localStorage, "getItem");
    const writeSpy = vi.spyOn(localStorage, "setItem");
    const second = renderHook(() => useCodexCustomModels("zhipu"));
    await waitFor(() => expect(second.result.current).toEqual([]));
    act(() => rememberCodexCustomModel("zhipu", "z1"));
    expect(second.result.current).toEqual(["z1"]);
    expect(readSpy).not.toHaveBeenCalledWith(LEGACY_KEY);
    expect(writeSpy).not.toHaveBeenCalledWith(LEGACY_KEY, expect.anything());
    readSpy.mockRestore();
    writeSpy.mockRestore();
  });
});
