/** v0.9.1 需求6：PowerShell 工具配置页开关测试。
 *
 * 覆盖三点：
 * 1. toolCatalogFor 纯函数——powershell 仅进 Windows 目录，且排在末位；
 * 2. 组件渲染——Windows UA 出现 PowerShell 勾选项，非 Windows UA 不出现；
 * 3. 勾选保存——payload 的 defaultTools 含 powershell（未配置时从 pi 回退
 *    四件套起勾）；只读预设固定白名单不含 powershell。
 *
 * 模块级 PI_TOOL_CATALOG 在 import 时求值，Windows 用例须先改写
 * navigator.userAgent 再 vi.resetModules + 动态 import。 */
import i18n from "@/i18n";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { toolCatalogFor } from "./jishu-agent-settings";

vi.mock("@/agents", () => ({
  useAgent: () => ({
    manageAgentId: "jishu",
    manageAgent: { thinking_levels: ["off", "low", "high"] },
  }),
}));

const invokeCommandMock = vi.fn().mockResolvedValue(undefined);
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeCommandMock(...args),
}));

const WINDOWS_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";
const JSDOM_UA = window.navigator.userAgent;

function setUserAgent(value: string) {
  Object.defineProperty(window.navigator, "userAgent", { value, configurable: true });
}

async function renderBlock(agentConfig: Record<string, unknown> | null) {
  const { JishuAgentSettingsBlock } = await import("./jishu-agent-settings");
  render(
    <JishuAgentSettingsBlock
      agentConfig={agentConfig}
      onSaved={() => {}}
      onSaveStateChange={() => {}}
      registerSave={() => {}}
    />,
  );
}

describe("toolCatalogFor", () => {
  it("adds powershell to the Windows catalog only, after the built-in set", () => {
    const win = toolCatalogFor(true);
    const other = toolCatalogFor(false);
    expect(win).toEqual(["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"]);
    expect(other).toEqual(["read", "bash", "edit", "write", "grep", "find", "ls"]);
  });
});

describe("JishuAgentSettingsBlock powershell 开关", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("en");
  });
  beforeEach(() => {
    invokeCommandMock.mockClear();
    setUserAgent(JSDOM_UA);
    vi.resetModules();
  });

  it("shows the PowerShell checkbox on Windows", async () => {
    setUserAgent(WINDOWS_UA);
    await renderBlock({ defaultTools: null });
    expect(screen.getByLabelText("PowerShell")).toBeTruthy();
  });

  it("hides the PowerShell checkbox off Windows (pi throws there)", async () => {
    await renderBlock({ defaultTools: null });
    expect(screen.queryByLabelText("PowerShell")).toBeNull();
    expect(screen.getByLabelText("Bash")).toBeTruthy();
  });

  it("unset defaults to the all-tools preset; custom preset saves the checked subset", async () => {
    setUserAgent(WINDOWS_UA);
    const registered: Array<() => void> = [];
    const { JishuAgentSettingsBlock } = await import("./jishu-agent-settings");
    render(
      <JishuAgentSettingsBlock
        agentConfig={{ defaultTools: null }}
        onSaved={() => {}}
        onSaveStateChange={() => {}}
        registerSave={(fn) => registered.push(fn)}
      />,
    );
    // v0.9.1 需求13：未配置 → 预设=全部工具集，全部勾选（含 PowerShell）
    // 且固定不可编辑。
    const presetSelect = document.getElementById("jishu-tool-preset") as HTMLSelectElement;
    expect(presetSelect.value).toBe("all");
    const powershell = screen.getByLabelText("PowerShell") as HTMLInputElement;
    expect(powershell.checked).toBe(true);
    expect(powershell.disabled).toBe(true);

    // 切自定义预设 → 取消 write → 保存载荷为目录序全集去 write（含 powershell）。
    fireEvent.change(presetSelect, { target: { value: "custom" } });
    fireEvent.click(screen.getByLabelText("Write"));
    expect(registered.length).toBeGreaterThan(0);
    await registered[registered.length - 1]!();
    expect(invokeCommandMock).toHaveBeenCalledWith(
      "save_config",
      expect.objectContaining({
        agentId: "jishu",
        config: expect.objectContaining({
          defaultTools: ["read", "bash", "edit", "grep", "find", "ls", "powershell"],
        }),
      }),
    );
  });

  it("readonly preset whitelist excludes powershell", async () => {
    setUserAgent(WINDOWS_UA);
    const { JishuAgentSettingsBlock } = await import("./jishu-agent-settings");
    render(
      <JishuAgentSettingsBlock
        agentConfig={{ defaultTools: ["read", "grep", "find", "ls"] }}
        onSaved={() => {}}
        onSaveStateChange={() => {}}
        registerSave={() => {}}
      />,
    );
    // 只读预设勾选固定不可编辑，powershell 处于未勾选
    const powershell = screen.getByLabelText("PowerShell") as HTMLInputElement;
    expect(powershell.checked).toBe(false);
    expect(powershell.disabled).toBe(true);
    expect((screen.getByLabelText("Read") as HTMLInputElement).checked).toBe(true);
  });

  it("no longer has an agent-wide default thinking level (v0.10.0 需求6 装包后反馈第 4 条) and never writes that key", async () => {
    setUserAgent(WINDOWS_UA);
    const registered: Array<() => void> = [];
    const { JishuAgentSettingsBlock } = await import("./jishu-agent-settings");
    // 落盘里即使还留着旧的全局档位，这一页也不显示它。
    render(
      <JishuAgentSettingsBlock
        agentConfig={{ defaultTools: null, defaultThinkingLevel: "high" }}
        onSaved={() => {}}
        onSaveStateChange={() => {}}
        registerSave={(fn) => registered.push(fn)}
      />,
    );
    expect(document.getElementById("jishu-default-thinking")).toBeNull();
    expect(screen.queryByText("Thinking depth")).toBeNull();

    fireEvent.change(document.getElementById("jishu-tool-preset") as HTMLSelectElement, { target: { value: "custom" } });
    expect(registered.length).toBeGreaterThan(0);
    await registered[registered.length - 1]!();
    const save = invokeCommandMock.mock.calls.find((call) => call[0] === "save_config");
    expect(save).toBeDefined();
    const config = (save![1] as { config: Record<string, unknown> }).config;
    expect(Object.keys(config).sort()).toEqual(["compaction", "defaultTools", "retry"]);
  });
});

