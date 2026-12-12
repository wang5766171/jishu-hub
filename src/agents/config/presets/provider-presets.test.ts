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

// ── codex 自定义模型仓库（v0.10.1：localStorage → 后端 channel_custom_models 库；
//    下拉候选记忆与渠道面板「手动模型」共用 codex:<渠道id> 同一个键）──
// codex-presets.ts 本身没有独立测试文件（本文件是 presets 家族共用的测试），
// 仓库、旧键合并与一次性搬迁的用例也放在这里。invokeCommand 用替身（模拟
// channel_custom_models 表），不碰真实后端、不碰真实用户数据。

const { invokeMock, backend } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  backend: {
    /** 模拟 channel_custom_models 表：存储键 → 条目数组；undefined = 无记录。
     *  条目按后端原样存（面板写的条目带 name/contextWindow 等字段）。 */
    custom: new Map<string, Array<{ id: string } & Record<string, unknown>>>(),
    /** 让所有读失败。 */
    failGet: false,
    /** 让这些存储键的写失败。 */
    failSetChannels: new Set<string>(),
    /** 读命令拖慢这么多毫秒（0 = 不拖）：量「读—改—写」排队串行用。 */
    getDelayMs: 0,
  },
}));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));

const LEGACY_KEY = "jishu-hub:codex-custom-models";
/** 存储键：下拉候选记忆与渠道面板共用 codex:<渠道id>（与 codexChannelStorageKey 同构）。 */
const storedKeyOf = (channelId: string) => `codex:${channelId}`;

