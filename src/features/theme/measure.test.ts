/**
 * 「量」主题变量与归责（v0.10.1 需求1 D-3）。
 * - 归责是纯函数：基座自己就不达标、主题又没动过那一对的不算在主题头上；主题改了底色让那一对变了，就算它的。
 * - 量不出来（jsdom 的样式引擎不回自定义属性）就返回 null / 空，不报假警。
 */
import { describe, expect, it, vi } from "vitest";
import { evaluateContrast } from "./contrast";
import { clearBaseThemeCacheForTest, introducedFailures, measureThemeVars, themeContrastSummary } from "./measure";

const good = evaluateContrast({
  "--color-background": "#111113", "--color-foreground": "#f4f6f8", "--color-muted-foreground": "#a2a6ae", "--color-caption": "#727783",
  "--color-primary": "#4a76e0", "--color-primary-foreground": "#000000", "--color-primary-ink": "#4c77e0",
  "--message-user-bg": "#262c3b", "--message-user-fg": "#ffffff",
  "--state-ok": "#51d682", "--state-ok-ink": "#63e392", "--state-warn": "#d6a651", "--state-warn-ink": "#e3b463", "--state-err": "#d65a51", "--state-err-ink": "#e36c63",
});
const BASE = {
  "--color-background": "#111113", "--color-foreground": "#f4f6f8", "--color-muted-foreground": "#4a4d55", "--color-caption": "#727783",
  "--color-primary": "#4a76e0", "--color-primary-foreground": "#000000", "--color-primary-ink": "#4c77e0",
  "--message-user-bg": "#262c3b", "--message-user-fg": "#ffffff",
  "--state-ok": "#51d682", "--state-ok-ink": "#63e392", "--state-warn": "#d6a651", "--state-warn-ink": "#e3b463", "--state-err": "#d65a51", "--state-err-ink": "#e36c63",
};

describe("归责：哪些不达标是主题带来的", () => {
  it("全部达标时没有要归责的", () => {
    expect(good.failures).toEqual([]);
    expect(introducedFailures(BASE, BASE).map((f) => f.check.id)).toEqual([]);
  });

  it("基座自己就不达标的那一对，主题没动过：不算在主题头上", () => {
    // 基座的次要文字对底色不够看
    expect(evaluateContrast(BASE).failures.map((f) => f.check.id)).toEqual(["muted"]);
    const theme = { ...BASE, "--message-user-bg": "#1d4ed8" };
    expect(introducedFailures(theme, BASE)).toEqual([]);
  });

  it("主题自己弄坏的那一对算它的", () => {
    const theme = { ...BASE, "--message-user-bg": "#f5f7f9", "--message-user-fg": "#f5f7f9" };
    expect(introducedFailures(theme, BASE).map((f) => f.check.id)).toEqual(["bubble"]);
  });

  it("主题改了底色、把基座那一对变得更糟：比值变了，就算它的", () => {
    const theme = { ...BASE, "--color-background": "#3a5f8a" };
    const ids = introducedFailures(theme, BASE).map((f) => f.check.id);
    expect(ids).toContain("muted");
  });
});

describe("量不出来就不报假警", () => {
  it("样式引擎不回自定义属性时（jsdom 就是这样）measureThemeVars 返回 null", () => {
    clearBaseThemeCacheForTest();
    expect(
      measureThemeVars({ base: "dark", id: "session.theme-x", css: '[data-jishu-theme="session.theme-x"]{}' }),
    ).toBeNull();
    // 探针挂上就摘：页面上不留痕迹
    expect(document.querySelectorAll("[data-jishu-theme-preview]")).toHaveLength(0);
    // 量不出来 → 第三方主题没有结论（不报假警）
    expect(
      themeContrastSummary({ id: "session.theme-x", base: "dark", css: '[data-jishu-theme="session.theme-x"]{}' }).introduced,
    ).toEqual([]);
  });

  it("样式表还没读到：没有结论", () => {
    expect(themeContrastSummary({ id: "session.theme-x", base: "dark", css: null }).introduced).toEqual([]);
  });

  it("让样式引擎回一份值：量出来的就是那一份（基座探针和主题探针分开回）", () => {
    const theme = { ...BASE, "--message-user-bg": "#f5f7f9", "--message-user-fg": "#f5f7f9" };
    clearBaseThemeCacheForTest();
    const spy = vi.spyOn(window, "getComputedStyle").mockImplementation(
      ((el: Element) => ({
        getPropertyValue: (name: string) => {
          // 带主题属性的是主题探针，不带的是基座探针
          const map = el.hasAttribute("data-jishu-theme") ? theme : BASE;
          return name in map ? String(map[name as keyof typeof BASE]) : "";
        },
      })) as unknown as typeof getComputedStyle,
    );
    try {
      const summary = themeContrastSummary({ id: "session.theme-x", base: "dark", css: '[data-jishu-theme="session.theme-x"]{}' });
      expect(summary.introduced.map((f) => f.check.id)).toEqual(["bubble"]);
    } finally {
      spy.mockRestore();
      clearBaseThemeCacheForTest();
    }
  });

  it("量的时候也只注入主题块那一段：作者追加在后面的全局规则不进探针（v0.10.1 评审 ⑫）", () => {
    clearBaseThemeCacheForTest();
    const block = '[data-jishu-theme="session.theme-x"] {\n  --color-background: #0b1220;\n}';
    const css = [block, "body { display: none; }", "[data-jishu-theme=\"session.theme-x\"] .bubble { border-radius: 16px; }"].join("\n");
    const injected: string[] = [];
    const spy = vi.spyOn(window, "getComputedStyle").mockImplementation(
      ((el: Element) => {
        injected.push(el.querySelector("style")?.textContent ?? "");
        return { getPropertyValue: () => "" };
      }) as unknown as typeof getComputedStyle,
    );
    try {
      expect(measureThemeVars({ base: "dark", id: "session.theme-x", css })).toBeNull();
    } finally {
      spy.mockRestore();
    }
    expect(injected).toEqual([block]);
  });
});
