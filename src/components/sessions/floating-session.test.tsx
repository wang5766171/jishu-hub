/**
 * 悬浮窗单测（v0.10.3 需求21）——此前悬浮窗一份专属测试都没有。
 *
 * 主题部分：悬浮窗挂上和主窗口同一套主题（ThemeProvider + 主题插件装载器），基座属性由
 * 快照/后端驱动；主窗口切主题广播 theme-changed，开着的悬浮窗当场跟着变（不用重开）。
 * 流式与终态部分见下方各 describe。
 *
 * Tauri 桥全部替身（组件挂载即监听事件、ThemeProvider 走 IPC）：event 的 listen/emit、
 * window 的 getCurrentWindow、invokeCommand。
 */
import { render, waitFor, act } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

type EventHandler = (event: { payload: unknown }) => void;

const listenHandlers = new Map<string, Set<EventHandler>>();
const mockListen = vi.hoisted(() => vi.fn());
const mockEmit = vi.hoisted(() => vi.fn());
const mockGetCurrentWindow = vi.hoisted(() => vi.fn());
const mockInvoke = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => mockListen(...args),
  emit: (...args: unknown[]) => mockEmit(...args),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => mockGetCurrentWindow(),
}));
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: (...args: unknown[]) => mockInvoke(...args) }));

import { resetFontSizeStoreForTest } from "@/hooks/use-font-size";
import { resetDensityStoreForTest } from "@/hooks/use-density";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { reloadComposed } from "@/features/session-kernel/capabilities/composition/loader";
import { FloatingSessionApp } from "./floating-session";

const THEME_KEY = "jishu-hub-theme";
const BASE_KEY = "jishu-hub-theme-base";
const FONT_KEY = "jishu-hub-font-size";
const DENSITY_KEY = "jishu-hub-density";

/** 触发某个 Tauri 事件（悬浮窗挂着的监听收到）。 */
function fireTauriEvent(event: string, payload: unknown): void {
  for (const handler of listenHandlers.get(event) ?? []) handler({ payload });
}

// listen/emit 的实现在文件顶层就绪（不止 beforeEach）：组合清单装载器在模块加载时经动态
// import 注册 plugins-changed 监听，那个微任务在顶层语句之后才跑——实现不预置就注册不上。
mockListen.mockImplementation((event: string, handler: EventHandler) => {
  if (!listenHandlers.has(event)) listenHandlers.set(event, new Set());
  listenHandlers.get(event)!.add(handler);
  return Promise.resolve(() => {
    listenHandlers.get(event)?.delete(handler);
  });
});
mockEmit.mockResolvedValue(undefined);
mockGetCurrentWindow.mockReturnValue({
  startDragging: vi.fn().mockResolvedValue(undefined),
  destroy: vi.fn().mockResolvedValue(undefined),
  setFocus: vi.fn().mockResolvedValue(undefined),
});

/** 后端默认行为：主题/字号/密度读回与保存；组合清单为空（没有主题插件，装载器空转）。 */
function defaultInvoke(cmd: string, _args?: Record<string, unknown>): unknown {
  switch (cmd) {
    case "load_theme":
      return localStorage.getItem(THEME_KEY) || "colorful";
    case "save_theme":
      return null;
    case "load_font_sizes":
      return ["standard", "standard"];
    case "save_font_sizes":
      return null;
    case "load_density":
      return "standard";
    case "save_density":
      return null;
    case "composed_plugin_manifests":
      return [];
    case "plugin_list":
      return { plugins: [] };
    default:
      return null;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEmit.mockResolvedValue(undefined);
  mockGetCurrentWindow.mockReturnValue({
    startDragging: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn().mockResolvedValue(undefined),
    setFocus: vi.fn().mockResolvedValue(undefined),
  });
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-jishu-theme");
  document.documentElement.style.removeProperty("font-size");
  document.documentElement.style.removeProperty("--font-size-prose");
  document.documentElement.style.removeProperty("--density");
  listenHandlers.clear();
  mockListen.mockImplementation((event: string, handler: EventHandler) => {
    if (!listenHandlers.has(event)) listenHandlers.set(event, new Set());
    listenHandlers.get(event)!.add(handler);
    return Promise.resolve(() => {
      listenHandlers.get(event)?.delete(handler);
    });
  });
  mockInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => defaultInvoke(cmd, args));
});

afterEach(() => {
  // 字号/密度是模块级单例（外部仓库）：把仓库清回「还没读」的初始态，防用例间串。
  localStorage.removeItem(FONT_KEY);
  localStorage.removeItem(DENSITY_KEY);
});

