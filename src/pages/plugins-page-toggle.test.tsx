/**
 * v0.10.0 需求6 第 2 条：内置扩展可关（插件中心页面级）。
 * 用户原话：「扩展支持关闭，尤其是内置的扩展，现在只能开着，没法关闭」
 * 对应用例 tests/06-测试清单.md CU-11（界面上的真实路径是 CG-3 ~ CG-6）。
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
import { PluginsPage } from "./plugins-page";

/** 随包单文件扩展在插件中心的卡（后端 bundled_extension_descriptors 的形状）。 */
const BUNDLED = {
  id: "hub-ext.tool-approval",
  display_name: "工具审批",
  description: "智能体每执行一次工具前弹出确认",
  kind: "tool",
  version: "0.10.0",
  source_path: null,
  core: false,
  enabled: true,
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
};
/** 默认安装集里的普通件（同在核心引擎页签，但不在风险清单里）。 */
const GUIDE = { ...BUNDLED, id: "jishu-cli-guide", display_name: "CLI 指南", description: "内置指南", has_pi_extension: false };

function setup(plugins: unknown[]) {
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
        return Promise.resolve([]);
    }
  });
}

const callsOf = (cmd: string) => invokeCommand.mock.calls.filter(([c]) => c === cmd);

const cardOf = (name: string) => screen.getByText(name).closest("[class*='rounded']") as HTMLElement;

const toggleOf = (name: string) => within(cardOf(name)).getByRole("switch") as HTMLElement;

const openPage = async () => {
  render(
    <AgentProvider>
      <PluginsPage />
    </AgentProvider>,
  );
  await screen.findByText("工具审批");
};

beforeEach(() => {
  listenMock.mockReset();
  listenMock.mockResolvedValue(() => () => {});
  window.localStorage.removeItem("plugins-center-tab");
});

describe("插件中心 · 内置扩展可关（需求6 第 2 条）", () => {
  it("CU-11a 随包扩展在「核心引擎」页签有卡、有开关；没有卸载 / 编辑入口", async () => {
    setup([BUNDLED, GUIDE]);
    await openPage();
    const card = cardOf("工具审批");
    expect(within(card).getByRole("switch")).toHaveAttribute("aria-checked", "true");
    expect(within(card).getByText("智能体每执行一次工具前弹出确认")).toBeTruthy();
    expect(within(card).queryByRole("button", { name: /卸载|编辑|删除/ })).toBeNull();
    // 两件都在核心引擎页签里
    expect(screen.getAllByText(/^核心引擎/).some((el) => el.textContent === "核心引擎2")).toBe(true);
    expect(within(cardOf("CLI 指南")).getByRole("switch")).toBeTruthy();
  });

  it("CU-11a2 「HTML 预览」是随包件（后端没给 system 标记）：卡上同样不给卸载 / 编辑；用户自己的工具插件照旧有——收口批 评审 R-D P1-4", async () => {
    // 卸载它 = 清单下次启动又补回来，还顺手清掉停用标记（把用户刚关掉的它悄悄打开）
    const preview = {
      ...BUNDLED,
      id: "html-preview",
      display_name: "HTML 预览",
      description: "把会话里产出的 HTML 直接画出来",
      system: false,
      has_pi_extension: false,
    };
    const mine = { ...preview, id: "my-tool", display_name: "我的工具", description: "自己装的工具" };
    setup([preview, mine]);
    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    await screen.findByText("我的工具");
    expect(within(cardOf("HTML 预览")).queryByRole("button", { name: /卸载|编辑|删除/ })).toBeNull();
    expect(within(cardOf("我的工具")).getByRole("button", { name: /卸载|plugins\.remove/ })).toBeTruthy();
  });

  it("CU-11b 关安全类（工具审批）→ 先弹风险确认；取消不发；确认后才关", async () => {
    setup([BUNDLED]);
    await openPage();
    await act(async () => {
      fireEvent.click(toggleOf("工具审批"));
    });
    await screen.findByText("关闭「工具审批」？");
    const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("关闭「工具审批」？");
    expect(dialog.textContent).toContain("不再逐次确认");
    expect(callsOf("plugin_set_enabled")).toHaveLength(0);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "取消" }));
    });
    await waitFor(() => expect(screen.queryByText("关闭「工具审批」？")).toBeNull());
    expect(callsOf("plugin_set_enabled")).toHaveLength(0);

    await act(async () => {
      fireEvent.click(toggleOf("工具审批"));
    });
    await screen.findByText("关闭「工具审批」？");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "仍然关闭" }));
    });
    await waitFor(() => expect(callsOf("plugin_set_enabled")).toHaveLength(1));
    expect(callsOf("plugin_set_enabled")[0][1]).toEqual({ pluginId: "hub-ext.tool-approval", enabled: false });
  });

  it("CU-11c 关不在风险清单里的件（CLI 指南）不弹确认，直接关", async () => {
    setup([BUNDLED, GUIDE]);
    await openPage();
    await act(async () => {
      fireEvent.click(toggleOf("CLI 指南"));
    });
    await waitFor(() => expect(callsOf("plugin_set_enabled")).toHaveLength(1));
    expect(screen.queryByText(/关闭「/)).toBeNull();
    expect(callsOf("plugin_set_enabled")[0][1]).toEqual({ pluginId: "jishu-cli-guide", enabled: false });
  });

  it("CU-11d 已关的随包扩展显示「已禁用」；打开它不弹确认", async () => {
    setup([{ ...BUNDLED, enabled: false }]);
    await openPage();
    expect(within(cardOf("工具审批")).getByRole("switch")).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("已禁用")).toBeTruthy();
    await act(async () => {
      fireEvent.click(toggleOf("工具审批"));
    });
    await waitFor(() => expect(callsOf("plugin_set_enabled")).toHaveLength(1));
    expect(callsOf("plugin_set_enabled")[0][1]).toEqual({ pluginId: "hub-ext.tool-approval", enabled: true });
    expect(screen.queryByText(/关闭「工具审批」/)).toBeNull();
  });
});
