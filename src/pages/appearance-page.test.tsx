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
  /** 组合清单读回来了没有（「我的配色」有几张卡要看它）。 */
  composedReady: true,
}));

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/hooks/use-theme", () => ({
  useTheme: () => state.theme,
  isBuiltinTheme: (value: string) => ["light", "colorful", "dark"].includes(value),
}));
// 装载器其余的照旧，只把「组合清单读回来了没有」换成用例能拨的
vi.mock("@/features/session-kernel/capabilities/composition/loader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/session-kernel/capabilities/composition/loader")>()),
  composedReady: () => state.composedReady,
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
/** 主题编辑器是独立的弹层：替身只记 props，测试断言「怎么打开它」不渲染它内部。 */
const wizardLast = vi.hoisted(() => ({ last: null as Record<string, unknown> | null }));
vi.mock("./plugin-theme-wizard", () => ({
  PluginThemeWizard: (props: Record<string, unknown>) => {
    wizardLast.last = props;
    return null;
  },
}));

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
    state.composedReady = true;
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
    // v0.10.3 需求17：区块标题行共用件——行容器里操作紧跟标题（不再两端对齐、行尾不放东西）
    const row = myTitle.closest("[data-section-header-row]") as HTMLElement;
    expect(within(row).getByRole("button", { name: /新增配色/ })).toBeInTheDocument();
    expect(classOf(row)).toMatch(/\bitems-center\b/);
    expect(classOf(row)).not.toMatch(/justify-between/);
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

  it("选中的主题被禁用了、装载器已经回报：这一页那份启用清单还没读到，卡就得置灰不可点——不等第二份确认", async () => {
    state.plugins = [{ id: "session.theme-forest", displayNameFallback: "森林", theme: { base: "dark" } }];
    state.theme = { preference: "session.theme-forest", status: { state: "fallback", reason: "disabled", to: "dark" }, setTheme: vi.fn(), saveError: null };
    // 启用清单一直读不回来（清单读得不快的时候，装载器的回报先到）。
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "plugin_list") return new Promise(() => {});
      if (cmd === "window_close_behavior_get") return "ask";
      if (cmd === "load_density") return null;
      if (cmd === "get_ambient_light") return false;
      throw new Error(`不该调这个命令：${cmd}`);
    });
    render(<AppearancePage />);
    await waitFor(() => expect(document.querySelector("[data-theme-card-fallback=disabled]")).not.toBeNull());
    const card = cardNamed("森林");
    expect(document.querySelector("[data-theme-card-fallback]")?.textContent).toContain("已禁用，当前回落到暗色");
    // 装载器说它被禁用了：清单没到也不能点
    expect(card.querySelector("button")?.hasAttribute("disabled")).toBe(true);
    expect(card.className).toMatch(/\bopacity-70\b/);
    expect(enableButton()).not.toBeNull();
  });

  it("选中的主题被禁用了、装载器已经回报：这一页那份启用清单还是旧值（写着启用），以装载器的为准，卡照样不可点", async () => {
    state.plugins = [{ id: "session.theme-forest", displayNameFallback: "森林", theme: { base: "dark" } }];
    state.enabled = new Set(["session.theme-forest"]);
    state.theme = { preference: "session.theme-forest", status: { state: "fallback", reason: "disabled", to: "dark" }, setTheme: vi.fn(), saveError: null };
    render(<AppearancePage />);
    await waitFor(() => expect(document.querySelector("[data-theme-card-fallback=disabled]")).not.toBeNull());
    await act(async () => {
      cardNamed("森林").querySelector("button")?.click();
    });
    // 被禁用的主题点了也不选
    expect(state.theme.setTheme).not.toHaveBeenCalled();
    expect(cardNamed("森林").querySelector("button")?.hasAttribute("disabled")).toBe(true);
    expect(cardNamed("森林").className).toMatch(/\bopacity-70\b/);
  });

  it("没选中的主题被禁用了：装载器不管它，只看这一页的启用清单——清单读到「已禁用」，卡置灰不可点、标着已禁用", async () => {
    state.plugins = [{ id: "session.theme-forest", displayNameFallback: "森林", theme: { base: "light" } }];
    state.enabled = new Set();
    render(<AppearancePage />);
    await waitFor(() => expect(document.querySelector("[data-theme-card-disabled]")).not.toBeNull());
    expect(cardNamed("森林").querySelector("button")?.hasAttribute("disabled")).toBe(true);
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

/**
 * 没生效的三种原因在界面上都说得清（v0.10.1 需求1 D-4 三态；评审 ④⑤）。
 * 以前只有「已禁用」有说明：样式表读不出来时卡上照样打勾、一个字不写；选的主题被删掉以后没有任何一项打勾、也没有一句话。
 * 判定只认装载器的回报（useTheme 的 status）——这里直接给它各种判定。
 */
describe("外观页 · 三种回落原因都说得清", () => {
  beforeEach(() => {
    state.composedReady = true;
    state.plugins = [];
    state.enabled = new Set();
    state.cssMap = {};
    state.introduced = [];
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "plugin_list") return { plugins: state.plugins.map((p) => ({ id: p.id, enabled: state.enabled.has(p.id) })) };
      if (cmd === "window_close_behavior_get") return "ask";
      if (cmd === "load_density") return null;
      if (cmd === "get_ambient_light") return false;
      return null;
    });
  });
  afterEach(cleanup);

  const fallbackNote = (reason: string) => document.querySelector(`[data-theme-card-fallback="${reason}"]`) as HTMLElement | null;

  it("已禁用：卡上写「已禁用，当前回落到 X」，给一键启用", async () => {
    state.plugins = [{ id: "session.theme-forest", displayNameFallback: "森林", theme: { base: "dark" } }];
    state.enabled = new Set();
    state.theme = { preference: "session.theme-forest", status: { state: "fallback", reason: "disabled", to: "dark" }, setTheme: vi.fn(), saveError: null };
    render(<AppearancePage />);
    await waitFor(() => expect(fallbackNote("disabled")?.textContent).toContain("已禁用，当前回落到暗色"));
    expect(fallbackNote("disabled")?.querySelector("[data-theme-enable]")).not.toBeNull();
  });

  it("样式表读不出来：卡还在、还是用户选的（打着勾），写明读不出来、现在回落到哪一档；它本来就是启用的，不给启用钮", async () => {
    state.plugins = [{ id: "session.theme-forest", displayNameFallback: "森林", theme: { base: "light" } }];
    state.enabled = new Set(["session.theme-forest"]);
    state.theme = { preference: "session.theme-forest", status: { state: "fallback", reason: "load-failed", to: "light" }, setTheme: vi.fn(), saveError: null };
    render(<AppearancePage />);
    await waitFor(() => expect(fallbackNote("load-failed")).not.toBeNull());
    expect(fallbackNote("load-failed")?.textContent).toBe("样式表读不出来，当前回落到浅色");
    // 是用户选的那个：卡照样打勾；没有「启用」钮（它没被禁用）
    expect(cardNamed("森林").hasAttribute("data-selected")).toBe(true);
    expect(fallbackNote("load-failed")?.querySelector("[data-theme-enable]")).toBeNull();
    // 别的说明不在
    expect(document.querySelector("[data-theme-card-disabled]")).toBeNull();
    expect(document.querySelector("[data-theme-card-loading]")).toBeNull();
  });

  it("选的主题已经不在了（被删了）：没有一张卡打勾，「系统配色」上方写明是哪一个、现在看的是哪一档", async () => {
    state.theme = { preference: "session.theme-gone", status: { state: "fallback", reason: "missing", to: "colorful" }, setTheme: vi.fn(), saveError: null };
    render(<AppearancePage />);
    await waitFor(() => expect(document.querySelector("[data-theme-missing]")).not.toBeNull());
    expect(document.querySelector("[data-theme-missing]")?.textContent).toBe("你选的主题（session.theme-gone）已经不在了，现在是彩色。");
    expect(document.querySelectorAll("[data-theme-card][data-selected]")).toHaveLength(0);
    // 这一行在「系统配色」那一组上面
    const missing = document.querySelector("[data-theme-missing]") as HTMLElement;
    const systemTitle = screen.getByRole("heading", { level: 3, name: "系统配色" });
    expect(missing.compareDocumentPosition(systemTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 列表读回来了、确实没有自定义配色：空态照旧（这句说的是「还没有」，不矛盾）
    expect(screen.getByText("还没有自定义配色")).toBeTruthy();
  });

  it("选的主题在、也生效着：什么说明都不写", async () => {
    state.plugins = [{ id: "session.theme-forest", displayNameFallback: "森林", theme: { base: "dark" } }];
    state.enabled = new Set(["session.theme-forest"]);
    state.theme = { preference: "session.theme-forest", status: { state: "ready" }, setTheme: vi.fn(), saveError: null };
    render(<AppearancePage />);
    await waitFor(() => expect(cardNamed("森林")).toBeTruthy());
    expect(document.querySelector("[data-theme-card-fallback]")).toBeNull();
    expect(document.querySelector("[data-theme-missing]")).toBeNull();
    expect(document.querySelector("[data-theme-card-loading]")).toBeNull();
  });

  it("说明只认装载器的判定：这一页还没读到「启没启用」，卡上已经写着「已禁用，当前回落到暗色」", async () => {
    state.plugins = [{ id: "session.theme-forest", displayNameFallback: "森林", theme: { base: "dark" } }];
    state.theme = { preference: "session.theme-forest", status: { state: "fallback", reason: "disabled", to: "dark" }, setTheme: vi.fn(), saveError: null };
    // 「启没启用」那一次读一直不回来
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "plugin_list") return new Promise(() => {});
      return cmd === "load_density" ? null : cmd === "get_ambient_light" ? false : "ask";
    });
    render(<AppearancePage />);
    await waitFor(() => expect(fallbackNote("disabled")?.textContent).toContain("已禁用，当前回落到暗色"));
  });

  it("清单还没读回来、装载器还没判：不写「找不到」——启动那一下不闪这一句", () => {
    state.composedReady = false;
    state.plugins = [];
    state.theme = { preference: "session.theme-gone", status: { state: "loading" }, setTheme: vi.fn(), saveError: null };
    render(<AppearancePage />);
    expect(document.querySelector("[data-theme-missing]")).toBeNull();
  });
});

