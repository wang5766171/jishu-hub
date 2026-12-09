/**
 * 界面密度（v0.10.1 需求1 D-7）。
 *
 * - 行为（jsdom）：没设置过是标准；设置过的重启还在；换了立刻写到根元素的 --density 上、并存给后端；
 *   没存上退回原样；后端存了认不出的值按标准处理；
 * - 启动不跳（v0.10.1 评审 ⑦）：本地留一份快照，画第一帧之前就按它落下去；后端读回来以后端为准、快照跟着改。
 * - 纪律（读源码和样式表）：前后端的命令名对得上；--density 只乘几何令牌（控件高度 / 行高 / 间距），
 *   字号与圆角不随密度变。
 * 后端那一头（缺省 None、不合法的档位落盘前拦住、读不出来的文件不覆盖）由 Rust 用例守着
 * （src-tauri/src/hub_state_tests.rs）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockInvoke = vi.fn();
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: (...args: unknown[]) => mockInvoke(...args) }));

import {
  DENSITY_FACTOR,
  DENSITY_LEVELS,
  DEFAULT_DENSITY,
  changeDensity,
  resetDensityStoreForTest,
  useDensity,
  useDensityPreference,
} from "./use-density";

const root = () => document.documentElement;

beforeEach(() => {
  vi.clearAllMocks();
  resetDensityStoreForTest();
  root().style.removeProperty("--density");
  mockInvoke.mockImplementation(async (cmd: string, args?: { density?: string }) => {
    if (cmd === "load_density") return null;
    if (cmd === "save_density") return args?.density ?? null;
    throw new Error(`不该调这个命令：${cmd}`);
  });
});

describe("界面密度 · 行为", () => {
  it("没设置过：标准，根元素上 --density 是 1", async () => {
    renderHook(() => useDensityPreference());
    const state = renderHook(() => useDensity());
    await waitFor(() => expect(state.result.current.status).toBe("ready"));
    expect(state.result.current.density).toBe(DEFAULT_DENSITY);
    expect(root().style.getPropertyValue("--density")).toBe("1");
  });

  it("设置过的读回来就生效：紧凑 = 0.875", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => (cmd === "load_density" ? "compact" : "compact"));
    renderHook(() => useDensityPreference());
    const state = renderHook(() => useDensity());
    await waitFor(() => expect(state.result.current.density).toBe("compact"));
    expect(root().style.getPropertyValue("--density")).toBe(String(DENSITY_FACTOR.compact));
    expect(root().style.getPropertyValue("--density")).toBe("0.875");
  });

  it("换一档：立刻写到根元素并存给后端；三档的倍率是 0.875 / 1 / 1.125", async () => {
    renderHook(() => useDensityPreference());
    const state = renderHook(() => useDensity());
    await waitFor(() => expect(state.result.current.status).toBe("ready"));
    await act(async () => {
      await changeDensity("comfortable");
    });
    expect(mockInvoke).toHaveBeenCalledWith("save_density", { density: "comfortable" });
    expect(root().style.getPropertyValue("--density")).toBe("1.125");
    expect(DENSITY_LEVELS.map((level) => DENSITY_FACTOR[level])).toEqual([0.875, 1, 1.125]);
    // 换了档本地快照跟着换：下次启动第一帧照它画
    expect(window.localStorage.getItem("jishu-hub-density")).toBe("comfortable");
  });

  it("没存上：退回原档，原因留在状态里（快照也跟着退回去）", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "save_density") throw new Error("disk full");
      return "compact";
    });
    renderHook(() => useDensityPreference());
    const state = renderHook(() => useDensity());
    await waitFor(() => expect(state.result.current.density).toBe("compact"));
    await act(async () => {
      await expect(changeDensity("standard")).rejects.toThrow("disk full");
    });
    expect(state.result.current.density).toBe("compact");
    expect(state.result.current.error).toBeTruthy();
    expect(root().style.getPropertyValue("--density")).toBe("0.875");
    expect(window.localStorage.getItem("jishu-hub-density")).toBe("compact");
  });

  it("后端存了认不出的值：按标准处理，不崩", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => (cmd === "load_density" ? "cozy" : null));
    renderHook(() => useDensityPreference());
    const state = renderHook(() => useDensity());
    await waitFor(() => expect(state.result.current.status).toBe("ready"));
    expect(state.result.current.density).toBe("standard");
  });
});

describe("界面密度 · 启动不跳：本地快照只是第一帧的缓存，后端才是权威", () => {
  const KEY = "jishu-hub-density";
  /** 后端那一次读一直不回来。 */
  const backendHolds = () =>
    mockInvoke.mockImplementation(async (cmd: string) => (cmd === "load_density" ? new Promise<string | null>(() => {}) : null));

  it("本地有快照（紧凑）：画第一帧之前根元素上就是 0.875，不用等后端读回来", () => {
    resetDensityStoreForTest("compact");
    backendHolds();
    renderHook(() => useDensityPreference());
    const state = renderHook(() => useDensity());
    // 后端还没回来：档位和根元素都已经是快照那一份——布局效果在画第一帧之前落下去，不闪一下标准的
    expect(state.result.current.status).toBe("loading");
    expect(state.result.current.density).toBe("compact");
    expect(root().style.getPropertyValue("--density")).toBe("0.875");
    expect(mockInvoke.mock.calls.map((c) => c[0])).toContain("load_density");
  });

  it("没有快照（第一次用）：第一帧是标准的 1；后端读回来才换，并留下快照", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => (cmd === "load_density" ? "comfortable" : null));
    renderHook(() => useDensityPreference());
    const state = renderHook(() => useDensity());
    expect(state.result.current.density).toBe("standard");
    expect(root().style.getPropertyValue("--density")).toBe("1");
    expect(window.localStorage.getItem(KEY)).toBeNull();
    await waitFor(() => expect(state.result.current.status).toBe("ready"));
    expect(state.result.current.density).toBe("comfortable");
    expect(root().style.getPropertyValue("--density")).toBe("1.125");
    expect(window.localStorage.getItem(KEY)).toBe("comfortable");
  });

  it("后端那一份读回来以后端为准：快照是紧凑、后端存的是宽松 → 宽松，快照跟着改成宽松", async () => {
    resetDensityStoreForTest("compact");
    mockInvoke.mockImplementation(async (cmd: string) => (cmd === "load_density" ? "comfortable" : null));
    renderHook(() => useDensityPreference());
    const state = renderHook(() => useDensity());
    expect(root().style.getPropertyValue("--density")).toBe("0.875");
    await waitFor(() => expect(state.result.current.status).toBe("ready"));
    expect(state.result.current.density).toBe("comfortable");
    expect(root().style.getPropertyValue("--density")).toBe("1.125");
    expect(window.localStorage.getItem(KEY)).toBe("comfortable");
  });

  it("快照里有、后端其实没设置过：按没设置过处理（标准），快照跟着改回去——快照不是权威", async () => {
    resetDensityStoreForTest("comfortable");
    mockInvoke.mockImplementation(async (cmd: string) => (cmd === "load_density" ? null : null));
    renderHook(() => useDensityPreference());
    const state = renderHook(() => useDensity());
    expect(state.result.current.density).toBe("comfortable");
    await waitFor(() => expect(state.result.current.status).toBe("ready"));
    expect(state.result.current.density).toBe("standard");
    expect(root().style.getPropertyValue("--density")).toBe("1");
    expect(window.localStorage.getItem(KEY)).toBe("standard");
  });

  it("后端读不出来：按快照显示、原因记下；快照不动（下次启动还是照它画）", async () => {
    resetDensityStoreForTest("comfortable");
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "load_density") throw new Error("boom");
      return null;
    });
    renderHook(() => useDensityPreference());
    const state = renderHook(() => useDensity());
    await waitFor(() => expect(state.result.current.status).toBe("error"));
    expect(state.result.current.density).toBe("comfortable");
    expect(state.result.current.error).toBeTruthy();
    expect(root().style.getPropertyValue("--density")).toBe("1.125");
    expect(window.localStorage.getItem(KEY)).toBe("comfortable");
  });

  it("快照里是认不出的值、或者读坏了：当没有快照，按标准画", () => {
    for (const raw of ["cozy", "", "{\"density\":\"compact\"}"]) {
      cleanup();
      resetDensityStoreForTest(raw);
      backendHolds();
      renderHook(() => useDensityPreference());
      const state = renderHook(() => useDensity());
      expect(state.result.current.density, JSON.stringify(raw)).toBe("standard");
      expect(root().style.getPropertyValue("--density"), JSON.stringify(raw)).toBe("1");
    }
  });
});

