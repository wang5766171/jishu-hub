/**
 * 主题向导（v0.10.1 需求1 D-1 / D-2 / D-3 / D-5 / D-6）。
 * - 默认路径是 seed：选明暗和一个强调色，派生器给整张表；预设也是 seed；
 * - 预览是真实的主题子树，注入的样式表按预览专用的 id 生成；
 * - 高级路径：字段表读契约（36 个变量），不达标的对标红并给建议值，点了就改好；
 * - 字号页签没有了；保存时清单里写 contract = 2，样式表和预览是同一段文本。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));

import { ALL_THEME_TOKENS } from "@/features/theme/contract";
import { deriveTheme } from "@/features/theme/derive";
import { PluginThemeWizard } from "./plugin-theme-wizard";

/** 向导打开时的默认 seed。 */
const DEFAULT_DRAFT = deriveTheme({ mode: "dark", accent: "#3b82f6", tint: 0.5 }) as Record<string, string>;

/** 正在做的那个主题的预览子树（页面上还有六个预设的小样，别取错）。 */
const draftRoot = () => document.querySelector('[data-jishu-theme-preview][data-jishu-theme="jishu-theme-draft"]') as HTMLElement | null;
const draftStyle = () => draftRoot()?.querySelector("style")?.textContent ?? "";
const tokenInput = (token: string) => document.getElementById(`theme-token-${token}`) as HTMLInputElement | null;
const tokenRow = (token: string) => document.querySelector(`[data-theme-token="${token}"]`) as HTMLElement | null;
const savedCall = (cmd: string) => invokeMock.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1] as Record<string, string>);

function openWizard() {
  return render(<PluginThemeWizard open onOpenChange={() => undefined} onCreated={() => undefined} />);
}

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
