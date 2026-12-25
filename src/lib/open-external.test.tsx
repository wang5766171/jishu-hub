/**
 * 外站链接 → 系统默认浏览器（v0.10.3 需求29 批次02，先红后绿）。
 *
 * 批次01 的子 webview 承载外站在真机上把主窗口拖死（切会话消息不加载、会话
 * 列表花屏、整窗卡死关不掉，见需求29 批次02 的 02）——批次02 整体退役：拦截
 * 链（lib/external-link）拦下外站 http(s) 之后，处理函数直接把地址交给
 * `open_url` 命令（Rust 侧走系统默认应用，与标题栏「用默认浏览器打开」同一颗
 * 语义）；应用内不再承载任何外站——没有 iframe、没有网页面板、没有子 webview。
 * 这里盖住「拦截 → 系统浏览器」这整条链：处理函数本体 + app.tsx 同一根接线的
 * 行为；「主窗口不导航」（preventDefault）由 external-link.test.tsx 既有用例守。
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

describe("拦截链接线（installExternalLinkGate + openExternalInBrowser，app.tsx 的同一根接线）", () => {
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

  it("R29B-3：点外站链接 → open_url 带解析后的绝对地址；全链不产生任何 web_panel 系命令", () => {
    const { getByText } = render(<a href="https://example.com/a?b=1">外站</a>);
    fireEvent.click(getByText("外站"));
    expect(invokeCommand).toHaveBeenCalledTimes(1);
    expect(invokeCommand).toHaveBeenCalledWith("open_url", { url: "https://example.com/a?b=1" });
    const commands = invokeCommand.mock.calls.map((call) => String(call[0]));
    expect(commands.some((cmd) => cmd.startsWith("web_panel"))).toBe(false);
  });

  it("R29B-4：应用内不再承载外站——点完链接，页面上没有任何 iframe / 网页面板残骸", () => {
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
