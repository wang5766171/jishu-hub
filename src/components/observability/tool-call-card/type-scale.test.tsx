/**
 * 工具卡里的字号（v0.10.1 评审 P2-11）。
 *
 * 最小字号 11px（A1-3）落下来的时候，工具卡里两档跟着正文字号缩放的相对字号（状态徽标 0.73em、「执行结果」
 * 小标题 0.78em）被换成了固定的 `text-2xs`：默认正文 14px 下看不出差别，但用户把会话字号调大以后它们不跟着大了
 * ——E56 定的是「B2 重刷消息区时一起收」，不是「改成不缩放」。现在两档都是「跟着正文缩放、但不小于下限」。
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StatusBadge } from "./status-badge";
import { ShellExecBody } from "./bodies/ShellExecBody";

afterEach(cleanup);

describe("工具卡里的两档小字：跟着正文字号缩放、但不小于下限", () => {
  it("状态徽标用「徽标」那一档，不再是固定的 11px", () => {
    render(<StatusBadge status="success" />);
    const badge = screen.getByText("完成");
    expect(badge.className).toMatch(/\btext-badge\b/);
    expect(badge.className).not.toMatch(/\btext-2xs\b/);
  });

  it("「执行结果」小标题用「工具卡说明字」那一档，不再是固定的 11px", () => {
    render(<ShellExecBody input={{ command: "ls" }} output={"a\nb"} />);
    const title = screen.getByText("执行结果");
    expect(title.className).toMatch(/\btext-tool-caption\b/);
    expect(title.className).not.toMatch(/\btext-2xs\b/);
  });
});
