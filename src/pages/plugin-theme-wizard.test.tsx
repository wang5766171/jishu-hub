/**
 * 主题向导（v0.10.1 需求1 D-1 / D-2 / D-3 / D-5 / D-6）。
 * - 默认路径是 seed：选明暗和一个强调色，派生器给整张表；预设也是 seed；
 * - 预览是真实的主题子树，注入的样式表按预览专用的 id 生成；
 * - 高级路径：字段表读契约（36 个变量），不达标的对标红并给建议值，点了就改好；
 *   判不了的对照实说（v0.10.1 评审 P1：认不出的颜色以前被说成「每一对都够看」）；
 * - 字号页签没有了；保存时清单里写 contract = 2，样式表和预览是同一段文本。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));

import { ALL_THEME_TOKENS, parseThemeVars } from "@/features/theme/contract";
import { deriveTheme } from "@/features/theme/derive";
import { contrastRatio, parseColor } from "@/features/theme/contrast";
import { PluginThemeWizard } from "./plugin-theme-wizard";

/** 向导打开时的默认 seed。 */
const DEFAULT_DRAFT = deriveTheme({ mode: "dark", accent: "#3b82f6", tint: 0.5 }) as Record<string, string>;

/** 正在做的那个主题的预览子树（页面上还有六个预设的小样，别取错）。 */
const draftRoot = () => document.querySelector('[data-jishu-theme-preview][data-jishu-theme="jishu-theme-draft"]') as HTMLElement | null;
const draftStyle = () => draftRoot()?.querySelector("style")?.textContent ?? "";
const tokenInput = (token: string) => document.getElementById(`theme-token-${token}`) as HTMLInputElement | null;
const tokenRow = (token: string) => document.querySelector(`[data-theme-token="${token}"]`) as HTMLElement | null;
const savedCall = (cmd: string) => invokeMock.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1] as Record<string, string>);
const notice = (selector: string) => document.querySelector(selector) as HTMLElement | null;

function openWizard() {
  return render(<PluginThemeWizard open onOpenChange={() => undefined} onCreated={() => undefined} />);
}

/** 打开向导、切到「高级」、填上名字：后面的用例只管手填的值。 */
function openAdvanced() {
  openWizard();
  fireEvent.click(screen.getByRole("tab", { name: "高级" }));
  fireEvent.change(document.getElementById("theme-wizard-name") as HTMLElement, { target: { value: "森林绿" } });
}
const type = (token: string, value: string) => fireEvent.change(tokenInput(token) as HTMLElement, { target: { value } });
const clickSave = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /保存并安装/ }));
  });
};
/** 编辑模式的保存钮说的是「保存修改」。 */
const clickSaveEdits = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /保存修改/ }));
  });
};

