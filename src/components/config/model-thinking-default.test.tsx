/**
 * 按模型的默认思考深度（v0.10.0 需求6 装包后反馈第 4 条，用户：「模型默认思考等级设置，不应该在
 * agent 统一的设置中，应该在添加模型的位置按不同模型进行设置」）。
 * 经真实的模型设置页操作（渠道详情的模型列表），断言落在发给后端的命令与入参上。
 * 用例：需求6 tests/06-测试清单.md §五 TL-U1 ~ TL-U17（TL-U11 ~ TL-U16 是评审修复轮补的，TL-U17 是判别力对照时补的）。
 */
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ModelManager } from "./model-manager";
import { ModelThinkingDefaultSelect, useModelThinkingDefaults } from "./model-thinking-default";

const { invokeMock, store } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  store: {
    /** 磁盘上的「渠道/模型 id」→ 档位。 */
    thinking: {} as Record<string, string>,
    /** 让读取失败。 */
    failRead: "",
    /** 让写入失败。 */
    failSet: "",
  },
}));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ manageAgentId: "jishu-self", agents: [] }),
}));

const LEVELS_OF_GLM = ["off", "minimal", "low", "medium", "high"];
const READ_ERROR = "settings.json: 第 3 行不是合法的 JSON";

function installBackend() {
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
    switch (cmd) {
      case "get_models_config":
        return {
          providers: {
            zhipu: {
              name: "智谱",
              baseUrl: "https://example.invalid",
              api: "anthropic-messages",
              apiKey: "k",
              models: [
                { id: "glm-5.3", reasoning: true, contextWindow: 200000, maxTokens: 8192, input: ["text"] },
                { id: "glm-5.3-flash", reasoning: false, input: ["text"] },
              ],
            },
          },
        };
      case "get_active":
        return { provider: "zhipu", model: "glm-5.3" };
      case "get_model_thinking_levels":
        if (store.failRead) throw store.failRead;
        return { ...store.thinking };
      case "set_model_thinking_level":
        if (store.failSet) throw store.failSet;
        if (typeof args.level === "string") store.thinking[`${args.provider}/${args.model}`] = args.level;
        else delete store.thinking[`${args.provider}/${args.model}`];
        return null;
      case "model_visibility_list":
        return {};
      case "channel_models_stored":
        return null;
      case "channel_models_probe_and_store":
        return { supported: false, models: [], endpoint: "", error: null };
      case "channel_custom_models_get":
        return ["glm-5.3"];
      default:
        return null;
    }
  });
}

const argsOf = (cmd: string) => invokeMock.mock.calls.filter((call) => call[0] === cmd).map((call) => call[1]);
const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

beforeEach(() => {
  store.thinking = {};
  store.failRead = "";
  store.failSet = "";
  installBackend();
});

