/**
 * v0.10.0 一页纸批注第 5 条：任务指挥台的可配置项放到插件中心——新增一个「核心引擎」的内置插件。
 * 用户原话：「任务指挥台这些可配置项都放到插件中心（需要增加一个核心引擎的内置插件）」「可设置项包括：
 * 卡主时间、自动处理次数、是否默认直接执行（默认是否勾选）等」。
 *
 * 页面级：真实的插件中心页 + 后端替身。核对的是卡在哪、能不能关、「设置」里有哪些项、保存发什么。
 * 键与 Rust `settings.rs` 的对应由那边的守卫测试钉着（`frontend_descriptor_declares_exactly_these_keys`）。
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

const listenMock = vi.hoisted(() => vi.fn<(event: string, handler: (e: unknown) => void) => Promise<() => void>>());
listenMock.mockResolvedValue(() => () => {});
vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: Parameters<typeof listenMock>) => listenMock(...args),
}));

import { AgentProvider } from "@/agents";
import { __resetConfigCacheForTest } from "@/features/session-kernel/plugins/config-plane";
import { PluginsPage } from "./plugins-page";

/** 后端清单里「任务指挥台」这一条（`builtin_session_plugin_specs` 给的形状：核心件、开着）。 */
const COMMAND_CENTER = {
  id: "session.command-center",
  display_name: "任务指挥台",
  description: "把目标拆成步骤、分派给智能体执行并看护到底",
  kind: "session",
  version: "0.10.0",
  source_path: null,
  core: true,
  enabled: true,
  has_mcp: false,
  has_panel: false,
  has_skill: false,
  has_pi_extension: false,
  panel: null,
  system: true,
  icon: null,
  composed: false,
  has_pipeline: false,
  category: "core",
  form: null,
};

/** 「任务指挥台」卡的七个设置项（键 = 存进 plugins-config.json 的名字，顺序 = 表单里的先后）。 */
const KEYS = [
  "stuckThresholdMinutes",
  "maxAutoHandles",
  "maxParallelSteps",
  "autoRunDefault",
  "defaultTier",
  "autoRetryAfterRestart",
  "dispatchTimeoutSecs",
];

function setup(saved: Record<string, unknown> = {}) {
  invokeCommand.mockReset();
  invokeCommand.mockImplementation((cmd: string) => {
    switch (cmd) {
      case "plugin_list":
        return Promise.resolve({ plugins: [COMMAND_CENTER], manifest_errors: [] });
      case "plugin_config_get_all":
        return Promise.resolve(saved);
      case "mcp_plugin_health":
        return Promise.resolve({ available: false, plugins: [] });
      case "pi_package_installed_versions":
      case "skillhub_installed":
        return Promise.resolve({});
      default:
        return Promise.resolve(null);
    }
  });
}

const callsOf = (cmd: string) => invokeCommand.mock.calls.filter(([c]) => c === cmd);

const cardOf = (name: string) => screen.getByText(name).closest("[class*='rounded']") as HTMLElement;
const field = (key: string) => document.querySelector(`[data-config-field="${key}"]`) as HTMLElement;
const numberInput = (key: string) => field(key).querySelector("input") as HTMLInputElement;
const fieldsInForm = () => [...document.querySelectorAll("[data-config-field]")].map((el) => el.getAttribute("data-config-field"));

/** 打开卡上的「设置」，等设置表单的七项都画出来。 */
async function openSettings(saved: Record<string, unknown> = {}) {
  setup(saved);
  render(
    <AgentProvider>
      <PluginsPage />
    </AgentProvider>,
  );
  await screen.findByText("任务指挥台");
  const card = cardOf("任务指挥台");
  fireEvent.click(within(card).getByRole("button", { name: "设置" }));
  await waitFor(() => expect(fieldsInForm()).toEqual(KEYS));
}