describe("主题向导", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(null);
  });
  afterEach(cleanup);

  it("打开就是配色（seed）：名字、明暗、强调色、染色、六个预设；四个页签里没有字号", () => {
    openWizard();
    expect(document.getElementById("theme-wizard-name")).not.toBeNull();
    for (const tab of ["配色", "高级", "背景图", "自定义 CSS"]) {
      expect(screen.getByRole("tab", { name: tab })).toBeInTheDocument();
    }
    expect(screen.queryByRole("tab", { name: "字号" })).toBeNull();
    expect(screen.queryByText(/基础字号/)).toBeNull();
    for (const name of ["森林绿", "海洋蓝", "暖棕", "紫罗兰", "米白", "石墨"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
  });

  it("预览是真实的主题子树：样式表按预览专用的 id 生成（不碰正在生效的同名主题）", () => {
    openWizard();
    expect(draftRoot()?.getAttribute("data-jishu-theme")).toBe("jishu-theme-draft");
    expect(draftRoot()?.getAttribute("data-theme")).toBe("dark");
    expect(draftStyle()).toContain('[data-jishu-theme="jishu-theme-draft"] {');
    // 默认 seed（暗色 / #3b82f6 / 染色 0.5）派生出的整张表都在预览里（强调色和派生器算出来的一致）
    expect(draftStyle()).toContain(`--color-primary: ${DEFAULT_DRAFT["--color-primary"]};`);
    expect(draftStyle()).toContain(`--color-primary-ink: ${DEFAULT_DRAFT["--color-primary-ink"]};`);
    expect(draftStyle()).toContain("--state-ok:");
    expect(draftStyle()).not.toContain("font-size");
    // 派生路径 12 对都过：没有要标红的
    expect(document.querySelector("[data-contrast-all-good]")?.textContent).toContain("每一对文字和底色都够看");
    expect(document.querySelector("[data-contrast-failures]")).toBeNull();
  });

  it("点一个预设：整张表按那个 seed 重派生，预览跟着换", () => {
    openWizard();
    fireEvent.click(screen.getByRole("button", { name: "石墨" }));
    const graphite = deriveTheme({ mode: "dark", accent: "#8a929b", tint: 0 }) as Record<string, string>;
    expect(draftStyle()).toContain(`--color-primary: ${graphite["--color-primary"]};`);
    fireEvent.click(screen.getByRole("button", { name: "米白" }));
    expect(draftRoot()?.getAttribute("data-theme")).toBe("light");
  });

  it("高级路径：字段表就是契约（36 个变量，按组分）；不达标的那一行标红并给建议值，点了就改好", async () => {
    openWizard();
    fireEvent.click(screen.getByRole("tab", { name: "高级" }));
    const tokens = [...document.querySelectorAll("[data-theme-token]")].map((el) => el.getAttribute("data-theme-token") ?? "");
    expect(tokens.sort((a, b) => a.localeCompare(b))).toEqual([...ALL_THEME_TOKENS].sort((a, b) => a.localeCompare(b)));
    // 八个组的标题
    for (const group of ["底色与层级", "文字", "描边", "交互态", "强调色", "状态色", "消息", "输入区与代码块"]) {
      expect(screen.getByText(group)).toBeInTheDocument();
    }
    // 把气泡的文字改成和气泡底一样：这一对立刻不达标（气泡底从输入框里读，别在用例里写死）
    const bubbleFill = tokenInput("--message-user-bg")?.value ?? "";
    fireEvent.change(tokenInput("--message-user-fg") as HTMLElement, { target: { value: bubbleFill } });
    await waitFor(() => expect(tokenRow("--message-user-fg")?.querySelector("[data-contrast-inline]")).not.toBeNull());
    expect(tokenRow("--message-user-fg")?.querySelector("[data-contrast-inline]")?.textContent).toContain("气泡文字 / 气泡底：对比度 1.00:1，要求 4.5:1");
    expect(tokenInput("--message-user-fg")?.getAttribute("aria-invalid")).toBe("true");
    // 手改过的那一行有「恢复派生值」
    expect(tokenRow("--message-user-fg")?.querySelector("button[title='恢复派生值']")).not.toBeNull();
    expect(tokenRow("--state-ok")?.querySelector("button[title='恢复派生值']")).toBeNull();
    // 用建议值：改成按钮上写的那个颜色，红字消失
    const suggest = tokenRow("--message-user-fg")?.querySelector("[data-contrast-inline] button") as HTMLElement;
    const suggested = /用建议值 (#[0-9a-f]{6})/.exec(suggest.textContent ?? "")?.[1];
    expect(suggested).toBeTruthy();
    fireEvent.click(suggest);
    await waitFor(() => expect(tokenRow("--message-user-fg")?.querySelector("[data-contrast-inline]")).toBeNull());
    expect(tokenInput("--message-user-fg")?.value).toBe(suggested);
    expect(draftStyle()).toContain(`--message-user-fg: ${suggested};`);
    // 恢复派生值：回到派生表里的那个
    fireEvent.click(tokenRow("--message-user-fg")?.querySelector("button[title='恢复派生值']") as HTMLElement);
    await waitFor(() => expect(tokenRow("--message-user-fg")?.querySelector("button[title='恢复派生值']")).toBeNull());
    expect(tokenInput("--message-user-fg")?.value).toBe(DEFAULT_DRAFT["--message-user-fg"]);
  });

  it("高级路径里认不出的值不进预览；没改好不能保存", async () => {
    openWizard();
    fireEvent.click(screen.getByRole("tab", { name: "高级" }));
    fireEvent.change(tokenInput("--color-border") as HTMLElement, { target: { value: "red; } body { display:none" } });
    expect(draftStyle()).not.toContain("display:none");
    fireEvent.change(document.getElementById("theme-wizard-name") as HTMLElement, { target: { value: "森林绿" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /保存并安装/ }));
    });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("有 1 个值不是合法的颜色"));
    expect(savedCall("composed_plugin_save")).toEqual([]);
  });

  it("没改好也不能存：点保存被拦下以后，改好的那一个不再拦", async () => {
    openAdvanced();
    type("--color-border", "#12");
    await clickSave();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("有 1 个值不是合法的颜色"));
    type("--color-border", "#123456");
    await clickSave();
    await waitFor(() => expect(screen.getByText("主题「森林绿」已创建")).toBeInTheDocument());
    expect(savedCall("plugin_write_theme_css")[0].css).toContain("--color-border: #123456;");
  });

  it("保存并安装：清单写 contract = 2 和基座，样式表和预览是同一段文本", async () => {
    openWizard();
    fireEvent.change(document.getElementById("theme-wizard-name") as HTMLElement, { target: { value: "森林绿" } });
    // 保存成功以后弹窗换成「已创建」，预览就卸载了：先把预览里的那一段留下来
    const previewBeforeSave = draftStyle();
    expect(previewBeforeSave).not.toBe("");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /保存并安装/ }));
    });
    await waitFor(() => expect(screen.getByText("主题「森林绿」已创建")).toBeInTheDocument());
    const [save] = savedCall("composed_plugin_save");
    expect(save.id).toMatch(/^session\.theme-/);
    expect(save.toml).toContain('kind = "session-composed"');
    expect(save.toml).toContain('category = "appearance"');
    expect(save.toml).toContain('css = "@file:theme.css"');
    expect(save.toml).toContain('base = "dark"');
    expect(save.toml).toContain("contract = 2");
    expect(save.toml).toContain('mount = "app-theme"');
    const [write] = savedCall("plugin_write_theme_css");
    expect(write.pluginId).toBe(save.id);
    expect(write.css).toContain(`[data-jishu-theme="${save.id}"] {`);
    // 除了主题 id，和预览里的那一段一模一样
    expect(write.css).toBe(previewBeforeSave.replace("jishu-theme-draft", save.id));
    // 没有背景图：不存图片
    expect(savedCall("plugin_save_theme_asset")).toEqual([]);
  });

  it("没填名字不能保存", () => {
    openWizard();
    expect(screen.getByRole("button", { name: /保存并安装/ })).toBeDisabled();
  });
});

