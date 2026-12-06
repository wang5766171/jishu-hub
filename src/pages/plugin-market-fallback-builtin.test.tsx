/**
 * v0.10.0 需求6 §十（EF-11）：插件市场的扩展列表退化成 npm 兜底卡时，内置扩展包不显示「卸载」。
 * 用户原话：「pi-lens这个扩展包有点奇怪 在已安装--扩展包中没有显示卸载按钮，只能卸载更新
 * 在插件市场--扩展生态中，显示了卸载按钮 它到底能不能卸载，两边逻辑需要一致起来」。
 * 答案是内置包不能卸载（后端 guard_uninstall_target 会拒绝）——已装页只给「卸载更新」、
 * Pi Index 卡早就按内置判了，npm 兜底卡漏了这层判断，出一个点了只报错的按钮。
 * 对应 docs/v0.10.0/需求6-开关与设置作用域/tests/06-测试清单.md §六。
 */
import i18n from "@/i18n";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** 兜底卡容器（data-market-card 属性）。 */
const cardOf = (ref: string) => document.querySelector(`[data-market-card="${ref}"]`) as HTMLElement;

import { PluginMarketPanel } from "./plugin-market";

const invokeCommand = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("@/components/ui/confirm-dialog", () => ({
  useConfirmDialog: () => ({
    confirm: async () => true,
    alert: async () => {},
    dialogNode: null,
  }),
}));

/** 内置包 pi-lens（catalog 里有、已注册）+ 市场包 pi-fireworks（已注册）。 */
const INSTALLED = ["npm:pi-lens@4.3.0", "npm:pi-fireworks@0.5.0"];

describe("插件市场 · npm 兜底卡的「卸载」按钮（需求6 §十 / EF-11）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  beforeEach(() => {
    invokeCommand.mockReset();
    invokeCommand.mockImplementation((cmd: string) => {
      switch (cmd) {
        case "plugin_list":
          return Promise.resolve({ plugins: [] });
        case "market_list_curated":
          return Promise.resolve([]);
        case "skillhub_list":
          return Promise.resolve({ skills: [], total: 0 });
        case "skillhub_installed":
          return Promise.resolve({});
        case "pi_package_installed_sources":
          return Promise.resolve(INSTALLED);
        case "pi_extension_overrides_list":
        case "extension_registry_list":
        case "plugin_extension_deps":
          return Promise.resolve([]);
        case "pi_package_catalog":
          // 内置 5 包里的一个（带版本源串，与真实形状一致）
          return Promise.resolve([
            { plugin_id: "pi-lens", name: "写后诊断", source: "npm:pi-lens@4.3.0", version: "4.3.0", description: "d", installed: true },
          ]);
        case "piindex_search":
          // 目录不可达 → 页面回落到 npm 检索兜底卡
          return Promise.reject(new Error("piindex unreachable"));
        case "pi_package_search":
          return Promise.resolve([
            { name: "pi-lens", version: "4.5.3", description: "写后诊断", publisher: "juicesharp", date: "" },
            { name: "pi-fireworks", version: "0.5.0", description: "别的包", publisher: "", date: "" },
          ]);
        default:
          return Promise.resolve({});
      }
    });
  });

  it("EF-11 内置包的兜底卡没有「卸载」按钮（已安装页、Pi Index 卡同口径）；市场包照旧有", async () => {
    render(<PluginMarketPanel onChanged={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /扩展生态/ }));

    await screen.findAllByText("已安装");
    const builtinCard = cardOf("pi:npm:pi-lens");
    const marketCard = cardOf("pi:npm:pi-fireworks");
    expect(builtinCard).toBeTruthy();
    expect(marketCard).toBeTruthy();
    // 修前：这排兜底卡不看内置名单，pi-lens 也带着「卸载」——点了后端只会报「系统内置/必装扩展不可卸载」
    expect(within(builtinCard).queryByRole("button", { name: "卸载" })).toBeNull();
    expect(within(builtinCard).getByText("已安装")).toBeTruthy();
    expect(within(marketCard).getByRole("button", { name: "卸载" })).toBeTruthy();
    // 两张卡都没发过卸载命令（没人点）
    expect(invokeCommand.mock.calls.filter(([c]) => c === "pi_package_uninstall_online")).toHaveLength(0);
  });
});
