/**
 * 右侧栏网页面板（v0.10.1 反馈#11）：外站链接在右侧栏打开，面板头上常驻
 * 「用默认浏览器打开」（走已有的 open_url 命令）；收起 / 关掉后应用照旧；
 * 点另一个链接换地址。集成用例从应用最外层的拦截一路点到面板（和消息无关
 * 的位置渲染的链接也生效）。
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetSessionSidebarForTest, getSessionSidebarState } from "@/features/session-kernel/shell/session-sidebar";
import { installExternalLinkGate } from "@/lib/external-link";
import { WebPanelLayer, openWebPanel, closeWebPanel, resetWebPanelForTest } from "./web-panel";

const invokeCommand = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

beforeEach(() => {
  invokeCommand.mockClear();
  resetSessionSidebarForTest();
  resetWebPanelForTest();
});

afterEach(() => {
  closeWebPanel();
  resetSessionSidebarForTest();
});

describe("WebPanelLayer（右侧栏网页面板）", () => {
  it("openWebPanel：右侧栏画出外壳 + 沙箱 iframe；头上常驻「用默认浏览器打开」", () => {
    render(<WebPanelLayer />);
    act(() => {
      openWebPanel("https://example.com/article");
    });
    const panel = document.querySelector("[data-web-panel]");
    expect(panel).not.toBeNull();
    const iframe = panel?.querySelector("iframe");
    expect(iframe?.getAttribute("src")).toBe("https://example.com/article");
    expect(iframe?.getAttribute("sandbox")).toContain("allow-scripts");
    // 头上的常驻入口
    const button = document.querySelector("[data-web-panel-open-external]");
    expect(button?.getAttribute("aria-label")).toBe("用默认浏览器打开");
    // 点它走已有的 open_url 命令（系统默认浏览器）
    fireEvent.click(button!);
    expect(invokeCommand).toHaveBeenCalledWith("open_url", { url: "https://example.com/article" });
  });

  it("点另一个链接：同一个面板换地址重载", () => {
    render(<WebPanelLayer />);
    act(() => {
      openWebPanel("https://a.example.com/one");
      openWebPanel("https://b.example.com/two");
    });
    const iframe = document.querySelector("[data-web-panel] iframe");
    expect(iframe?.getAttribute("src")).toBe("https://b.example.com/two");
  });

  it("收起后外壳不画（住户保留）；关掉后应用照旧（store 清空）", () => {
    const view = render(<WebPanelLayer />);
    act(() => {
      openWebPanel("https://example.com/x");
    });
    expect(document.querySelector("[data-web-panel]")).not.toBeNull();
    // 外壳的收起钮（右栏公共外壳的动作）
    fireEvent.click(screen.getByLabelText("收起面板"));
    expect(document.querySelector("[data-web-panel]")).toBeNull();
    expect(getSessionSidebarState().collapsed).toBe(true);
    // 收起状态下点同一个链接：重新展开
    act(() => {
      openWebPanel("https://example.com/x");
    });
    expect(document.querySelector("[data-web-panel]")).not.toBeNull();
    // 关掉：住户与网址都清
    view.unmount();
    closeWebPanel();
    expect(getSessionSidebarState().openId).toBeNull();
  });
});

describe("反馈#11 集成：应用最外层拦截 → 右侧栏打开", () => {
  it("在一条与消息无关的位置渲染一个外站链接，点它：主窗口地址不变、右栏面板打开", () => {
    const detach = installExternalLinkGate(openWebPanel);
    try {
      const { getByText } = render(
        <div>
          {/* 设置卡片里的一个链接——与消息区无关的位置 */}
          <a href="https://example.com/anywhere" className="unrelated-spot">
            随便哪里的外站链接
          </a>
          <WebPanelLayer />
        </div>,
      );
      const hrefBefore = window.location.href;
      fireEvent.click(getByText("随便哪里的外站链接"));
      expect(window.location.href).toBe(hrefBefore); // 主窗口没被导航
      const iframe = document.querySelector("[data-web-panel] iframe");
      expect(iframe?.getAttribute("src")).toBe("https://example.com/anywhere"); // 右栏面板打开
    } finally {
      detach();
    }
  });
});
