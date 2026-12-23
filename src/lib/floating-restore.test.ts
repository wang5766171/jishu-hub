/**
 * 需求18 · 悬浮窗「恢复」的路由：带任务号（任务列表右键开出的主会话悬浮窗）→ 指挥台这个任务、
 * 停在「会话」页；不带任务号（会话侧栏右键 / 会话头按钮开出的普通悬浮窗）→ 照旧回常规会话页。
 * App 的接线（setState 们）在这里以外的 app.tsx，路由本身是纯分发、可单测。
 */
import { describe, expect, it, vi } from "vitest";
import { applyFloatingRestore } from "./floating-restore";

describe("悬浮窗「恢复」的路由——需求18", () => {
  it("带任务号：走指挥台这一条（带上任务号），常规会话页那条路不碰", () => {
    const goToCommandCenterTask = vi.fn();
    const goToSession = vi.fn();
    const landed = applyFloatingRestore(
      { sessionId: "sess-lead", agentId: "jishu-self", projectEncoded: "hub-dispatcher", taskId: "t-1" },
      { goToCommandCenterTask, goToSession },
    );
    expect(landed).toBe("command");
    expect(goToCommandCenterTask).toHaveBeenCalledWith("t-1");
    expect(goToSession).not.toHaveBeenCalled();
  });

  it("不带任务号：照旧走常规会话页，整个载荷原样交出去", () => {
    const goToCommandCenterTask = vi.fn();
    const goToSession = vi.fn();
    const landed = applyFloatingRestore(
      { sessionId: "sess-normal", agentId: "codex", projectEncoded: "proj-a" },
      { goToCommandCenterTask, goToSession },
    );
    expect(landed).toBe("chat");
    expect(goToSession).toHaveBeenCalledWith({ sessionId: "sess-normal", agentId: "codex", projectEncoded: "proj-a" });
    expect(goToCommandCenterTask).not.toHaveBeenCalled();
  });
});
