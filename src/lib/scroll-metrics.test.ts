/**
 * 输入区和消息列同宽（v0.10.1 需求1 B2-3 补）：消息列在滚动容器里面，经典滚动条占了 6px 时它的「70%」底数比
 * 外面的输入区小——2026-12-08 跑回归时量到差 4.2px（816.3 对 820.5），消息一多就量得出来。
 * 修法：滚动容器的滚动条位置常留着，输入区外壳右边让出同样的宽度（--classic-scrollbar-w）。
 * v0.10.3 需求13 批次02 把同一份同宽对齐拓到停靠面板：输入区外壳在滚动条之外再让出
 * 停靠面板占的宽度（--jishu-panel-dock-*，面板层写在 data-session-dock-scope 上），
 * 两列的居中盒底数才在停靠时也一致（对话区与输入框错位的反馈修的就是这个）。
 * 这里守三处：量滚动条宽度的那一段、滚动容器和输入区外壳的类名、启动时确实写了那个变量。真实的像素由场景包
 * `v0101-ui` 的 UL-13 在开发实例上量（会话里有没有滚动条都量）。
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classicScrollbarWidth, installScrollMetrics } from "./scroll-metrics";

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8");

describe("经典滚动条占多宽", () => {
  it("量完把探针元素拿掉，不留东西在页面里；写进根元素的 --classic-scrollbar-w 以 px 结尾", () => {
    const before = document.body.children.length;
    installScrollMetrics();
    expect(document.body.children.length).toBe(before);
    const value = document.documentElement.style.getPropertyValue("--classic-scrollbar-w");
    // jsdom 没有布局引擎，量出来是 0（等于不让位）；真机上是 6px 或悬浮滚动条的 0px
    expect(value).toMatch(/^\d+(\.\d+)?px$/);
    expect(classicScrollbarWidth()).toBeGreaterThanOrEqual(0);
  });

  it("滚动容器的滚动条位置常留着；输入区外壳右边让出滚动条那条 + 停靠面板占的宽度", () => {
    const page = read("pages/chat-page.tsx");
    const scroller = page.split(/\r?\n/).find((l) => l.includes("h-full overflow-y-auto pl-[var(--jishu-panel-dock-left,0px)]")) ?? "";
    expect(scroller).not.toBe("");
    expect(scroller).toContain("[scrollbar-gutter:stable]");
    const wrapper = page.split(/\r?\n/).find((l) => l.includes('"relative shrink-0 ml-[var(--jishu-panel-dock-left,0px)] mr-[calc(var(--jishu-panel-dock-right,0px)+var(--classic-scrollbar-w,0px))]"')) ?? "";
    expect(wrapper).not.toBe("");
    // 发起页（新对话）没有消息区，输入区外壳不让位（v0.10.2 需求15 批次03 起带 relative：
    // 输入框上方的悬浮位以它为定位基准）。
    expect(page).toContain('"relative flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-10"');
  });

  it("启动时写了这个变量（和 hairline 一起装）", () => {
    const app = read("app.tsx");
    expect(app).toContain('import { installScrollMetrics } from "@/lib/scroll-metrics";');
    expect(app).toContain("installScrollMetrics();");
  });
});