/**
 * 决策清单 E220：换强调色 / 染色，高级页签里手改过的值要留着。
 * 每一格是不是手改的记在手改表（overrides）里：换 seed 只重算没手改的那几格，手改的原样留着、「手改」标记照旧。
 */
describe("主题向导 · 换强调色 / 染色不清掉手改（E220）", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(null);
  });
  afterEach(cleanup);

  it("手改一格 → 换强调色：那一格还是手改的值、标着手改；没手改的格子按新强调色重算", () => {
    openWizard();
    fireEvent.click(screen.getByRole("tab", { name: "高级" }));
    type("--color-border", "#123456");
    expect(draftStyle()).toContain("--color-border: #123456;");
    // 到配色页签换强调色，再回高级页签
    fireEvent.click(screen.getByRole("tab", { name: "配色" }));
    fireEvent.change(document.querySelector('input[aria-label="强调色"]') as HTMLElement, { target: { value: "#22c55e" } });
    fireEvent.click(screen.getByRole("tab", { name: "高级" }));
    // 手改的那一格：原样留着，看得出来是手改的（手改标记和「恢复派生值」都在）
    expect(tokenInput("--color-border")?.value).toBe("#123456");
    expect(tokenRow("--color-border")?.getAttribute("data-overridden")).toBe("");
    expect(tokenRow("--color-border")?.querySelector("button[title='恢复派生值']")).not.toBeNull();
    // 没手改的那几格按新强调色重算了
    const recalc = deriveTheme({ mode: "dark", accent: "#22c55e", tint: 0.5 }) as Record<string, string>;
    expect(tokenInput("--color-primary")?.value).toBe(recalc["--color-primary"]);
    // 预览里两样都在：手改的边框 + 新强调色派生的按钮底
    expect(draftStyle()).toContain("--color-border: #123456;");
    expect(draftStyle()).toContain(`--color-primary: ${recalc["--color-primary"]};`);
  });

  it("拖染色滑杆同理：手改的格子不动，没手改的跟着新染色重算", () => {
    openWizard();
    fireEvent.click(screen.getByRole("tab", { name: "高级" }));
    type("--color-background", "#0b1220");
    fireEvent.click(screen.getByRole("tab", { name: "配色" }));
    fireEvent.change(document.querySelector('input[aria-label="底色染色"]') as HTMLElement, { target: { value: "0" } });
    fireEvent.click(screen.getByRole("tab", { name: "高级" }));
    expect(tokenInput("--color-background")?.value).toBe("#0b1220");
    const recalc = deriveTheme({ mode: "dark", accent: "#3b82f6", tint: 0 }) as Record<string, string>;
    expect(tokenInput("--color-primary")?.value).toBe(recalc["--color-primary"]);
  });
});