/** v0.10.1 需求1 C-4：行为页的「缓存保温」卡——保温模式三选一（pi 设置里的 cacheWarming）。
 *  没设过时显示 hub 的默认（只在生成时）；别的卡保存时不顺手写这个键；选了哪个就原样落盘；
 *  存的是不认识的值时按默认显示、不去动它。 */
describe("JishuAgentSettingsBlock 缓存保温（C-4）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("en");
  });
  beforeEach(() => {
    invokeCommandMock.mockClear();
    setUserAgent(JSDOM_UA);
    vi.resetModules();
  });

  const warmingSelect = () => document.getElementById("jishu-cache-warming") as HTMLSelectElement;
  async function renderAndSave(agentConfig: Record<string, unknown>, beforeSave?: () => void) {
    const registered: Array<() => void> = [];
    const { JishuAgentSettingsBlock } = await import("./jishu-agent-settings");
    render(
      <JishuAgentSettingsBlock
        agentConfig={agentConfig}
        onSaved={() => {}}
        onSaveStateChange={() => {}}
        registerSave={(fn) => registered.push(fn)}
      />,
    );
    beforeSave?.();
    // 改别的卡（工具预设）触发保存
    fireEvent.change(document.getElementById("jishu-tool-preset") as HTMLSelectElement, {
      target: { value: "custom" },
    });
    await registered[registered.length - 1]!();
    const save = invokeCommandMock.mock.calls.find((call) => call[0] === "save_config");
    expect(save).toBeDefined();
    return (save![1] as { config: Record<string, unknown> }).config;
  }

  it("CW-1 没设过时显示 hub 的默认「只在生成时」；别的卡保存时不顺手写这个键", async () => {
    const config = await renderAndSave({});
    expect(warmingSelect().value).toBe("streaming");
    expect(Object.prototype.hasOwnProperty.call(config, "cacheWarming")).toBe(false);
  });

  it("CW-2 选了哪个就原样落盘；「恢复默认」回到 hub 的默认，也照样落盘", async () => {
    const config = await renderAndSave({ cacheWarming: "off" }, () => {
      expect(warmingSelect().value).toBe("off");
      fireEvent.change(warmingSelect(), { target: { value: "idle" } });
    });
    expect(config.cacheWarming).toBe("idle");
    invokeCommandMock.mockClear();
    vi.resetModules();
    cleanup();
    const { JishuAgentSettingsBlock } = await import("./jishu-agent-settings");
    const registered: Array<() => void> = [];
    render(
      <JishuAgentSettingsBlock
        agentConfig={{ cacheWarming: "off" }}
        onSaved={() => {}}
        onSaveStateChange={() => {}}
        registerSave={(fn) => registered.push(fn)}
      />,
    );
    const card = document.querySelector("[data-cache-warming]") as HTMLElement;
    const reset = within(card).getByRole("button", { name: "Reset to default" });
    fireEvent.click(reset);
    expect(warmingSelect().value).toBe("streaming");
    await registered[registered.length - 1]!();
    const save = invokeCommandMock.mock.calls.find((call) => call[0] === "save_config");
    expect((save![1] as { config: Record<string, unknown> }).config.cacheWarming).toBe("streaming");
  });

  it("CW-3 存的是不认识的值：按默认显示，保存时不去动它", async () => {
    const config = await renderAndSave({ cacheWarming: "sometimes" });
    expect(warmingSelect().value).toBe("streaming");
    expect(Object.prototype.hasOwnProperty.call(config, "cacheWarming")).toBe(false);
  });

  it("CW-4 三个选项都在、各有名字", async () => {
    await renderBlock({});
    const options = Array.from(warmingSelect().options).map((o) => o.value);
    expect(options).toEqual(["off", "streaming", "idle"]);
  });

  /** 真机上出过的事（2026-12-08）：设置还没读出来的时候这张页就按「什么都没设」画着，这时改一下保温模式再点保存，
   *  页面把「重试」当成没设过写了个 null、把「初始工具集」写成了全集——存着的值被冲掉了。 */
  async function renderUnloaded(extra: Record<string, unknown> = {}) {
    const registered: Array<() => void> = [];
    const states: Array<{ dirty: boolean; saving: boolean }> = [];
    const { JishuAgentSettingsBlock } = await import("./jishu-agent-settings");
    render(
      <JishuAgentSettingsBlock
        agentConfig={null}
        onSaved={() => {}}
        onSaveStateChange={(state) => states.push(state)}
        registerSave={(fn) => registered.push(fn)}
        {...extra}
      />,
    );
    return { registered, states };
  }

  it("CW-5 设置还没读出来：不画可改的控件（只说在读），登记的保存按下去什么都不做", async () => {
    const { registered, states } = await renderUnloaded();
    // 需求27 批次03：读取期画行骨架（data-config-read="loading"），不再写「加载中 / Loading...」文字
    expect(document.querySelector('[data-config-read="loading"] [data-slot="skeleton"]')).toBeTruthy();
    expect(screen.queryByText("Loading...")).toBeNull();
    expect(document.getElementById("jishu-cache-warming")).toBeNull();
    expect(document.getElementById("jishu-tool-preset")).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(registered.length).toBeGreaterThan(0);
    await registered[registered.length - 1]!();
    expect(invokeCommandMock).not.toHaveBeenCalled();
    expect(states.length).toBeGreaterThan(0);
    expect(states.every((state) => state.dirty === false)).toBe(true);
  });

  it("CW-6 设置没读出来（读失败了）：说出来、给一个重试钮，照样不画可改的控件", async () => {
    const onRetry = vi.fn();
    const { registered } = await renderUnloaded({ configState: "failed", onRetry });
    expect(screen.getByText("Failed to load configuration")).toBeTruthy();
    expect(document.getElementById("jishu-cache-warming")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    await registered[registered.length - 1]!();
    expect(invokeCommandMock).not.toHaveBeenCalled();
  });

  it("CW-7 读出来之后控件才出现，并且显示的是存着的值", async () => {
    const { JishuAgentSettingsBlock } = await import("./jishu-agent-settings");
    const { rerender } = render(
      <JishuAgentSettingsBlock
        agentConfig={null}
        configState="loading"
        onSaved={() => {}}
        onSaveStateChange={() => {}}
        registerSave={() => {}}
      />,
    );
    expect(document.getElementById("jishu-cache-warming")).toBeNull();
    rerender(
      <JishuAgentSettingsBlock
        agentConfig={{ cacheWarming: "idle", retry: { maxRetries: 7 }, defaultTools: ["read"] }}
        configState="ready"
        onSaved={() => {}}
        onSaveStateChange={() => {}}
        registerSave={() => {}}
      />,
    );
    expect(warmingSelect().value).toBe("idle");
    expect((document.getElementById("jishu-tool-preset") as HTMLSelectElement).value).toBe("custom");
    // 「最大重试次数」那个输入框（它的标签没有和输入框关联，按占位文字找）
    expect((document.querySelector('input[placeholder="10"]') as HTMLInputElement).value).toBe("7");
  });

  it("CW-8 宿主页把「读到了没有」和重试交给行为页（源码守卫：少传一个，读失败时就只剩一句永远的在读）", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const host = readFileSync(join(__dirname, "..", "..", "agents", "config-pages", "model-store.tsx"), "utf-8");
    const block = host.slice(host.indexOf("<JishuAgentSettingsBlock"));
    expect(block.slice(0, 400)).toContain("configState={agentConfigState}");
    expect(block.slice(0, 400)).toContain("onRetry={() => void refetchAgentConfig()}");
    // 有数据就算读到了（保存后的重读不把页面闪回「在读」），没数据才分失败 / 在读
    expect(host).toContain('agentConfig ? "ready" : agentConfigError ? "failed" : "loading"');
  });
});

