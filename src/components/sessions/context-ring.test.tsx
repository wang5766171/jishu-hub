/**
 * 上下文水位环（v0.10.1 需求1 C-1：默认装、窄宽下收成图标态仍可见、指挥台会话页签同款）。
 *
 * 环本身就是一个 24px 的圆钮，什么宽度下都是「图标态」；默认装由后端的禁用集决定（不在禁用集里就是启用）；
 * 指挥台的会话页签嵌的就是常规会话页。所以这里守的是它自己的三件事：不会被挤掉、没有数据时不冒充、分级颜色对。
 * 真机上三处（会话页 1440 / 800 + 右栏 / 指挥台会话页签）由场景包 `v0101-ui` 的 UL-24 量。
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand,
  // 读全局阈值 / 项目阈值的那两个请求：这里给空配置（阈值走默认 90%）
  useInvoke: () => ({ data: undefined }),
}));
vi.mock("@/hooks/use-dismiss", () => ({ useDismiss: () => {} }));

import { resetAllSessionUsageForTest, setSessionUsage, type SessionUsage } from "@/lib/session-usage";
import { ContextRing } from "./context-ring";

const usage = (over: Partial<SessionUsage>): SessionUsage => ({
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
});
/** 已用 pct%：总量 100 万。 */
const used = (pct: number) => usage({ contextRemaining: 1_000_000 * (1 - pct / 100), contextWindowTotal: 1_000_000 });
const ring = () => document.querySelector("[data-context-ring]") as HTMLElement | null;

describe("上下文水位环", () => {
  beforeEach(() => {
    resetAllSessionUsageForTest();
    invokeCommand.mockReset();
    invokeCommand.mockResolvedValue({});
  });
  afterEach(cleanup);

  it("CR-1 有水位数据时是一个不让挤的圆钮：外面 shrink-0、固定 24px，提示写着已用百分之几", () => {
    setSessionUsage("s1", used(95));
    render(<ContextRing sessionId="s1" />);
    expect(ring()).toBeTruthy();
    expect(ring()!.getAttribute("title")).toBe("上下文已用 95%");
    expect(ring()!.className).toMatch(/\bh-6\b/);
    expect(ring()!.className).toMatch(/\bw-6\b/);
    // 窄宽下别的控件会折行 / 缩，环不跟着缩（C-1：窄宽图标态仍可见）
    expect(ring()!.parentElement?.className).toMatch(/\bshrink-0\b/);
    expect(ring()!.querySelector("svg circle")).toBeTruthy();
  });

  it("CR-2 没有水位数据（没对话过、总窗口不知道、没选会话）就不画，不冒充 0%", () => {
    const { unmount } = render(<ContextRing sessionId="s1" />);
    expect(ring()).toBeNull();
    unmount();
    setSessionUsage("s1", usage({ contextRemaining: 500_000 }));
    render(<ContextRing sessionId="s1" />);
    expect(ring()).toBeNull();
    cleanup();
    setSessionUsage("s2", used(30));
    render(<ContextRing sessionId={null} />);
    expect(ring()).toBeNull();
  });

  it.each([
    [95, "text-(--state-err-ink)"],
    [75, "text-(--state-warn-ink)"],
    [40, "text-muted-foreground"],
  ])("CR-3 已用 %s%% 时的颜色分级", (pct, tone) => {
    setSessionUsage("s1", used(pct));
    render(<ContextRing sessionId="s1" />);
    expect(ring()!.className).toContain(tone);
    expect(ring()!.getAttribute("title")).toBe(`上下文已用 ${pct}%`);
  });
});