/**
 * v0.10.1 评审 P1：对比度门禁遇到认不出的颜色，向导曾写着「每一对文字和底色都够看」。
 * 四个点名的东西各一条：navy、rgb(100% 100% 100%) 现在认得出也判得出；banana、#12 认不出——明说哪几对判不了，不让保存。
 */
describe("主题向导 · 判不了就是判不了（v0.10.1 评审 P1）", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(null);
  });
  afterEach(cleanup);

  it("navy：底色手填成颜色名——认得出也判得出，不达标的对标红；不再写着「每一对都够看」", async () => {
    openAdvanced();
    type("--color-background", "navy");
    await waitFor(() => expect(notice('[data-contrast-failure="ink"]')).not.toBeNull());
    expect(notice("[data-contrast-all-good]")).toBeNull();
    expect(notice("[data-contrast-unknowns]")).toBeNull();
    // 建议改的是强调文字：内联标红落在那一行（建议改谁就记在谁头上），预览里就是 navy
    const inline = tokenRow("--color-primary-ink")?.querySelector("[data-contrast-inline]")?.textContent ?? "";
    expect(inline).toContain("强调文字 / 底色：对比度");
    expect(inline).toContain("用建议值 #");
    expect(tokenInput("--color-primary-ink")?.getAttribute("aria-invalid")).toBe("true");
    // navy 本身认得出：那一行不是「值不对」，预览照着它画
    expect(tokenRow("--color-background")?.querySelector("[data-contrast-inline]")).toBeNull();
    expect(draftStyle()).toContain("--color-background: navy;");
  });

  it("rgb(100% 100% 100%)：按纯白判（以前当成 100 灰）——比值和「浅色文字落在纯白底上」对得上", async () => {
    openAdvanced();
    type("--color-background", "rgb(100% 100% 100%)");
    await waitFor(() => expect(notice('[data-contrast-failure="body"]')).not.toBeNull());
    expect(notice("[data-contrast-all-good]")).toBeNull();
    expect(notice("[data-contrast-unknowns]")).toBeNull();
    const onWhite = contrastRatio(parseColor(DEFAULT_DRAFT["--color-foreground"])!, parseColor("#ffffff")!);
    expect(notice('[data-contrast-failure="body"]')?.textContent).toContain(`正文 / 底色：${onWhite.toFixed(2)}:1`);
    expect(draftStyle()).toContain("--color-background: rgb(100% 100% 100%);");
  });

  it("banana：明说哪几对判不了、为什么；预览不跟着坏；不让保存", async () => {
    openAdvanced();
    type("--color-background", "banana");
    await waitFor(() => expect(notice("[data-contrast-unknowns]")).not.toBeNull());
    // 不说「都够看」：判不了单列一块，写明几对、哪个值、连累了哪几对
    expect(notice("[data-contrast-all-good]")).toBeNull();
    const block = notice("[data-contrast-unknowns]") as HTMLElement;
    expect(block.textContent).toContain("有 7 对文字和底色判不了，不能当作够看");
    expect(block.textContent).toContain("全局底色 的值「banana」不是认得出的颜色");
    expect(block.textContent).toContain("判不了的有：正文 / 底色、次要文字 / 底色、说明文字 / 底色");
    expect(block.querySelector('[data-contrast-unknown="--color-background"]')).not.toBeNull();
    // 那一行：输入框标红，原样显示人填的值，底下写明
    expect(tokenInput("--color-background")?.value).toBe("banana");
    expect(tokenInput("--color-background")?.getAttribute("aria-invalid")).toBe("true");
    expect(tokenRow("--color-background")?.querySelector("[data-contrast-unknown-inline]")?.textContent).toContain("这个值不是认得出的颜色，有 7 对");
    // 预览不跟着坏：底色还是派生的那一个
    expect(draftStyle()).not.toContain("banana");
    expect(draftStyle()).toContain(`--color-background: ${DEFAULT_DRAFT["--color-background"]};`);
    // 不让保存
    await clickSave();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("有 1 个值不是合法的颜色"));
    expect(savedCall("composed_plugin_save")).toEqual([]);
  });

  it.each([
    ["#12", "两位十六进制不是颜色"],
    ["var(--static-neutral-900)", "原料层永不进契约：值里引用 --static-* 也不行"],
  ])("%s（%s）认不出：那一行标红、相关的几对照实说判不了，保存被拦下", async (value) => {
    openAdvanced();
    type("--color-background", value);
    await waitFor(() => expect(notice("[data-contrast-unknowns]")).not.toBeNull());
    expect(notice("[data-contrast-all-good]")).toBeNull();
    expect(tokenInput("--color-background")?.value).toBe(value);
    expect(tokenInput("--color-background")?.getAttribute("aria-invalid")).toBe("true");
    expect(draftStyle()).not.toContain(`--color-background: ${value};`);
    await clickSave();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("有 1 个值不是合法的颜色"));
    expect(savedCall("composed_plugin_save")).toEqual([]);
  });

  it("全局底色手填 transparent（背景图主题的写法）：这几对没法比——照实说，不报警也不算通过", async () => {
    openAdvanced();
    type("--color-background", "transparent");
    await waitFor(() => expect(notice("[data-contrast-unknowns]")).not.toBeNull());
    expect(notice("[data-contrast-all-good]")).toBeNull();
    expect(notice("[data-contrast-unknowns]")?.textContent).toContain("全局底色是透明的，这几对没法比：正文 / 底色");
    expect(tokenRow("--color-background")?.querySelector('[data-contrast-unknown-inline="transparent"]')?.textContent).toContain("全局底色是透明的，有 7 对");
    // transparent 是认得出的颜色：预览里就是它，保存不拦
    expect(draftStyle()).toContain("--color-background: transparent;");
    expect(tokenInput("--color-background")?.getAttribute("aria-invalid")).toBe("true");
  });

  it("打字打到一半的值在输入框里看得见（敲第一个字符不被换回派生值）；松手时还认不出才退回派生值", () => {
    openAdvanced();
    const before = tokenInput("--color-background")?.value;
    for (const partial of ["#", "#f", "#ff"]) {
      type("--color-background", partial);
      expect(tokenInput("--color-background")?.value, partial).toBe(partial);
      expect(tokenInput("--color-background")?.getAttribute("aria-invalid"), partial).toBe("true");
      // 还没敲完：预览不跟着变
      expect(draftStyle()).toContain(`--color-background: ${before};`);
    }
    fireEvent.blur(tokenInput("--color-background") as HTMLElement);
    expect(tokenInput("--color-background")?.value).toBe(before);
    // 敲完了：原样留着，进预览
    type("--color-background", "#ff0044");
    expect(tokenInput("--color-background")?.value).toBe("#ff0044");
    expect(draftStyle()).toContain("--color-background: #ff0044;");
    fireEvent.blur(tokenInput("--color-background") as HTMLElement);
    expect(tokenInput("--color-background")?.value).toBe("#ff0044");
  });
});
/**
 * v0.10.3 需求11：主题支持编辑。编辑 = 带着现值打开现在那个弹层、保存覆盖原主题（还是同一个主题）；
 * 改名只改显示名；「复制一份」以现有主题为模板新建、名字带「副本」；新建撞名保存前提示，不悄悄盖掉。
 */
