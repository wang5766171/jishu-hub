/**
 * 「滚到底」按钮的两种落位（v0.10.3 需求8 批次02 反馈）。
 *
 * 反馈：任务会话里按钮跑到最右侧（旧口径：输入框上方悬浮位有东西就让到右边），要改成
 * 悬浮在任务的展开按钮（方案胶囊）上方、间距同展开和输入框的间距（同一档 mb-2）；
 * 普通会话位置不变（输入框正上方、居中）。一张皮、两个落位变体：
 * - stack：落输入框上方悬浮列的列首（列内居中、mb-2、列本身不接指针所以按钮自己接）。
 * - free：绝对定位输入框正上方、水平居中——普通会话一直以来的样子，类名逐字保持。
 *
 * jsdom 没有布局：真实像素间距由真机量（集中测试，测试清单 R8B-05）；这里守落位契约
 * （变体标记、类名、指针接法、回调）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ScrollToBottomButton } from "./scroll-to-bottom-button";

afterEach(cleanup);

/** 同一张皮里落位无关的部分（圆、描边、底色、hover、尺寸）。 */
const SKIN_CLASSES = [
  "rounded-full",
  "border",
  "border-l1",
  "bg-background/80",
  "h-8",
  "w-8",
  "opacity-60",
  "hover:opacity-100",
] as const;

describe("ScrollToBottomButton · stack 落位（任务会话：悬浮列列首）", () => {
  it("带 stack 标记、mb-2 与悬浮列到输入框同一档间距、自己接指针（列是 pointer-events-none）", () => {
    render(<ScrollToBottomButton variant="stack" onClick={() => {}} title="滚动到底部" />);
    const button = screen.getByTitle("滚动到底部");
    expect(button).toHaveAttribute("data-scroll-to-bottom", "stack");
    const classes = button.className;
    expect(classes).toContain("mb-2");
    expect(classes).toContain("pointer-events-auto");
    // 不该再贴右缘，也不自己绝对定位（absolute 定位是 free 变体的事）
    expect(classes).not.toContain("right-2");
    expect(classes).not.toContain("absolute");
    expect(classes).not.toContain("-top-10");
  });

  it("点按钮触发回调", async () => {
    const onClick = vi.fn();
    render(<ScrollToBottomButton variant="stack" onClick={onClick} title="滚动到底部" />);
    screen.getByTitle("滚动到底部").click();
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("ScrollToBottomButton · free 落位（普通会话：输入框正上方居中，位置不变）", () => {
  it("带 free 标记、绝对定位居中的老类名逐字保持", () => {
    render(<ScrollToBottomButton variant="free" onClick={() => {}} title="滚动到底部" />);
    const button = screen.getByTitle("滚动到底部");
    expect(button).toHaveAttribute("data-scroll-to-bottom", "free");
    const classes = button.className;
    expect(classes).toContain("absolute");
    expect(classes).toContain("-top-10");
    expect(classes).toContain("left-1/2");
    expect(classes).toContain("-translate-x-1/2");
    // free 变体不进悬浮列：不需要接指针补丁，也不带列内间距
    expect(classes).not.toContain("pointer-events-auto");
    expect(classes).not.toContain("mb-2");
    expect(classes).not.toContain("right-2");
  });
});

describe("ScrollToBottomButton · 一张皮（两个变体共用落位无关的类）", () => {
  it("stack 与 free 的类集合去掉落位类后一致（皮单源）", () => {
    render(<ScrollToBottomButton variant="stack" onClick={() => {}} title="stack" />);
    const stackClasses = screen.getByTitle("stack").className;
    cleanup();
    render(<ScrollToBottomButton variant="free" onClick={() => {}} title="free" />);
    const freeClasses = screen.getByTitle("free").className;

    const strip = (classes: string) =>
      classes
        .split(/\s+/)
        .filter(
          (name) =>
            name !== "pointer-events-auto" &&
            name !== "mb-2" &&
            name !== "absolute" &&
            name !== "-top-10" &&
            name !== "left-1/2" &&
            name !== "-translate-x-1/2" &&
            name !== "z-10",
        )
        .sort()
        .join(" ");
    expect(strip(stackClasses)).toBe(strip(freeClasses));
    const both = `${stackClasses} ${freeClasses}`;
    for (const skin of SKIN_CLASSES) expect(both).toContain(skin);
  });
});