describe("useModelThinkingDefaults", () => {
  it("TL-U1 读到整张表（「渠道/模型 id」→ 档位）", async () => {
    store.thinking = { "zhipu/glm-5.3": "high" };
    const { result } = renderHook(() => useModelThinkingDefaults("jishu-self", true));
    await waitFor(() => expect(result.current.defaults).toEqual({ "zhipu/glm-5.3": "high" }));
    expect(argsOf("get_model_thinking_levels")).toEqual([{ agentId: "jishu-self" }]);
    expect(result.current.error).toBeNull();
    expect(result.current.loadError).toBeNull();
  });

  it("TL-U1b 这个智能体没有声明这个设置：不发读命令，defaults 是 null，之后也不给写", async () => {
    const { result } = renderHook(() => useModelThinkingDefaults("jishu-self", false));
    await flush();
    expect(argsOf("get_model_thinking_levels")).toEqual([]);
    expect(result.current.defaults).toBeNull();
    expect(result.current.loadError).toBeNull();
    await act(async () => {
      await result.current.set("zhipu", "glm-5.3", "high");
      await result.current.forget("zhipu", "glm-5.3");
    });
    expect(argsOf("set_model_thinking_level")).toEqual([]);
  });

  it("TL-U2 设一档：立刻显示，再发命令（入参是渠道、模型、档位）；选回「默认」：删掉这条，命令里档位是 null", async () => {
    const { result } = renderHook(() => useModelThinkingDefaults("jishu-self", true));
    await waitFor(() => expect(result.current.defaults).toEqual({}));
    await act(async () => {
      await result.current.set("zhipu", "glm-5.3", "high");
    });
    expect(result.current.defaults).toEqual({ "zhipu/glm-5.3": "high" });
    expect(argsOf("set_model_thinking_level")).toEqual([{ agentId: "jishu-self", provider: "zhipu", model: "glm-5.3", level: "high" }]);
    // 只动这一个模型。
    await act(async () => {
      await result.current.set("zhipu", "glm-5.4", "low");
    });
    expect(result.current.defaults).toEqual({ "zhipu/glm-5.3": "high", "zhipu/glm-5.4": "low" });
    await act(async () => {
      await result.current.set("zhipu", "glm-5.3", null);
    });
    expect(result.current.defaults).toEqual({ "zhipu/glm-5.4": "low" });
    expect(argsOf("set_model_thinking_level")[2]).toEqual({ agentId: "jishu-self", provider: "zhipu", model: "glm-5.3", level: null });
  });

  it("TL-U3 写失败：报出原因，下拉撤回到原来的值（不留「看起来设上了」）", async () => {
    store.thinking = { "zhipu/glm-5.3": "low" };
    store.failSet = "不认识的思考档位：ultra";
    const { result } = renderHook(() => useModelThinkingDefaults("jishu-self", true));
    await waitFor(() => expect(result.current.defaults).toEqual({ "zhipu/glm-5.3": "low" }));
    await act(async () => {
      await result.current.set("zhipu", "glm-5.3", "ultra");
    });
    expect(result.current.defaults).toEqual({ "zhipu/glm-5.3": "low" });
    expect(result.current.error).toBe("不认识的思考档位：ultra");
    // 只撤回出事的那个条目：不整表重读（重读会把别的模型正在保存的值冲掉）。
    expect(argsOf("get_model_thinking_levels")).toHaveLength(1);
    act(() => result.current.clearError());
    expect(result.current.error).toBeNull();
  });

  it("TL-U12 一个模型写失败时，另一个模型正在保存的值不被冲掉", async () => {
    const installed = invokeMock.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let writes = 0;
    let reads = 0;
    invokeMock.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === "get_model_thinking_levels") {
        reads += 1;
        const snapshot = { ...store.thinking };
        // 第 2 次读（整表重读）故意很慢，读到的是调用那一刻的磁盘表——那时 glm-5.4 还没写进去。
        if (reads === 2) await gate;
        return snapshot;
      }
      if (cmd === "set_model_thinking_level") {
        writes += 1;
        if (writes === 1) throw "不认识的思考档位：ultra";
        await gate;
        if (typeof args.level === "string") store.thinking[`${args.provider}/${args.model}`] = args.level;
        return null;
      }
      return installed(cmd, args);
    });
    const { result } = renderHook(() => useModelThinkingDefaults("jishu-self", true));
    await waitFor(() => expect(result.current.defaults).toEqual({}));
    await act(async () => {
      await result.current.set("zhipu", "glm-5.3", "ultra");
    });
    expect(result.current.error).toBe("不认识的思考档位：ultra");
    let second!: Promise<void>;
    act(() => {
      second = result.current.set("zhipu", "glm-5.4", "low");
    });
    expect(result.current.defaults).toEqual({ "zhipu/glm-5.4": "low" });
    await act(async () => {
      release();
      await second;
    });
    expect(result.current.defaults).toEqual({ "zhipu/glm-5.4": "low" });
    expect(store.thinking).toEqual({ "zhipu/glm-5.4": "low" });
    expect(reads).toBe(1);
  });

  it("TL-U17 同一个模型连着改两次：前一次写失败回来的时候，不撤回后一次的值", async () => {
    const installed = invokeMock.getMockImplementation()!;
    let failFirst = true;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    invokeMock.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd !== "set_model_thinking_level") return installed(cmd, args);
      const isFirst = failFirst;
      failFirst = false;
      // 两次写入都压着，等放行；第一次放行后才失败（那时第二次已经在途）。
      await gate;
      if (isFirst) throw "设置文件被别的程序占着";
      if (typeof args.level === "string") store.thinking[`${args.provider}/${args.model}`] = args.level;
      return null;
    });
    const { result } = renderHook(() => useModelThinkingDefaults("jishu-self", true));
    await waitFor(() => expect(result.current.defaults).toEqual({}));
    let firstWrite!: Promise<void>;
    let secondWrite!: Promise<void>;
    act(() => {
      firstWrite = result.current.set("zhipu", "glm-5.3", "ultra");
    });
    act(() => {
      secondWrite = result.current.set("zhipu", "glm-5.3", "high");
    });
    expect(result.current.defaults).toEqual({ "zhipu/glm-5.3": "high" });
    await act(async () => {
      release();
      await Promise.all([firstWrite, secondWrite]);
    });
    // 后一次的值留住；前一次的失败也不冒出来（它已经过时了）。
    expect(result.current.defaults).toEqual({ "zhipu/glm-5.3": "high" });
    expect(result.current.error).toBeNull();
    expect(store.thinking).toEqual({ "zhipu/glm-5.3": "high" });
  });

  it("TL-U13 清掉一个模型的条目：没设过的不发命令；设过的发一次删除，列表里同步没了", async () => {
    store.thinking = { "zhipu/glm-5.3": "high" };
    const { result } = renderHook(() => useModelThinkingDefaults("jishu-self", true));
    await waitFor(() => expect(result.current.defaults).toEqual({ "zhipu/glm-5.3": "high" }));
    await act(async () => {
      await result.current.forget("zhipu", "glm-5.4");
    });
    expect(argsOf("set_model_thinking_level")).toEqual([]);
    await act(async () => {
      await result.current.forget("zhipu", "glm-5.3");
    });
    expect(argsOf("set_model_thinking_level")).toEqual([{ agentId: "jishu-self", provider: "zhipu", model: "glm-5.3", level: null }]);
    expect(result.current.defaults).toEqual({});
  });

  it("TL-U11 读失败：说一声原因（不当作「没有这个设置」）、不给写；重试成功后恢复", async () => {
    store.failRead = READ_ERROR;
    const { result } = renderHook(() => useModelThinkingDefaults("jishu-self", true));
    await waitFor(() => expect(result.current.loadError).toBe(READ_ERROR));
    expect(result.current.defaults).toBeNull();
    await act(async () => {
      await result.current.set("zhipu", "glm-5.3", "high");
    });
    expect(argsOf("set_model_thinking_level")).toEqual([]);
    store.failRead = "";
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.defaults).toEqual({}));
    expect(result.current.loadError).toBeNull();
    expect(argsOf("get_model_thinking_levels")).toHaveLength(2);
  });
});

