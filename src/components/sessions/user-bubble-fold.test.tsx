/**
 * v0.10.1 反馈#9：用户内容折叠 +「完整消息」浮层的组件测试。
 * jsdom 没有布局：超长与否直接摆 scrollHeight / clientHeight（HTMLElement 原型）。
 * 覆盖：不超长无入口无限高 / 超长折叠（限高 + 渐隐）+ 入口 / 浮层（标题、关闭钮、
 * 可滚正文、Esc 关、点关闭钮关）/ 行数参数（引导 3 行）/ 正文变超长后入口才出现。
 *
 * v0.10.2 需求19：折叠态整块内容可点（按钮语义、选区不误开、键盘、内层可点件
 * 各点各的、短内容不可点）+ 弹窗按原文渲染（格式类单源、多行逐字一致）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import fs from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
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

describe("v0.10.2 需求19：折叠态整条可点 + 弹窗按原文渲染", () => {
  // 多行原文：空行、行首空格、代码块围栏——弹窗要逐字还原（需求19-②）。
  const MULTI =
    "第一行\n第二行\n\n第四行行首有两个空格：\n  const a = 1;\n```ts\nlet b = 2\n```\n尾行";

  function renderFolded(children: ReactNode = <p>{LONG}</p>) {
    setup({ scrollHeight: 400, clientHeight: 100 });
    return render(<FoldableUserContent>{children}</FoldableUserContent>);
  }

  const foldedClamp = () =>
    document.querySelector('[data-user-fold="folded"]') as HTMLElement;

  it("折叠态整块内容可点：按钮语义齐（role / tabIndex / 手型光标 / aria 标签与展开态），点击整块开弹窗", () => {
    renderFolded();
    const clamp = foldedClamp();
    expect(clamp.getAttribute("role")).toBe("button");
    expect(clamp.getAttribute("tabindex")).toBe("0");
    expect(clamp.className).toContain("cursor-pointer");
    expect(clamp.getAttribute("aria-label")).toBe("查看完整消息");
    expect(clamp.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(clamp);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(clamp.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("用户在拖选文字（选区非折叠）时点击不开弹窗；选区折叠后点击恢复打开", () => {
    renderFolded();
    const clamp = foldedClamp();
    const sel = vi.spyOn(window, "getSelection").mockReturnValue({ isCollapsed: false } as Selection);
    fireEvent.click(clamp);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    sel.mockReturnValue({ isCollapsed: true } as Selection);
    fireEvent.click(clamp);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("键盘可达：Enter / 空格都能开弹窗", () => {
    renderFolded();
    const clamp = foldedClamp();
    fireEvent.keyDown(clamp, { key: "Enter" });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    fireEvent.keyDown(clamp, { key: " " });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("气泡内既有可点件各点各的：内层按钮 / 图片自己的 onClick 照常触发、弹窗不开；点普通正文才开", () => {
    const innerButtonSpy = vi.fn();
    const imgSpy = vi.fn();
    renderFolded(
      <>
        <button type="button" onClick={innerButtonSpy}>内层按钮</button>
        <img alt="附件缩略" onClick={imgSpy} />
        <p>普通正文段</p>
      </>,
    );
    fireEvent.click(screen.getByText("内层按钮"));
    expect(innerButtonSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    fireEvent.click(screen.getByAltText("附件缩略"));
    expect(imgSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    fireEvent.click(screen.getByText("普通正文段"));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("「查看完整消息」入口保留且仍可点（整条可点之外的冗余入口）", () => {
    renderFolded();
    fireEvent.click(screen.getByText("查看完整消息"));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("未折叠（短内容）不是弹窗入口：无按钮语义、无手型光标，点击 / 回车都不开", () => {
    setup({ scrollHeight: 80, clientHeight: 80 });
    const view = render(<FoldableUserContent><p>{LONG}</p></FoldableUserContent>);
    const clamp = view.container.firstElementChild as HTMLElement;
    expect(clamp.getAttribute("role")).toBeNull();
    expect(clamp.getAttribute("tabindex")).toBeNull();
    expect(clamp.className).not.toContain("cursor-pointer");
    fireEvent.click(clamp);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    fireEvent.keyDown(clamp, { key: "Enter" });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(screen.queryByText("查看完整消息")).toBeNull();
  });

  it("弹窗正文与多行原文逐字一致（空行、行首空格、代码块围栏都在），格式类单源挂在内容自身——折叠层与弹窗同一份", () => {
    renderFolded(MULTI);
    const clamp = foldedClamp();
    const inner = clamp.firstElementChild as HTMLElement;
    expect(inner.className).toContain("whitespace-pre-wrap");
    expect(inner.className).toContain("break-all");
    expect(inner.textContent).toBe(MULTI);
    fireEvent.click(clamp);
    const body = document.querySelector("[data-full-message-body]") as HTMLElement;
    expect(body.className).toContain("whitespace-pre-wrap");
    expect(body.className).toContain("break-all");
    expect(body.textContent).toBe(MULTI);
  });
});
