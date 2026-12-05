/**
 * 会话清单命令的入参（v0.10.0 需求2 装包后反馈，`docs/v0.10.0/需求2-任务指挥台/tests/06-测试清单.md` §三十 LV-F1）。
 *
 * 主智能体（分派者）的会话按会话号在档案库里打着标，常规会话区不列它——后端默认就去掉；只有任务指挥台里
 * 看主智能体会话的那一页点名要（`includeLead: true`）。这里钉住「谁带这个键」：常规会话页的入参里不能有它。
 */
import { describe, expect, it } from "vitest";
import { sessionListArgs } from "./session-list-args";

describe("会话清单的入参", () => {
  it("LV-F1 常规会话页：入参里没有 includeLead（后端默认不列打了标的主智能体会话）", () => {
    const args = sessionListArgs("jishu-self", "D--proj", false);
    expect(args).toEqual({ agentId: "jishu-self", encodedName: "D--proj" });
    expect(Object.keys(args)).not.toContain("includeLead");
  });

  it("LV-F1 点名要看主智能体会话的那一页：带 includeLead: true", () => {
    const args = sessionListArgs("jishu-self", "D--proj", true);
    expect(args).toEqual({ agentId: "jishu-self", encodedName: "D--proj", includeLead: true });
  });
});
