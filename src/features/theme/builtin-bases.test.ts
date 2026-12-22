/**
 * 内置三档基座的变量读取（v0.10.3 需求11「复制一份」）。
 *
 * 事实源只有一个：src/index.css 的三档映射表（+ :root 的浅色取值 + 预览浅色基座那条）。
 * 这里不做第二份常量表：运行时挂一个临时探针（带 data-jishu-theme-preview + data-theme），
 * 在它身上 getComputedStyle 逐个读契约变量，再把 var() 引用链递归解析到落地色值。
 * 解析器可注入（单测替身）；真实环境里解析不出的变量如实跳过（调用方用派生值兜底）。
 */
import { describe, expect, it } from "vitest";
import { builtinBaseVars } from "./builtin-bases";

/** 造一个「引用链」查找替身：--a → var(--b) → var(--c) → #123456。 */
function chainLookup(): (name: string) => string {
  const table: Record<string, string> = {
    "--color-primary": "var(--static-accent-530)",
    "--static-accent-530": "var(--static-base-blue)",
    "--static-base-blue": "#3b82f6",
    "--color-background": "var(--static-neutral-900)",
    "--static-neutral-900": "#17181b",
    "--state-ok": "rgb(34 197 94 / 0.9)",
    "--scrim": "#000000",
  };
  return (name) => table[name] ?? "";
}

describe("builtinBaseVars：var() 引用链递归解析到落地色值", () => {
  it("多层引用一路展开，落地的值进表", () => {
    const vars = builtinBaseVars("dark", chainLookup());
    expect(vars["--color-primary"]).toBe("#3b82f6");
    expect(vars["--color-background"]).toBe("#17181b");
    expect(vars["--state-ok"]).toBe("rgb(34 197 94 / 0.9)");
    expect(vars["--scrim"]).toBe("#000000");
  });

  it("查不到的变量跳过（不编造值）；表里只有解析落地的", () => {
    const vars = builtinBaseVars("dark", chainLookup());
    expect(vars["--color-ring"]).toBeUndefined();
    expect(Object.keys(vars)).toHaveLength(4);
  });

  it("引用环不挂死：环上的变量解析不出、如实跳过", () => {
    const loop: Record<string, string> = { "--color-primary": "var(--x)", "--x": "var(--y)", "--y": "var(--color-primary)" };
    const vars = builtinBaseVars("light", (name) => loop[name] ?? "");
    expect(vars["--color-primary"]).toBeUndefined();
  });

  it("非 var() 的引用（空值、别的写法）不解析、跳过", () => {
    const vars = builtinBaseVars("light", (name) => (name === "--color-primary" ? "var(  calc(1px + 2px) )" : ""));
    expect(vars["--color-primary"]).toBeUndefined();
  });
});