describe("插件中心 ·「任务指挥台」卡（一页纸批注第 5 条）", () => {
  beforeEach(async () => {
    __resetConfigCacheForTest();
    listenMock.mockReset();
    listenMock.mockResolvedValue(() => () => {});
    window.localStorage.removeItem("plugins-center-tab");
    const { default: i18n } = await import("@/i18n");
    await i18n.changeLanguage("zh");
  });

  it("在「核心引擎」页签里有卡、没有开关（指挥台不能关）；卡上有「设置」入口", async () => {
    setup();
    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    await screen.findByText("任务指挥台");
    const card = cardOf("任务指挥台");
    expect(within(card).queryByRole("switch")).toBeNull();
    expect(within(card).getByRole("button", { name: "设置" })).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: /卸载|编辑|删除/ })).toBeNull();
  });

  it("「开发日志中心」那张卡上的开关有名字：就是卡的名字（v0.10.1 需求1 A2-3）", async () => {
    setup();
    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    expect(await screen.findByRole("switch", { name: "开发日志中心" })).toBeInTheDocument();
  });

  it("点「设置」→ 详情直接落在「设置」页签：七项都在（不多不少）、默认值对、文案是中文", async () => {
    await openSettings();
    // 只多不少：没有清单之外的项混进来。
    expect(fieldsInForm()).toEqual(KEYS);
    expect(within(field("stuckThresholdMinutes")).getByText("多久没有新进展算「疑似卡住」")).toBeInTheDocument();
    expect(within(field("maxAutoHandles")).getByText("自动处置次数")).toBeInTheDocument();
    expect(within(field("autoRunDefault")).getByText("「自动执行」默认勾选")).toBeInTheDocument();
    expect(within(field("defaultTier")).getByText("默认审批方式")).toBeInTheDocument();
    expect(within(field("autoRetryAfterRestart")).getByText("重启后自动重试被打断的步骤")).toBeInTheDocument();
    expect(numberInput("stuckThresholdMinutes")).toHaveValue(10);
    expect(numberInput("maxAutoHandles")).toHaveValue(10);
    expect(numberInput("maxParallelSteps")).toHaveValue(3);
    expect(numberInput("dispatchTimeoutSecs")).toHaveValue(600);
    expect(field("autoRunDefault").querySelector('[role="switch"]')).toHaveAttribute("aria-checked", "false");
    expect(field("autoRetryAfterRestart").querySelector('[role="switch"]')).toHaveAttribute("aria-checked", "true");
    expect(field("defaultTier").querySelector("select")).toHaveValue("full_auto");
    // 这张卡没有任何挂载：不出空的「使用行为」段（评审修复：以前留一个空标题）。
    expect(screen.queryByText("使用行为")).toBeNull();
  });

  it("数字项：敲越界的数 / 小数，交上去、存下去的是收回范围、落到整数的那个；离开输入框后显示的就是它（评审修复）", async () => {
    await openSettings();
    await waitFor(() => expect(numberInput("maxAutoHandles")).toHaveValue(10));
    const input = numberInput("maxAutoHandles");
    fireEvent.change(input, { target: { value: "10.5" } });
    fireEvent.blur(input);
    expect(input).toHaveValue(11);
    // 还在敲：框里就是敲的那一串；离开输入框才是交上去的那个（范围 0–100）。
    fireEvent.change(input, { target: { value: "150" } });
    expect(input).toHaveValue(150);
    fireEvent.blur(input);
    expect(input).toHaveValue(100);
    // 清空不算数：沿用原来的值。
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    expect(input).toHaveValue(100);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });
    await waitFor(() => expect(callsOf("plugin_config_set")).toHaveLength(1));
    expect(callsOf("plugin_config_set")[0][1]).toEqual({
      pluginId: "session.command-center",
      values: { maxAutoHandles: 100 },
    });
    // 存完输入框里显示的还是存下去的那个（不是敲进去的 150）。
    expect(input).toHaveValue(100);
  });

  it("已存的值还没读到：先不摆表单（这时表单上只有默认值，改了存了会把别的已存项写回默认）；读到了才摆、带出已存的值", async () => {
    setup();
    let release!: (value: unknown) => void;
    const base = invokeCommand.getMockImplementation()!;
    invokeCommand.mockImplementation((cmd: string, ...args: unknown[]) =>
      cmd === "plugin_config_get_all" ? new Promise((resolve) => { release = resolve; }) : base(cmd, ...args),
    );
    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    await screen.findByText("任务指挥台");
    fireEvent.click(within(cardOf("任务指挥台")).getByRole("button", { name: "设置" }));
    await waitFor(() => expect(document.querySelector("[data-plugin-config-loading]")).not.toBeNull());
    expect(fieldsInForm()).toEqual([]);
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();

    await act(async () => {
      release({ "session.command-center": { stuckThresholdMinutes: 3, maxAutoHandles: 4 } });
    });
    await waitFor(() => expect(fieldsInForm()).toEqual(KEYS));
    expect(numberInput("stuckThresholdMinutes")).toHaveValue(3);
    expect(numberInput("maxAutoHandles")).toHaveValue(4);
  });

  it("以前存进去的 10.5：打开表单直接显示收正后的 11（读进来也收一遍，不用再存一次去纠正）", async () => {
    await openSettings({ "session.command-center": { maxAutoHandles: 10.5 } });
    await waitFor(() => expect(numberInput("maxAutoHandles")).toHaveValue(11));
  });

  it("读取已存的设置失败：不摆表单、写明失败原因，保存和「恢复默认」都不可点（免得把别的已存项写回默认）", async () => {
    setup();
    const base = invokeCommand.getMockImplementation()!;
    invokeCommand.mockImplementation((cmd: string, ...args: unknown[]) =>
      cmd === "plugin_config_get_all" ? Promise.reject(new Error("配置文件被占用")) : base(cmd, ...args),
    );
    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    await screen.findByText("任务指挥台");
    fireEvent.click(within(cardOf("任务指挥台")).getByRole("button", { name: "设置" }));
    await waitFor(() =>
      expect(document.querySelector("[data-plugin-config-loading]")?.textContent).toContain("配置文件被占用"),
    );
    expect(fieldsInForm()).toEqual([]);
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "恢复默认" })).toBeDisabled();
    expect(invokeCommand.mock.calls.some(([cmd]) => cmd === "plugin_config_set")).toBe(false);
  });

  it("改两项保存 → 只发和默认值不一样的键；没改过的不发", async () => {
    await openSettings();
    await waitFor(() => expect(numberInput("stuckThresholdMinutes")).toHaveValue(10));
    fireEvent.change(numberInput("stuckThresholdMinutes"), { target: { value: "3" } });
    fireEvent.change(field("defaultTier").querySelector("select")!, { target: { value: "smart_review" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });
    await waitFor(() => expect(callsOf("plugin_config_set")).toHaveLength(1));
    expect(callsOf("plugin_config_set")[0][1]).toEqual({
      pluginId: "session.command-center",
      values: { stuckThresholdMinutes: 3, defaultTier: "smart_review" },
    });
  });

  it("已存的值带出来：卡住改成过 3 分钟 → 表单里是 3（配置缓存还没读过也会先去读，不拿默认值顶替）", async () => {
    await openSettings({ "session.command-center": { stuckThresholdMinutes: 3, maxAutoHandles: 4 } });
    await waitFor(() => expect(numberInput("stuckThresholdMinutes")).toHaveValue(3));
    expect(numberInput("maxAutoHandles")).toHaveValue(4);
    // 没存的仍是默认值。
    expect(numberInput("maxParallelSteps")).toHaveValue(3);
    expect(callsOf("plugin_config_get_all").length).toBeGreaterThan(0);
  });
});
