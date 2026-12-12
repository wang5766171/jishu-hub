/**
 * 关掉当前标签以后落到哪个标签（tabToLandOn）。
 *
 * 守的是「接盘的标签只在打得开的里面找」：固定名单里会留着项目已经不在清单里的条目（被移除过、目录没了），
 * 标签条不画它们；以前接盘的标签取「名单里左边那一个」，取到这种条目就找不到能切过去的项目，点关闭什么都不发生。
 * 这里把「打得开」做成一张表（哪些条目的项目还在清单里），逐个排布对答案。
 */
import { describe, expect, it } from "vitest";
import { canCloseCurrentTab, tabToLandOn } from "./use-project-tabs";

const allOpen = () => true;
const except = (...gone: string[]) => {
  const set = new Set(gone);
  return (encoded: string) => !set.has(encoded);
};

describe("tabToLandOn：关掉当前标签以后落到哪个标签", () => {
  it("当前标签在名单里：取它左边那一个", () => {
    expect(tabToLandOn(["a", "b", "c"], "b", allOpen)).toBe("a");
    expect(tabToLandOn(["a", "b", "c"], "c", allOpen)).toBe("b");
  });

  it("左边没有打得开的：取右边最近的那个", () => {
    expect(tabToLandOn(["a", "b", "c"], "a", allOpen)).toBe("b");
    // 左边那一个打不开、再往左也没有：取右边
    expect(tabToLandOn(["gone", "a", "b"], "a", except("gone"))).toBe("b");
  });

  it("左边那一个打不开：跳过它再往左找", () => {
    expect(tabToLandOn(["a", "gone", "b", "c"], "b", except("gone"))).toBe("a");
    expect(tabToLandOn(["a", "x", "y", "b"], "b", except("x", "y"))).toBe("a");
  });

  it("当前标签不在名单里（排在最后）：取名单里最后一个打得开的", () => {
    expect(tabToLandOn(["a", "b"], "current", allOpen)).toBe("b");
    expect(tabToLandOn(["a", "gone"], "current", except("gone"))).toBe("a");
    expect(tabToLandOn(["gone"], "current", except("gone"))).toBeNull();
  });

  it("除当前标签以外一个打得开的都没有：不落（关闭无效）", () => {
    expect(tabToLandOn(["a"], "a", allOpen)).toBeNull();
    expect(tabToLandOn(["gone", "a"], "a", except("gone"))).toBeNull();
    expect(tabToLandOn(["a", "gone"], "a", except("gone"))).toBeNull();
    expect(tabToLandOn([], "a", allOpen)).toBeNull();
  });

  it("名单右边那一个打不开、左边也没有时，再往右找下一个打得开的", () => {
    expect(tabToLandOn(["a", "gone", "b"], "a", except("gone"))).toBe("b");
  });

  it("不改动传进来的名单", () => {
    const pins = ["a", "gone", "b"];
    tabToLandOn(pins, "b", except("gone"));
    expect(pins).toEqual(["a", "gone", "b"]);
  });
});

/** v0.10.1 D38 甲（2026-12-13 用户裁决）：关不了的时候标签上不画关闭钮。判得和「落到哪个标签」一致。 */
describe("canCloseCurrentTab：当前标签关得了吗", () => {
  it("只有当前这一个标签：关不了", () => {
    expect(canCloseCurrentTab([], "a", allOpen)).toBe(false);
    expect(canCloseCurrentTab(["a"], "a", allOpen)).toBe(false);
  });

  it("除它以外还有打得开的标签：关得了", () => {
    expect(canCloseCurrentTab(["a", "b"], "a", allOpen)).toBe(true);
    expect(canCloseCurrentTab(["b"], "a", allOpen)).toBe(true);
    expect(canCloseCurrentTab(["gone", "a", "b"], "a", except("gone"))).toBe(true);
  });

  it("名单里剩下的都是打不开的条目（项目已经不在清单里）：关不了", () => {
    expect(canCloseCurrentTab(["gone-1", "a", "gone-2"], "a", except("gone-1", "gone-2"))).toBe(false);
    expect(canCloseCurrentTab(["gone-1"], "a", except("gone-1"))).toBe(false);
  });

  it("和「落到哪个标签」说的是同一回事", () => {
    const pins = ["a", "gone", "b", "c"];
    for (const current of pins) {
      const open = except("gone");
      expect(canCloseCurrentTab(pins, current, open)).toBe(tabToLandOn(pins, current, open) !== null);
    }
  });
});
