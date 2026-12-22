/**
 * 插件市场 · 登记簿里关着的扩展包不再给「安装」（v0.10.3 需求9，D1-b）。
 *
 * 用户现象（v0.10.0 遗留 F3）：插件中心关掉一个扩展包后，市场 › 扩展生态这张卡
 * 显示「已停用」，却还有一个「安装」按钮——点安装走 pi_package_install_online，
 * 只写引擎注册不写登记簿，包被悄悄装载回去；市场说已装、插件中心卡上开关仍是关。
 * 现在：卡上只给「去插件中心打开」，点了跳到插件中心「已安装 → 扩展包」那张卡；
 * 后端安装入口另有停用闸（Rust 侧单测），这里验市场卡这一半。
 *
 * 用例编号 R9-M*。市场面板真实渲染，后端命令走替身。
 */
import i18n from "@/i18n";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { PluginMarketPanel } from "./plugin-market";

const invokeCommand = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand,
}));

// 事件模块替身：市场面板挂载时会监听目录更新事件，测试环境里没有 Tauri 桥。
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

/** 登记簿停用台账里的一行：pi-lens 被用户关掉（replaced_by 空 = 手动关）。 */
const OVERRIDES = [
  { source: "npm:pi-lens@4.3.0", builtin: true, display: "写后诊断", replaced_by: "" },
];

/** piindex 目录条目最小形状（在线扩展库主源卡）。 */
const PIINDEX = [
  {
    name: "写后诊断",
    description: "实时代码反馈",
    npm_package: "pi-lens",
    github_url: null,
    install_command: "pi install npm:pi-lens@4.3.0",
    category: "extension",
    kind_label: "",
    detail_url: null,
    stars: null,
    weekly_downloads: null,
    download_trend: null,
  },
];

describe("插件市场 · 关着的扩展包不给「安装」（需求9 D1-b）", () => {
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
        // 引擎注册表里没有它（关 = 从 settings.json 摘掉）→ 卡的已装态是 missing。
        case "pi_package_installed_sources":
          return Promise.resolve([]);
        case "pi_extension_overrides_list":
          return Promise.resolve(OVERRIDES);
        case "extension_registry_list":
        case "plugin_extension_deps":
          return Promise.resolve([]);
        case "pi_package_catalog":
          return Promise.resolve([]);
        case "piindex_search":
          return Promise.resolve(PIINDEX);
        default:
          return Promise.resolve({});
      }
    });
  });

  /** 渲染市场面板并切到「扩展生态」页签；等待哪张卡由用例自己等（目录内容各不相同）。 */
  const openExtensionTab = async () => {
    render(<PluginMarketPanel onChanged={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /扩展生态/ }));
  };

  it("R9-M1 登记簿关着的包：卡上不出「安装」，只出「去插件中心打开」", async () => {
    await openExtensionTab();
    await screen.findByText("写后诊断");
    // 修前：已停用徽章和「安装」并存，点了会被悄悄注册回去。
    expect(screen.getByText("已停用")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /安装$/ })).toBeNull();
    expect(screen.getByRole("button", { name: "去插件中心打开" })).toBeTruthy();
    // 后端安装命令从未被叫过。
    expect(invokeCommand.mock.calls.filter(([c]) => c === "pi_package_install_online")).toHaveLength(0);
  });

  it("R9-M2 点「去插件中心打开」：发扩展包定位事件（跳插件中心「已安装 → 扩展包」）", async () => {
    await openExtensionTab();
    await screen.findByText("写后诊断");
    const seen: string[] = [];
    const onOpen = (e: Event) => seen.push((e as CustomEvent<string>).detail);
    window.addEventListener("jishu:plugin-center-open-ext", onOpen);
    fireEvent.click(screen.getByRole("button", { name: "去插件中心打开" }));
    await waitFor(() => expect(seen).toEqual(["pi-lens"]));
    window.removeEventListener("jishu:plugin-center-open-ext", onOpen);
  });

  it("R9-M3 登记簿没记的包（真没装）：「安装」照旧在", async () => {
    const base = invokeCommand.getMockImplementation()!;
    invokeCommand.mockImplementation((cmd: string) => {
      if (cmd === "pi_extension_overrides_list") return Promise.resolve([]);
      if (cmd === "piindex_search") {
        return Promise.resolve([
          { ...PIINDEX[0], name: "烟火", npm_package: "pi-fireworks", install_command: "pi install npm:pi-fireworks@0.1.2" },
        ]);
      }
      return base(cmd);
    });
    await openExtensionTab();
    await screen.findByText("烟火");
    expect(screen.getByRole("button", { name: /安装$/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "去插件中心打开" })).toBeNull();
  });
});
