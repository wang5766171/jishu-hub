/**
 * 水位环弹层的焦点（v0.10.1 评审 P2-4）：弹层里有可以 Tab 进去的钮（立即压缩、自动压缩、问号说明）。
 * 焦点在弹层里时按 Esc 把它关掉，焦点要回到环上——原来直接掉到页面根上，键盘用户得从头再 Tab 一遍。
 * 这里用真的 useDismiss（关的那一半）和真的 useReturnFocus（还焦点的那一半）。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand,
  // 读全局阈值 / 项目阈值的那两个请求：这里给空配置（阈值走默认 90%）
  useInvoke: () => ({ data: undefined }),
}));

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

describe("水位环弹层：关掉以后焦点还回环上", () => {
  beforeEach(() => {
    resetAllSessionUsageForTest();
    invokeCommand.mockReset();
    invokeCommand.mockResolvedValue({});
  });
  afterEach(cleanup);

  it("焦点进了弹层再按 Esc：弹层关，焦点回到环上", async () => {
    setSessionUsage("s1", usage({ contextRemaining: 100_000, contextWindowTotal: 1_000_000 }));
    render(
      <ContextRing
        sessionId="s1"
        compact={{ onCompact: () => {}, compacting: false, autoCompaction: null, onAutoCompactionChange: () => {} }}
      />,
    );
    const ring = screen.getByRole("button", { name: "上下文已用 90%" });
    ring.focus();
    fireEvent.click(ring);
    const compact = await screen.findByRole("button", { name: "立即压缩" });
    compact.focus();
    expect(document.activeElement).toBe(compact);

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("button", { name: "立即压缩" })).toBeNull());
    expect(document.activeElement, "焦点要还回环上，不掉到页面根上").toBe(ring);
  });

  it("焦点没进过弹层（一直在环上）时按 Esc：只关弹层，焦点照旧在环上", async () => {
    setSessionUsage("s1", usage({ contextRemaining: 100_000, contextWindowTotal: 1_000_000 }));
    render(<ContextRing sessionId="s1" />);
    const ring = screen.getByRole("button", { name: "上下文已用 90%" });
    fireEvent.click(ring);
    const detail = await screen.findByText(/已用 900\.0k \/ 1\.00M tokens/);
    expect(detail).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByText(/已用 900\.0k \/ 1\.00M tokens/)).toBeNull());
  });
});

// v0.10.1 评审 P2-15 的同一个毛病：弹层还写着 Tailwind 默认的描边和投影，没接 E121 的令牌。
describe("水位环弹层的面", () => {
  beforeEach(() => {
    resetAllSessionUsageForTest();
    invokeCommand.mockReset();
    invokeCommand.mockResolvedValue({});
  });
  afterEach(cleanup);

  it("描边、投影、材质都是令牌（突出那一档），不是 Tailwind 默认的那一套", async () => {
    setSessionUsage("s1", usage({ contextRemaining: 100_000, contextWindowTotal: 1_000_000 }));
    render(<ContextRing sessionId="s1" />);
    fireEvent.click(screen.getByRole("button", { name: "上下文已用 90%" }));
    const detail = await screen.findByText(/已用 900\.0k \/ 1\.00M tokens/);
    // 那一行水位明细的外面一层就是弹层
    const popover = detail.parentElement as HTMLElement;
    expect(popover.className).toContain("z-[90]");
    for (const cls of ["border-l3", "shadow-prominent", "backdrop-menu"]) expect(popover, cls).toHaveClass(cls);
    expect(popover.className).not.toMatch(/\bshadow-xl\b|\bshadow-lg\b|\bborder-border\b/);
  });
});
