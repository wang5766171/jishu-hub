/**
 * 需求15：插件市场「扩展生态」接自有清单源（jishu-registry）的界面层用例。
 *
 * 后端把新清单转换成 PiindexEntry 原形状，这里验的是市场页的新行为（回落提示、
 * ~ 2.4 的界面侧）：
 * - 列表默认按周下载量从多到少（清单乱序到手也排）；
 * - 清单靠本机兜底（远端两级都取不到 / 随包快照）→ 顶上写「清单可能不是最新」；
 * - 清单数据 ≥ 7 天没同步 → 顶上写「清单 N 天没更新了」（R15-06 的模拟形态）；
 * - 完整包名清单里搜不到 → 直查 npm 国内镜像：是 pi 扩展出卡（标来源）、
 *   不是提示「这不是 pi 扩展」；
 * - npm 现搜兜底卡每条标明「按关键词从 npm 搜的」（确认67）；
 * - 「更新清单」按钮照旧能手动刷（R15-08 的入口在）。
 *
 * 数据全部用夹具（不联网）。
 */
import i18n from "@/i18n";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { PluginMarketPanel } from "./plugin-market";

/** 扩展生态页签的切换钮。 */
const tabOf = (label: string) => screen.getByRole("button", { name: label });
/** 市场卡容器（data-market-card）。 */
const cardOf = (ref: string) =>
  document.querySelector(`[data-market-card="${ref}"]`) as HTMLElement | null;
/** 清单状态条（data-registry-notice）。 */
const noticeOf = (kind: string) =>
  document.querySelector(`[data-registry-notice="${kind}"]`) as HTMLElement | null;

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

/** 夹具：三条清单条目（到手顺序故意乱——第 2 条下载量最大、第 1 条最小）。 */
const LIST_OUT_OF_ORDER = [
  {
    name: "pi-small",
    description: "下载量最小的",
    npm_package: "pi-small",
    github_url: null,
    install_command: "pi install npm:pi-small",
    category: "扩展包",
    kind_label: "扩展包",
    detail_url: "https://www.npmjs.com/package/pi-small",
    stars: null,
    weekly_downloads: 12,
    download_trend: null,
    search_text: "pi-small 下载量最小的",
  },
  {
    name: "pi-big",
    description: "下载量最大的",
    npm_package: "pi-big",
    github_url: null,
    install_command: "pi install npm:pi-big",
    category: "扩展包",
    kind_label: "扩展包",
    detail_url: "https://www.npmjs.com/package/pi-big",
    stars: null,
    weekly_downloads: 586591,
    download_trend: null,
    search_text: "pi-big 下载量最大的",
  },
  {
    name: "pi-mid",
    description: "中间的",
    npm_package: "pi-mid",
    github_url: null,
    install_command: "pi install npm:pi-mid",
    category: "技能",
    kind_label: "技能",
    detail_url: "https://www.npmjs.com/package/pi-mid",
    stars: null,
    weekly_downloads: 3000,
    download_trend: null,
    search_text: "pi-mid 中间的",
  },
];

function mockBase(overrides: Record<string, (args?: unknown) => unknown> = {}) {
  invokeCommand.mockReset();
  invokeCommand.mockImplementation((cmd: string, args?: unknown) => {
    if (overrides[cmd]) return overrides[cmd](args);
    switch (cmd) {
      case "plugin_list":
        return Promise.resolve({ plugins: [] });
      case "market_list_curated":
        return Promise.resolve([]);
      case "market_list_bundles":
        return Promise.resolve([]);
      case "skillhub_list":
        return Promise.resolve({ skills: [], total: 0 });
      case "skillhub_installed":
        return Promise.resolve({});
      case "pi_package_installed_sources":
        return Promise.resolve([]);
      case "pi_extension_overrides_list":
      case "extension_registry_list":
      case "plugin_extension_deps":
        return Promise.resolve([]);
      case "pi_package_catalog":
        return Promise.resolve([]);
      case "piindex_search":
        return Promise.resolve(LIST_OUT_OF_ORDER);
      case "registry_list_status":
        return Promise.resolve({
          source: "gitee",
          from_fallback: false,
          generated_at: new Date().toISOString(),
          days_stale: 0,
          fetched_at: new Date().toISOString(),
        });
      default:
        return Promise.resolve({});
    }
  });
}

