/**
 * 主题插件装载器（需求14 M2 / v0.9.6 需求7 / v0.10.1 需求1 D-4）。
 *
 * - 资产记号展开：`url(@file:…)` 展开成 asset 绝对 URL（激活、预览、对比度检查共用这一条）。
 * - 三态：装载器只回报判定、不改用户的选择——缺失 / 禁用 / 装载失败都是「回落到某一档内置主题」，
 *   保存着的主题不动；装载成功也不再回写（「幂等回写」随 transient 一起删了）。
 * - 启动竞态：组合清单没装载完成时不判定缺失、不回落。
 * - 契约：样式表里契约外的变量查得出来（装载时只记日志）。
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { outOfContractTokens } from "./contract";

// 下面这几组替身要赶在被测模块第一次加载之前登记好，所以「./plugin-theme」在文件后半段再导入
vi.mock("@/tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p }));

import { expandThemeAssetUrls, fallbackThemeOf } from "./plugin-theme";

describe("需求14 M2：theme.css 资产记号展开（R3-b 内联注入的 url 通路）", () => {
  const toUrl = (p: string) => `http://asset.localhost/${p}`;
  const BS = String.fromCharCode(92); // 反斜杠（避免源码转义歧义）

  it("@file: 记号展开为 asset 绝对 URL；反斜杠目录归一；非记号 url 不动", () => {
    const dir = ["C:", "Users", "u", ".jishu-hub", "plugins", "session.theme-x"].join(BS);
    const css = [
      `[data-jishu-theme="x"] {`,
      `  background-image: url(@file:bg.jpg);`,
      `  --x: url( @file:sub tile.png );`,
      `  border-image: url(https://cdn.example/x.png);`,
      `}`,
    ].join("\n");
    const out = expandThemeAssetUrls(css, dir, toUrl);
    expect(out).toContain(
      'url("http://asset.localhost/C:/Users/u/.jishu-hub/plugins/session.theme-x/bg.jpg")',
    );
    expect(out).toContain("sub tile.png"); // 记号内含空格按原样透传（平铺纪律外属用户责任）
    expect(out).toContain("https://cdn.example/x.png"); // 非 @file: 记号不动
  });

  it("无记号内容原样返回", () => {
    expect(expandThemeAssetUrls("a{color:red}", "C:/d", toUrl)).toBe("a{color:red}");
  });
});

describe("契约提醒只查不拦（v0.10.1 需求1 D-1）", () => {
  it("契约外变量查得出来、契约内静默——v1 示范主题那 9 个变量都在契约里", () => {
    expect(outOfContractTokens("[x]{--color-background:1;--message-user-bg:2;}")).toEqual([]);
    expect(outOfContractTokens("[x]{--color-random-x:1;--hack:2}")).toEqual(["--color-random-x", "--hack"]);
  });
});

describe("回落到哪一档", () => {
  it("主题自己声明的基座；声明认不出用默认那一档", () => {
    expect(fallbackThemeOf("dark")).toBe("dark");
    expect(fallbackThemeOf("light")).toBe("light");
    expect(fallbackThemeOf("colorful")).toBe("colorful");
    expect(fallbackThemeOf(undefined)).toBe("colorful");
    expect(fallbackThemeOf("sepia")).toBe("colorful");
  });
});

// ── 装载器的三态：只回报判定，不改用户的选择 ──
const mockReport = vi.fn();
const mockInvoke = vi.fn();
let composedLoaded = false;
let descriptorPresent = false;
let pluginEnabled = true;
let readFileOk = true;
let preference = "session.theme-x";

vi.mock("@/hooks/use-theme", () => ({
  DEFAULT_THEME: "colorful",
  useTheme: () => ({ preference, reportResolution: mockReport }),
  isBuiltinTheme: (t: string) => ["light", "colorful", "dark"].includes(t),
  // v0.10.3 需求21：装载器装载成功时写基座档快照（悬浮窗内联脚本读的那份）——本文件用空实现替身
  writeBaseThemeSnapshot: () => {},
}));
vi.mock("@/features/session-kernel/capabilities/composition/loader", () => ({
  composedReady: () => composedLoaded,
  composedVersion: () => 1,
  subscribeComposed: () => () => {},
}));
vi.mock("@/features/session-kernel/plugins/registry", () => ({
  listSessionPlugins: () =>
    descriptorPresent
      ? [{ id: "session.theme-x", theme: { css: "@file:theme.css", base: "dark" } }]
      : [],
}));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => mockInvoke(...args),
}));
vi.mock("@/tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p }));

import { readThemeCss, usePluginTheme } from "./plugin-theme";

/** 这个替身后端只会被问「插件启没启用」和「读主题样式表」——没有任何保存主题的命令可调。 */
function fakeBackend() {
  mockInvoke.mockImplementation(async (cmd: string, args: { pluginId?: string; file?: string }) => {
    if (cmd === "plugin_list") return { plugins: [{ id: "session.theme-x", enabled: pluginEnabled }] };
    if (cmd === "plugin_read_file") {
      if (!readFileOk) throw new Error("read fail");
      expect(args.pluginId).toBe("session.theme-x");
      expect(args.file).toBe("theme.css");
      return { path: "D:/p/theme.css", content: '[data-jishu-theme="session.theme-x"]{--color-background:#0b1220;}' };
    }
    throw new Error(`装载器不该调这个命令：${cmd}`);
  });
}

