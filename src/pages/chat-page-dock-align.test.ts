/**
 * 停靠面板让位：消息列与输入框列同宽对齐（v0.10.3 需求13 批次02 反馈）。
 *
 * 消息列与输入框列的内容都按同一个 max(820px, 70%) 居中——两列要对齐，
 * 居中盒的底数必须一样。停靠面板开着时：消息滚动容器按让位变量收 padding
 * （既有），输入框外壳必须让出同一份宽度（滚动条补偿之外再让停靠宽度）。
 * 让位变量由面板层写在带 data-session-dock-scope 标记的共同祖先上（见
 * session-panel-layer.dock-avoid.test.tsx），两列才都读得到。jsdom 没有
 * 布局，真实像素由真机量（同消息列几何用例的口径）；这里守实现契约。
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const source = fs.readFileSync(path.resolve(__dirname, "chat-page.tsx"), "utf-8").replace(/\r\n/g, "\n");

const INPUT_SHELL_CLASS =
  '"relative shrink-0 ml-[var(--jishu-panel-dock-left,0px)] mr-[calc(var(--jishu-panel-dock-right,0px)+var(--classic-scrollbar-w,0px))]"';

describe("停靠让位两列同源（需求13 批次02）", () => {
  it("输入框外壳让出停靠面板占的宽度 + 滚动条那条，与消息列同一个底数", () => {
    expect(source).toContain(INPUT_SHELL_CLASS);
    // 旧的只补滚动条的写法一个不剩（它让消息列与输入列底数在停靠时 分叉）
    expect(source).not.toContain('"relative shrink-0 mr-[var(--classic-scrollbar-w,0px)]"');
  });

  it("消息滚动容器消费同一份让位变量（防回归：两列必须读同一份）", () => {
    expect(source).toContain(
      "pl-[var(--jishu-panel-dock-left,0px)] pr-[var(--jishu-panel-dock-right,0px)]",
    );
  });

  it("会话列（消息 + 输入框的共同祖先）带停靠让位范围标记", () => {
    const line = source.split("\n").find((l) => l.includes('data-chat-column=""'));
    expect(line, "找不到 data-chat-column").toBeTruthy();
    expect(line).toContain('data-session-dock-scope=""');
  });
});