describe("悬浮窗跟主题走（确认75）", () => {
  it("内置暗色：渲染出来基座属性就是暗色（验收1 的自动化部分），不落回浅色", async () => {
    localStorage.setItem(THEME_KEY, "dark");
    localStorage.setItem(BASE_KEY, "dark");
    render(<FloatingSessionApp />);
    // ThemeProvider 布局效果在首帧前落基座属性；读的是本地快照，不先闪浅色
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    // 后端那一份（唯一真源）读回来后仍是 dark
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith("load_theme"));
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  });

  it("字号与密度挂的是同一套全局偏好：快照档位落到根元素", async () => {
    localStorage.setItem(THEME_KEY, "dark");
    localStorage.setItem(BASE_KEY, "dark");
    resetFontSizeStoreForTest(JSON.stringify({ base: "large", prose: "xlarge" }));
    resetDensityStoreForTest("compact");
    render(<FloatingSessionApp />);
    expect(document.documentElement.style.fontSize).toBe("16px");
    expect(document.documentElement.style.getPropertyValue("--font-size-prose")).toBe("18px");
    expect(document.documentElement.style.getPropertyValue("--density")).toBe("0.875");
  });

  it("主题变了跟着变：主窗口切主题广播 theme-changed，开着的悬浮窗当场跟（不用重开）", async () => {
    localStorage.setItem(THEME_KEY, "dark");
    localStorage.setItem(BASE_KEY, "dark");
    render(<FloatingSessionApp />);
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");

    act(() => {
      fireTauriEvent("theme-changed", { theme: "light" });
    });

    // 走同一条 setTheme 链路：基座属性跟着换、后端保存同值、基座快照同步给内联脚本
    await waitFor(() => expect(document.documentElement.getAttribute("data-theme")).toBe("light"));
    expect(mockInvoke).toHaveBeenCalledWith("save_theme", { theme: "light" });
    expect(localStorage.getItem(BASE_KEY)).toBe("light");
    expect(localStorage.getItem(THEME_KEY)).toBe("light");
  });

  it("主题变了跟着变：切到主题插件 id 时装载器接管（标记属性与基座属性由它设）", async () => {
    localStorage.setItem(THEME_KEY, "dark");
    localStorage.setItem(BASE_KEY, "dark");
    // 先让组合清单里出现这个主题插件（loader 监听 plugins-changed 重拉）
    mockInvoke.mockImplementation(async (cmd: string, _args?: Record<string, unknown>) => {
      switch (cmd) {
        case "load_theme":
          return localStorage.getItem(THEME_KEY) || "colorful";
        case "save_theme":
          return null;
        case "load_font_sizes":
          return ["standard", "standard"];
        case "load_density":
          return "standard";
        case "composed_plugin_manifests":
          return [{
            id: "midnight-blue",
            // 形状照真实主题插件（theme-midnight.toml）：render.mount=app-theme + [theme] 声明
            manifest: {
              plugin: { id: "midnight-blue", name: "午夜蓝", kind: "session-composed", category: "appearance", icon: "sparkles" },
              theme: { css: "@file:theme.css", base: "dark" },
              render: { mount: "app-theme" },
            },
          }];
        case "plugin_list":
          return { plugins: [{ id: "midnight-blue", kind: "session", enabled: true }] };
        case "plugin_read_file":
          return { path: "plugins/midnight-blue/theme.css", content: "[data-jishu-theme] { --color-background: #0b1c3d; }" };
        default:
          return null;
      }
    });
    render(<FloatingSessionApp />);
    // 装载器的 plugins-changed 监听是模块加载时注册的（那时 mock 还没就绪，测试里不可靠）——
    // 这里显式挂同款监听：fireTauriEvent("plugins-changed") → 重拉清单 → 装载器因 version 重跑。
    const { listen } = await import("@tauri-apps/api/event");
    const unlistenPlugins = await listen("plugins-changed", () => void reloadComposed());
    act(() => {
      fireTauriEvent("plugins-changed", undefined);
    });
    await waitFor(() => {
      // 清单装载完成：这个主题插件在组合清单里可寻
      return listSessionPlugins().some((p) => p.id === "midnight-blue" && p.theme);
    }, { timeout: 4000 });

    act(() => {
      fireTauriEvent("theme-changed", { theme: "midnight-blue" });
    });

    // 装载器接管：插件样式表注入、基座属性落到插件的声明基座（dark——不闪浅色）
    await waitFor(() => expect(document.documentElement.getAttribute("data-jishu-theme")).toBe("midnight-blue"));
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    const style = document.querySelector("style[data-jishu-plugin-theme='midnight-blue']");
    expect(style?.textContent).toContain("--color-background");
    // 基座快照同步给 index.html 内联脚本：下一次开窗第一帧就是暗色
    expect(localStorage.getItem(BASE_KEY)).toBe("dark");
    unlistenPlugins();
  });

  it("广播载荷异常（缺 theme / 不是字符串）不把主题打断", async () => {
    localStorage.setItem(THEME_KEY, "dark");
    localStorage.setItem(BASE_KEY, "dark");
    render(<FloatingSessionApp />);
    act(() => {
      fireTauriEvent("theme-changed", { theme: 123 });
      fireTauriEvent("theme-changed", {});
    });
    // 等一拍确认没有 adopt 发生
    await new Promise((r) => setTimeout(r, 10));
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(mockInvoke).not.toHaveBeenCalledWith("save_theme", expect.anything());
  });
});