describe("ModelThinkingDefaultSelect", () => {
  it("TL-U4 选项 = 这个模型支持的档位 + 「默认」；没设时显示「默认」；设了显示那一档", () => {
    const { rerender } = render(<ModelThinkingDefaultSelect modelId="glm-5.3" value={undefined} supported={LEVELS_OF_GLM} onChange={() => {}} />);
    const select = screen.getByRole("combobox", { name: "思考深度：glm-5.3" }) as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(["默认", "关闭", "极简", "低", "中", "高"]);
    expect(select.value).toBe("");
    rerender(<ModelThinkingDefaultSelect modelId="glm-5.3" value="high" supported={LEVELS_OF_GLM} onChange={() => {}} />);
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("high");
  });

  it("存的档位这个模型现在不支持了：如实列出来并标明，不偷偷换成别的", () => {
    render(<ModelThinkingDefaultSelect modelId="glm-5.3" value="max" supported={LEVELS_OF_GLM} onChange={() => {}} />);
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    expect(select.value).toBe("max");
    expect(select.selectedOptions[0].textContent).toBe("最大（此模型不支持）");
  });

  it("TL-U5 选一档 → onChange(档位)；选回「默认」→ onChange(null)", () => {
    const onChange = vi.fn();
    render(<ModelThinkingDefaultSelect modelId="glm-5.3" value="high" supported={LEVELS_OF_GLM} onChange={onChange} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "low" } });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "" } });
    expect(onChange.mock.calls).toEqual([["low"], [null]]);
  });
});

/** 模型设置页：渠道详情自动落在激活渠道上。`supported` = 智能体在配置面上声明没声明这个设置。 */
async function renderManager(supported = true) {
  render(<ModelManager supportsModelThinkingLevel={supported} />);
  await screen.findByText("glm-5.3-flash", { selector: "li span.font-mono" });
}

const rowOf = (modelId: string) => document.querySelector(`[data-model-thinking-default="${modelId}"] select`) as HTMLSelectElement | null;
const HINT = /每个模型新开会话时默认用的思考深度/;

