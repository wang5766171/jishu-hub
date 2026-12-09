/**
 * 外观设置页。
 *
 * 版式（用户 2026-12-03 反馈）：「系统配色」「我的配色」「氛围光」「界面密度」是二级标题，
 * 要比正文大；分组之间要有足够的间距，不能上下挤在一起。jsdom 量不了真实像素：这里核对字号档位与
 * 间距类名（text-base 16px > 正文 text-sm 14px；分组间 space-y-10），真实尺寸由场景包在实例上量。
 * 「关闭窗口时」原来也在这一页底部，v0.10.1 E-1 提成了和外观平级的「窗口」页（pages/window-page.tsx）。
 *
 * v0.10.1 需求1 D 部分：
 * - 每张主题卡里是界面预览的缩小版（D-5），不再是三格色卡；
 * - 回落态（D-4）：用户选的主题被禁用了，卡不消失，写明「已禁用，当前回落到暗色」，一键启用；
 * - 对比度警示点（D-3）：主题自己带来的不达标项，悬停说明是哪一对、差多少；
 * - 界面密度三选一（D-7）。
 */
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppearancePage, DensitySetting } from "./appearance-page";

const state = vi.hoisted(() => ({
  theme: { preference: "dark", status: { state: "ready" } as unknown, setTheme: vi.fn(), saveError: null as string | null },
  plugins: [] as Array<{ id: string; displayNameFallback: string; theme: { base: string; preview?: string[] } }>,
  enabled: new Set<string>(),
  cssMap: {} as Record<string, string | null>,
  introduced: [] as Array<{ check: { id: string; fg: string; bg: string; min: number }; ratio: number | null; status: string; suggestion: unknown; for?: string }>,
  changeDensity: vi.fn(async (_next: string) => undefined),
  densitySnapshot: { density: "standard", status: "ready", error: null as string | null },
}));

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/hooks/use-theme", () => ({
  useTheme: () => state.theme,
}));
vi.mock("@/hooks/use-density", () => ({
  DENSITY_LEVELS: ["compact", "standard", "comfortable"],
  useDensity: () => state.densitySnapshot,
  changeDensity: (next: string) => state.changeDensity(next),
  loadDensity: async () => undefined,
}));
vi.mock("@/features/session-kernel/plugins/registry", () => ({
  listSessionPlugins: () => state.plugins,
}));
vi.mock("@/features/theme/use-theme-previews", () => ({
  usePluginThemeCss: () => state.cssMap,
  useThemeContrast: (id: string) => state.introduced.filter((f) => f.for === id),
}));
// 主题编辑器是独立的弹层，这里不看
vi.mock("./plugin-theme-wizard", () => ({ PluginThemeWizard: () => null }));

const classOf = (node: Element) => node.className;
/** 属性值里带点，选择器要加引号。 */
const enableButton = () => document.querySelector('[data-theme-enable="session.theme-forest"]') as HTMLElement | null;
const cardNamed = (name: string) => screen.getByText(name).closest("[data-theme-card]") as HTMLElement;

