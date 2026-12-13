import { describe, it, expect, beforeEach } from "vitest";
import {
  setSessionUsage,
  clearSessionUsage,
  resetAllSessionUsageForTest,
  getSessionUsageSnapshotForTest,
  sessionUsageFromRow,
  type SessionUsage,
} from "./session-usage";

function row(over: Partial<SessionUsage> = {}): SessionUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalCost: 0,
    contextRemaining: null,
    contextWindowTotal: null,
    estThinking: 0,
    estText: 0,
    estBuiltinTool: 0,
    estMcpTool: 0,
    estToolResults: 0,
    toolCalls: 0,
    segments: 0,
    compactions: 0,
    updatedAt: 1,
    warmCost: 0,
    warmCount: 0,
    turnCost: 0,
    pricingApplied: false,
    ...over,
  };
}

describe("session-usage 缓存层（v0.8.0 需求10：SQLite 权威、前端只读缓存）", () => {
  beforeEach(() => {
    resetAllSessionUsageForTest();
  });

  it("整行覆盖写入（后端拉取语义，不做前端累加）", () => {
    setSessionUsage("s1", row({ inputTokens: 300, outputTokens: 80, updatedAt: 1 }));
    setSessionUsage("s1", row({ inputTokens: 500, outputTokens: 120, updatedAt: 2 }));
    const snap = getSessionUsageSnapshotForTest("s1")!;
    expect(snap.inputTokens).toBe(500);
    expect(snap.outputTokens).toBe(120);
    expect(snap.updatedAt).toBe(2);
  });

  it("构成估算与压缩计数字段随行透传", () => {
    setSessionUsage(
      "s1",
      row({ estThinking: 10, estText: 40, estBuiltinTool: 60, estToolResults: 5, compactions: 2, segments: 9 }),
    );
    const snap = getSessionUsageSnapshotForTest("s1")!;
    expect(snap.estBuiltinTool).toBe(60);
    expect(snap.compactions).toBe(2);
    expect(snap.segments).toBe(9);
  });

  it("会话之间互不影响；清空只作用于目标会话", () => {
    setSessionUsage("a", row({ inputTokens: 1 }));
    setSessionUsage("b", row({ inputTokens: 2 }));
    clearSessionUsage("a");
    expect(getSessionUsageSnapshotForTest("a")).toBeNull();
    expect(getSessionUsageSnapshotForTest("b")!.inputTokens).toBe(2);
  });

  // v0.10.1 需求1 C-2：保温花费单独一类
  it("SU-1 后端整行转缓存行：保温花费和次数各走各的字段，不并进 totalCost", () => {
    const usage = sessionUsageFromRow({
      input_tokens: 100,
      output_tokens: 50,
      total_cost: 0.01,
      warm_cost: 0.0082,
      warm_count: 2,
    });
    expect(usage.inputTokens).toBe(100);
    expect(usage.totalCost).toBe(0.01);
    expect(usage.warmCost).toBeCloseTo(0.0082);
    expect(usage.warmCount).toBe(2);
  });

  it("SU-2 后端的行里没有保温字段（没记过、或老版本后端）：按 0 算，不是 undefined", () => {
    const usage = sessionUsageFromRow({ input_tokens: 3, output_tokens: 4 });
    expect(usage.warmCost).toBe(0);
    expect(usage.warmCount).toBe(0);
    expect(usage.totalCost).toBe(0);
  });

  // v0.10.1 需求1 C-3：本轮花费单独一个字段
  it("SU-3 本轮花费各走各的字段：turnCost 是本轮，totalCost 还是整场对话的累计", () => {
    const usage = sessionUsageFromRow({ total_cost: 0.05, turn_cost: 0.012 });
    expect(usage.turnCost).toBeCloseTo(0.012);
    expect(usage.totalCost).toBeCloseTo(0.05);
    expect(sessionUsageFromRow({ total_cost: 0.05 }).turnCost).toBe(0);
  });

  // 后端说这一行的回合金额有没有套套餐价格——前端据此写货币符号（套了是 ¥，没套是 $）
  it("SU-4 后端说金额套没套套餐价格：套了是 true；没说（没套、或老版本后端）按 false 算", () => {
    expect(sessionUsageFromRow({ pricing_applied: true }).pricingApplied).toBe(true);
    expect(sessionUsageFromRow({ pricing_applied: false }).pricingApplied).toBe(false);
    expect(sessionUsageFromRow({}).pricingApplied).toBe(false);
  });
});
