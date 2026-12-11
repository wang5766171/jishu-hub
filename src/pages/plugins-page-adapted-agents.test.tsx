/**
 * v0.10.1 需求4 批次04（决策清单 D32，用户：「在适配清单里就走插件逻辑。不在适配清单就走兜底逻辑」）：
 * 插件中心里两张
 * hub-ext 扩展工具卡（主智能体交动作 / 执行者上报结果）的详情要列出「已适配」
 * 的智能体——从智能体登记信息（capabilities 能力位）现算，不写死智能体名字：
 * 哪家的能力位带 LEAD_ACTION_TOOL（1<<37）/ STEP_RESULT_TOOL（1<<39）的对应位
 * 就列哪家（用显示名）；一家都没有时整行不出现；带别的能力位但不带这两位的
 * 不列；插件开没开不影响（「已适配」说的是运行时支持，不是开关状态）；
 * 英文界面下这一行是英文。
 *
 * 页面级：真实的插件中心页 + 后端替身；智能体清单经 AgentContext 直喂
 * （jsdom 下 AgentProvider 拉不到 agent_list_statuses，同 command-center-detail 的做法）。
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

const listenMock = vi.hoisted(() => vi.fn<(event: string, handler: (e: unknown) => void) => Promise<() => void>>());
listenMock.mockResolvedValue(() => () => {});
vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: Parameters<typeof listenMock>) => listenMock(...args),
}));

import { AgentContext } from "@/agents/AgentContext";
import { CapabilityFlags, type AgentStatus } from "@/agents/types";
import { __resetConfigCacheForTest } from "@/features/session-kernel/plugins/config-plane";
import i18n from "@/i18n";
import { adaptedAgentsOf } from "./plugins-page/model";
import { PluginsPage } from "./plugins-page";

/** 两张卡在 Rust 侧的登记形状（`bundled_extension_descriptors`：工具 + 系统件 + 核心引擎类目）。 */
function bundledExtCard(id: string, displayName: string, description: string, enabled: boolean) {
  return {
    id,
    display_name: displayName,
    description,
    kind: "tool",
    version: "0.10.1",
    source_path: null,
    core: false,
    enabled,
    has_mcp: false,
    has_panel: false,
    has_skill: false,
    has_pi_extension: true,
    panel: null,
    system: true,
    icon: "terminal",
    composed: false,
    has_pipeline: false,
    category: "core",
    form: null,
    i18n: null,
  };
}

const LEAD_CARD = () =>
  bundledExtCard(
    "hub-ext.lead-action",
    "主智能体交动作",
    "任务指挥台的主智能体把要做的事交给引擎的工具（关了以后，主智能体在回复里直接写出要交给引擎的事）",
    true,
  );
const STEP_CARD_DISABLED = () =>
  bundledExtCard("hub-ext.step-result", "执行者上报结果", "任务指挥台的执行者上报步骤结果的工具（关了以后，它在回复里直接写出结果）", false);

/** 登记里的一个智能体（agent_list_statuses 的形状，只留页面用得到的字段）。 */
function agentOf(id: string, displayName: string, capabilities: bigint): AgentStatus {
  return {
    id,
    display_name: displayName,
    icon: "",
    logo_path: null,
    capabilities: String(capabilities),
    health: { installed: true, version: "0.10.1", error: null, binary_path: null, last_checked_at: 0 },
    install_hint: null,
    native_install_command: null,
    available_version: null,
    install_package_manager: null,
    auto_installed: false,
    config_surface: { kind: "unsupported" },
    project_settings_surface: { kind: "unsupported", reason: null },
    terminal_surface: { kind: "unsupported", reason: null },
    transport: "pi_rpc",
    mcp_installed: false,
    mcp_version: null,
    transport_bridge: { supported: false, installed: false, version: null, name: null },
  };
}

const LEAD_ACTION_TOOL = CapabilityFlags.LEAD_ACTION_TOOL;
const STEP_RESULT_TOOL = CapabilityFlags.STEP_RESULT_TOOL;
const CONTEXT_COMPACT = CapabilityFlags.CONTEXT_COMPACT;

/** jishu agent：两位都声明（Rust `jishu_self` 接入层的现状）；另一家只带不相干的能力位。 */
const JISHU = () => agentOf("jishu-self", "Jishu Agent", LEAD_ACTION_TOOL | STEP_RESULT_TOOL);
const OTHER = () => agentOf("opencode", "OpenCode", CONTEXT_COMPACT);

/** AgentContext 直喂（jsdom 下 AgentProvider 拉不到清单）。 */
function agentCtx(agents: AgentStatus[]) {
  return {
    agents,
    chatAgentId: agents[0]?.id ?? null,
    chatAgent: agents[0] ?? null,
    manageAgentId: null,
    manageAgent: null,
    chatCapabilities: null,
    setChatAgent: vi.fn(),
    setManageAgent: vi.fn(),
    refreshHealth: async () => {},
    healthLoading: false,
  };
}