describe("外观设置页的版式", () => {
  beforeEach(() => {
    state.theme = { preference: "dark", status: { state: "ready" }, setTheme: vi.fn(), saveError: null };
    state.plugins = [];
    state.enabled = new Set();
    state.cssMap = {};
    state.introduced = [];
    state.densitySnapshot = { density: "standard", status: "ready", error: null };
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "plugin_list") return { plugins: state.plugins.map((p) => ({ id: p.id, enabled: state.enabled.has(p.id) })) };
      if (cmd === "window_close_behavior_get") return "ask";
      if (cmd === "load_density") return null;
      if (cmd === "get_ambient_light") return false;
      return null;
    });
  });
  afterEach(cleanup);

  it("「系统配色」「我的配色」「氛围光」「界面密度」是二级标题（h3、16 像素、加粗），比正文（14 像素）大；页面标题更大一级（h2、18 像素）", async () => {
    const { container } = render(<AppearancePage />);
    // v0.10.1 需求1 A4-3：多了一组「氛围光」（开关）；D-7：多了一组「界面密度」——都和另外几组同一个二级标题件。
    // 「关闭窗口时」不在这一页了（E-1 提成了和外观平级的「窗口」页）。
    const sectionTitles = ["系统配色", "我的配色", "氛围光", "界面密度"].map((name) => screen.getByRole("heading", { level: 3, name }));
    for (const title of sectionTitles) {
      expect(classOf(title)).toMatch(/\btext-base\b/);
      expect(classOf(title)).toMatch(/\bfont-semibold\b/);
      expect(classOf(title)).not.toMatch(/text-muted-foreground/);
    }
    const pageTitle = screen.getByRole("heading", { level: 2, name: "外观" });
    expect(classOf(pageTitle)).toMatch(/\btext-lg\b/);
    expect(classOf(pageTitle)).toMatch(/\bfont-semibold\b/);
    // 正文：卡片上的名字与密度的选项是 14 像素，说明文字 12 像素——都比二级标题小
    expect(classOf(screen.getByRole("button", { name: /暗色/ }).querySelector("span") as Element)).toMatch(/\btext-sm\b/);
    expect(classOf(screen.getByText("紧凑").closest("label") as Element)).toMatch(/\btext-sm\b/);
    expect(classOf(screen.getByText("选择你喜欢的界面配色，或创建自己的配色方案。"))).toMatch(/\btext-xs\b/);
    // 四组依次是：系统配色 → 我的配色 → 氛围光 → 界面密度（标题按这个顺序出现）
    const ordered = Array.from(container.querySelectorAll("h3")).map((node) => node.textContent);
    expect(ordered).toEqual(["系统配色", "我的配色", "氛围光", "界面密度"]);
    expect(screen.queryByText("关闭窗口时")).toBeNull();
  });

  it("分组之间的间距是 40 像素（space-y-10），不再是 24 像素；「新增配色」按钮和「我的配色」标题同一行", () => {
    const { container } = render(<AppearancePage />);
    const root = container.firstElementChild as HTMLElement;
    expect(classOf(root)).toMatch(/\bspace-y-10\b/);
    expect(classOf(root)).not.toMatch(/\bspace-y-6\b/);
    const myTitle = screen.getByRole("heading", { level: 3, name: "我的配色" });
    const row = myTitle.parentElement as HTMLElement;
    expect(within(row).getByRole("button", { name: /新增配色/ })).toBeInTheDocument();
    expect(classOf(row)).toMatch(/\bitems-center\b/);
  });

  it("英文界面下这一页没有汉字；三张系统卡的名字和标题栏的主题菜单用同一个词（v0.10.1 需求1 A2-3）", async () => {
    const { default: i18n } = await import("@/i18n");
    await i18n.changeLanguage("en");
    try {
      const { container } = render(<AppearancePage />);
      // 密度读回来才画三选一（读完才算这一页画完）
      await screen.findByRole("radio", { name: "Compact" });
      const text = container.textContent ?? "";
      expect(text).not.toMatch(/[\u3400-\u9fff]/);
      expect(screen.getByRole("heading", { level: 2, name: "Appearance" })).toBeInTheDocument();
      for (const name of ["Light", "Colorful", "Dark"]) {
        expect(screen.getByRole("button", { name })).toBeInTheDocument();
        // 和标题栏主题菜单同一个键
        expect(i18n.t(`theme.${name.toLowerCase()}`)).toBe(name);
      }
      expect(screen.getByRole("button", { name: /color scheme/i })).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage("zh");
    }
  });
});

