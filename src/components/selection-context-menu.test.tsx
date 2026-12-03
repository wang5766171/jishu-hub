/**
 * 右键菜单什么时候关（v0.10.0 收口批 C3 / 待核查项 T3）：以前监听 scroll 事件本身，而 scroll 事件
 * 不区分来源——会话刚打开时的定位滚动是程序发的，会把刚弹出的菜单关掉（打开会话后一两秒内右键，
 * 菜单自己闪没）。现在只认用户想让页面滚动的输入（滚轮 / 触摸滑动 / 翻页键 / 菜单外按下）和 Esc。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SelectionContextMenu } from "./selection-context-menu";

const invokeMock = vi.fn();
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeMock(...args),
}));

let row: HTMLElement;
let inner: HTMLElement;

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue([]);
  Object.defineProperty(window, "getSelection", {
    value: () => ({ toString: () => "被选中的一段" }),
    configurable: true,
  });
  row = document.createElement("div");
  row.setAttribute("data-message-index", "3");
  inner = document.createElement("span");
  inner.textContent = "消息里被选中的一段文字";
  row.appendChild(inner);
  document.body.append(row);
});

afterEach(() => {
  row.remove();
  vi.restoreAllMocks();
});

const menu = () => screen.queryByRole("button", { name: /^复制（/ });

/** 在消息文字上右键，等菜单出来；返回「复制」按钮（菜单元素在里面）。 */
async function openMenu() {
  render(<SelectionContextMenu />);
  fireEvent.contextMenu(inner, { clientX: 10, clientY: 10 });
  return screen.findByRole("button", { name: /^复制（/ });
}

describe("右键菜单的关闭触发（C3）", () => {
  it("程序发的 scroll 不关菜单（会话刚打开时的定位滚动）", async () => {
    await openMenu();
    fireEvent.scroll(window);
    fireEvent.scroll(document.documentElement);
    fireEvent.scroll(row);
    expect(menu()).toBeInTheDocument();
  });

  it("用户滚轮一下就关", async () => {
    await openMenu();
    fireEvent.wheel(window, { deltaY: 120 });
    expect(menu()).toBeNull();
  });

  it("用户触摸滑动就关", async () => {
    await openMenu();
    fireEvent.touchMove(window);
    expect(menu()).toBeNull();
  });

  it("按翻页键 / 方向键就关（键盘滚动页面）；按别的键不关", async () => {
    await openMenu();
    fireEvent.keyDown(window, { key: "a" });
    expect(menu()).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "PageDown" });
    expect(menu()).toBeNull();
  });

  it("Esc 关菜单", async () => {
    await openMenu();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(menu()).toBeNull();
  });

  it("菜单外左键按下就关（拖滚动条、到别处开始框选）；右键按下不关；菜单自己身上的按下不关", async () => {
    const copy = await openMenu();
    fireEvent.pointerDown(window, { button: 2 });
    expect(menu()).toBeInTheDocument();
    fireEvent.pointerDown(copy, { button: 0 });
    expect(menu()).toBeInTheDocument();
    fireEvent.pointerDown(window, { button: 0 });
    expect(menu()).toBeNull();
  });

  it("滚轮刚好停在菜单上不关", async () => {
    const copy = await openMenu();
    fireEvent.wheel(copy, { deltaY: 120 });
    expect(menu()).toBeInTheDocument();
  });

  it("在消息区以外右键（原生菜单照常）时收起旧菜单", async () => {
    await openMenu();
    const outside = document.createElement("div");
    document.body.append(outside);
    fireEvent.contextMenu(outside, { clientX: 300, clientY: 300 });
    await waitFor(() => expect(menu()).toBeNull());
    outside.remove();
  });

  it("没选中文字、在消息行上右键：出「钉入整条消息」那种菜单，程序滚动同样不关", async () => {
    Object.defineProperty(window, "getSelection", { value: () => ({ toString: () => "" }), configurable: true });
    render(<SelectionContextMenu />);
    fireEvent.contextMenu(inner, { clientX: 10, clientY: 10 });
    await waitFor(() => expect(document.querySelector("[data-selection-menu]")).not.toBeNull());
    fireEvent.scroll(window);
    expect(document.querySelector("[data-selection-menu]")).not.toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