describe("v0.10.1 需求1 D-4：装载器只回报判定，不改用户的选择", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    composedLoaded = false;
    descriptorPresent = false;
    pluginEnabled = true;
    readFileOk = true;
    preference = "session.theme-x";
    fakeBackend();
    document.querySelectorAll("style").forEach((e) => e.remove());
    document.documentElement.removeAttribute("data-jishu-theme");
  });

  it("F1：组合清单未就绪（启动竞态）不判定缺失、不回落", async () => {
    renderHook(() => usePluginTheme());
    await new Promise((r) => setTimeout(r, 50));
    expect(mockReport).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("清单就绪后仍然缺这个主题 → 回报「缺失，回落到默认那一档」", async () => {
    composedLoaded = true;
    renderHook(() => usePluginTheme());
    await waitFor(() => expect(mockReport).toHaveBeenCalledWith("session.theme-x", { state: "fallback", reason: "missing", to: "colorful" }));
    expect(document.querySelector("style[data-jishu-plugin-theme]")).toBeNull();
  });

  it("主题被禁用 → 回报「已禁用，回落到它自己声明的基座」；不卸样式表以外的任何东西", async () => {
    composedLoaded = true;
    descriptorPresent = true;
    pluginEnabled = false;
    renderHook(() => usePluginTheme());
    await waitFor(() => expect(mockReport).toHaveBeenCalledWith("session.theme-x", { state: "fallback", reason: "disabled", to: "dark" }));
    expect(document.querySelector("style[data-jishu-plugin-theme]")).toBeNull();
    expect(document.documentElement.getAttribute("data-jishu-theme")).toBeNull();
  });

  it("装载失败（读 css 抛错）→ 回报「装载失败，回落到基座」", async () => {
    composedLoaded = true;
    descriptorPresent = true;
    readFileOk = false;
    renderHook(() => usePluginTheme());
    await waitFor(() => expect(mockReport).toHaveBeenCalledWith("session.theme-x", { state: "fallback", reason: "load-failed", to: "dark" }));
    expect(document.querySelector("style[data-jishu-plugin-theme]")).toBeNull();
  });

  it("装载成功 → 挂样式表、设两个属性、回报就绪；不再回写保存的主题", async () => {
    composedLoaded = true;
    descriptorPresent = true;
    renderHook(() => usePluginTheme());
    await waitFor(() => expect(mockReport).toHaveBeenCalledWith("session.theme-x", { state: "ready" }));
    const style = document.querySelector("style[data-jishu-plugin-theme]");
    expect(style).not.toBeNull();
    expect(style?.getAttribute("data-jishu-plugin-theme")).toBe("session.theme-x");
    expect(style?.textContent).toContain("--color-background:#0b1220;");
    expect(document.documentElement.getAttribute("data-jishu-theme")).toBe("session.theme-x");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    // 「幂等回写」删了：装载器的后端调用里没有保存主题这一条
    expect(mockInvoke.mock.calls.map((c) => c[0]).sort((a, b) => a.localeCompare(b))).toEqual(["plugin_list", "plugin_read_file"]);
  });

  it("切回内置档 → 清掉插件痕迹", async () => {
    composedLoaded = true;
    descriptorPresent = true;
    renderHook(() => usePluginTheme());
    await waitFor(() => expect(document.querySelector("style[data-jishu-plugin-theme]")).not.toBeNull());
    preference = "light";
    renderHook(() => usePluginTheme());
    await waitFor(() => expect(document.querySelector("style[data-jishu-plugin-theme]")).toBeNull());
    expect(document.documentElement.getAttribute("data-jishu-theme")).toBeNull();
  });
});

describe("读主题样式表：激活、预览、对比度检查读的是同一份", () => {
  it("去掉 @file: 前缀读文件，并按样式表所在目录展开资产记号", async () => {
    const read = vi.fn(async () => ({ path: "D:\\p\\theme.css", content: "[x]{background-image:url(@file:bg.jpg);}" }));
    mockInvoke.mockImplementation(async (cmd: string, args: unknown) => {
      expect([cmd, args]).toEqual(["plugin_read_file", { pluginId: "session.theme-x", file: "theme.css" }]);
      return read();
    });
    const css = await readThemeCss("session.theme-x", { css: "@file:theme.css" }, (p) => `asset:${p}`);
    expect(css).toContain('url("asset:D:/p/bg.jpg")');
  });
});