describe("外观页 · 主题卡是界面预览（D-5）、回落态（D-4）、对比度警示点（D-3）", () => {
  beforeEach(() => {
    state.theme = { preference: "dark", status: { state: "ready" }, setTheme: vi.fn(), saveError: null };
    state.plugins = [];
    state.enabled = new Set();
    state.cssMap = {};
    state.introduced = [];
    invokeMock.mockImplementation(async (cmd: string, args?: { pluginId?: string }) => {
      if (cmd === "plugin_list") return { plugins: state.plugins.map((p) => ({ id: p.id, enabled: state.enabled.has(p.id) })) };
      if (cmd === "plugin_set_enabled") {
        state.enabled.add(String(args?.pluginId));
        return null;
      }
      if (cmd === "window_close_behavior_get") return "ask";
      if (cmd === "load_density") return null;
      if (cmd === "get_ambient_light") return false;
      throw new Error(`不该调这个命令：${cmd}`);
    });
  });
  afterEach(cleanup);

  it("系统配色三张卡，每张里是界面预览的缩小版；点哪张就选哪张", async () => {
    render(<AppearancePage />);
    for (const name of ["浅色", "彩色", "暗色"]) {
      const card = cardNamed(name);
      expect(card.querySelectorAll("[data-jishu-theme-preview-frame=card]")).toHaveLength(1);
    }
    expect(cardNamed("暗色").hasAttribute("data-selected")).toBe(true);
    expect(cardNamed("浅色").hasAttribute("data-selected")).toBe(false);
    await act(async () => {
      screen.getByText("浅色").closest("button")?.click();
    });
    expect(state.theme.setTheme).toHaveBeenCalledWith("light");
  });

  it("我的配色：已安装的主题各一张卡，预览读的是它的样式表", async () => {
    state.plugins = [{ id: "session.theme-ocean", displayNameFallback: "海洋蓝", theme: { base: "dark" } }];
    state.enabled = new Set(["session.theme-ocean"]);
    state.cssMap = { "session.theme-ocean": '[data-jishu-theme="session.theme-ocean"]{--color-background:#0b1220;}' };
    render(<AppearancePage />);
    await waitFor(() => expect(cardNamed("海洋蓝")).toBeTruthy());
    const preview = cardNamed("海洋蓝").querySelector("[data-jishu-theme-preview]") as HTMLElement;
    expect(preview.getAttribute("data-jishu-theme")).toBe("session.theme-ocean");
    expect(preview.querySelector("style")?.textContent).toContain("--color-background:#0b1220;");
    await act(async () => {
      screen.getByText("海洋蓝").closest("button")?.click();
    });
    expect(state.theme.setTheme).toHaveBeenCalledWith("session.theme-ocean");
  });

  it("回落态：用户选的主题被禁用了——卡不消失，写明回落到哪一档，一键启用；启用不再另选一次", async () => {
    state.plugins = [{ id: "session.theme-forest", displayNameFallback: "森林", theme: { base: "dark" } }];
    state.theme = { preference: "session.theme-forest", status: { state: "fallback", reason: "disabled", to: "dark" }, setTheme: vi.fn(), saveError: null };
    render(<AppearancePage />);
    await waitFor(() => expect(document.querySelector("[data-theme-card-fallback=disabled]")).not.toBeNull());
    expect(document.querySelector("[data-theme-card-fallback]")?.textContent).toContain("已禁用，当前回落到暗色");
    expect(cardNamed("森林").querySelector("button")?.hasAttribute("disabled")).toBe(true);
    await act(async () => {
      enableButton()?.click();
    });
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("plugin_set_enabled", { pluginId: "session.theme-forest", enabled: true }));
    // 它本来就是用户选的：启用即可，不用再选一次
    expect(state.theme.setTheme).not.toHaveBeenCalled();
  });

  it("别的被禁用的主题：标着已禁用；点启用就顺带选上它", async () => {
    state.plugins = [{ id: "session.theme-forest", displayNameFallback: "森林", theme: { base: "light" } }];
    render(<AppearancePage />);
    await waitFor(() => expect(document.querySelector("[data-theme-card-disabled]")).not.toBeNull());
    expect(document.querySelector("[data-theme-card-disabled]")?.textContent).toContain("已禁用");
    await act(async () => {
      enableButton()?.click();
    });
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("plugin_set_enabled", { pluginId: "session.theme-forest", enabled: true }));
    expect(state.theme.setTheme).toHaveBeenCalledWith("session.theme-forest");
  });

  it("启用失败：原因显示出来", async () => {
    state.plugins = [{ id: "session.theme-forest", displayNameFallback: "森林", theme: { base: "light" } }];
    render(<AppearancePage />);
    await waitFor(() => expect(enableButton()).not.toBeNull());
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "plugin_list") return { plugins: [{ id: "session.theme-forest", enabled: false }] };
      if (cmd === "plugin_set_enabled") throw new Error("nope");
      return cmd === "load_density" ? null : cmd === "get_ambient_light" ? false : "ask";
    });
    await act(async () => {
      enableButton()?.click();
    });
    await waitFor(() => expect(document.querySelector("[data-appearance-error]")?.textContent).toContain("nope"));
  });

  it("对比度警示点：主题自己带来的不达标项，悬停说明是哪一对、差多少；没有问题就不画", async () => {
    state.plugins = [
      { id: "session.theme-bad", displayNameFallback: "看不清", theme: { base: "dark" } },
      { id: "session.theme-ok", displayNameFallback: "没问题", theme: { base: "dark" } },
    ];
    state.enabled = new Set(["session.theme-bad", "session.theme-ok"]);
    state.introduced = [{
      for: "session.theme-bad",
      check: { id: "bubble", fg: "--message-user-fg", bg: "--message-user-bg", min: 4.5 },
      ratio: 1.25,
      status: "fail",
      suggestion: null,
    }];
    render(<AppearancePage />);
    await waitFor(() => expect(cardNamed("看不清")).toBeTruthy());
    const warning = cardNamed("看不清").querySelector("[data-theme-contrast-warning]") as HTMLElement;
    expect(warning).not.toBeNull();
    expect(warning.getAttribute("title")).toContain("有 1 处文字和底色看不清");
    expect(warning.getAttribute("title")).toContain("气泡文字 / 气泡底：1.25:1（要求 4.5:1）");
    expect(cardNamed("没问题").querySelector("[data-theme-contrast-warning]")).toBeNull();
  });

  it("随包的示范主题没有删除钮；自己建的有", async () => {
    state.plugins = [
      { id: "session.theme-midnight", displayNameFallback: "午夜蓝", theme: { base: "dark" } },
      { id: "session.theme-ocean", displayNameFallback: "海洋蓝", theme: { base: "dark" } },
    ];
    state.enabled = new Set(["session.theme-midnight", "session.theme-ocean"]);
    render(<AppearancePage />);
    await waitFor(() => expect(cardNamed("海洋蓝")).toBeTruthy());
    expect(cardNamed("午夜蓝").querySelector("button[title='删除此配色']")).toBeNull();
    expect(cardNamed("海洋蓝").querySelector("button[title='删除此配色']")).not.toBeNull();
  });

  it("保存主题没存上的原因显示在「我的配色」下面", async () => {
    state.theme.saveError = "disk full";
    render(<AppearancePage />);
    await waitFor(() => expect(document.querySelector("[data-appearance-error]")?.textContent).toContain("disk full"));
  });
});

describe("外观页 · 界面密度（D-7）", () => {
  afterEach(cleanup);

  it("三选一，当前档位选中；点了就存", async () => {
    render(<DensitySetting />);
    const options = document.querySelectorAll("[data-density-option]");
    expect([...options].map((o) => o.getAttribute("data-density-option"))).toEqual(["compact", "standard", "comfortable"]);
    expect((document.querySelector("[data-density-option=standard]") as HTMLInputElement).checked).toBe(true);
    await act(async () => {
      (document.querySelector("[data-density-option=compact]") as HTMLElement).click();
    });
    expect(state.changeDensity).toHaveBeenCalledWith("compact");
  });

  it("读回来之前画占位，不画成一个确定的档位", () => {
    state.densitySnapshot = { density: "standard", status: "loading", error: null };
    render(<DensitySetting />);
    expect(document.querySelector("[data-density-loading]")).not.toBeNull();
    expect(document.querySelectorAll("input[type=radio]")).toHaveLength(0);
  });

  it("没存上的原因显示出来", () => {
    state.densitySnapshot = { density: "standard", status: "error", error: "disk full" };
    render(<DensitySetting />);
    expect(document.querySelector("[data-density-error]")?.textContent).toContain("disk full");
  });
});
