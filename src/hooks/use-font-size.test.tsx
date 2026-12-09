/**
 * 全局字号偏好（v0.10.1 需求1 D-6：字号迁出主题）。
 *
 * - 行为（jsdom）：默认值和样式表里的默认值相同（启动不闪）；设置过的读回来就落到根元素上；
 *   v0.9.6 之前的老档位（s / m / l / xl）认出来也不套用；换了立刻生效并存给后端；没存上退回原样。
 * - 纪律：主题向导里没有字号页签、主题样式表里不写 font-size（守卫在 src/features/theme/contract.test.ts）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockInvoke = vi.fn();
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: (...args: unknown[]) => mockInvoke(...args) }));

import {
  DEFAULT_FONT_LEVEL,
  FONT_LEVELS,
  changeFontSize,
  fontPixels,
  loadFontSizes,
  resetFontSizeStoreForTest,
  useFontSizePreference,
  useFontSizes,
} from "./use-font-size";

const root = () => document.documentElement;

beforeEach(() => {
  vi.clearAllMocks();
  resetFontSizeStoreForTest();
  root().style.fontSize = "";
  root().style.removeProperty("--font-size-prose");
  mockInvoke.mockImplementation(async (cmd: string) => {
    if (cmd === "load_font_sizes") return [null, null];
    if (cmd === "save_font_sizes") return null;
    throw new Error(`不该调这个命令：${cmd}`);
  });
});

describe("字号偏好 · 行为", () => {
  it("标准档就是样式表里的默认值（15px / 14px）：读回来之前落的也是它，启动不闪", async () => {
    const css = readFileSync(join(__dirname, "../index.css"), "utf8");
    const declared = (name: string) => new RegExp(`${name}:\\s*([\\d.]+px)`).exec(css)?.[1];
    expect(declared("--font-size-base")).toBe(`${fontPixels("standard", "base")}px`);
    expect(declared("--font-size-prose")).toBe(`${fontPixels("standard", "prose")}px`);
    expect(fontPixels("standard", "base")).toBe(15);
    expect(fontPixels("standard", "prose")).toBe(14);
  });

  it("没设置过：两个都是标准", async () => {
    renderHook(() => useFontSizePreference());
    const state = renderHook(() => useFontSizes());
    await waitFor(() => expect(state.result.current.status).toBe("ready"));
    expect(state.result.current.base).toBe(DEFAULT_FONT_LEVEL);
    expect(state.result.current.prose).toBe(DEFAULT_FONT_LEVEL);
    expect(root().style.fontSize).toBe("15px");
    expect(root().style.getPropertyValue("--font-size-prose")).toBe("14px");
  });

  it("设置过的读回来就生效", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => (cmd === "load_font_sizes" ? ["xlarge", "large"] : null));
    renderHook(() => useFontSizePreference());
    const state = renderHook(() => useFontSizes());
    await waitFor(() => expect(state.result.current.base).toBe("xlarge"));
    expect(root().style.fontSize).toBe("18px");
    expect(root().style.getPropertyValue("--font-size-prose")).toBe("16px");
  });

  it("v0.9.6 之前的老档位（s / m / l / xl）认出来也不套用：按没设置过处理", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => (cmd === "load_font_sizes" ? ["l", "xl"] : null));
    renderHook(() => useFontSizePreference());
    const state = renderHook(() => useFontSizes());
    await waitFor(() => expect(state.result.current.status).toBe("ready"));
    expect(state.result.current.base).toBe("standard");
    expect(state.result.current.prose).toBe("standard");
    expect(root().style.fontSize).toBe("15px");
  });

  it("换一档：立刻落到根元素，两个档位一起存给后端", async () => {
    renderHook(() => useFontSizePreference());
    const state = renderHook(() => useFontSizes());
    await waitFor(() => expect(state.result.current.status).toBe("ready"));
    await act(async () => {
      await changeFontSize("base", "large");
    });
    expect(mockInvoke).toHaveBeenCalledWith("save_font_sizes", { fontSizeBase: "large", fontSizeProse: "standard" });
    expect(root().style.fontSize).toBe("16px");
    await act(async () => {
      await changeFontSize("prose", "huge");
    });
    expect(mockInvoke).toHaveBeenLastCalledWith("save_font_sizes", { fontSizeBase: "large", fontSizeProse: "huge" });
    expect(root().style.getPropertyValue("--font-size-prose")).toBe("20px");
    expect(state.result.current.error).toBeNull();
  });

  it("没存上：退回原档，原因留在状态里", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "save_font_sizes") throw new Error("disk full");
      return [null, null];
    });
    renderHook(() => useFontSizePreference());
    const state = renderHook(() => useFontSizes());
    await waitFor(() => expect(state.result.current.status).toBe("ready"));
    await act(async () => {
      await expect(changeFontSize("base", "huge")).rejects.toThrow("disk full");
    });
    expect(state.result.current.base).toBe("standard");
    expect(state.result.current.error).toBeTruthy();
    expect(root().style.fontSize).toBe("15px");
  });

  it("读不出来：记下原因，档位不动；再调一次会重试", async () => {
    let fail = true;
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "load_font_sizes" && fail) throw new Error("boom");
      return cmd === "load_font_sizes" ? ["large", null] : null;
    });
    const state = renderHook(() => useFontSizes());
    await act(async () => {
      await loadFontSizes().catch(() => undefined);
    });
    expect(state.result.current.status).toBe("error");
    fail = false;
    await act(async () => {
      await loadFontSizes();
    });
    expect(state.result.current.status).toBe("ready");
    expect(state.result.current.base).toBe("large");
  });

  it("四档：界面和会话内容各四档，档位越大字越大", () => {
    expect(FONT_LEVELS).toEqual(["standard", "large", "xlarge", "huge"]);
    for (const role of ["base", "prose"] as const) {
      const sizes = FONT_LEVELS.map((level) => fontPixels(level, role));
      expect(sizes, role).toEqual([...sizes].sort((a, b) => a - b));
      expect(new Set(sizes).size, role).toBe(4);
    }
    // 界面字号有下限：根字号小于 15px 时 text-xs 会掉到 11px 以下
    expect(Math.min(...FONT_LEVELS.map((level) => fontPixels(level, "base")))).toBeGreaterThanOrEqual(15);
  });
});
