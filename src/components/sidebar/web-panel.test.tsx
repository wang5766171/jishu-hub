/**
 * 右侧栏网页面板（v0.10.1 反馈#11 建面板；v0.10.3 需求29 批次03 按参考实现重做承载）。
 *
 * 承载是独立的 Tauri WebviewWindow（owner = 主窗口、独立 WebView2 用户数据目录）——面板里
 * 没有 iframe，前端只画测量锚 div，命令序列是单测的断言面：挂载 open（带物理 bounds）、
 * 换址 open（navigate 分支，期间不 close）、卸载 close、ResizeObserver / 窗口缩放触发
 * set_bounds、open 被拒**先 close 再画错误卡**（走查 F5）、工具行前进 / 后退 / 刷新、
 * 地址栏回车换址、后端 navigated / closed 事件回填与收面板。集成用例照旧从应用最外层
 * 拦截一路点到面板。独立窗口本体（真实渲染、跟随主窗口、独立进程）是 WebView2 / Win32
 * 行为，jsdom 模拟不了——真实例复测见批次03 的 04，真机观感留给集中测试（R29C-12）。
 */
import { StrictMode } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetSessionSidebarForTest, getSessionSidebarState } from "@/features/session-kernel/shell/session-sidebar";
import { installExternalLinkGate } from "@/lib/external-link";
import {
  WebPanelLayer,
  openWebPanel,
  closeWebPanel,
  normalizeAddressInput,
  resetWebPanelForTest,
} from "./web-panel";

const invokeCommand = vi.hoisted(() =>
  vi.fn((_command: string, _args?: Record<string, unknown>) => Promise.resolve()),
);
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

/** 后端事件的替身：按事件名记下监听器，用例里 fire。 */
const eventBus = vi.hoisted(() => {
  type Handler = (payload: unknown) => void;
  const handlers = new Map<string, Handler[]>();
  return {
    handlers,
    fire: (name: string, payload: unknown) => {
      for (const fn of handlers.get(name) ?? []) fn(payload);
    },
  };
});
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, handler: (event: { payload: unknown }) => void) => {
    const wrapped: (payload: unknown) => void = (payload) => handler({ payload });
    const list = eventBus.handlers.get(name) ?? [];
    list.push(wrapped);
    eventBus.handlers.set(name, list);
    return Promise.resolve(() => {
      eventBus.handlers.set(name, list.filter((fn) => fn !== wrapped));
    });
  },
}));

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

const rect = (left: number, top: number, width: number, height: number): DOMRect =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => "" }) as DOMRect;

beforeEach(() => {
  invokeCommand.mockReset();
  invokeCommand.mockImplementation(() => Promise.resolve());
  eventBus.handlers.clear();
  resetSessionSidebarForTest();
  resetWebPanelForTest();
});

afterEach(() => {
  closeWebPanel();
  resetSessionSidebarForTest();
});