const EDIT_CSS = [
  '[data-jishu-theme="session.theme-ocean"] {',
  ...Object.entries(DEFAULT_DRAFT).map(([k, v]) => `  ${k}: ${v};`),
  "  --color-layer-2: #112233;",
  "  --message-user-bg: transparent;",
  "  --color-background: transparent;",
  "  background-image: linear-gradient(rgba(0,0,0,0.7), rgba(0,0,0,0.7)), url(@file:bg.jpg);",
  "  background-size: repeat;",
  "  background-position: center;",
  "}",
  "",
  "/* 自定义 CSS */",
  ".chat-sidebar { background: red; }",
].join("\n");

const EDIT_TARGET = { id: "session.theme-ocean", name: "海洋蓝", base: "dark" as const };

function openEditor(overrides?: Partial<Parameters<typeof PluginThemeWizard>[0]>) {
  return render(
    <PluginThemeWizard
      open
      onOpenChange={() => undefined}
      onCreated={() => undefined}
      editTarget={EDIT_TARGET}
      {...overrides}
    />,
  );
}

/** 背景页签。 */
const bgTab = () => screen.getByRole("tab", { name: "背景图" });
/** 当前按下的铺法钮。 */
const pressedFit = (name: string) => screen.queryByRole("button", { name, pressed: true });

