/**
 * 外站链接的全局拦截（v0.10.1 反馈#11）。
 * 分类器纯用例 + 安装后的行为用例：外站 http(s) 一律拦下（默认跳转取消、
 * 交给回调）；应用内部的路由（相对路径、# 锚点、同源地址、应用协议）照旧走。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";

import { installExternalLinkGate, isExternalHttpUrl } from "./external-link";

const BASE = "http://localhost:3000/chat";

describe("isExternalHttpUrl（外站判定）", () => {
  it("应用外的 http(s) 地址为真", () => {
    expect(isExternalHttpUrl("https://example.com/a", BASE)).toBe(true);
    expect(isExternalHttpUrl("http://example.com", BASE)).toBe(true);
    expect(isExternalHttpUrl("//example.com/x", BASE)).toBe(true); // 协议相对
    expect(isExternalHttpUrl("  https://example.com  ", BASE)).toBe(true);
  });

  it("应用内部的路由为假：相对路径、# 锚点、同源地址、应用协议、非 http 协议", () => {
    expect(isExternalHttpUrl("manage", BASE)).toBe(false);
    expect(isExternalHttpUrl("/manage", BASE)).toBe(false);
    expect(isExternalHttpUrl("#section", BASE)).toBe(false);
    expect(isExternalHttpUrl(`${BASE}/manage`, BASE)).toBe(false); // 同源
    expect(isExternalHttpUrl("asset://localhost/x.png", BASE)).toBe(false);
    expect(isExternalHttpUrl("jishu-artifact://proj/文件.md", BASE)).toBe(false);
    expect(isExternalHttpUrl("mailto:a@b.c", BASE)).toBe(false);
    expect(isExternalHttpUrl("javascript:void(0)", BASE)).toBe(false);
    expect(isExternalHttpUrl("", BASE)).toBe(false);
  });
});

describe("installExternalLinkGate（应用最外层的拦截）", () => {
  let detach: (() => void) | null = null;
  let opened: string[];

  /** 事件走到冒泡阶段时的 defaultPrevented（比捕获阶段的拦截晚一拍，用来核「拦下了」）。 */
  let preventedAtBubble: boolean | null = null;
  const recorder = (event: MouseEvent) => {
    preventedAtBubble = event.defaultPrevented;
  };

  beforeEach(() => {
    opened = [];
    preventedAtBubble = null;
    detach = installExternalLinkGate((url) => {
      opened.push(url);
    });
    document.addEventListener("click", recorder);
  });

  afterEach(() => {
    detach?.();
    detach = null;
    document.removeEventListener("click", recorder);
    cleanup();
  });

  it("外站链接：拦下默认跳转，回调收到解析后的绝对地址", () => {
    const { getByText } = render(<a href="https://example.com/article">外站</a>);
    fireEvent.click(getByText("外站"));
    expect(opened).toEqual(["https://example.com/article"]);
    expect(preventedAtBubble).toBe(true);
  });

  it("和消息无关的位置渲染出来的外站链接同样生效（拦截认 DOM 上的 <a>，不认哪一层渲染的）", () => {
    const { getByText } = render(
      <div>
        {/* 设置页的一张卡片里给的链接——与消息区无关的位置 */}
        <div className="settings-card">
          <span>文档见 </span>
          <a href="http://docs.example.com/guide" target="_blank" rel="noreferrer">
            使用指南
          </a>
        </div>
      </div>,
    );
    fireEvent.click(getByText("使用指南"));
    expect(opened).toEqual(["http://docs.example.com/guide"]);
    expect(preventedAtBubble).toBe(true);
    // 主窗口地址没变（拦截在默认导航之前）
    expect(window.location.href).toBe("http://localhost:3000/");
  });

  it("应用内部的路由照旧走：相对路径、# 锚点、同源地址、应用协议都不拦", () => {
    const { getByText } = render(
      <div>
        <a href="#manage">锚点</a>
        <a href="http://localhost:3000/manage">同源</a>
        <a href="jishu-artifact://proj/文件.md">产物引用</a>
        <a href="mailto:a@b.c">邮件</a>
      </div>,
    );
    for (const text of ["锚点", "同源", "产物引用", "邮件"]) {
      preventedAtBubble = null;
      fireEvent.click(getByText(text));
      expect(opened, text).toEqual([]);
      expect(preventedAtBubble, text).toBe(false);
    }
  });

  it("拦在默认导航之前：React 冒泡处理器（preventDefault）来不及先跑——外站 http(s) 一律拦下交给接线方（artifact 引用是应用协议，本就不在此列）", () => {
    const { getByText } = render(
      <a
        href="https://example.com/x"
        onClick={(e) => {
          e.preventDefault();
        }}
      >
        已被处理
      </a>,
    );
    fireEvent.click(getByText("已被处理"));
    // 拦截点在 document 捕获阶段：比 React 的根容器冒泡处理器早一拍，
    // 外站链接统一交给接线方（唯一口径），不依赖各渲染点自己处理。
    expect(opened).toEqual(["https://example.com/x"]);
  });

  it("注销后不再拦", () => {
    detach?.();
    detach = null;
    const { getByText } = render(<a href="https://example.com/y">外站</a>);
    fireEvent.click(getByText("外站"));
    expect(opened).toEqual([]);
  });
});
