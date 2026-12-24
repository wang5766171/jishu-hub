/**
 * 右侧栏网页面板（v0.10.1 反馈#11 建面板；v0.10.3 需求29 换承载）。
 *
 * v0.10.3 需求29：内容承载从沙箱 iframe 换成 Tauri 子 webview——面板里不再有
 * iframe，前端只画测量锚 div，命令序列是单测的断言面：挂载 open（带物理 bounds）、
 * 换址 open（navigate 分支，期间不 close）、卸载 close、ResizeObserver / 窗口
 * 缩放触发 set_bounds、命令失败画错误卡 + 系统浏览器兜底。集成用例照旧从应用最
 * 外层拦截一路点到面板（和消息无关的位置渲染的链接也生效）。子 webview 本体
 * （真实渲染、站点拦截头失效）是 WebView2 运行时行为，jsdom 模拟不了——真机项，
 * 留给集中测试（R29-8）。
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetSessionSidebarForTest, getSessionSidebarState } from "@/features/session-kernel/shell/session-sidebar";
import { installExternalLinkGate } from "@/lib/external-link";
import { WebPanelLayer, openWebPanel, closeWebPanel, resetWebPanelForTest } from "./web-panel";

const invokeCommand = vi.hoisted(() =>
  vi.fn((_command: string, _args?: Record<string, unknown>) => Promise.resolve()),
);
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

/** 按命令名取调用清单（mock.calls 是 [command, args?]）。 */
function callsOf(command: string): unknown[][] {
  return invokeCommand.mock.calls.filter((call) => call[0] === command);
}

/** 按命令名取最近一次调用的参数。 */
function lastArgsOf(command: string): Record<string, unknown> {
  const calls = callsOf(command);
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1]![1] as Record<string, unknown>;
}

beforeEach(() => {
  invokeCommand.mockReset();
  invokeCommand.mockImplementation(() => Promise.resolve());
  resetSessionSidebarForTest();
  resetWebPanelForTest();
});

afterEach(() => {
  closeWebPanel();
  resetSessionSidebarForTest();
});

