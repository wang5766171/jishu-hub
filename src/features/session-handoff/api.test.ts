/**
 * IPC 封装层：命令名 / 入参形状 / 错误前缀（v0.10.1 需求6）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HandoffSession } from "./types";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeMock(...args),
}));

import {
  classifyHandoffError,
  describeHandoffError,
  getEarlierSegments,
  getHandoff,
  getStepHandoff,
  lookupHandoff,
  redoStepWith,
  switchHandoff,
} from "./api";

const session: HandoffSession = {
  id: "h1",
  project_path: "D:/p",
  project_encoded: "--D--p--",
  title: "登录功能",
  current_agent_id: "b",
  origin: { kind: "conversation" },
  created_at: 1,
  updated_at: 2,
  segments: [],
};

describe("命令名与入参（camelCase）", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(session);
  });

  it("反查 / 读聚合会话 / 读分段 / 某一步的执行历史", async () => {
    await lookupHandoff("a", "sa");
    await getHandoff("h1");
    await getEarlierSegments("h1");
    await getStepHandoff("step-1");
    expect(invokeMock.mock.calls).toEqual([
      ["session_handoff_lookup", { agentId: "a", sessionId: "sa" }],
      ["session_handoff_get", { handoffId: "h1" }],
      ["session_handoff_earlier_messages", { handoffId: "h1" }],
      ["session_handoff_for_step", { stepId: "step-1" }],
    ]);
  });

  it("切换：在原会话上切，不带要填的东西（没给的就是 null）", async () => {
    await switchHandoff({ agentId: "a", sessionId: "sa", targetAgentId: "b", projectPath: "D:/p", projectEncoded: "--D--p--", title: "登录功能" });
    expect(invokeMock).toHaveBeenCalledWith("session_handoff_switch", {
      handoffId: null,
      agentId: "a",
      sessionId: "sa",
      targetAgentId: "b",
      projectPath: "D:/p",
      projectEncoded: "--D--p--",
      title: "登录功能",
      reason: null,
    });
    await redoStepWith("step-1", "b", "");
    expect(invokeMock).toHaveBeenLastCalledWith("session_handoff_redo_step", { stepId: "step-1", agentId: "b", reason: null });
  });
});

describe("后端错误的前缀", () => {
  const t = (key: string) => `[${key}]`;

  it("认得出四种前缀，后面的那句留作原因", () => {
    expect(classifyHandoffError("HANDOFF_BUSY:正在回复")).toEqual({ kind: "busy", reason: "正在回复" });
    expect(classifyHandoffError("HANDOFF_UNUSABLE:还没装")).toEqual({ kind: "unusable", reason: "还没装" });
    expect(classifyHandoffError("STEP_NOT_SETTLED:还在执行")).toEqual({ kind: "step_not_settled", reason: "还在执行" });
    expect(classifyHandoffError("SAME_EXECUTOR:同一个")).toEqual({ kind: "same_executor", reason: "同一个" });
    expect(classifyHandoffError("别的问题")).toEqual({ kind: "other", reason: "别的问题" });
  });

  it("换成界面上自己的说法", () => {
    expect(describeHandoffError("HANDOFF_BUSY:x", t)).toBe("[sessionHandoff.error.busy]");
    expect(describeHandoffError("HANDOFF_UNUSABLE:x", t)).toBe("[sessionHandoff.error.unusable]");
    expect(describeHandoffError("STEP_NOT_SETTLED:x", t)).toBe("[sessionHandoff.error.stepRunning]");
    expect(describeHandoffError("SAME_EXECUTOR:x", t)).toBe("[sessionHandoff.error.sameExecutor]");
    expect(describeHandoffError("主智能体（分派者）的会话不能切换智能体", t)).toBe("主智能体（分派者）的会话不能切换智能体");
  });
});