describe("模型设置页：按模型设默认思考深度", () => {
  it("TL-U6 推理模型的行上有「思考深度」下拉（非推理模型没有）；选「高」→ 写的是这个渠道的这个模型，下拉立刻显示「高」", async () => {
    await renderManager();
    await waitFor(() => expect(rowOf("glm-5.3")).not.toBeNull());
    expect(rowOf("glm-5.3-flash")).toBeNull();
    expect(screen.getByText(HINT)).toBeInTheDocument();
    expect(rowOf("glm-5.3")!.value).toBe("");

    fireEvent.change(rowOf("glm-5.3")!, { target: { value: "high" } });
    expect(rowOf("glm-5.3")!.value).toBe("high");
    await waitFor(() =>
      expect(argsOf("set_model_thinking_level")).toEqual([{ agentId: "jishu-self", provider: "zhipu", model: "glm-5.3", level: "high" }]),
    );
    expect(store.thinking).toEqual({ "zhipu/glm-5.3": "high" });

    // 选回「默认」：删掉这条。
    fireEvent.change(rowOf("glm-5.3")!, { target: { value: "" } });
    await waitFor(() =>
      expect(argsOf("set_model_thinking_level")[1]).toEqual({ agentId: "jishu-self", provider: "zhipu", model: "glm-5.3", level: null }),
    );
    expect(store.thinking).toEqual({});
    // 全程只动默认档位这一个键：不改模型库、不改激活模型、不改行为设置。
    expect(argsOf("set_models_config")).toEqual([]);
    expect(argsOf("set_active")).toEqual([]);
    expect(argsOf("save_config")).toEqual([]);
  });

  it("TL-U7 磁盘上已有的档位：进页面就显示在那个模型的下拉上（没设的模型显示「默认」）", async () => {
    store.thinking = { "zhipu/glm-5.3": "low" };
    await renderManager();
    await waitFor(() => expect(rowOf("glm-5.3")?.value).toBe("low"));
  });

  it("TL-U8 读失败：模型行上没有下拉，也没有那句说明", async () => {
    store.failRead = READ_ERROR;
    await renderManager();
    expect(await screen.findByText(/各模型的思考深度读不出来：/)).toBeInTheDocument();
    expect(document.querySelector("[data-model-thinking-default]")).toBeNull();
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it("TL-U14 智能体没有声明这个设置：模型行上没有下拉、没有说明，也不发读命令", async () => {
    await renderManager(false);
    await flush();
    expect(document.querySelector("[data-model-thinking-default]")).toBeNull();
    expect(screen.queryByText(HINT)).toBeNull();
    expect(screen.queryByText(/各模型的思考深度读不出来：/)).toBeNull();
    expect(argsOf("get_model_thinking_levels")).toEqual([]);
  });

  it("TL-U15 页面上读失败：列表下面说一声原因和「重试」；点重试读到了就出下拉", async () => {
    store.failRead = READ_ERROR;
    await renderManager();
    const notice = await screen.findByText(/各模型的思考深度读不出来：/);
    expect(notice).toHaveTextContent(READ_ERROR);
    store.failRead = "";
    fireEvent.click(within(notice).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(rowOf("glm-5.3")).not.toBeNull());
    expect(screen.queryByText(/各模型的思考深度读不出来：/)).toBeNull();
    expect(argsOf("get_model_thinking_levels")).toHaveLength(2);
  });

  it("TL-U9 写失败：列表下面说一声没保存上，下拉回到原来的值", async () => {
    store.thinking = { "zhipu/glm-5.3": "low" };
    store.failSet = "所选的项目范围里没有可用的项目";
    await renderManager();
    await waitFor(() => expect(rowOf("glm-5.3")?.value).toBe("low"));
    fireEvent.change(rowOf("glm-5.3")!, { target: { value: "high" } });
    expect(await screen.findByText("思考深度没保存上：所选的项目范围里没有可用的项目")).toBeInTheDocument();
    await waitFor(() => expect(rowOf("glm-5.3")?.value).toBe("low"));
  });

  it("TL-U10 删除模型：模型库写成功之后才清它的默认思考深度", async () => {
    store.thinking = { "zhipu/glm-5.3": "high" };
    await renderManager();
    await waitFor(() => expect(rowOf("glm-5.3")?.value).toBe("high"));
    // 模型行里的删除钮（左栏渠道上也有一个删除，按行圈定）。
    const row = rowOf("glm-5.3")!.closest("li") as HTMLElement;
    fireEvent.click(within(row).getByTitle("删除"));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "确认" }));
    await waitFor(() =>
      expect(argsOf("set_model_thinking_level")).toContainEqual({ agentId: "jishu-self", provider: "zhipu", model: "glm-5.3", level: null }),
    );
    const order = invokeMock.mock.calls.map((call) => call[0]);
    expect(order.indexOf("set_models_config")).toBeLessThan(order.lastIndexOf("set_model_thinking_level"));
    expect(store.thinking).toEqual({});
  });

  it("TL-U16 删除没设过默认思考深度的模型：不发清掉它的命令", async () => {
    await renderManager();
    await waitFor(() => expect(rowOf("glm-5.3")).not.toBeNull());
    const row = rowOf("glm-5.3")!.closest("li") as HTMLElement;
    fireEvent.click(within(row).getByTitle("删除"));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "确认" }));
    await waitFor(() => expect(argsOf("set_models_config")).toHaveLength(1));
    await flush();
    expect(argsOf("set_model_thinking_level")).toEqual([]);
  });
});
