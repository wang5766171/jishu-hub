/**
 * 任务会话消息区底部预留的契约（v0.10.3 需求8 批次03 反馈）。
 *
 * 反馈：任务会话滚到底后最后一条消息离着任务展开胶囊（方案胶囊）太近——批次02 把按钮
 * 挪进了悬浮列（落位对了），但消息区底部的留白没给悬浮列让位：底部留白只有内层消息列表
 * 的 py-3（12px），悬浮列却盖进视口底部约 42 ~ 82px。本批给任务会话（composerAbove 非空、
 * 非发起屏）的滚动容器加底部预留 pb-[82px] = 悬浮列常驻高 74px（按钮 h-8 32 + mb-2 8 +
 * 胶囊 ≈34）+ 一档 mb-2 8；普通会话（不传 composerAbove）与发起屏不加，留白不变。
 *
 * chat-page 是 2800 行的页面组件，jsdom 渲染整页不现实、也没有布局——与
 * chat-page-dock-align.test.ts / chat-page-scroll-button.test.ts 同一口径：读源码守实现
 * 契约（条件分支、类名、对账）；「留白 ≥ 悬浮列高度 + 间距」的账面落成常量断言。
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MESSAGE_AREA_BOTTOM_RESERVE_PX } from "@/components/sessions/scroll-to-bottom-button";

const chatPageSource = fs
  .readFileSync(path.resolve(__dirname, "chat-page.tsx"), "utf-8")
  .replace(/\r\n/g, "\n");
const messageViewSource = fs
  .readFileSync(path.resolve(__dirname, "../components/sessions/message-view.tsx"), "utf-8")
  .replace(/\r\n/g, "\n");

/** 滚动容器那一块（messageAreaRef 的 div 开标签到它的 `>`）。 */
const scrollContainerBlock = () => {
  const start = chatPageSource.indexOf('ref={messageAreaRef}');
  expect(start, "找不到消息滚动容器 messageAreaRef").toBeGreaterThan(0);
  const end = chatPageSource.indexOf(">", start);
  expect(end).toBeGreaterThan(start);
  return chatPageSource.slice(start, end);
};

describe("任务会话消息区底部预留（需求8 批次03 反馈）", () => {
  it("预留 ≥ 悬浮列高度 + 一档间距：按钮 h-8 32 + mb-2 8 + 胶囊 ≈34 = 74，再 + mb-2 8", () => {
    // 悬浮列常驻形态的账（scroll-to-bottom-button 的 BUTTON_SKIN h-8、stack 变体 mb-2、
    // plan-capsule.tsx:11 注释「胶囊高度 ≈ 34px」）。胶囊样式改了这里的 34 要跟着对账。
    const stackColumnHeight = 32 + 8 + 34;
    const oneStepGap = 8;
    expect(MESSAGE_AREA_BOTTOM_RESERVE_PX).toBeGreaterThanOrEqual(stackColumnHeight + oneStepGap);
  });

  it("接线：滚动容器的底部预留只在任务会话分支里（composerAbove 非空且非发起屏），与常量对账", () => {
    const block = scrollContainerBlock();
    expect(block).toContain(`pb-[${MESSAGE_AREA_BOTTOM_RESERVE_PX}px]`);
    expect(block).toContain("composerAbove != null && !showStartComposer");
  });

  it("普通会话与发起屏不变：基础类串没有底部预留、内层列表 py-3 零改动、悬浮列基准没动", () => {
    const block = scrollContainerBlock();
    // 基础类串（h-full overflow-y-auto …）里不含 pb-[82px]——它只在条件分支里。
    const baseLine = chatPageSource
      .split("\n")
      .find((l) => l.includes("[scrollbar-gutter:stable]") && !l.includes("pb-["));
    expect(baseLine, "滚动容器基础类串应保持无底部预留").toBeTruthy();
    expect(block).toContain('"h-full overflow-y-auto');
    // 内层消息列表的 12px 呼吸档零改动（普通会话的留白就是它）。
    expect(messageViewSource).toContain('space-y-(--space-3) px-4 py-3');
    // 悬浮列自身的落位基准没动（批次02 的用例也守这条，这里作对账锚）。
    const floatLine = chatPageSource.split("\n").find((l) => l.includes('data-composer-above=""'));
    expect(floatLine).toContain("bottom-full");
    expect(floatLine).toContain("mb-2");
  });
});
