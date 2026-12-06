/** v0.10.1 需求1 A1-2：hairline 宽度按屏幕缩放取整（测试清单 B01-CU-6）。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hairlineWidth, installHairline } from "./hairline";

type Listener = () => void;

/** 可控的 matchMedia 替身：记下每次建查询时的分辨率，并能手动触发 change。 */
function fakeMatchMedia() {
  const queries: { expr: string; listeners: Set<Listener> }[] = [];
  // 监听器被触发时会订阅新的分辨率（往 queries 里追加），所以只遍历触发那一刻的那一批。
  const fire = () => {
    for (const q of [...queries]) for (const l of [...q.listeners]) l();
  };
  const counts = () => queries.map((q) => q.listeners.size);
  vi.stubGlobal("matchMedia", (expr: string) => {
    const q = { expr, listeners: new Set<Listener>() };
    queries.push(q);
    return {
      media: expr,
      addEventListener: (_: "change", l: Listener) => q.listeners.add(l),
      removeEventListener: (_: "change", l: Listener) => q.listeners.delete(l),
    };
  });
  return { queries, fire, counts };
}

describe("hairlineWidth", () => {
  it.each([
    [0.9375, 1.0667], // 本机 93.75%：抬到 1 个设备像素
    [1, 1], // 100%：0.5 设备像素不够一个点，抬到 1
    [1.25, 0.8], // 125%：1 / 1.25
    [1.5, 0.6667], // 150%：1 / 1.5
    [2, 0.5], // 200%：刚好 1 个设备像素 = 0.5 CSS 像素
    [3, 0.3333], // 300%：floor(1.5) = 1 个设备像素 → 1 / 3
  ] as const)("dpr=%s → %spx", (dpr, expected) => {
    expect(hairlineWidth(dpr)).toBe(expected);
  });

  it("结果换算回设备像素是整数个", () => {
    for (const dpr of [0.9375, 1, 1.25, 1.5, 1.75, 2, 2.5, 3]) {
      expect(hairlineWidth(dpr) * dpr).toBeCloseTo(Math.max(1, Math.floor(0.5 * dpr)), 3);
    }
  });

  it("非法的缩放比按 1px 处理", () => {
    expect(hairlineWidth(0)).toBe(1);
    expect(hairlineWidth(-2)).toBe(1);
    expect(hairlineWidth(Number.NaN)).toBe(1);
    expect(hairlineWidth(Number.POSITIVE_INFINITY)).toBe(1);
  });
});

describe("installHairline", () => {
  beforeEach(() => {
    vi.stubGlobal("devicePixelRatio", 1.5);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("把宽度写到目标元素上，并订阅当前分辨率", () => {
    const media = fakeMatchMedia();
    const el = document.createElement("div");
    const dispose = installHairline(el);

    expect(el.style.getPropertyValue("--hairline-width")).toBe("0.6667px");
    expect(media.queries.map((q) => q.expr)).toEqual(["(resolution: 1.5dppx)"]);

    dispose();
    expect(media.counts()).toEqual([0]);
  });

  it("屏幕缩放变了就重算，并改订阅新的分辨率", () => {
    const media = fakeMatchMedia();
    const el = document.createElement("div");
    const dispose = installHairline(el);

    vi.stubGlobal("devicePixelRatio", 2);
    media.fire();

    expect(el.style.getPropertyValue("--hairline-width")).toBe("0.5px");
    expect(media.queries.map((q) => q.expr)).toEqual(["(resolution: 1.5dppx)", "(resolution: 2dppx)"]);
    // 旧订阅已退掉，只剩新的那一个
    expect(media.counts()).toEqual([0, 1]);

    dispose();
    expect(media.counts()).toEqual([0, 0]);
  });
});