describe("主题编辑 · 带着现值打开（R11-01）", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "plugin_read_file") return { path: "C:\\plugins\\session.theme-ocean\\theme.css", content: EDIT_CSS };
      return null;
    });
  });
  afterEach(cleanup);

  it("名称、明暗带着现值；手改的格子原样标着手改，跟派生一致的格子不标", async () => {
    openEditor();
    await waitFor(() => expect((document.getElementById("theme-wizard-name") as HTMLInputElement).value).toBe("海洋蓝"));
    expect(screen.getByRole("button", { name: "暗色", pressed: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "高级" }));
    expect(tokenInput("--color-layer-2")?.value).toBe("#112233");
    expect(tokenRow("--color-layer-2")?.getAttribute("data-overridden")).toBe("");
    expect(tokenInput("--message-user-bg")?.value).toBe("transparent");
    expect(tokenInput("--color-primary")?.value).toBe(DEFAULT_DRAFT["--color-primary"]);
    expect(tokenRow("--color-primary")?.getAttribute("data-overridden")).toBeNull();
  });

  it("背景图页签：文件名、铺法（平铺）、不透明度（30%）都回得来", async () => {
    openEditor();
    await waitFor(() => expect((document.getElementById("theme-wizard-name") as HTMLInputElement).value).toBe("海洋蓝"));
    fireEvent.click(bgTab());
    expect(screen.getByText("bg.jpg")).toBeInTheDocument();
    expect(pressedFit("平铺")).not.toBeNull();
    expect(pressedFit("铺满")).toBeNull();
    expect(screen.getByText(/背景图不透明度：30%/)).toBeInTheDocument();
  });

  it("自定义 CSS 页签：追加的那段原样回来", async () => {
    openEditor();
    await waitFor(() => expect((document.getElementById("theme-wizard-name") as HTMLInputElement).value).toBe("海洋蓝"));
    fireEvent.click(screen.getByRole("tab", { name: "自定义 CSS" }));
    expect((document.querySelector("textarea") as HTMLTextAreaElement).value).toBe(".chat-sidebar { background: red; }");
  });

  it("配色页签上有派生提示：反推得出的强调色 / 染色再动，没单独改过的颜色会跟着重新派生（01 核查 1）", async () => {
    openEditor();
    await waitFor(() => expect((document.getElementById("theme-wizard-name") as HTMLInputElement).value).toBe("海洋蓝"));
    expect(document.querySelector("[data-theme-seed-derive-hint]")?.textContent).toContain("重新派生");
    cleanup();
    openWizard();
    expect(document.querySelector("[data-theme-seed-derive-hint]")).toBeNull();
  });
});

