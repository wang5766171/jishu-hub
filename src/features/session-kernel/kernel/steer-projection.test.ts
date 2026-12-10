/**
 * v0.10.1 需求9（引导消息丢失或不显示）：投影 / 插入点纯逻辑。
 *
 * - 占位投影（steerPlaceholderItems）：队列里没被注入的条目必须全部可见。
 *   修前按「已注入数」（流内 steerTexts.length）切片——注入是「从队列删一条」，
   不是「从队首遮一条」，切片把还没注入的条目也切掉了（改前复现 p2：
   104.6s 注入引导甲后徽标 3→1，引导乙的占位当场被切没）。
 * - 注入点合法性（sanitizeSteerSplits）：注入落在当前内容末尾（回复还没
 *   开始）也是有效插入点——思考流式期间注入后，下一块内容要等一次模型
 *   请求才来，过滤会把引导从直播和提交里一起丢掉（#8「思考时不显示」、
 *   #6「停止后消失」的同源根子）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { steerCoordinator } from "./steer-coordinator";
import {
  sanitizeSteerSplits,
  steerPlaceholderItems,
} from "./steer-projection";

vi.mock("@/lib/dev-log", () => ({ devLog: vi.fn() }));

const CTX = { projectPath: "D:/proj-A", agentId: "jishu-self" };

describe("需求9：待发送引导占位投影", () => {
  beforeEach(() => {
    steerCoordinator.clearAll();
  });

  it("两条引导，第一条被注入后：第二条的占位不被切掉（修前 slice(已注入数) 把它藏掉）", () => {
    steerCoordinator.stage("s1", "引导A", undefined, CTX, true);
    steerCoordinator.stage("s1", "引导B", undefined, CTX, false);
    steerCoordinator.consumeInjected("s1", "引导A");

    const items = steerPlaceholderItems(steerCoordinator, "s1", { steerTexts: ["引导A"] });

    expect(items.map((item) => item.text)).toEqual(["引导B"]);
  });

  it("三条引导（复刻改前复现 p2）：注入第一条后，未注入的两条占位都在", () => {
    steerCoordinator.stage("s1", "引导甲", undefined, CTX, true);
    steerCoordinator.stage("s1", "引导乙", undefined, CTX, false);
    steerCoordinator.stage("s1", "引导丙", undefined, CTX, false);
    steerCoordinator.consumeInjected("s1", "引导甲");

    const items = steerPlaceholderItems(steerCoordinator, "s1", { steerTexts: ["引导甲"] });

    expect(items.map((item) => item.text)).toEqual(["引导乙", "引导丙"]);
  });

  it("键选取不变：队列在界面键下时读界面键；界面键为空而流已解析时读真实 id", () => {
    steerCoordinator.stage("pending-1", "引导A", undefined, CTX);
    expect(
      steerPlaceholderItems(steerCoordinator, "pending-1", { resolvedId: "real-1" }).map((i) => i.text),
    ).toEqual(["引导A"]);

    steerCoordinator.moveKey("pending-1", "real-1");
    expect(
      steerPlaceholderItems(steerCoordinator, "pending-1", { resolvedId: "real-1" }).map((i) => i.text),
    ).toEqual(["引导A"]);
  });

  it("没有选中会话 / 新会话占位：空", () => {
    expect(steerPlaceholderItems(steerCoordinator, null, null)).toEqual([]);
    expect(steerPlaceholderItems(steerCoordinator, "new", null)).toEqual([]);
  });

  it("思考流式期间入队：占位立刻进渲染（投影不依赖流内容/思考文本，入队即可见）", () => {
    // 入队前占位为空（流上有思考内容也不影响投影输入）
    expect(steerPlaceholderItems(steerCoordinator, "s1", { steerTexts: [] })).toEqual([]);
    // 用户点「引导」→ stage 立即登记 → 下一帧投影就含这一条
    steerCoordinator.stage("s1", "思考期引导", undefined, CTX, true);
    expect(
      steerPlaceholderItems(steerCoordinator, "s1", { steerTexts: [] }).map((i) => i.text),
    ).toEqual(["思考期引导"]);
    // 思考期注入（split 在内容末尾）之后：占位消费这条，剩余条目照常可见——
    // 已注入数不再切占位（见上）。
    steerCoordinator.consumeInjected("s1", "思考期引导");
    expect(steerPlaceholderItems(steerCoordinator, "s1", { steerTexts: ["思考期引导"] })).toEqual([]);
  });
});

describe("需求9：流内引导注入点合法性", () => {
  it("注入落在当前内容末尾（思考流式期间注入、回复未开始）是有效插入点", () => {
    // content=[思考块] 时注入 → split=1 === content.length
    expect(sanitizeSteerSplits([1], 1)).toEqual([1]);
  });

  it("既有行为不回归：位置 0 有效；越界丢弃；去重升序", () => {
    expect(sanitizeSteerSplits([0], 0)).toEqual([0]);
    expect(sanitizeSteerSplits([2, 1, 2], 5)).toEqual([1, 2]);
    expect(sanitizeSteerSplits([3], 2)).toEqual([]);
    expect(sanitizeSteerSplits([], 0)).toEqual([]);
  });
});
