/**
 * v0.9.8 需求1：交互提交失败分流回归。
 * - 已过期（陈旧卡）：撤卡不回队（v0.9.6 需求8 F1 既有行为）；
 * - No active ACP session（进程已回收/崩溃）：撤卡 + 答案降级 follow_up
 *   经 send_message 重发——修复「恢复卡片 → 反复提交反复失败」死循环；
 * - 瞬时错误：恢复卡片可重试（既有行为）；
 * - mid_turn 正常：对照组，不触发 send_message。
 * - 评审修复轮 R2（契约 C5）：两类永久性失败以稳定前缀开头（
 *   `[interaction_stale]` / `[no_active_session]`），先按前缀判断；前缀不在时
 *   退回原来的文案子串。
 */
import { act, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { streamStore } from "@/hooks/use-stream-store";
import type { ConversationInteractionSubmission } from "@/types";
import { classifyInteractionSubmitError, useChatApprovals } from "./chat-approvals";
import type { RestoredPrompt } from "./pending-prompts";
import type { PendingChatInteraction } from "./chat-page-utils";

const invokeCommand = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand,
}));

const SESSION_ID = "01a1e482-4a85-76e4-8ff7-1688f1c78e27";

function makeInteraction(): PendingChatInteraction {
  return {
    agentId: "jishu-self",
    sessionId: SESSION_ID,
    request: {
      requestId: "req-1",
      prompt: "选哪个方案？",
      options: [
        { optionId: "opt-1", label: "方案一" },
        { optionId: "opt-2", label: "方案二" },
      ],
      allowMultiple: false,
      allowCustomText: true,
      required: true,
    },
  };
}

let hook: ReturnType<typeof useChatApprovals> | null = null;

/**
 * 钩子挂载时会先问一次登记簿（`chat_pending_prompts`：这场会话还有没有挂着等人的提问 / 审批）。
 * 登记簿那一问恒回空、不占下面的队列；其余命令按给定的次序回，每一项是 `{ ok: 值 }` 或 `{ err: 错误 }`。
 */
function queueAnswers(...replies: Array<{ ok?: unknown; err?: unknown }>) {
  const pending = [...replies];
  invokeCommand.mockImplementation(async (command: string) => {
    if (command === "chat_pending_prompts") return [];
    const next = pending.shift();
    if (!next) return undefined;
    if ("err" in next) throw next.err;
    return next.ok;
  });
}

/** 提交那一路的调用（不算登记簿那一问）。 */
const submitCalls = () => invokeCommand.mock.calls.filter((call) => call[0] !== "chat_pending_prompts");

function Harness() {
  hook = useChatApprovals({
    selectedSession: SESSION_ID,
    handleMessageSent: vi.fn(),
    activeIdRef: { current: "jishu-self" },
    projectPathRef: { current: "D:/workspace/demo" },
  });
  return <div data-testid="pending">{hook.pendingInteractions.length}</div>;
}

const submission: ConversationInteractionSubmission = {
  requestId: "req-1",
  selectedOptionIds: ["opt-1"],
  customText: "",
};

async function submitCatching() {
  let caught: unknown = null;
  // act 体内 rethrow 会跳过退出时的状态 flush——吞掉错误让 act 正常收尾，
  // 状态断言才能读到提交后的渲染结果。
  await act(async () => {
    try {
      await hook!.handleInteractionSubmit(submission);
    } catch (error) {
      caught = error;
    }
  });
  return caught;
}

describe("useChatApprovals interaction submit failure routing", () => {
  beforeEach(() => {
    hook = null;
    invokeCommand.mockReset();
    streamStore.drop(SESSION_ID);
  });

  it("已过期：撤卡不回队，错误上抛", async () => {
    queueAnswers({ err: "该交互已过期（回合已结束或会话重启），请重新触发提问" });
    render(<Harness />);
    act(() => hook!.setPendingInteractions([makeInteraction()]));

    const caught = await submitCatching();
    expect(String(caught)).toContain("已过期");
    expect(hook!.pendingInteractions).toHaveLength(0);
    expect(submitCalls()).toHaveLength(1);
  });

  it("No active ACP session：撤卡并降级 follow_up 重发答案", async () => {
    queueAnswers({ err: `No active ACP session found for ${SESSION_ID}` }, { ok: { delivery: "mid_turn" } });
    render(<Harness />);
    act(() => hook!.setPendingInteractions([makeInteraction()]));

    const caught = await submitCatching();
    expect(caught).toBeNull();
    expect(hook!.pendingInteractions).toHaveLength(0);
    // 第二次调用 = send_message 降级重发，携带答案文本与原会话 id
    expect(submitCalls()).toHaveLength(2);
    const [command, payload] = submitCalls()[1];
    expect(command).toBe("send_message");
    expect(payload.sessionId).toBe(SESSION_ID);
    expect(payload.message).toContain("方案一");
  });

  it("瞬时错误：恢复卡片可重试，错误上抛", async () => {
    queueAnswers({ err: new Error("提交超时（10 秒无响应），请重试") });
    render(<Harness />);
    act(() => hook!.setPendingInteractions([makeInteraction()]));

    const caught = await submitCatching();
    expect(String(caught)).toContain("提交超时");
    expect(hook!.pendingInteractions).toHaveLength(1);
    expect(submitCalls()).toHaveLength(1);
  });

  it("mid_turn 正常：撤卡，不触发 send_message", async () => {
    queueAnswers({ ok: { delivery: "mid_turn" } });
    render(<Harness />);
    act(() => hook!.setPendingInteractions([makeInteraction()]));

    const caught = await submitCatching();
    expect(caught).toBeNull();
    expect(hook!.pendingInteractions).toHaveLength(0);
    expect(submitCalls()).toHaveLength(1);
  });
});