describe("主题编辑 · 覆盖保存（R11-02 / R11-03 / R11-05）", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "plugin_read_file") return { path: "C:\\plugins\\session.theme-ocean\\theme.css", content: EDIT_CSS };
      return null;
    });
  });
  afterEach(cleanup);

  it("只改强调色保存：还是同一个主题（id 不变）；手改的格子、背景图、自定义 CSS 都原样在；派生层跟着新强调色重算", async () => {
    const onCreated = vi.fn();
    openEditor({ onCreated });
    await waitFor(() => expect((document.getElementById("theme-wizard-name") as HTMLInputElement).value).toBe("海洋蓝"));
    fireEvent.change(document.querySelector('input[aria-label="强调色"]') as HTMLElement, { target: { value: "#22c55e" } });
    await clickSaveEdits();
    await waitFor(() => expect(screen.getByText(/已保存/)).toBeInTheDocument());
    const [save] = savedCall("composed_plugin_save");
    expect(save.id).toBe("session.theme-ocean");
    expect(save.toml).toContain('base = "dark"');
    expect(save.toml).toContain("contract = 2");
    const [write] = savedCall("plugin_write_theme_css");
    expect(write.pluginId).toBe("session.theme-ocean");
    const recalc = deriveTheme({ mode: "dark", accent: "#22c55e", tint: 0.5 }) as Record<string, string>;
    expect(write.css).toContain(`--color-primary: ${recalc["--color-primary"]};`);
    expect(write.css).toContain("--color-layer-2: #112233;");
    expect(write.css).toContain("--message-user-bg: transparent;");
    expect(write.css).toContain("url(@file:bg.jpg)");
    expect(write.css).toContain("background-size: repeat;");
    expect(write.css).toContain(".chat-sidebar { background: red; }");
    // 没换图：不重传资产（图还在插件目录里）
    expect(savedCall("plugin_save_theme_asset")).toEqual([]);
    // 保存完成通知外观页刷新（正在用的主题由此当场换新样子）
    expect(onCreated).toHaveBeenCalled();
  });

  it("只换背景图保存：别的都不动（颜色表原样、自定义 CSS 原样），新图走存资产命令", async () => {
    openEditor();
    await waitFor(() => expect((document.getElementById("theme-wizard-name") as HTMLInputElement).value).toBe("海洋蓝"));
    fireEvent.click(bgTab());
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["png-bytes"], "new-bg.png", { type: "image/png" });
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });
    await waitFor(() => expect(screen.getByText("new-bg.png")).toBeInTheDocument());
    await clickSaveEdits();
    await waitFor(() => expect(screen.getByText(/已保存/)).toBeInTheDocument());
    const [asset] = savedCall("plugin_save_theme_asset");
    expect(asset.pluginId).toBe("session.theme-ocean");
    expect(asset.fileName).toBe("new-bg.png");
    const [write] = savedCall("plugin_write_theme_css");
    expect(write.css).toContain("url(@file:new-bg.png)");
    expect(write.css).toContain("--color-layer-2: #112233;");
    expect(write.css).toContain(".chat-sidebar { background: red; }");
    expect(write.css).not.toContain("bg.jpg");
  });

  it("保存按钮与完成文案说的是「保存修改 / 已保存」，不是新建的「保存并安装 / 已创建」", async () => {
    openEditor();
    await waitFor(() => expect((document.getElementById("theme-wizard-name") as HTMLInputElement).value).toBe("海洋蓝"));
    expect(screen.getByRole("button", { name: /保存修改/ })).toBeInTheDocument();
    await clickSaveEdits();
    await waitFor(() => expect(screen.getByText(/已保存/)).toBeInTheDocument());
    expect(screen.queryByText(/已创建/)).toBeNull();
  });
});

describe("主题编辑 · 改名只改显示名（R11-04，确认56）", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "plugin_read_file") return { path: "C:\\plugins\\session.theme-ocean\\theme.css", content: EDIT_CSS };
      return null;
    });
  });
  afterEach(cleanup);

  it("改名称保存：toml 的 name 是新名、id 还是原来的；样式表的主题块选择器不变（还是同一套主题）", async () => {
    openEditor();
    await waitFor(() => expect((document.getElementById("theme-wizard-name") as HTMLInputElement).value).toBe("海洋蓝"));
    fireEvent.change(document.getElementById("theme-wizard-name") as HTMLElement, { target: { value: "深海蓝" } });
    await clickSaveEdits();
    await waitFor(() => expect(screen.getByText(/「深海蓝」已保存/)).toBeInTheDocument());
    const [save] = savedCall("composed_plugin_save");
    expect(save.id).toBe("session.theme-ocean");
    expect(save.toml).toContain('"深海蓝"');
    expect(save.toml).not.toContain('"海洋蓝"');
    const [write] = savedCall("plugin_write_theme_css");
    expect(write.css).toContain('[data-jishu-theme="session.theme-ocean"] {');
    expect(write.css).not.toContain("[data-jishu-theme=\"session.theme-shenhai");
  });
});