function installCustomModelsBackend() {
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
    switch (cmd) {
      case "channel_custom_models_get": {
        if (backend.failGet) throw "后端不可用";
        // 快照在调用时刻取（后端处理请求时读库、稍后返回），延迟只拖回应
        const rec = backend.custom.get(String(args.channelKey));
        if (backend.getDelayMs > 0) await new Promise((r) => setTimeout(r, backend.getDelayMs));
        return rec === undefined ? null : rec.map((e) => ({ ...e }));
      }
      case "channel_custom_models_set": {
        const key = String(args.channelKey);
        if (backend.failSetChannels.has(key)) throw "写不进去";
        const models = Array.isArray(args.models) ? args.models : [];
        backend.custom.set(
          key,
          models.map((m) => ({ ...(m as Record<string, unknown>) })) as Array<
            { id: string } & Record<string, unknown>
          >,
        );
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
  backend.getDelayMs = 0;
  localStorage.removeItem(LEGACY_KEY);
  resetCodexCustomModelsForTest();
  installCustomModelsBackend();
});

describe("codex 自定义模型仓库（后端 channel_custom_models）", () => {
  it("CM-U1 渠道首查：先按空列表画，读到后端清单以后重画（agentId=codex、存储键 codex:<渠道id>，同时探一次裸渠道id旧键）", async () => {
    backend.custom.set(storedKeyOf("direct"), [{ id: "gpt-5.1" }, { id: "gpt-5.1-turbo" }]);
    const { result } = renderHook(() => useCodexCustomModels("direct"));
    expect(result.current).toEqual([]);
    await waitFor(() => expect(result.current).toEqual(["gpt-5.1", "gpt-5.1-turbo"]));
    expect(callsOf("channel_custom_models_get")).toEqual([
      { agentId: "codex", channelKey: "codex:direct" },
      { agentId: "codex", channelKey: "direct" },
    ]);
  });

  it("CM-U2 追加：去重、保持先后顺序，每次追加入队读—改—写整组落库（写共用键 codex:<渠道id>）；重复（含只差首尾空白）不发命令", async () => {
    const { result } = renderHook(() => useCodexCustomModels("direct"));
    await waitFor(() => expect(result.current).toEqual([]));
    act(() => rememberCodexCustomModel("direct", "b-model"));
    act(() => rememberCodexCustomModel("direct", "a-model"));
    act(() => rememberCodexCustomModel("direct", " b-model "));
    expect(result.current).toEqual(["b-model", "a-model"]);
    // 落库是入队的读—改—写（异步）：等两次整组写都到后端
    await waitFor(() =>
      expect(callsOf("channel_custom_models_set")).toEqual([
        { agentId: "codex", channelKey: "codex:direct", models: [{ id: "b-model" }] },
        { agentId: "codex", channelKey: "codex:direct", models: [{ id: "b-model" }, { id: "a-model" }] },
      ]),
    );
  });

  it("CM-U3 删除：清单同步更新并整组落库（写共用键 codex:<渠道id>）；删不存在的 id 不发命令", async () => {
    backend.custom.set(storedKeyOf("direct"), [{ id: "m1" }, { id: "m2" }]);
    const { result } = renderHook(() => useCodexCustomModels("direct"));
    await waitFor(() => expect(result.current).toEqual(["m1", "m2"]));
    act(() => removeCodexCustomModel("direct", "gone"));
    expect(result.current).toEqual(["m1", "m2"]);
    expect(callsOf("channel_custom_models_set")).toEqual([]); // 内存不含 gone，不入队
    act(() => removeCodexCustomModel("direct", "m1"));
    expect(result.current).toEqual(["m2"]);
    await waitFor(() =>
      expect(callsOf("channel_custom_models_set")).toEqual([
        { agentId: "codex", channelKey: "codex:direct", models: [{ id: "m2" }] },
      ]),
    );
  });

  it("CM-U4 后端读不可用：降级为空列表，不抛到界面上", async () => {
    backend.failGet = true;
    const { result } = renderHook(() => useCodexCustomModels("direct"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current).toEqual([]);
  });

  it("CM-U5 一次性搬迁直接写新键：新键没有记录的渠道写入，已有记录的不覆盖，全部处理完才删键", async () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify({ direct: ["d1", "d2"], zhipu: ["z1"] }));
    backend.custom.set(storedKeyOf("zhipu"), [{ id: "z9" }]); // 新键已有记录（面板/下拉写过）
    const { result } = renderHook(() => useCodexCustomModels("direct"));
    await waitFor(() => expect(result.current).toEqual(["d1", "d2"]));
    await waitFor(() => expect(localStorage.getItem(LEGACY_KEY)).toBeNull());
    // 只有 direct（新键无记录）写入，且落在 codex:direct；zhipu 新键保持原样、
    // 裸渠道 id 旧键不动（旧键合并走渠道首查，见 CM-U8/U9）
    expect(callsOf("channel_custom_models_set")).toEqual([
      { agentId: "codex", channelKey: "codex:direct", models: [{ id: "d1" }, { id: "d2" }] },
    ]);
    expect(backend.custom.get("codex:zhipu")).toEqual([{ id: "z9" }]);
    expect(backend.custom.get("zhipu")).toBeUndefined();
  });

  it("CM-U6 搬迁中途失败：留着键下次再试；后端恢复后搬完删键", async () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify({ direct: ["d1"] }));
    backend.failSetChannels.add("codex:direct");
    const first = renderHook(() => useCodexCustomModels("direct"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(localStorage.getItem(LEGACY_KEY)).toBe(JSON.stringify({ direct: ["d1"] }));
    expect(backend.custom.get("codex:direct")).toBeUndefined();
    expect(backend.custom.get("direct")).toBeUndefined();
    act(() => first.unmount());
    // 下次触发（相当于下次启动模块重载）：后端恢复 → 搬完删键
    backend.failSetChannels.clear();
    resetCodexCustomModelsForTest();
    const { result } = renderHook(() => useCodexCustomModels("direct"));
    await waitFor(() => expect(result.current).toEqual(["d1"]));
    await waitFor(() => expect(localStorage.getItem(LEGACY_KEY)).toBeNull());
    expect(backend.custom.get("codex:direct")).toEqual([{ id: "d1" }]);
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
    // 等在途的读—改—写收尾（只落后端、不碰 localStorage），不留到下一个用例
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    readSpy.mockRestore();
    writeSpy.mockRestore();
  });

  it("CM-U8 旧键合并：新键没有、裸渠道id旧键有——并进新键、旧键清成空数组；已并过的渠道不再重并", async () => {
    backend.custom.set("zhipu", [{ id: "o1" }, { id: "o2" }]); // 老版本下拉记忆落在旧键
    const { result } = renderHook(() => useCodexCustomModels("zhipu"));
    await waitFor(() => expect(result.current).toEqual(["o1", "o2"]));
    // 先并进新键，再把旧键清掉（无删除命令，空数组 = 清掉）
    expect(callsOf("channel_custom_models_set")).toEqual([
      { agentId: "codex", channelKey: "codex:zhipu", models: [{ id: "o1" }, { id: "o2" }] },
      { agentId: "codex", channelKey: "zhipu", models: [] },
    ]);
    expect(backend.custom.get("codex:zhipu")).toEqual([{ id: "o1" }, { id: "o2" }]);
    expect(backend.custom.get("zhipu")).toEqual([]);
    // 渠道已入内存仓库：再次挂载先画缓存，后台对账只读——旧键已清空，不再发合并写
    const second = renderHook(() => useCodexCustomModels("zhipu"));
    expect(second.result.current).toEqual(["o1", "o2"]);
    expect(callsOf("channel_custom_models_set")).toHaveLength(2);
    // 等在途的对账收尾，不把内存更新留到下一个用例
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(callsOf("channel_custom_models_set")).toHaveLength(2); // 对账没有追加写
  });

  it("CM-U9 两边都有：新键条目原样保留在前（面板写的字段不丢），旧键按 id 去重追加，旧键清掉——老数据不丢", async () => {
    backend.custom.set(storedKeyOf("zhipu"), [{ id: "p1", name: "P1", contextWindow: 128000 }]);
    backend.custom.set("zhipu", [{ id: "o1" }, { id: "p1" }]); // p1 两边都有：不重复
    const { result } = renderHook(() => useCodexCustomModels("zhipu"));
    await waitFor(() => expect(result.current).toEqual(["p1", "o1"]));
    expect(backend.custom.get("codex:zhipu")).toEqual([
      { id: "p1", name: "P1", contextWindow: 128000 },
      { id: "o1" },
    ]);
    expect(backend.custom.get("zhipu")).toEqual([]);
  });

  it("CM-U10 一份清单两处可见：面板加的模型（codex:<id> 键）下拉里看得到，下拉加的模型落同一个键", async () => {
    // 渠道面板「手动模型」按 codex:<渠道id> 落库（ThirdPartyChannelPanel 的键）
    backend.custom.set(storedKeyOf("zhipu"), [{ id: "panel-model" }]);
    const { result } = renderHook(() => useCodexCustomModels("zhipu"));
    await waitFor(() => expect(result.current).toEqual(["panel-model"]));
    // 下拉自由输入记住的模型写同一个键 → 面板下次读到
    act(() => rememberCodexCustomModel("zhipu", "dropdown-model"));
    expect(result.current).toEqual(["panel-model", "dropdown-model"]);
    await waitFor(() => {
      const setCalls = callsOf("channel_custom_models_set");
      expect(setCalls[setCalls.length - 1]).toEqual({
        agentId: "codex",
        channelKey: "codex:zhipu",
        models: [{ id: "panel-model" }, { id: "dropdown-model" }],
      });
    });
    expect(backend.custom.get("codex:zhipu")).toEqual([{ id: "panel-model" }, { id: "dropdown-model" }]);
  });

  it("CM-N1 下拉追加只动自己那条：面板先写进共用键的 name/baseUrl/cost 条目原样保留，新条目追加在最后", async () => {
    // 面板按完整 PiModelEntry 落库（ThirdPartyChannelPanel 的 persistCustom）
    const panelEntry = {
      id: "panel-1",
      name: "面板一",
      baseUrl: "https://panel.example.com/v1",
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    };
    backend.custom.set(storedKeyOf("direct"), [panelEntry]);
    const { result } = renderHook(() => useCodexCustomModels("direct"));
    await waitFor(() => expect(result.current).toEqual(["panel-1"]));
    act(() => rememberCodexCustomModel("direct", "dropdown-1"));
    expect(result.current).toEqual(["panel-1", "dropdown-1"]); // 乐观更新
    await waitFor(() =>
      expect(backend.custom.get(storedKeyOf("direct"))).toEqual([panelEntry, { id: "dropdown-1" }]),
    );
  });

  it("CM-N2 下拉删除只少目标那条：其余条目连同字段在写回的后端清单里原样不动", async () => {
    backend.custom.set(storedKeyOf("direct"), [
      { id: "keep-1", name: "留一", contextWindow: 128000 },
      { id: "gone-1", name: "删我" },
      { id: "keep-2", baseUrl: "https://keep.example.com" },
    ]);
    const { result } = renderHook(() => useCodexCustomModels("direct"));
    await waitFor(() => expect(result.current).toEqual(["keep-1", "gone-1", "keep-2"]));
    act(() => removeCodexCustomModel("direct", "gone-1"));
    expect(result.current).toEqual(["keep-1", "keep-2"]); // 乐观更新
    await waitFor(() =>
      expect(backend.custom.get(storedKeyOf("direct"))).toEqual([
        { id: "keep-1", name: "留一", contextWindow: 128000 },
        { id: "keep-2", baseUrl: "https://keep.example.com" },
      ]),
    );
  });

  it("CM-N3 连着加两个（第一次写没完成就发第二个）：写排队串行——后一次读到前一次刚写的，最终两个都在", async () => {
    backend.getDelayMs = 30; // 把读拖慢，制造「写还在途」的窗口
    const { result } = renderHook(() => useCodexCustomModels("direct"));
    await waitFor(() => expect(result.current).toEqual([]));
    act(() => rememberCodexCustomModel("direct", "m1"));
    act(() => rememberCodexCustomModel("direct", "m2"));
    expect(result.current).toEqual(["m1", "m2"]); // 界面先乐观变
    expect(callsOf("channel_custom_models_set")).toEqual([]); // 第一次写还在途
    await waitFor(() =>
      expect(backend.custom.get(storedKeyOf("direct"))).toEqual([{ id: "m1" }, { id: "m2" }]),
    );
    // 第二次写的整组清单里有 m1：它读到的是第一次刚落库的清单（串行的证据）
    expect(callsOf("channel_custom_models_set")).toEqual([
      { agentId: "codex", channelKey: "codex:direct", models: [{ id: "m1" }] },
      { agentId: "codex", channelKey: "codex:direct", models: [{ id: "m1" }, { id: "m2" }] },
    ]);
  });

  it("CM-N4 已缓存的渠道再挂载时后台对一次账：面板后来加的模型不重启就能读到，对账是只读的", async () => {
    backend.custom.set(storedKeyOf("direct"), [{ id: "a" }]);
    const first = renderHook(() => useCodexCustomModels("direct"));
    await waitFor(() => expect(first.result.current).toEqual(["a"]));
    act(() => first.unmount());
    // 下拉不挂载的期间，面板往共用键加了一条（带字段）
    backend.custom.set(storedKeyOf("direct"), [{ id: "a" }, { id: "b", name: "B" }]);
    const second = renderHook(() => useCodexCustomModels("direct"));
    expect(second.result.current).toEqual(["a"]); // 先照旧显示缓存
    await waitFor(() => expect(second.result.current).toEqual(["a", "b"])); // 对账后重画
    expect(backend.custom.get(storedKeyOf("direct"))).toEqual([{ id: "a" }, { id: "b", name: "B" }]);
  });

  it("CM-N5 读或写失败：内存退回这次改动之前的清单、不抛到界面；恢复后再次增删正常落库", async () => {
    backend.custom.set(storedKeyOf("direct"), [{ id: "p1", name: "P1" }]);
    const { result } = renderHook(() => useCodexCustomModels("direct"));
    await waitFor(() => expect(result.current).toEqual(["p1"]));
    // 写失败（set 抛错）：乐观加上的条目回滚掉
    backend.failSetChannels.add(storedKeyOf("direct"));
    act(() => rememberCodexCustomModel("direct", "m1"));
    expect(result.current).toEqual(["p1", "m1"]); // 先乐观变
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current).toEqual(["p1"]); // 退回改动之前
    expect(backend.custom.get(storedKeyOf("direct"))).toEqual([{ id: "p1", name: "P1" }]);
    // 读失败（get 抛错）：乐观删掉的条目同样回滚回来
    backend.failSetChannels.clear();
    act(() => rememberCodexCustomModel("direct", "m1"));
    await waitFor(() => expect(result.current).toEqual(["p1", "m1"]));
    backend.failGet = true;
    act(() => removeCodexCustomModel("direct", "m1"));
    expect(result.current).toEqual(["p1"]); // 先乐观变
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(result.current).toEqual(["p1", "m1"]); // 退回改动之前
    backend.failGet = false;
  });

  it("CM-N6 旧键合并：共用键已有条目的字段一个不丢，旧键条目带字段按 id 去重追加，旧键清掉", async () => {
    const panelEntry = { id: "p1", name: "P1", cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } };
    backend.custom.set(storedKeyOf("zhipu"), [panelEntry]);
    backend.custom.set("zhipu", [
      { id: "o1", name: "旧键一", baseUrl: "https://legacy.example.com" },
      { id: "p1" },
    ]);
    const { result } = renderHook(() => useCodexCustomModels("zhipu"));
    await waitFor(() => expect(result.current).toEqual(["p1", "o1"]));
    expect(backend.custom.get(storedKeyOf("zhipu"))).toEqual([
      panelEntry,
      { id: "o1", name: "旧键一", baseUrl: "https://legacy.example.com" },
    ]);
    expect(backend.custom.get("zhipu")).toEqual([]);
  });
});