describe("插件市场 · 接自有清单源（需求15 界面层）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  beforeEach(() => {
    mockBase();
  });

  it("列表默认按周下载量从多到少（清单乱序到手也排：big → mid → small）", async () => {
    render(<PluginMarketPanel />);
    fireEvent.click(tabOf("扩展生态"));
    await waitFor(() => expect(cardOf("pi:npm:pi-big")).not.toBeNull());
    const grid = document.querySelector('[data-market-card^="pi:"]')?.parentElement;
    expect(grid).not.toBeNull();
    const order = [...grid!.querySelectorAll("[data-market-card]")].map(
      (el) => el.getAttribute("data-market-card"),
    );
    expect(order).toEqual(["pi:npm:pi-big", "pi:npm:pi-mid", "pi:npm:pi-small"]);
    // 正常清单不出现任何提示条。
    expect(noticeOf("fallback")).toBeNull();
    expect(noticeOf("stale")).toBeNull();
  });

  // 集中测试 P-R3-1（2026-12-26 轮3）的组件用例：钉死周下载量的显示规则——
  // 万位以上才缩写、缩写最多两位小数、万位以下原样；490245 写「49.02万」、
  // 5696 写「5696」，不允许出现「.49万」「.5696」这类读不出数量级的写法。
  it("周下载量显示规则：万以上缩写最多两位小数、万以下原样（P-R3-1 钉口径）", async () => {
    const entry = (name: string, downloads: number) => ({
      name,
      description: `${name} 的描述以句号结尾.`,
      npm_package: name,
      github_url: null,
      install_command: `pi install npm:${name}`,
      category: "扩展包",
      kind_label: "扩展包",
      detail_url: `https://www.npmjs.com/package/${name}`,
      stars: null,
      weekly_downloads: downloads,
      download_trend: null,
      search_text: name,
    });
    // 问题卡里的真实数字（含描述结尾带句点——描述与下载量在 textContent 里直接相连，
    // 正则提取会把句点吞进数字；组件侧只钉显示，提取改走 data-market-weekly 锚点）。
    mockBase({
      piindex_search: () =>
        Promise.resolve([
          entry("pi-sleep-agent", 490245),
          entry("pi-web-access", 5843),
          entry("modern-web-guidance", 5696),
          entry("context-mode", 4326),
        ]),
    });
    render(<PluginMarketPanel />);
    fireEvent.click(tabOf("扩展生态"));
    await waitFor(() => expect(cardOf("pi:npm:pi-sleep-agent")).not.toBeNull());
    const weeklyOf = (ref: string) =>
      cardOf(ref)?.querySelector("[data-market-weekly]")?.textContent ?? "";
    expect(weeklyOf("pi:npm:pi-sleep-agent")).toBe("49.02万/周");
    expect(weeklyOf("pi:npm:pi-web-access")).toBe("5843/周");
    expect(weeklyOf("pi:npm:modern-web-guidance")).toBe("5696/周");
    expect(weeklyOf("pi:npm:context-mode")).toBe("4326/周");
  });

  it("清单靠本机兜底：顶上写「清单可能不是最新」", async () => {
    mockBase({
      registry_list_status: () =>
        Promise.resolve({
          source: "cache",
          from_fallback: true,
          generated_at: new Date().toISOString(),
          days_stale: 0,
          fetched_at: new Date().toISOString(),
        }),
    });
    render(<PluginMarketPanel />);
    fireEvent.click(tabOf("扩展生态"));
    await waitFor(() => expect(noticeOf("fallback")).not.toBeNull());
    expect(within(noticeOf("fallback")!).getByText("清单可能不是最新")).toBeTruthy();
  });

  it("清单 8 天没同步：顶上写「清单 8 天没更新了」，列表照常渲染（R15-06 模拟形态）", async () => {
    mockBase({
      registry_list_status: () =>
        Promise.resolve({
          source: "gitee",
          from_fallback: false,
          generated_at: new Date(Date.now() - 8 * 86400_000).toISOString(),
          days_stale: 8,
          fetched_at: new Date().toISOString(),
        }),
    });
    render(<PluginMarketPanel />);
    fireEvent.click(tabOf("扩展生态"));
    await waitFor(() => expect(noticeOf("stale")).not.toBeNull());
    expect(within(noticeOf("stale")!).getByText("清单 8 天没更新了")).toBeTruthy();
    // 列表照常能用。
    await waitFor(() => expect(cardOf("pi:npm:pi-big")).not.toBeNull());
    // 不到 7 天不提示。
  });

  it("清单 3 天没同步：不写提示", async () => {
    mockBase({
      registry_list_status: () =>
        Promise.resolve({
          source: "gitee",
          from_fallback: false,
          generated_at: new Date(Date.now() - 3 * 86400_000).toISOString(),
          days_stale: 3,
          fetched_at: new Date().toISOString(),
        }),
    });
    render(<PluginMarketPanel />);
    fireEvent.click(tabOf("扩展生态"));
    await waitFor(() => expect(cardOf("pi:npm:pi-big")).not.toBeNull());
    expect(noticeOf("stale")).toBeNull();
  });

  it("完整包名清单里搜不到 → 直查镜像：是 pi 扩展就出卡并标来源", async () => {
    const lookup = vi.fn().mockResolvedValue({
      name: "pi-obscure",
      description: "冷门但真的",
      npm_package: "pi-obscure",
      github_url: null,
      install_command: "pi install npm:pi-obscure",
      category: "扩展包",
      kind_label: "扩展包",
      detail_url: "https://www.npmjs.com/package/pi-obscure",
      stars: null,
      weekly_downloads: 5,
      download_trend: null,
      search_text: "",
    });
    mockBase({
      piindex_search: () => Promise.resolve([]),
      pi_package_lookup: lookup,
    });
    render(<PluginMarketPanel />);
    fireEvent.click(tabOf("扩展生态"));
    const box = (await waitFor(() =>
      screen.getByPlaceholderText("搜索…"),
    )) as HTMLInputElement;
    // 触发 300ms 防抖后的搜索。
    fireEvent.change(box, { target: { value: "pi-obscure" } });
    await waitFor(() => expect(lookup).toHaveBeenCalled(), { timeout: 3000 });
    expect(lookup.mock.calls[0][0]).toMatchObject({ package: "pi-obscure" });
    await waitFor(() => expect(cardOf("pi:npm:pi-obscure")).not.toBeNull());
    expect(
      within(cardOf("pi:npm:pi-obscure")!).getByText("按包名从 npm 镜像查的"),
    ).toBeTruthy();
  });

  it("完整包名直查镜像：不是 pi 扩展 → 提示「这不是 pi 扩展」", async () => {
    mockBase({
      piindex_search: () => Promise.resolve([]),
      pi_package_lookup: () =>
        Promise.reject(
          new Error("这不是 pi 扩展（npm 上有这个包，但它没带 pi 扩展入口）"),
        ),
    });
    render(<PluginMarketPanel />);
    fireEvent.click(tabOf("扩展生态"));
    const box = (await waitFor(() =>
      screen.getByPlaceholderText("搜索…"),
    )) as HTMLInputElement;
    fireEvent.change(box, { target: { value: "left-pad" } });
    await waitFor(
      () => expect(screen.getByText(/这不是 pi 扩展/)).toBeTruthy(),
      { timeout: 3000 },
    );
  });

  it("普通关键词搜不到不触发直查（不是包名形态）", async () => {
    const lookup = vi.fn().mockResolvedValue(null);
    mockBase({
      piindex_search: () => Promise.resolve([]),
      pi_package_lookup: lookup,
    });
    render(<PluginMarketPanel />);
    fireEvent.click(tabOf("扩展生态"));
    const box = (await waitFor(() =>
      screen.getByPlaceholderText("搜索…"),
    )) as HTMLInputElement;
    fireEvent.change(box, { target: { value: "网页 搜索 两个词" } });
    // 防抖 300ms + 一段余量：不调用。
    await new Promise((r) => setTimeout(r, 900));
    expect(lookup).not.toHaveBeenCalled();
  });

  it("npm 现搜兜底卡每条标明「按关键词从 npm 搜的」（确认67）", async () => {
    mockBase({
      piindex_search: () => Promise.reject(new Error("清单三级回落全空")),
      pi_package_search: () =>
        Promise.resolve([
          { name: "pi-fireworks", version: "0.5.0", description: "d", publisher: "x", date: "2026-12-01" },
          { name: "pi-other", version: "1.0.0", description: "d", publisher: "", date: "" },
        ]),
    });
    render(<PluginMarketPanel />);
    fireEvent.click(tabOf("扩展生态"));
    await waitFor(() => expect(cardOf("pi:npm:pi-fireworks")).not.toBeNull());
    expect(screen.getAllByText("按关键词从 npm 搜的").length).toBe(2);
  });

  it("「更新清单」按钮照旧能手动刷（文案换成更新清单，仍调 piindex_refresh）", async () => {
    const refresh = vi.fn().mockResolvedValue(LIST_OUT_OF_ORDER);
    mockBase({ piindex_refresh: refresh });
    render(<PluginMarketPanel />);
    fireEvent.click(tabOf("扩展生态"));
    await waitFor(() => expect(cardOf("pi:npm:pi-big")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "更新清单" }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });
});