/** 「我的配色」在组合清单读回来之前画占位（评审 ㉒；同 D9 丙：还没读到不下结论）。 */
describe("外观页 · 「我的配色」读回来之前画占位", () => {
  beforeEach(() => {
    state.composedReady = false;
    state.plugins = [];
    state.enabled = new Set();
    state.cssMap = {};
    state.introduced = [];
    state.theme = { preference: "dark", status: { state: "ready" }, setTheme: vi.fn(), saveError: null };
  });
  afterEach(cleanup);

  it("清单没回来：画占位，不写「还没有自定义配色」，也不画卡", () => {
    render(<AppearancePage />);
    expect(document.querySelector("[data-my-colors-loading]")).not.toBeNull();
    expect(screen.queryByText("还没有自定义配色")).toBeNull();
    expect(document.querySelectorAll("[data-theme-card][data-jishu-theme-preview]")).toHaveLength(0);
    // 占位块对读屏说「加载中」
    expect(document.querySelector("[data-my-colors-loading]")?.getAttribute("aria-busy")).toBe("true");
  });

  it("读回来：有几张卡画几张；确实一个都没有才写「还没有自定义配色」", () => {
    const view = render(<AppearancePage />);
    state.plugins = [{ id: "session.theme-ocean", displayNameFallback: "海洋蓝", theme: { base: "dark" } }];
    state.enabled = new Set(["session.theme-ocean"]);
    // 清单读回来那一刻这一页重画
    state.composedReady = true;
    view.rerender(<AppearancePage />);
    expect(document.querySelector("[data-my-colors-loading]")).toBeNull();
    expect(cardNamed("海洋蓝")).toBeTruthy();

    cleanup();
    state.plugins = [];
    render(<AppearancePage />);
    expect(screen.getByText("还没有自定义配色")).toBeTruthy();
  });

  it("没装过主题的用户一进来看到的是占位，不是先闪一下「还没有」", () => {
    state.composedReady = false;
    const view = render(<AppearancePage />);
    expect(document.querySelector("[data-my-colors-loading]")).not.toBeNull();
    state.composedReady = true;
    view.rerender(<AppearancePage />);
    expect(screen.getByText("还没有自定义配色")).toBeTruthy();
  });
});

