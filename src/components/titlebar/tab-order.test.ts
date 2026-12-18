/**
 * 需求11：置顶感知的标签渲染序（tabOrderWithTops）。
 *
 * 置顶的排最前、后置顶的更靠前（2026-12-17 用户原话：置顶到最前面，后置顶的更靠前）；
 * 普通固定标签跟在置顶后面按 pins 原序排；当前项目不在名单里时排末尾（位置不跳动，现行语义）。
 */
import { describe, expect, it } from "vitest";
import { landingAmongSurvivors, tabOrderWithTops } from "./use-project-tabs";

describe("tabOrderWithTops：置顶感知的渲染序", () => {
  it("没有置顶：就是 pins 原序", () => {
    expect(tabOrderWithTops(["a", "b", "c"], [], null)).toEqual(["a", "b", "c"]);
  });

  it("置顶的在最前；连着置顶两个，后置顶的那个更靠前", () => {
    // topped 头插：[新置顶的, 早先置顶的]
    expect(tabOrderWithTops(["a", "b", "c", "d"], ["c", "a"], null)).toEqual(["c", "a", "b", "d"]);
  });

  it("当前项目不在 pins/置顶里：排末尾", () => {
    expect(tabOrderWithTops(["a", "b"], [], "cur")).toEqual(["a", "b", "cur"]);
    expect(tabOrderWithTops(["a", "b"], ["b"], "cur")).toEqual(["b", "a", "cur"]);
  });

  it("当前项目在置顶序里：按它的位置渲染，不补尾", () => {
    expect(tabOrderWithTops(["a", "b", "c"], ["c"], "c")).toEqual(["c", "a", "b"]);
  });

  it("置顶序里留着已经不在 pins 的条目：不参与排序（不画死标签）", () => {
    expect(tabOrderWithTops(["a", "b"], ["gone", "a"], null)).toEqual(["a", "b"]);
  });

  it("置顶了全部 pins：全按置顶序", () => {
    expect(tabOrderWithTops(["a", "b", "c"], ["b", "c", "a"], null)).toEqual(["b", "c", "a"]);
  });
});

describe("landingAmongSurvivors：关闭其他/右侧后当前标签被关时的落点（确认36：落到左边那个）", () => {
  it("当前标签没被关：留在原地", () => {
    expect(landingAmongSurvivors(["a", "b", "c"], "b", ["a", "b"])).toBe("b");
  });

  it("幸存里有左邻：取离当前最近的那个（左边那个标签）", () => {
    expect(landingAmongSurvivors(["a", "b", "c", "d"], "c", ["a", "d"])).toBe("a");
  });

  it("没有左邻：取右邻", () => {
    expect(landingAmongSurvivors(["a", "b", "c"], "a", ["b"])).toBe("b");
  });

  it("左邻打不开（不在幸存）：跳过它，再往左找", () => {
    expect(landingAmongSurvivors(["a", "b", "c"], "c", ["a"])).toBe("a");
  });

  it("左邻右邻都没有：取幸存里的唯一一个", () => {
    expect(landingAmongSurvivors(["a", "b", "c"], "b", ["x"])).toBe("x");
  });

  it("一个幸存的都没有：null（不该发生，防御）", () => {
    expect(landingAmongSurvivors(["a", "b"], "b", [])).toBeNull();
  });
});