describe("界面密度 · 纪律（读源码和样式表）", () => {
  const css = readFileSync(join(__dirname, "../index.css"), "utf8");
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const declaration = (name: string) => new RegExp(`^\\s*${name}:([^;]*);`, "m").exec(withoutComments)?.[1].trim() ?? null;

  it("--density 默认是 1；几何令牌都乘它", () => {
    expect(declaration("--density")).toBe("1");
    for (const [name, px] of [
      ["--control-h-sm", 28], ["--control-h-md", 32], ["--control-h-lg", 36], ["--row-h", 32], ["--sidebar-primary-h", 38],
      ["--space-1", 4], ["--space-2", 8], ["--space-3", 12], ["--space-4", 16], ["--space-6", 24],
    ] as const) {
      expect(declaration(name)?.replace(/\s+/g, ""), name).toBe(`calc(${px}px*var(--density))`);
    }
  });

  it("字号与圆角不随密度变：这两族变量都不引用 --density", () => {
    const referencing = [...withoutComments.matchAll(/(--[\w-]+)\s*:[^;]*var\(--density\)/g)].map((m) => m[1]);
    const allowed = [
      "--control-h-sm", "--control-h-md", "--control-h-lg", "--row-h", "--sidebar-primary-h",
      "--space-1", "--space-2", "--space-3", "--space-4", "--space-6",
      // 乘密度的控件高度，密度变了本来就该变（基础按钮更小 / 更大的两档，24 / 40px）
      "--control-h-xs", "--control-h-xl",
    ];
    // 乘 --density 的只有几何令牌；要加新的，先想清楚它是不是「几何」
    expect(referencing.filter((name) => !allowed.includes(name))).toEqual([]);
    for (const name of ["--radius-sm", "--radius-md", "--radius-lg", "--radius-xl", "--font-size-caption", "--font-size-base"]) {
      expect(declaration(name), name).not.toBeNull();
      expect(declaration(name), name).not.toContain("--density");
    }
  });

  it("前后端对得上：命令名在前端调用、后端命令、登记表里是同一个", () => {
    const hook = readFileSync(join(__dirname, "use-density.ts"), "utf8");
    const rust = readFileSync(join(__dirname, "../../src-tauri/src/commands/settings.rs"), "utf8");
    const registry = readFileSync(join(__dirname, "../../src-tauri/src/lib.rs"), "utf8");
    const registered = registry.split(/\r?\n/).map((line) => line.trim());
    for (const name of ["load_density", "save_density"]) {
      expect(hook, name).toContain(`"${name}"`);
      expect(rust, name).toContain(`fn ${name}(`);
      expect(registered, name).toContain(`commands::settings::${name},`);
    }
    // 后端存取走的是 hub 模块那一个串行入口
    const hub = readFileSync(join(__dirname, "../../src-tauri/src/hub.rs"), "utf8");
    expect(hub).toContain("pub density: Option<String>");
    expect(rust).toContain("hub::save_density(&density)");
  });
});
