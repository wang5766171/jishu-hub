import { describe, expect, it } from "vitest";
import { startsWithInternalMarker } from "./internal-markers";

// 评审遗留第 11 条：「后面是不是内部块」的判断单源在这一个模块。形状对按后端
// internal_prompts.rs 的标记对归纳；改标记写法时这里跟着改。
describe("startsWithInternalMarker", () => {
  it("认得现有几种内部标记的开头（前后有空白的原文也算）", () => {
    expect(startsWithInternalMarker("<JISHU-TASK-TALK>你现在在和用户说话。</JISHU-TASK-TALK>")).toBe(true);
    expect(startsWithInternalMarker("<JISHU-EQUIP-CATALOG>\n目录\n</JISHU-EQUIP-CATALOG>")).toBe(true);
    expect(startsWithInternalMarker("  \n<JISHU-MEMORY-GUIDE>x")).toBe(true);
  });

  it("普通文字、残缺或小写的写法不算", () => {
    expect(startsWithInternalMarker("，再补一句别的")).toBe(false);
    expect(startsWithInternalMarker("<jishu-task-talk>")).toBe(false);
    expect(startsWithInternalMarker("JISHU-TASK-TALK>")).toBe(false);
    expect(startsWithInternalMarker("<JISHU-")).toBe(false);
    expect(startsWithInternalMarker("")).toBe(false);
  });
});
