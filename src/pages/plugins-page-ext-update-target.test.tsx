/**
 * v0.10.3 需求33 批次03：更新只能到允许范围内的最新版——卡片同态用例。
 * 后端单一来源（piindex::resolve_update_target → jishu_self::builtin_update_target_of）
 * 把 ExtensionUpdateStatus.latest 收敛成「允许范围内的最新正式版」；三处消费方
 * （检查更新命令 / 市场批量更新 store / 插件中心卡）吃的是同一份数据。这里锁插件
 * 中心卡对这份数据的呈现契约（用户裁决 2026-12-27）：
 * - 已装 == 范围内最新 → 与任何「已是最新版」的包**完全同态**：不出更新按钮、
 *   不出「→ v」箭头、不出现「允许范围」之类的注释文案（不新增 i18n 键）；
 * - 范围内还有更新 → 按钮照常，箭头与更新动作都只指向范围内那版（不出现 latest）。
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

/** 登记簿里的一个扩展条目（extension_registry_list 元素的形状）。 */
const ledgerEntry = (pkg: string, state: string) => ({
  source: `npm:${pkg}@1.0.0`,
  pkg_key: `npm:${pkg}`,
  display: pkg,
  builtin: false,
  state,
  replaced_by: null,
  gui_verdict: "noneeded",
  verdict_note: null,
  adapters: [],
});

/** 后端替身：onCommand 优先，其余给一份什么都不缺的空环境。 */
function setup(opts: {
  sources?: string[];
  registry?: unknown[];
  updates?: Array<{ package: string; installed: string; latest: string; has_update: boolean }>;
  onCommand?: (cmd: string, args: Record<string, unknown>) => unknown;
} = {}) {
  invokeCommand.mockReset();
  invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
    const custom = opts.onCommand?.(cmd, args);
    if (custom !== undefined) return custom instanceof Promise ? custom : Promise.resolve(custom);
    switch (cmd) {
      case "plugin_list":
        return Promise.resolve({ plugins: [], manifest_errors: [] });
      case "mcp_plugin_health":
        return Promise.resolve({ available: false, plugins: [] });
      case "skillhub_installed":
        return Promise.resolve({});
      case "pi_package_installed_sources":
        return Promise.resolve(opts.sources ?? []);
      case "pi_package_installed_versions":
        return Promise.resolve({});
      case "pi_package_builtin_pins":
      case "piindex_search":
      case "plugin_extension_deps":
      case "plugin_confirm_pending":
        return Promise.resolve([]);
      case "extension_registry_list":
        return Promise.resolve(opts.registry ?? []);
      case "extension_check_updates":
        return Promise.resolve(opts.updates ?? []);
      case "extension_check_update":
        return Promise.resolve((opts.updates ?? [])[0] ?? { package: args.package as string, installed: "", latest: "", has_update: false });
      default:
        return Promise.resolve({});
    }
  });
}

const callsOf = (cmd: string) => invokeCommand.mock.calls.filter(([c]) => c === cmd);
const click = async (el: HTMLElement) => {
  await act(async () => {
    fireEvent.click(el);
  });
};
/** 顶上那条的「检查更新」（扩展包页签里每张卡也有同名按钮，顶上这条排在最前面）。 */
const barCheck = () => screen.getAllByRole("button", { name: "检查更新" })[0] as HTMLElement;

beforeEach(() => {
  listenMock.mockReset();
  listenMock.mockResolvedValue(() => () => {});
  window.localStorage.removeItem("plugins-center-tab");
});

describe("插件中心 · 扩展卡更新目标 = 允许范围内最新（需求33 批次03）", () => {
  it("R33C-3 已装 == 范围内最新：与「已是最新版」的包完全同态——无更新按钮、无箭头、无范围注释文案", async () => {
    setup({
      sources: ["npm:pi-subagents@0.90.0", "npm:pkg-b@2.0.0"],
      registry: [ledgerEntry("pi-subagents", "active"), ledgerEntry("pkg-b", "active")],
      // 后端（改后）的口径：pi-subagents 目标 = 范围内最新 0.90.0 == 已装 →
      // has_update=false，latest 报的就是已装版本；pkg-b 是普通包照旧 latest。
      updates: [
        { package: "pi-subagents", installed: "0.90.0", latest: "0.90.0", has_update: false },
        { package: "pkg-b", installed: "2.0.0", latest: "2.0.0", has_update: false },
      ],
    });
    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    await click((await screen.findAllByText(/^扩展包/))[0] as HTMLElement);
    await waitFor(() => expect(screen.getAllByText("pi-subagents").length).toBeGreaterThan(0));
    await click(barCheck());
    await waitFor(() => expect(callsOf("extension_check_updates")).toHaveLength(1));
    // 与已是最新版的包完全同态：两张卡都不出「更新」按钮、不出「→ v」箭头，只显示「最新」。
    await waitFor(() => expect(screen.queryByText(/→ v/)).toBeNull());
    expect(screen.queryByRole("button", { name: "更新" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^全部更新/ })).toBeNull();
    expect(screen.getAllByText("最新").length).toBe(2);
    // 用户裁决：不出「不在允许范围」之类的注释文案（无新增 i18n 键）。
    expect(screen.queryByText(/允许范围/)).toBeNull();
    expect(screen.queryByText(/不在范围/)).toBeNull();
  });

  it("R33C-4 范围内还有更新：箭头与更新动作只指向范围内那版（不出现 npm latest 0.91.0）", async () => {
    setup({
      sources: ["npm:pi-subagents@0.72.0"],
      registry: [ledgerEntry("pi-subagents", "active")],
      // 已装 0.72.0、npm latest 0.91.0、max 0.91.0 → 后端目标 = 范围内最新 0.90.7。
      updates: [{ package: "pi-subagents", installed: "0.72.0", latest: "0.90.7", has_update: true }],
    });
    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    await click((await screen.findAllByText(/^扩展包/))[0] as HTMLElement);
    await waitFor(() => expect(screen.getAllByText("pi-subagents").length).toBeGreaterThan(0));
    await click(barCheck());
    const arrow = await screen.findByText("→ v0.90.7");
    expect(arrow).toBeTruthy();
    expect(screen.queryByText(/→ v0\.91\.0/)).toBeNull();
    const updateBtn = screen.getByRole("button", { name: "更新" });
    await click(updateBtn);
    await waitFor(() => expect(callsOf("extension_update")).toHaveLength(1));
    expect(callsOf("extension_update")[0][1]).toEqual({ packages: ["pi-subagents"] });
  });
});
