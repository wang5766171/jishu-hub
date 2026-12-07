/**
 * 样式表时长的读法（v0.10.1 需求1 B2-1 补，2026-12-08）：侧栏折叠在正式包里「淡出和滑动同时开始」，
 * 根因是 parseFloat 把压缩后的 `.1s` 读成 0.1 毫秒。这里守两件事：各种写法都读得对；样式表里每个时长令牌
 * （`--dur-*`）按源码的写法和按压缩之后的写法读出来是同一个数。
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cssTimeToMs } from "./css-time";

const css = fs.readFileSync(path.resolve(__dirname, "../index.css"), "utf8");

describe("样式表时长的读法", () => {
  it("源码的写法（100ms）和压缩后的写法（.1s / 0.3s）读出来是同一个数", () => {
    expect(cssTimeToMs("100ms")).toBe(100);
    expect(cssTimeToMs(".1s")).toBe(100);
    expect(cssTimeToMs("0.3s")).toBe(300);
    expect(cssTimeToMs("  .1s  ")).toBe(100);
    expect(cssTimeToMs("1S")).toBe(1000);
    expect(cssTimeToMs("2s")).toBe(2000);
    expect(cssTimeToMs("+150MS")).toBe(150);
    // 小数毫秒不丢
    expect(cssTimeToMs("0.5ms")).toBe(0.5);
  });

  it("不是时长的写法返回 null，不硬凑一个数", () => {
    for (const bad of ["", "   ", null, undefined, "auto", "100", "calc(100ms + 1s)", "10px", "1e2ms", "ms", ".s"]) {
      expect(cssTimeToMs(bad)).toBeNull();
    }
  });

  it("样式表里每个时长令牌，按源码写和按压缩后的写法读出来一样、都是正数", () => {
    const tokens = [...css.matchAll(/(--dur-[a-z-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()] as const);
    expect(tokens.length).toBeGreaterThanOrEqual(3);
    for (const [name, value] of tokens) {
      const source = cssTimeToMs(value);
      expect(source, `${name} 的源码写法读不出来：${value}`).not.toBeNull();
      expect(source!).toBeGreaterThan(0);
      // 压缩器把毫秒写成秒、去掉开头的 0：100ms → .1s、250ms → .25s
      const seconds = String(source! / 1000).replace(/^0(?=\.)/, "");
      const minified = cssTimeToMs(`${seconds}s`);
      expect(minified, `${name} 压缩成 ${seconds}s 之后读出来对不上`).toBe(source);
    }
  });
});
