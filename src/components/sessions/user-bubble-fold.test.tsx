/**
 * v0.10.1 反馈#9：用户内容折叠 +「完整消息」浮层的组件测试。
 * jsdom 没有布局：超长与否直接摆 scrollHeight / clientHeight（HTMLElement 原型）。
 * 覆盖：不超长无入口无限高 / 超长折叠（限高 + 渐隐）+ 入口 / 浮层（标题、关闭钮、
 * 可滚正文、Esc 关、点关闭钮关）/ 行数参数（引导 3 行）/ 正文变超长后入口才出现。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import fs from "node:fs";
import path from "node:path";
import { FoldableUserContent } from "./user-bubble-fold";

const LONG = "这是一条很长很长的消息。".repeat(50);

function setup(over: { scrollHeight?: number; clientHeight?: number }) {
  return [
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => over.scrollHeight ?? 0),
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => over.clientHeight ?? 0),
  ];
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("v0.10.1 反馈#9：FoldableUserContent", () => {
  it("不超长：没有入口、没有浮层、不折叠（限高照样挂着，内容够不着它而已）", () => {
    setup({ scrollHeight: 80, clientHeight: 80 });
    const view = render(<FoldableUserContent><p>{LONG}</p></FoldableUserContent>);
    expect(screen.queryByText("查看完整消息")).toBeNull();
    expect(document.querySelector('[data-user-fold="folded"]')).toBeNull();
    expect(document.querySelector("[data-full-message-body]")).toBeNull();
    expect((view.container.firstElementChild as HTMLElement).style.maxHeight).toBe("calc(5.25em)");
  });

  // 真机核对抓到（2026-12-10 晚）：折叠在真机上从没生效过。「超没超」是内容的高和容器的高比出来的，
  // 而限高原来只在折叠之后才挂——没折叠时容器永远和内容一样高，永远量不出「超了」。单测里是直接摆
  // 两个高度，发现不了。这条照真机的规矩摆：容器的高度取决于它自己有没有限高。
  it("真机上容器是被限高拦住才量得出「超了」：限高必须常挂（只在折叠之后才挂，就永远折不了）", () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return 400;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      // 有限高：容器最高 100；没限高：和内容一样高
      return this.style.maxHeight ? 100 : 400;
    });
    render(<FoldableUserContent><p>{LONG}</p></FoldableUserContent>);
    expect(document.querySelector('[data-user-fold="folded"]')).not.toBeNull();
    expect(screen.getByText("查看完整消息")).not.toBeNull();
  });

  it("超长（默认 4 行）：折叠（限高 3.5 行 + 渐隐）+ 末尾入口；点开浮层：标题、右上角关闭钮、正文完整；Esc 可关", () => {
    setup({ scrollHeight: 400, clientHeight: 100 });
    render(<FoldableUserContent><p>{LONG}</p></FoldableUserContent>);
    // 折叠态：限高按 4 行算（第 4 行裁一半 = 3.5 行）、渐隐遮罩在
    const folded = document.querySelector('[data-user-fold="folded"]') as HTMLElement | null;
    expect(folded).not.toBeNull();
    expect(folded?.style.maxHeight).toBe("calc(5.25em)");
    // 底部渐隐（末行裁一半往下淡出）在样式表里（同标签条两头的遮罩做法）
    const css = fs.readFileSync(path.resolve(__dirname, "../../index.css"), "utf8");
    const cssLines = css.split(/\r?\n/);
    const rule = cssLines.findIndex((line) => line === '[data-user-fold="folded"] {');
    expect(rule).toBeGreaterThan(-1);
    expect(cssLines.slice(rule, rule + 4).join("\n")).toMatch(/mask-image: linear-gradient\(to bottom/);
    // 入口在末尾，点开浮层
    fireEvent.click(screen.getByText("查看完整消息"));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(screen.getByText("完整消息")).not.toBeNull();
    // 右上角关闭钮（UniModalHeader 的关闭钮带 aria-label=关闭）
    expect(screen.getByLabelText("关闭")).not.toBeNull();
    // 正文完整（同一份内容在浮层里再渲染一份）
    expect(screen.getAllByText(LONG).length).toBeGreaterThanOrEqual(2);
    // 正文容器可滚
    expect(document.querySelector("[data-full-message-body]")).not.toBeNull();
    // Esc 关（UniModal 基座的规矩）
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // 气泡仍是折叠态，入口还在
    expect(document.querySelector('[data-user-fold="folded"]')).not.toBeNull();

    // 点关闭钮也能关
    fireEvent.click(screen.getByText("查看完整消息"));
    fireEvent.click(screen.getByLabelText("关闭"));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("引导区 3 行：限高按 2.5 行算（第 3 行裁一半）", () => {
    setup({ scrollHeight: 300, clientHeight: 50 });
    render(<FoldableUserContent lines={3}><p>{LONG}</p></FoldableUserContent>);
    const folded = document.querySelector('[data-user-fold="folded"]') as HTMLElement | null;
    expect(folded?.style.maxHeight).toBe("calc(3.75em)");
  });

  it("正文变超长后入口才出现（内容变化后重新量）", () => {
    const over = { scrollHeight: 0, clientHeight: 0 };
    setup(over);
    const view = render(<FoldableUserContent><p>{LONG}</p></FoldableUserContent>);
    expect(screen.queryByText("查看完整消息")).toBeNull();
    over.scrollHeight = 400;
    over.clientHeight = 100;
    // 正文换了一份（rerender）→ 重新量 → 折叠
    view.rerender(<FoldableUserContent><p>{LONG + "更多"}</p></FoldableUserContent>);
    expect(screen.getByText("查看完整消息")).not.toBeNull();
  });
});
