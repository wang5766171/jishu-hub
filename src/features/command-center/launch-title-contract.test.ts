import { describe, expect, it } from "vitest";
import { launchTitleOf } from "./lead-first-message";
import contract from "./launch-title.contract.json";

// 评审遗留第 12 条：发起中的临时标题（launchTitleOf）和后端给任务起名（rust:command_center/model.rs
// 的 draft_title）是同一条规则——目标的第一行，超过 40 个字截到 39 个再加省略号。这份契约样例
// 两侧共用（Rust 侧的对照用例在 command_center/tests/model.rs，include 同一个 JSON）：哪一侧改了
// 起名规则，那一侧对这份契约的用例就红，想只改一边、不同步另一边，做不到。
describe("launchTitleOf 与后端 draft_title 用同一份契约", () => {
  it.each(contract as { goal: string; expected: string }[])(
    "$goal → $expected",
    ({ goal, expected }) => {
      expect(launchTitleOf(goal)).toBe(expected);
    },
  );
});