// ── v0.9.8 评审修复轮 R2（契约 C5）：按结构化前缀判断 ─────────────────────

describe("评审修复轮 R2：问答卡提交失败按前缀分类", () => {
  beforeEach(() => {
    hook = null;
    invokeCommand.mockReset();
    streamStore.drop(SESSION_ID);
  });

  it("S4-U1 `[interaction_stale]` 开头（不含「已过期」字样）→ 过期：撤卡不回队、上抛", async () => {
    queueAnswers({ err: "[interaction_stale] 该交互已失效，请重新发起提问" });
    render(<Harness />);
    act(() => hook!.setPendingInteractions([makeInteraction()]));

    const caught = await submitCatching();
    expect(String(caught)).toContain("[interaction_stale]");
    expect(hook!.pendingInteractions).toHaveLength(0);
    expect(submitCalls()).toHaveLength(1);
  });

  it("S4-U2 `[no_active_session]` 开头（不含英文子串）→ 撤卡并把答案作为新消息重发", async () => {
    queueAnswers({ err: "[no_active_session] 当前没有活动会话" }, { ok: { delivery: "mid_turn" } });
    render(<Harness />);
    act(() => hook!.setPendingInteractions([makeInteraction()]));

    const caught = await submitCatching();
    expect(caught).toBeNull();
    expect(hook!.pendingInteractions).toHaveLength(0);
    expect(submitCalls()[1][0]).toBe("send_message");
    expect(submitCalls()[1][1]).toEqual(expect.objectContaining({ sessionId: SESSION_ID }));
  });

  it("S4-U3 前缀不在开头、也不含旧子串 → 瞬时错误：恢复卡片可重试", async () => {
    queueAnswers({ err: "重试时遇到 [interaction_stale] 字样的其它报错" });
    render(<Harness />);
    act(() => hook!.setPendingInteractions([makeInteraction()]));

    const caught = await submitCatching();
    expect(caught).not.toBeNull();
    expect(hook!.pendingInteractions).toHaveLength(1);
    expect(submitCalls()).toHaveLength(1);
  });

  it("classifyInteractionSubmitError：纯函数对照表（含被 Error 包装的前缀）", () => {
    expect(classifyInteractionSubmitError("[interaction_stale] x")).toBe("stale");
    expect(classifyInteractionSubmitError(new Error("[interaction_stale] x"))).toBe("stale");
    expect(classifyInteractionSubmitError("该交互已过期（回合已结束或会话重启）")).toBe("stale");
    expect(classifyInteractionSubmitError("[no_active_session] x")).toBe("no_session");
    expect(classifyInteractionSubmitError(new Error("[no_active_session] x"))).toBe("no_session");
    expect(classifyInteractionSubmitError("No active ACP session found for s1")).toBe("no_session");
    expect(classifyInteractionSubmitError("提交超时（10 秒无响应），请重试")).toBe("transient");
    expect(classifyInteractionSubmitError("x [interaction_stale]")).toBe("transient");
    expect(classifyInteractionSubmitError(undefined)).toBe("transient");
  });
});

// ── 评审遗留第 5 条：打开正在收尾的会话不再补出已销账的提问卡 ────────────────

/** 登记簿答的一条挂着的交互（和发给页面的事件同一个形状）。 */
function restoredInteractionEntry(): RestoredPrompt {
  return {
    agent_id: "jishu-self",
    session_id: SESSION_ID,
    event: {
      kind: "interaction_request",
      request_id: "req-1",
      prompt: "选哪个方案？",
      options: [
        { option_id: "opt-1", label: "方案一", description: null },
        { option_id: "opt-2", label: "方案二", description: null },
      ],
      allow_multiple: false,
      allow_custom_text: true,
      required: true,
    },
  } as unknown as RestoredPrompt;
}

/** 挂着的登记簿那一问：答案握手可控（不自动回）。 */
function holdPendingPrompts() {
  let resolve!: (value: RestoredPrompt[]) => void;
  invokeCommand.mockImplementation((command: string) =>
    command === "chat_pending_prompts"
      ? new Promise<RestoredPrompt[]>((r) => {
          resolve = r;
        })
      : Promise.resolve(undefined),
  );
  return (value: RestoredPrompt[]) => resolve(value);
}

/** 推一条「回合结束」：销账随之发生，turnEndSerial +1（与真机同一信号源）。 */
function noteTurnComplete() {
  streamStore.pushTracked(SESSION_ID, {
    data: { kind: "turn_complete", reason: "Complete", usage: null },
  } as Parameters<typeof streamStore.pushTracked>[1]);
}

describe("评审遗留第 5 条：晚到的登记簿答案", () => {
  beforeEach(() => {
    hook = null;
    invokeCommand.mockReset();
    streamStore.drop(SESSION_ID);
  });

  it("问和答之间回合恰好结束（序号变了）：销账前的那份不套用，不画活卡", async () => {
    const release = holdPendingPrompts();
    render(<Harness />);
    await act(async () => {
      noteTurnComplete();
    });
    await act(async () => {
      release([restoredInteractionEntry()]);
    });
    expect(hook!.pendingInteractions).toHaveLength(0);
  });

  it("对照组：问和答之间回合没结束（序号没变），挂着的提问照常补回", async () => {
    const release = holdPendingPrompts();
    render(<Harness />);
    await act(async () => {
      release([restoredInteractionEntry()]);
    });
    expect(hook!.pendingInteractions).toHaveLength(1);
  });
});