/** 外观页的每张主题卡都是真实预览子树：只注入那个主题的主题块，不把它「自定义 CSS」里的规则带进页面（v0.10.1 评审 ⑫）。 */
describe("外观页 · 主题卡不把作者追加的规则带进页面", () => {
  beforeEach(() => {
    state.composedReady = true;
    state.enabled = new Set(["session.theme-loud"]);
    state.introduced = [];
    state.theme = { preference: "dark", status: { state: "ready" }, setTheme: vi.fn(), saveError: null };
    state.plugins = [{ id: "session.theme-loud", displayNameFallback: "大嗓门", theme: { base: "dark" } }];
    // 这个主题没被选中（选的是暗色）；它的「自定义 CSS」里写了不带主题限定的全局规则
    state.cssMap = {
      "session.theme-loud": [
        '[data-jishu-theme="session.theme-loud"] {',
        "  --color-background: #0b1220;",
        "}",
        "",
        "/* 自定义 CSS */",
        "body { display: none; }",
        ".chat-sidebar { background: red; }",
      ].join("\n"),
    };
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "plugin_list") return { plugins: state.plugins.map((p) => ({ id: p.id, enabled: state.enabled.has(p.id) })) };
      return cmd === "load_density" ? null : cmd === "get_ambient_light" ? false : "ask";
    });
  });
  afterEach(cleanup);

  it("卡里只有主题块那一段：没选中的主题的全局规则不会因为打开外观页而生效", async () => {
    render(<AppearancePage />);
    await waitFor(() => expect(cardNamed("大嗓门")).toBeTruthy());
    const sheet = cardNamed("大嗓门").querySelector("[data-jishu-theme-preview] style")?.textContent ?? "";
    expect(sheet).toBe('[data-jishu-theme="session.theme-loud"] {\n  --color-background: #0b1220;\n}');
    // 整份样式表里的那几条都不在页面上
    for (const style of document.querySelectorAll("style")) {
      expect(style.textContent ?? "").not.toContain("display: none");
      expect(style.textContent ?? "").not.toContain("chat-sidebar");
    }
  });
});
/** 外观页 · 卡片上的操作钮（v0.10.3 需求11）：编辑（复制一份笔三落地）。 */
describe("外观页 · 卡片操作钮（需求11）", () => {
  beforeEach(() => {
    wizardLast.last = null;
    state.theme = { preference: "dark", status: { state: "ready" }, setTheme: vi.fn(), saveError: null };
    state.plugins = [];
    state.enabled = new Set();
    state.cssMap = {};
    state.introduced = [];
    state.composedReady = true;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "plugin_list") return { plugins: state.plugins.map((p) => ({ id: p.id, enabled: state.enabled.has(p.id) })) };
      if (cmd === "plugin_read_file") return { path: "C:\\plugins\\x\\theme.css", content: '[data-jishu-theme="x"] { --color-primary: #123456; }' };
      return cmd === "load_density" ? null : cmd === "get_ambient_light" ? false : "ask";
    });
  });
  afterEach(cleanup);

  it("自己建的主题卡上有「编辑」「删除」；点「编辑」把带 id / 名字 / 基座的目标交给编辑器", async () => {
    state.plugins = [{ id: "session.theme-ocean", displayNameFallback: "海洋蓝", theme: { base: "dark" } }];
    render(<AppearancePage />);
    await waitFor(() => expect(cardNamed("海洋蓝")).toBeTruthy());
    const card = cardNamed("海洋蓝");
    expect(card.querySelector("button[title='编辑这套配色']")).not.toBeNull();
    expect(card.querySelector("button[title='删除此配色']")).not.toBeNull();
    await act(async () => {
      (card.querySelector("button[title='编辑这套配色']") as HTMLElement).click();
    });
    expect(wizardLast.last?.editTarget).toEqual({ id: "session.theme-ocean", name: "海洋蓝", base: "dark" });
  });
  it("随包的「午夜蓝」和系统配色三张卡：没有「编辑」、没有「删除」，有「复制一份」（R11-08）", async () => {
    state.plugins = [{ id: "session.theme-midnight", displayNameFallback: "午夜蓝", theme: { base: "dark" } }];
    render(<AppearancePage />);
    await waitFor(() => expect(cardNamed("午夜蓝")).toBeTruthy());
    const midnight = cardNamed("午夜蓝");
    expect(midnight.querySelector("button[title='编辑这套配色']")).toBeNull();
    expect(midnight.querySelector("button[title='删除此配色']")).toBeNull();
    expect(midnight.querySelector("button[title='复制一份']")).not.toBeNull();
    for (const name of ["浅色", "彩色", "暗色"]) {
      const card = cardNamed(name);
      expect(card.querySelector("button[title='编辑这套配色']")).toBeNull();
      expect(card.querySelector("button[title='删除此配色']")).toBeNull();
      expect(card.querySelector("button[title='复制一份']")).not.toBeNull();
    }
  });

  it("点「复制一份」（用户主题）：读它的样式表、以现值为模板交给编辑器，名字带「副本」", async () => {
    state.plugins = [{ id: "session.theme-ocean", displayNameFallback: "海洋蓝", theme: { base: "dark" } }];
    render(<AppearancePage />);
    await waitFor(() => expect(cardNamed("海洋蓝")).toBeTruthy());
    await act(async () => {
      (cardNamed("海洋蓝").querySelector("button[title='复制一份']") as HTMLElement).click();
    });
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("plugin_read_file", { pluginId: "session.theme-ocean", file: "theme.css" }));
    await waitFor(() => {
      const source = wizardLast.last?.duplicateSource as { name: string; base: string; vars: Record<string, string> } | undefined;
      expect(source?.name).toBe("海洋蓝 副本");
      expect(source?.base).toBe("dark");
      expect(source?.vars["--color-primary"]).toBe("#123456");
    });
  });

  it("点「复制一份」（系统配色）：不用读文件，基座变量探针读出来交编辑器（复制内置 = 拿那档当模板）", async () => {
    render(<AppearancePage />);
    await act(async () => {
      (cardNamed("浅色").querySelector("button[title='复制一份']") as HTMLElement).click();
    });
    await waitFor(() => {
      const source = wizardLast.last?.duplicateSource as { name: string; base: string; vars: Record<string, string> } | undefined;
      expect(source?.name).toBe("浅色 副本");
      expect(source?.base).toBe("light");
      expect(typeof source?.vars).toBe("object");
    });
  });


});