function setup(plugins: ReturnType<typeof bundledExtCard>[]) {
  invokeCommand.mockReset();
  invokeCommand.mockImplementation((cmd: string) => {
    switch (cmd) {
      case "plugin_list":
        return Promise.resolve({ plugins, manifest_errors: [] });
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

async function renderPage(agents: AgentStatus[], plugins: ReturnType<typeof bundledExtCard>[]) {
  setup(plugins);
  render(
    <AgentContext.Provider value={agentCtx(agents)}>
      <PluginsPage />
    </AgentContext.Provider>,
  );
  await screen.findByText("主智能体交动作");
}

const cardOf = (name: string) => screen.getByText(name).closest("[class*='rounded']") as HTMLElement;


/** 打开一张卡的详情，等「已适配」段挂上来（或确认它不在）后返回那段（可能为 null）。 */
async function openDetail(name: string) {
  fireEvent.click(within(cardOf(name)).getByRole("button", { name: i18n.t("plugins.viewDetails") }));
  await screen.findByRole("dialog").catch(() => null);
  await screen.findAllByText(name);
  return document.querySelector("[data-plugin-adapted-agents]");
}

describe("插件中心 · hub-ext 扩展工具卡的「已适配」智能体（决策清单 D32）", () => {
  beforeEach(async () => {
    __resetConfigCacheForTest();
    listenMock.mockReset();
    listenMock.mockResolvedValue(() => () => {});
    window.localStorage.removeItem("plugins-center-tab");
    await i18n.changeLanguage("zh");
  });

  it("CapabilityFlags 里两位的值对（与 Rust `agent/capability.rs` 同值：1<<37 / 1<<39）", () => {
    expect(CapabilityFlags.LEAD_ACTION_TOOL).toBe(1n << 37n);
    expect(CapabilityFlags.STEP_RESULT_TOOL).toBe(1n << 39n);
  });

  it("不在映射表里的卡给空表——别的卡的详情不出这一行（映射只收两张 hub-ext 扩展工具卡）", () => {
    expect(adaptedAgentsOf("session.command-center", [JISHU()])).toEqual([]);
    expect(adaptedAgentsOf("hub-ext.lead-action", [JISHU()])).toEqual(["Jishu Agent"]);
    expect(adaptedAgentsOf("hub-ext.step-result", [JISHU()])).toEqual(["Jishu Agent"]);
    // 带别的能力位但不带这两位的不列；一家都不带给空表。
    expect(adaptedAgentsOf("hub-ext.lead-action", [OTHER()])).toEqual([]);
    expect(adaptedAgentsOf("hub-ext.step-result", [])).toEqual([]);
  });

  it("登记里有 jishu agent（带这两位）→ 两张卡的详情各列出它（用显示名）；只带别的能力位的不列", async () => {
    await renderPage([JISHU(), OTHER()], [LEAD_CARD(), STEP_CARD_DISABLED()]);
    for (const name of ["主智能体交动作", "执行者上报结果"]) {
      const section = await openDetail(name);
      expect(section).not.toBeNull();
      expect(within(section as HTMLElement).getByText("Jishu Agent")).toBeInTheDocument();
      expect(within(section as HTMLElement).queryByText("OpenCode")).toBeNull();
      await closeDetail();
    }
  });

  it("插件关着照样列（「已适配」说的是运行时支持，不是开没开）", async () => {
    await renderPage([JISHU(), OTHER()], [LEAD_CARD(), STEP_CARD_DISABLED()]);
    // 执行者上报结果这张卡在清单里就是关着的（enabled=false）。
    expect(cardOf("执行者上报结果").querySelector("[role='switch']")).toHaveAttribute("aria-checked", "false");
    const section = await openDetail("执行者上报结果");
    expect(section).not.toBeNull();
    expect(within(section as HTMLElement).getByText("Jishu Agent")).toBeInTheDocument();
  });

  it("登记里一家都不带这两位 → 详情里这一行不出现", async () => {
    await renderPage([OTHER()], [LEAD_CARD(), STEP_CARD_DISABLED()]);
    const section = await openDetail("主智能体交动作");
    expect(section).toBeNull();
    expect(screen.queryByText("已适配")).toBeNull();
  });

  it("英文界面下这一行是英文（不出汉字）", async () => {
    await i18n.changeLanguage("en");
    await renderPage([JISHU(), OTHER()], [LEAD_CARD(), STEP_CARD_DISABLED()]);
    const section = await openDetail("主智能体交动作");
    expect(section).not.toBeNull();
    expect(within(section as HTMLElement).getByText("Adapted for")).toBeInTheDocument();
    expect((section as HTMLElement).textContent).not.toMatch(/[\u4e00-\u9fff]/);
  });
});

/** 关掉详情模态（右上角 ×），等它退场再继续下一张卡。 */
async function closeDetail() {
  const dialog = screen.getByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: i18n.t("common.close") }));
  await waitFor(() => expect(document.querySelector("[data-plugin-adapted-agents]")).toBeNull());
}
