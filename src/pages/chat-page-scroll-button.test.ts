/**
 * 会话页「滚到底」按钮的落位契约（v0.10.3 需求8 批次02 反馈）。
 *
 * 任务会话（指挥台右栏「会话」页签）恒传 composerAbove（方案胶囊那条悬浮列），旧口径
 * 「悬浮位有东西就让到右边（right-2）」把按钮顶到右缘——本批改成按钮落进悬浮列列首、
 * 悬浮在胶囊正上方，间距与列到输入框同档；普通会话（不传 composerAbove）保持输入框
 * 正上方居中的老位置。
 *
 * chat-page 是 2800 行的页面组件，jsdom 渲染整页不现实、也没有布局——与
 * chat-page-dock-align.test.ts 同一口径：读源码守实现契约（结构次序、类名、分支条件）。
 * 组件本身的落位契约见 scroll-to-bottom-button.test.tsx。
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const source = fs.readFileSync(path.resolve(__dirname, "chat-page.tsx"), "utf-8").replace(/\r\n/g, "\n");

/** 悬浮位容器那一块（从 data-composer-above 开标签到它的闭标签）。 */
const floatStackBlock = () => {
  const start = source.indexOf('data-composer-above=""');
  expect(start, "找不到悬浮位容器 data-composer-above").toBeGreaterThan(0);
  const end = source.indexOf("</div>", start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
};

describe("滚到底按钮落位（需求8 批次02 反馈）", () => {
  it("任务会话：按钮在悬浮列列首、胶囊（composerAbove 内容）之前——悬浮在展开按钮上方", () => {
    const block = floatStackBlock();
    const buttonAt = block.indexOf('variant="stack"');
    expect(buttonAt, "悬浮列里没有 stack 落位的滚到底按钮").toBeGreaterThan(0);
    const contentAt = block.indexOf("{composerAbove}");
    expect(contentAt).toBeGreaterThan(buttonAt);
  });

  it("旧「悬浮位有东西就让到右边」口径清零：不再有 right-2 三目", () => {
    expect(source).not.toContain('composerAbove != null ? "right-2"');
    expect(source).not.toContain('"right-2"');
  });

  it("普通会话：free 落位只在悬浮位空时走（类名老样子，位置不变）", () => {
    expect(source).toContain('variant="free"');
    expect(source).toContain("composerAbove == null && isAwayFromBottom");
  });

  it("间距基准没动：悬浮列仍是 bottom-full + mb-2（展开条到输入框 8px 那一档）", () => {
    const line = source.split("\n").find((l) => l.includes('data-composer-above=""'));
    expect(line).toContain("bottom-full");
    expect(line).toContain("mb-2");
    expect(line).toContain("pointer-events-none");
  });

  it("发起页仍不出按钮（showStartComposer 分支不受影响）", () => {
    const line = source.split("\n").find((l) => l.includes("showStartComposer ?"));
    expect(line).toBeTruthy();
  });
});