describe("WebPanelLayer（右侧栏网页面板）", () => {
  it("R29-1 openWebPanel：外壳 + 测量锚（不再有 iframe）；web_panel_open 带网址；头上常驻「用默认浏览器打开」", () => {
    render(<WebPanelLayer />);
    act(() => {
      openWebPanel("https://example.com/article");
    });
    const panel = document.querySelector("[data-web-panel]");
    expect(panel).not.toBeNull();
    // 承载是子 webview（后端按锚点盖原生视图）：面板里没有 iframe，只有测量锚
    expect(document.querySelector("[data-web-panel] iframe")).toBeNull();
    const anchor = document.querySelector("[data-web-panel-content]");
    expect(anchor).not.toBeNull();
    // 挂载即 open，网址原样交给命令层
    const openCalls = callsOf("web_panel_open");
    expect(openCalls).toHaveLength(1);
    expect(openCalls[0]![1]).toMatchObject({ url: "https://example.com/article" });
    // 头上的常驻入口
    const button = document.querySelector("[data-web-panel-open-external]");
    expect(button?.getAttribute("aria-label")).toBe("用默认浏览器打开");
    // 点它走已有的 open_url 命令（系统默认浏览器）
    fireEvent.click(button!);
    expect(callsOf("open_url")).toHaveLength(1);
    expect(callsOf("open_url")[0]![1]).toMatchObject({ url: "https://example.com/article" });
  });

  it("R29-2 点另一个链接：同一子 webview 换址（open 再调，期间不 close）", () => {
    render(<WebPanelLayer />);
    // 面板已开着再点另一个链接（真实节奏）：换址复用同一子 webview，不 close 不重建
    act(() => {
      openWebPanel("https://a.example.com/one");
    });
    act(() => {
      openWebPanel("https://b.example.com/two");
    });
    const openCalls = callsOf("web_panel_open");
    expect(openCalls).toHaveLength(2);
    expect(openCalls[1]![1]).toMatchObject({ url: "https://b.example.com/two" });
    // 换址走 navigate 分支的前提：组件没卸载、没有 close 打断
    expect(callsOf("web_panel_close")).toHaveLength(0);
  });

  it("R29-2b 面板没画出前连点两个链接：只开最后一个（不先导航到中间态）", () => {
    render(<WebPanelLayer />);
    act(() => {
      openWebPanel("https://a.example.com/one");
      openWebPanel("https://b.example.com/two");
    });
    const openCalls = callsOf("web_panel_open");
    expect(openCalls).toHaveLength(1);
    expect(openCalls[0]![1]).toMatchObject({ url: "https://b.example.com/two" });
    expect(callsOf("web_panel_close")).toHaveLength(0);
  });

  it("R29-3 收起 → web_panel_close；重新展开 → 重新 open；关掉后应用照旧（store 清空）", () => {
    const view = render(<WebPanelLayer />);
    act(() => {
      openWebPanel("https://example.com/x");
    });
    expect(document.querySelector("[data-web-panel]")).not.toBeNull();
    expect(callsOf("web_panel_close")).toHaveLength(0);
    // 外壳的收起钮（右栏公共外壳的动作）：内容区卸载 → close
    fireEvent.click(screen.getByLabelText("收起面板"));
    expect(document.querySelector("[data-web-panel]")).toBeNull();
    expect(getSessionSidebarState().collapsed).toBe(true);
    expect(callsOf("web_panel_close")).toHaveLength(1);
    // 收起状态下点同一个链接：重新展开（重建子 webview → open）
    act(() => {
      openWebPanel("https://example.com/x");
    });
    expect(document.querySelector("[data-web-panel]")).not.toBeNull();
    expect(callsOf("web_panel_open")).toHaveLength(2);
    // 关掉：住户与网址都清
    view.unmount();
    closeWebPanel();
    expect(getSessionSidebarState().openId).toBeNull();
    expect(callsOf("web_panel_close")).toHaveLength(2);
  });

  it("R29-4 bounds 按 devicePixelRatio 换算；窗口缩放触发 set_bounds", async () => {
    // jsdom 默认 dpr = 1 验不出换算——换成 2：物理坐标 = CSS 坐标 × 2 四舍五入
    const originalDpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    Object.defineProperty(window, "devicePixelRatio", { value: 2, configurable: true });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ left: 10, top: 20, width: 300, height: 150, right: 310, bottom: 170, x: 10, y: 20, toJSON: () => "" } as DOMRect);
    try {
      render(<WebPanelLayer />);
      act(() => {
        openWebPanel("https://example.com/fit");
      });
      await waitFor(() => {
        expect(callsOf("web_panel_set_bounds").length).toBeGreaterThan(0);
      });
      // open 带的初始 bounds 同口径换算（×2）
      expect(lastArgsOf("web_panel_open")).toMatchObject({ url: "https://example.com/fit", x: 20, y: 40, width: 600, height: 300 });
      expect(lastArgsOf("web_panel_set_bounds")).toMatchObject({ x: 20, y: 40, width: 600, height: 300 });
      // 窗口缩放（最大化 / 拖窗口）：换算后重新对齐
      rectSpy.mockReturnValue({ left: 0, top: 0, width: 640, height: 480, right: 640, bottom: 480, x: 0, y: 0, toJSON: () => "" } as DOMRect);
      window.dispatchEvent(new Event("resize"));
      await waitFor(() => {
        expect(lastArgsOf("web_panel_set_bounds")).toMatchObject({ width: 1280, height: 960 });
      });
    } finally {
      rectSpy.mockRestore();
      if (originalDpr) Object.defineProperty(window, "devicePixelRatio", originalDpr);
    }
  });

  it("R29-5 open 被拒：内容区画错误卡，系统浏览器入口可用", async () => {
    invokeCommand.mockImplementation((command: string) =>
      command === "web_panel_open" ? Promise.reject(new Error("create child webview failed")) : Promise.resolve(),
    );
    render(<WebPanelLayer />);
    act(() => {
      openWebPanel("https://example.com/broken");
    });
    await waitFor(() => {
      expect(document.querySelector("[data-web-panel-error]")).not.toBeNull();
    });
    expect(screen.getByText("内置打开失败")).not.toBeNull();
    // 错误卡里的出口：open_url（系统浏览器）
    fireEvent.click(screen.getByText("用默认浏览器打开"));
    expect(callsOf("open_url")).toHaveLength(1);
    expect(callsOf("open_url")[0]![1]).toMatchObject({ url: "https://example.com/broken" });
  });
});

describe("反馈#11 集成：应用最外层拦截 → 右侧栏打开", () => {
  it("R29-6 在一条与消息无关的位置渲染一个外站链接，点它：主窗口地址不变、web_panel_open 带该地址", () => {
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
      const openCalls = callsOf("web_panel_open");
      expect(openCalls).toHaveLength(1); // 右栏面板打开（子 webview 承载，无 iframe）
      expect(openCalls[0]![1]).toMatchObject({ url: "https://example.com/anywhere" });
      expect(document.querySelector("[data-web-panel] iframe")).toBeNull();
    } finally {
      detach();
    }
  });
});