describe("复制一份 · 以现有主题为模板新建（R11-06）", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(null);
  });
  afterEach(cleanup);

  it("带着原主题的现值打开：名字带「副本」，手改与自定义 CSS 都在；保存走新建（id 是新的）", async () => {
    render(
      <PluginThemeWizard
        open
        onOpenChange={() => undefined}
        onCreated={() => undefined}
        duplicateSource={{ name: "海洋蓝 副本", base: "dark", vars: parseThemeVars(EDIT_CSS), customCss: ".chat-sidebar { background: red; }" }}
      />,
    );
    expect((document.getElementById("theme-wizard-name") as HTMLInputElement).value).toBe("海洋蓝 副本");
    fireEvent.click(screen.getByRole("tab", { name: "高级" }));
    expect(tokenInput("--color-layer-2")?.value).toBe("#112233");
    expect(tokenRow("--color-layer-2")?.getAttribute("data-overridden")).toBe("");
    fireEvent.click(screen.getByRole("tab", { name: "自定义 CSS" }));
    expect((document.querySelector("textarea") as HTMLTextAreaElement).value).toBe(".chat-sidebar { background: red; }");
    // 复制不带背景图（代定 E(需求11)-1）：背景图页签是空态
    fireEvent.click(bgTab());
    expect(screen.queryByText("bg.jpg")).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /保存并安装/ }));
    });
    await waitFor(() => expect(screen.getByText(/已创建/)).toBeInTheDocument());
    const [save] = savedCall("composed_plugin_save");
    expect(save.id).not.toBe("session.theme-ocean");
    expect(save.id).toMatch(/^session\.theme-/);
    expect(save.toml).toContain('"海洋蓝 副本"');
    const [write] = savedCall("plugin_write_theme_css");
    expect(write.css).toContain(`[data-jishu-theme="${save.id}"] {`);
    expect(write.css).toContain("--color-layer-2: #112233;");
    expect(write.css).toContain(".chat-sidebar { background: red; }");
  });
});

describe("新建撞名先提示（R11-09）", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(null);
  });
  afterEach(cleanup);

  it("名字和已有主题撞上（含盖掉午夜蓝的那条路）：保存前出提示，不悄悄存", async () => {
    openWizardWith({ existingIds: ["session.theme-midnight"] }, "midnight");
    await clickSave();
    expect(document.querySelector("[data-theme-name-conflict]")).not.toBeNull();
    expect(document.querySelector("[data-theme-name-conflict]")?.textContent).toContain("session.theme-midnight");
    expect(savedCall("composed_plugin_save")).toEqual([]);
    expect(savedCall("plugin_write_theme_css")).toEqual([]);
  });

  it("选「覆盖它」：这才真的存（覆盖那份同名的）", async () => {
    openWizardWith({ existingIds: ["session.theme-midnight"] }, "midnight");
    await clickSave();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "覆盖它" }));
    });
    await waitFor(() => expect(screen.getByText(/已创建/)).toBeInTheDocument());
    expect(savedCall("composed_plugin_save")[0].id).toBe("session.theme-midnight");
    expect(savedCall("plugin_write_theme_css")[0].pluginId).toBe("session.theme-midnight");
  });

  it("选「换一个名字」：提示收掉，改完名保存直接过（两套都在）", async () => {
    openWizardWith({ existingIds: ["session.theme-midnight"] }, "midnight");
    await clickSave();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "换一个名字" }));
    });
    expect(document.querySelector("[data-theme-name-conflict]")).toBeNull();
    fireEvent.change(document.getElementById("theme-wizard-name") as HTMLElement, { target: { value: "midnight-2" } });
    await clickSave();
    await waitFor(() => expect(screen.getByText(/已创建/)).toBeInTheDocument());
    expect(savedCall("composed_plugin_save")[0].id).toBe("session.theme-midnight-2");
  });

  it("不撞名的名字：保存直接过，不出提示", async () => {
    openWizardWith({ existingIds: ["session.theme-midnight"] }, "森林绿");
    await clickSave();
    await waitFor(() => expect(screen.getByText(/已创建/)).toBeInTheDocument());
    expect(document.querySelector("[data-theme-name-conflict]")).toBeNull();
  });
});

/** 打开一个新建向导并填好名字（撞名用例用）。 */
function openWizardWith(props: Partial<Parameters<typeof PluginThemeWizard>[0]>, name: string) {
  render(<PluginThemeWizard open onOpenChange={() => undefined} onCreated={() => undefined} {...props} />);
  fireEvent.change(document.getElementById("theme-wizard-name") as HTMLElement, { target: { value: name } });
}
