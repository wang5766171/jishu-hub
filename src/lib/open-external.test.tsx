/**
 * 「用默认浏览器打开」的后端通路（v0.10.3 需求29 批次02 建立，先红后绿；批次03 改口径）。
 *
 * 批次02 时它是外链的唯一落点（应用内不承载外站）；批次03 用户裁决「应用内侧边栏能显示外站」
 * 后，外链默认落点回到右侧栏网页面板（承载重做成独立 WebviewWindow，见 web-panel.test.tsx
 * R29C），本模块变成面板上「用默认浏览器打开」按钮与错误卡出口的通路——地址交 `open_url`
 * 命令（Rust 侧走系统默认应用，与标题栏「用默认浏览器打开」同一颗语义）。这里盖住：
 * 处理函数本体 + 把它直接接在拦截链上时的行为（全链不产生 web_panel 系命令、不画面板）；
 * app.tsx 那根接线的落点由 R29C-10 盖。「主窗口不导航」（preventDefault）由 external-link.test.tsx
 * 既有用例守。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

import { installExternalLinkGate } from "./external-link";
import { openExternalInBrowser } from "./open-external";

describe("openExternalInBrowser（外链的落点：系统默认浏览器）", () => {
  beforeEach(() => {
    invokeCommand.mockReset().mockReturnValue(Promise.resolve(undefined));
  });
  afterEach(() => cleanup());

  it("R29B-1：交给 open_url 命令（系统默认浏览器），地址原样", () => {
    openExternalInBrowser("https://example.com/article");
    expect(invokeCommand).toHaveBeenCalledTimes(1);
    expect(invokeCommand).toHaveBeenCalledWith("open_url", { url: "https://example.com/article" });
  });

  it("R29B-2：open_url 拒绝（非 http(s) / IPC 失败）时静默吞掉，不往外抛、不打断 UI", async () => {
    invokeCommand.mockReturnValue(Promise.reject(new Error("Only http(s) URLs can be opened")));
    expect(() => openExternalInBrowser("https://example.com/x")).not.toThrow();
    await vi.waitFor(() => expect(invokeCommand).toHaveBeenCalled());
    // 拒绝已在实现里 catch：这条用例若有未处理的 rejection，vitest 会直接判红。
  });
});

describe("拦截链接线（installExternalLinkGate + openExternalInBrowser 直接相接；面板兑底按钮的同一颗语义）", () => {
  let detach: (() => void) | null = null;

  beforeEach(() => {
    invokeCommand.mockReset().mockReturnValue(Promise.resolve(undefined));
    detach = installExternalLinkGate(openExternalInBrowser);
  });
  afterEach(() => {
    detach?.();
    detach = null;
    cleanup();
  });

  it("R29B-3：处理函数接在拦截链上 → open_url 带解析后的绝对地址；全链不产生任何 web_panel 系命令、不画面板", () => {
    const { getByText } = render(<a href="https://example.com/a?b=1">外站</a>);
    fireEvent.click(getByText("外站"));
    expect(invokeCommand).toHaveBeenCalledTimes(1);
    expect(invokeCommand).toHaveBeenCalledWith("open_url", { url: "https://example.com/a?b=1" });
    const commands = invokeCommand.mock.calls.map((call) => String(call[0]));
    expect(commands.some((cmd) => cmd.startsWith("web_panel"))).toBe(false);
  });

  it("R29B-4：这条通路不承载页面：页面上没有任何 iframe / 网页面板残骸（承载在独立窗口，由 web-panel 负责）", () => {
    const { getByText, container } = render(<a href="http://example.com/x">外站</a>);
    fireEvent.click(getByText("外站"));
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("[data-web-panel]")).toBeNull();
    expect(document.querySelector("[data-web-panel]")).toBeNull();
  });

  it("R29B-5：内部路由不碰 open_url（拦截链口径不变：相对路径、# 锚点、应用协议照旧走）", () => {
    const { getByText } = render(
      <div>
        <a href="#anchor">锚点</a>
        <a href="manage">相对路由</a>
        <a href="jishu-artifact://proj/文件.md">产物引用</a>
      </div>,
    );
    fireEvent.click(getByText("锚点"));
    fireEvent.click(getByText("相对路由"));
    fireEvent.click(getByText("产物引用"));
    expect(invokeCommand).not.toHaveBeenCalled();
  });
});
