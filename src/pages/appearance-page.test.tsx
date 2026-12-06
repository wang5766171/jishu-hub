/**
 * 外观设置页的版式（用户 2026-12-03 反馈）：「系统配色」「我的配色」「窗口」是二级标题，
 * 要比正文大；分组之间要有足够的间距，不能上下挤在一起。
 * jsdom 量不了真实像素：这里核对字号档位与间距类名（text-base 16px > 正文 text-sm 14px；分组间 space-y-10），
 * 真实尺寸由场景包在实例上量。
 */
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppearancePage } from "./appearance-page";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/hooks/use-theme", () => ({
  useTheme: () => ({ theme: "dark", setTheme: vi.fn() }),
}));
vi.mock("@/features/session-kernel/plugins/registry", () => ({
  listSessionPlugins: () => [],
}));
// 主题编辑器是独立的弹层，这里只看版式
vi.mock("./plugin-theme-wizard", () => ({ PluginThemeWizard: () => null }));

const classOf = (node: Element) => node.className;

describe("外观设置页的版式", () => {
  beforeEach(() => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "plugin_list") return { plugins: [] };
      if (cmd === "window_close_behavior_get") return "ask";
      return null;
    });
  });
  afterEach(cleanup);

  it("「系统配色」「我的配色」「氛围光」「窗口」是二级标题（h3、16 像素、加粗），比正文（14 像素）大；页面标题更大一级（h2、18 像素）", async () => {
    const { container } = render(<AppearancePage />);
    // v0.10.1 需求1 A4-3：多了一组「氛围光」（开关），和另外三组同一个二级标题件
    const sectionTitles = ["系统配色", "我的配色", "氛围光", "窗口"].map((name) => screen.getByRole("heading", { level: 3, name }));
    for (const title of sectionTitles) {
      expect(classOf(title)).toMatch(/\btext-base\b/);
      expect(classOf(title)).toMatch(/\bfont-semibold\b/);
      expect(classOf(title)).not.toMatch(/text-muted-foreground/);
    }
    const pageTitle = screen.getByRole("heading", { level: 2, name: "外观" });
    expect(classOf(pageTitle)).toMatch(/\btext-lg\b/);
    expect(classOf(pageTitle)).toMatch(/\bfont-semibold\b/);
    // 正文：卡片上的名字与「关闭窗口时」是 14 像素，说明文字 12 像素——都比二级标题小
    expect(classOf(screen.getByRole("button", { name: /暗色/ }).querySelector("span") as Element)).toMatch(/\btext-sm\b/);
    expect(classOf(screen.getByText("关闭窗口时"))).toMatch(/\btext-sm\b/);
    expect(classOf(screen.getByText("选择你喜欢的界面配色，或创建自己的配色方案。"))).toMatch(/\btext-xs\b/);
    // 四组依次是：系统配色 → 我的配色 → 氛围光 → 窗口（标题按这个顺序出现）
    const ordered = Array.from(container.querySelectorAll("h3")).map((node) => node.textContent);
    expect(ordered).toEqual(["系统配色", "我的配色", "氛围光", "窗口"]);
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
      // 等「关闭窗口时」读回来（它读完才画单选钮）
      await screen.findByRole("radio", { name: /ask/i });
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