describe("WebPanelLayer（右侧栏网页面板，独立 WebviewWindow 承载）", () => {
  it("R29C-1 openWebPanel：外壳 + 工具行 + 测量锚（没有 iframe）；web_panel_open 带网址与物理 bounds；头上常驻「用默认浏览器打开」", () => {
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect(10, 20, 300, 150));
    try {
      render(<WebPanelLayer />);
      act(() => {
        openWebPanel("https://example.com/article");
      });
      const panel = document.querySelector("[data-web-panel]");
      expect(panel).not.toBeNull();
      // 承载是独立窗口：面板里没有 iframe，只有测量锚与工具行
      expect(document.querySelector("[data-web-panel] iframe")).toBeNull();
      expect(document.querySelector("[data-web-panel-content]")).not.toBeNull();
      expect(document.querySelector("[data-web-panel-toolbar]")).not.toBeNull();
      // 挂载即 open：网址 + 锚点的物理 bounds（dpr 1）
      const openCalls = callsOf("web_panel_open");
      expect(openCalls).toHaveLength(1);
      expect(openCalls[0]![1]).toMatchObject({ url: "https://example.com/article", x: 10, y: 20, width: 300, height: 150 });
      // 头上的常驻入口
      const button = document.querySelector("[data-web-panel]")?.querySelector('[data-web-panel-open-external=""]');
      expect(button?.getAttribute("aria-label")).toBe("用默认浏览器打开");
      fireEvent.click(button!);
      expect(callsOf("open_url")).toHaveLength(1);
      expect(callsOf("open_url")[0]![1]).toMatchObject({ url: "https://example.com/article" });
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("R29C-2 点另一个链接：同一浏览器窗口换址（open 再调，期间不 close）；面板没画出前连点两个只开最后一个", () => {
    render(<WebPanelLayer />);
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
    closeWebPanel();
    act(() => {
      openWebPanel("https://a.example.com/one");
      openWebPanel("https://b.example.com/two");
    });
    const rapid = callsOf("web_panel_open");
    expect(rapid).toHaveLength(3);
    expect(rapid[2]![1]).toMatchObject({ url: "https://b.example.com/two" });
  });

  it("R29C-3 收起 → web_panel_close（销毁浏览器窗口，延后一拍）；重新展开 → 重新 open；关掉后 store 清空", async () => {
    const view = render(<WebPanelLayer />);
    act(() => {
      openWebPanel("https://example.com/x");
    });
    expect(document.querySelector("[data-web-panel]")).not.toBeNull();
    expect(callsOf("web_panel_close")).toHaveLength(0);
    fireEvent.click(screen.getByLabelText("收起面板"));
    expect(document.querySelector("[data-web-panel]")).toBeNull();
    expect(getSessionSidebarState().collapsed).toBe(true);
    await waitFor(() => {
      expect(callsOf("web_panel_close")).toHaveLength(1);
    });
    // 收起状态下点同一个链接：重新展开（重建浏览器窗口 → open）
    act(() => {
      openWebPanel("https://example.com/x");
    });
    expect(document.querySelector("[data-web-panel]")).not.toBeNull();
    expect(callsOf("web_panel_open")).toHaveLength(2);
    expect(callsOf("web_panel_close")).toHaveLength(1);
    // 关掉：住户与网址都清，内容区卸载再 close 一次（幂等）
    view.unmount();
    closeWebPanel();
    expect(getSessionSidebarState().openId).toBeNull();
    await waitFor(() => {
      expect(callsOf("web_panel_close")).toHaveLength(2);
    });
  });

  it("R29C-3b StrictMode 把挂载 → 卸载 → 重挂载连着跑一遍：不能把重挂载那次 open 刚建的窗口销毁掉（close 延后一拍、被 open 取消）", async () => {
    render(
      <StrictMode>
        <WebPanelLayer />
      </StrictMode>,
    );
    act(() => {
      openWebPanel("https://example.com/strict");
    });
    expect(document.querySelector("[data-web-panel]")).not.toBeNull();
    // 卸载时的 close 被重挂载的 open 取消：面板还开着就不该有 close 落下去
    await new Promise((r) => setTimeout(r, 20));
    expect(callsOf("web_panel_open").length).toBeGreaterThanOrEqual(1);
    expect(callsOf("web_panel_close")).toHaveLength(0);
    // 真收起：close 照常落下
    fireEvent.click(screen.getByLabelText("收起面板"));
    await waitFor(() => {
      expect(callsOf("web_panel_close")).toHaveLength(1);
    });
  });

  it("R29C-4 bounds 按 devicePixelRatio 换算；窗口缩放触发 set_bounds", async () => {
    const originalDpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    Object.defineProperty(window, "devicePixelRatio", { value: 2, configurable: true });
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect(10, 20, 300, 150));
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
      rectSpy.mockReturnValue(rect(0, 0, 640, 480));
      window.dispatchEvent(new Event("resize"));
      await waitFor(() => {
        expect(lastArgsOf("web_panel_set_bounds")).toMatchObject({ width: 1280, height: 960 });
      });
    } finally {
      rectSpy.mockRestore();
      if (originalDpr) Object.defineProperty(window, "devicePixelRatio", originalDpr);
    }
  });

  it("R29C-5 open 被拒：先把浏览器窗口收掉（web_panel_close 先于错误卡出现），再画错误卡；系统浏览器入口可用；同址再回车重试", async () => {
    let openAttempts = 0;
    invokeCommand.mockImplementation((command: string) => {
      if (command === "web_panel_open") {
        openAttempts += 1;
        return openAttempts === 1 ? Promise.reject(new Error("only http(s) URLs can be opened, got: file")) : Promise.resolve();
      }
      return Promise.resolve();
    });
    render(<WebPanelLayer />);
    act(() => {
      openWebPanel("file:///C:/Windows/explorer.exe");
    });
    await waitFor(() => {
      expect(document.querySelector("[data-web-panel-error]")).not.toBeNull();
    });
    // 错误卡出现时浏览器窗口已经收掉——顺序：close 在错误卡之前
    expect(callsOf("web_panel_close")).toHaveLength(1);
    expect(screen.getByText("内置打开失败")).not.toBeNull();
    // 锚点还在（错误卡是覆盖层，观察者不断）
    expect(document.querySelector("[data-web-panel-content]")).not.toBeNull();
    // 错误卡里的出口：open_url（系统浏览器）
    const card = document.querySelector("[data-web-panel-error]")!;
    fireEvent.click(card.querySelector('[data-web-panel-open-external=""]')!);
    expect(callsOf("open_url")).toHaveLength(1);
    expect(callsOf("open_url")[0]![1]).toMatchObject({ url: "file:///C:/Windows/explorer.exe" });
    // 同一地址再回车（重试路径）：不新增 close，open 再调一次
    const input = document.querySelector('[data-web-panel-address=""]') as HTMLInputElement;
    fireEvent.change(input, { target: { value: "https://example.com/retry" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(callsOf("web_panel_open")).toHaveLength(2);
    });
    expect(lastArgsOf("web_panel_open")).toMatchObject({ url: "https://example.com/retry" });
    expect(callsOf("web_panel_close")).toHaveLength(1);
    // 新地址打开成功 → 错误卡消失
    await waitFor(() => {
      expect(document.querySelector("[data-web-panel-error]")).toBeNull();
    });
  });

  it("R29C-6 工具行：后退 / 前进 / 刷新分别打 web_panel_back / web_panel_forward / web_panel_reload", () => {
    render(<WebPanelLayer />);
    act(() => {
      openWebPanel("https://example.com/nav");
    });
    invokeCommand.mockClear();
    fireEvent.click(screen.getByLabelText("后退"));
    fireEvent.click(screen.getByLabelText("前进"));
    fireEvent.click(screen.getByLabelText("刷新"));
    expect(invokeCommand.mock.calls.map((call) => call[0])).toEqual([
      "web_panel_back",
      "web_panel_forward",
      "web_panel_reload",
    ]);
  });

  it("R29C-7 地址栏：回车换址（没写 scheme 的补 https）；写了 scheme 的原样交后端校验", () => {
    render(<WebPanelLayer />);
    act(() => {
      openWebPanel("https://example.com/first");
    });
    const input = document.querySelector('[data-web-panel-address=""]') as HTMLInputElement;
    expect(input.value).toBe("https://example.com/first");
    fireEvent.change(input, { target: { value: "  example.com/path?q=1  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(lastArgsOf("web_panel_open")).toMatchObject({ url: "https://example.com/path?q=1" });
    fireEvent.change(input, { target: { value: "http://172.16.57.212:3001/" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(lastArgsOf("web_panel_open")).toMatchObject({ url: "http://172.16.57.212:3001/" });
    expect(normalizeAddressInput("mailto:a@b.c")).toBe("mailto:a@b.c");
    expect(normalizeAddressInput("   ")).toBe("");
  });

  it("R29C-8 浏览器窗口里导航了（后端 web-panel-navigated）：地址栏与标题回填，不再 open（不来回打转）", () => {
    render(<WebPanelLayer />);
    act(() => {
      openWebPanel("https://example.com/start");
    });
    expect(callsOf("web_panel_open")).toHaveLength(1);
    act(() => {
      eventBus.fire("web-panel-navigated", "https://example.com/next-page");
    });
    const input = document.querySelector('[data-web-panel-address=""]') as HTMLInputElement;
    expect(input.value).toBe("https://example.com/next-page");
    expect(document.querySelector('[data-right-sidebar-title=""]')?.textContent).toBe("https://example.com/next-page");
    // 只是显示回填，没有再 open
    expect(callsOf("web_panel_open")).toHaveLength(1);
    expect(callsOf("web_panel_close")).toHaveLength(0);
  });

  it("R29C-9 浏览器窗口被系统侧关掉（后端 web-panel-closed）：面板收起、住户清空", async () => {
    render(<WebPanelLayer />);
    act(() => {
      openWebPanel("https://example.com/bye");
    });
    expect(getSessionSidebarState().openId).toBe("web-panel");
    act(() => {
      eventBus.fire("web-panel-closed", null);
    });
    expect(getSessionSidebarState().openId).toBeNull();
    expect(document.querySelector("[data-web-panel]")).toBeNull();
    // 面板收起 → 内容区卸载 → close 延后一拍落下（后端已经销毁了窗口，这一下幂等）
    await waitFor(() => {
      expect(callsOf("web_panel_close")).toHaveLength(1);
    });
  });
});

describe("反馈#11 集成：应用最外层拦截 → 右侧栏打开", () => {
  it("R29C-10 在一条与消息无关的位置渲染一个外站链接，点它：主窗口地址不变、web_panel_open 带该地址、不碰 open_url", () => {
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
      expect(openCalls).toHaveLength(1);
      expect(openCalls[0]![1]).toMatchObject({ url: "https://example.com/anywhere" });
      expect(callsOf("open_url")).toHaveLength(0);
      expect(document.querySelector("[data-web-panel] iframe")).toBeNull();
    } finally {
      detach();
    }
  });
});