/** v0.10.1 需求1 D11 甲：「缓存保温」卡下面的四个提示开关（pi 设置里的 notices.*）。默认都关（和引擎
 *  一样）；没碰过的不写这个键；勾了哪个原样落盘（四个键一起写，没勾的是 false）；存的值不是布尔的
 *  按没勾显示；读出来之前不画。 */
describe("JishuAgentSettingsBlock 花费与损失提示（D11 甲）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("en");
  });
  beforeEach(() => {
    invokeCommandMock.mockClear();
    setUserAgent(JSDOM_UA);
    vi.resetModules();
  });

  const KEYS = ["cacheMisses", "cacheWarming", "compactionCosts", "reasoningDrops"] as const;
  const box = (key: (typeof KEYS)[number]) => document.getElementById(`jishu-notice-${key}`) as HTMLInputElement;
  async function renderAndSave(agentConfig: Record<string, unknown>, beforeSave?: () => void) {
    const registered: Array<() => Promise<void> | void> = [];
    const { JishuAgentSettingsBlock } = await import("./jishu-agent-settings");
    render(
      <JishuAgentSettingsBlock
        agentConfig={agentConfig}
        onSaved={() => {}}
        onSaveStateChange={() => {}}
        registerSave={(fn) => registered.push(fn)}
      />,
    );
    beforeSave?.();
    // 改别的卡（工具预设）触发保存
    fireEvent.change(document.getElementById("jishu-tool-preset") as HTMLSelectElement, {
      target: { value: "custom" },
    });
    await registered[registered.length - 1]!();
    const save = invokeCommandMock.mock.calls.find((call) => call[0] === "save_config");
    expect(save).toBeDefined();
    return (save![1] as { config: Record<string, unknown> }).config;
  }

  it("NS-1 没设过时四个都不勾、各有名字；别的卡保存时不顺手写这个键", async () => {
    const config = await renderAndSave({}, () => {
      for (const key of KEYS) expect(box(key).checked).toBe(false);
      expect(screen.getByLabelText("Cache miss notices")).toBe(box("cacheMisses"));
      expect(screen.getByLabelText("Show warming cost")).toBe(box("cacheWarming"));
      expect(screen.getByLabelText("Show compaction cost")).toBe(box("compactionCosts"));
      expect(screen.getByLabelText("Reasoning drop notices")).toBe(box("reasoningDrops"));
      // 四个开关排在「缓存保温」这张卡里
      expect(document.querySelector("[data-cache-warming]")?.contains(box("cacheMisses"))).toBe(true);
    });
    expect(Object.prototype.hasOwnProperty.call(config, "notices")).toBe(false);
  });

  it("NS-2 勾了的落盘：四个键一起写，没勾的是 false", async () => {
    const config = await renderAndSave({ notices: { cacheMisses: true } }, () => {
      expect(box("cacheMisses").checked).toBe(true);
      fireEvent.click(box("compactionCosts"));
    });
    expect(config.notices).toEqual({ cacheMisses: true, cacheWarming: false, compactionCosts: true, reasoningDrops: false });
  });

  it("NS-3 存的值不是布尔时按没勾显示；不碰它就不写这个键", async () => {
    const config = await renderAndSave({ notices: { cacheMisses: "yes", compactionCosts: 1 } }, () => {
      expect(box("cacheMisses").checked).toBe(false);
      expect(box("compactionCosts").checked).toBe(false);
    });
    expect(config.notices).toBeUndefined();
  });

  it("NS-4 勾了又取消、回到存着的样时不写这个键", async () => {
    const config = await renderAndSave({}, () => {
      fireEvent.click(box("cacheWarming"));
      fireEvent.click(box("cacheWarming"));
    });
    expect(Object.prototype.hasOwnProperty.call(config, "notices")).toBe(false);
  });

  it("NS-5 读出来之前不画；读出来之后显示存着的值", async () => {
    const { JishuAgentSettingsBlock } = await import("./jishu-agent-settings");
    const { rerender } = render(
      <JishuAgentSettingsBlock agentConfig={null} configState="loading" onSaved={() => {}} onSaveStateChange={() => {}} registerSave={() => {}} />,
    );
    expect(document.getElementById("jishu-notice-cacheMisses")).toBeNull();
    rerender(
      <JishuAgentSettingsBlock
        agentConfig={{ notices: { cacheMisses: true, reasoningDrops: true } }}
        configState="ready"
        onSaved={() => {}}
        onSaveStateChange={() => {}}
        registerSave={() => {}}
      />,
    );
    expect(box("cacheMisses").checked).toBe(true);
    expect(box("cacheWarming").checked).toBe(false);
    expect(box("compactionCosts").checked).toBe(false);
    expect(box("reasoningDrops").checked).toBe(true);
  });
});
