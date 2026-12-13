/**
 * 会截断的文字都带悬浮全称（v0.10.1 需求1：8 镜头的英文镜头查出来的两处）。
 *
 * 「会截断的地方都有悬浮全称」是 B3-1 走查记忆页时立的尺子（UI-P2-2）。英文界面下管理页左栏的菜单名和
 * 侧栏搜索框的占位放不下时带省略号，原来鼠标放上去看不到全称。
 * 这里守源码：这两处都带 title，内容就是完整的文字。jsdom 量不了截断，真机上看截断的样子：场景包 lenses 的 LS-6。
 *
 * 哪些还放不下（左栏每个菜单名只有 123 像素可用）：两个词并列、缩短就得换词或丢一半的照旧写全——
 * Behavior & Permissions、Memory & Evolution；放得下短说法的已经改短（Projects、Instructions、Search sessions...）。
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), "utf8");

describe("会截断的文字都带悬浮全称", () => {
  it("管理页左栏的菜单项：title 就是菜单名（栏宽固定，英文比中文长）", () => {
    const source = read("manage-page.tsx");
    expect(source).toMatch(/<Icon className="h-4 w-4 shrink-0" \/>\s*<span className="truncate">\{tr\(labelKey, fallback\)}<\/span>/);
    // 这一块所在的按钮带着 title，内容和文字是同一个
    const button = source.slice(source.lastIndexOf("<button", source.indexOf('<span className="truncate">{tr(labelKey, fallback)}</span>')));
    expect(button).toContain("title={tr(labelKey, fallback)}");
  });

  it("侧栏搜索框：title 就是完整的占位文字", () => {
    const source = read("../components/sidebar/workspace-sidebar.tsx");
    const box = source.slice(source.indexOf("export function SidebarSearchBox"), source.indexOf("export function SidebarGroupHeader"));
    expect(box).toMatch(/<Input[\s\S]*?placeholder=\{placeholder\}[\s\S]*?title=\{placeholder\}[\s\S]*?\/>/);
  });
});
