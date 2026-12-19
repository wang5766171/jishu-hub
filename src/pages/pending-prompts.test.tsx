/**
 * 页面卸掉再回来：引擎还在等着的提问 / 审批从后端登记簿取回，并进页面的队列。
 * - 纯函数：取回的和直播事件入队的是同一个形状；队列里已有的不重复；审批也取回；别的_events 不动；
 * - 钩子：打开会话时问一次后端（chat_pending_prompts），结果进两个队列；问失败不打扰页面。
 */
import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { interactionRequestFromEvent } from "@/lib/conversation-interaction";
import type { NormalizedEvent } from "@/types";
import { mergeRestoredPrompts, type RestoredPrompt } from "./pending-prompts";
import { useChatApprovals } from "./chat-approvals";
import type { PendingChatInteraction } from "./chat-page-utils";

const questionEvent: Extract<NormalizedEvent, { kind: "interaction_request" }> = {
  kind: "interaction_request",
  request_id: "req-1",
  prompt: "红色还是蓝色？",
  options: [
    { option_id: "opt-1", label: "红色", description: null },
    { option_id: "opt-2", label: "蓝色", description: null },
  ],
  allow_multiple: false,
  allow_custom_text: true,
  required: true,
  transport: "pi_rpc",
  origin: "extension_ui",
  delivery_hint: "mid_turn",
};

const approvalEvent: Extract<NormalizedEvent, { kind: "approval_request" }> = {
  kind: "approval_request",
  request_id: "appr-1",
  approval_kind: "command",
  payload: { command: "npm test" },
};

const restoredQuestion: RestoredPrompt = { agent_id: "jishu-self", session_id: "sess-1", event: questionEvent };
const restoredApproval: RestoredPrompt = { agent_id: "jishu-self", session_id: "sess-1", event: approvalEvent };

/** 直播那条路事件入队后的样子（事件管线 event-pipeline.ts 的同一份映射）。 */
const fromLiveEvent = (chunk: { agent_id: string; session_id: string }): PendingChatInteraction => ({
  agentId: chunk.agent_id,
  sessionId: chunk.session_id,
  request: interactionRequestFromEvent(questionEvent),
});

describe("mergeRestoredPrompts：取回的提问 / 审批并进页面的队列", () => {
  it("空队列：取回一条提问、一条审批，提问的形状和直播事件入队的逐字相同", () => {
    const merged = mergeRestoredPrompts([restoredQuestion, restoredApproval], { interactions: [], approvals: [] });
    expect(merged.interactions).toEqual([fromLiveEvent({ agent_id: "jishu-self", session_id: "sess-1" })]);
    expect(merged.approvals).toEqual([
      { sessionId: "sess-1", requestId: "appr-1", approvalKind: "command", payload: { command: "npm test" } },
    ]);
  });

  it("直播的事件已经入队（同一个请求号）：不重复，队列里原有的不动", () => {
    const live = fromLiveEvent({ agent_id: "jishu-self", session_id: "sess-1" });
    const other: PendingChatInteraction = { ...live, sessionId: "sess-2", request: { ...live.request, requestId: "req-9" } };
    const merged = mergeRestoredPrompts([restoredQuestion], { interactions: [other, live], approvals: [] });
    expect(merged.interactions).toEqual([other, live]);
  });

  it("后端没答、答了空的、答了别的种类：什么都不动，也不改原来那两份", () => {
    const current = { interactions: [fromLiveEvent({ agent_id: "jishu-self", session_id: "sess-1" })], approvals: [] };
    for (const restored of [null, undefined, [], [{ ...restoredQuestion, event: { kind: "text_delta", delta: "x" } }]]) {
      expect(mergeRestoredPrompts(restored as never, current)).toEqual(current);
    }
    expect(current.interactions).toHaveLength(1);
  });
});

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

describe("useChatApprovals：打开会话时问一次后端，挂着的提问 / 审批回到队列", () => {
  let hook: ReturnType<typeof useChatApprovals> | null = null;

  function Harness({ sessionId }: { sessionId: string | null }) {
    hook = useChatApprovals({
      selectedSession: sessionId,
      handleMessageSent: vi.fn(),
      activeIdRef: { current: "jishu-self" },
      projectPathRef: { current: "D:/workspace/demo" },
    });
    return <div data-testid="pending">{hook.pendingInteractions.length}</div>;
  }

  beforeEach(() => {
    invokeCommand.mockReset();
  });

  it("后端答了挂着的提问和审批：各进各的队列，提问和直播入队的长得一样", async () => {
    invokeCommand.mockImplementation(async (command: string) =>
      command === "chat_pending_prompts" ? [restoredQuestion, restoredApproval] : null);
    render(<Harness sessionId="sess-1" />);
    expect(invokeCommand).toHaveBeenCalledWith("chat_pending_prompts", { sessionId: "sess-1" });
    await waitFor(() => expect(hook!.pendingInteractions).toHaveLength(1));
    expect(hook!.pendingInteractions[0]).toEqual(fromLiveEvent({ agent_id: "jishu-self", session_id: "sess-1" }));
    expect(hook!.pendingApprovals).toEqual([
      { sessionId: "sess-1", requestId: "appr-1", approvalKind: "command", payload: { command: "npm test" } },
    ]);
    // 就是当前会话的活卡
    expect(hook!.activeInteraction?.request.requestId).toBe("req-1");
  });

  it("后端没答东西或答失败：队列照旧是空的，页面不报错", async () => {
    invokeCommand.mockImplementation(async (command: string) => {
      if (command === "chat_pending_prompts") throw new Error("ipc down");
      return null;
    });
    render(<Harness sessionId="sess-1" />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(hook!.pendingInteractions).toEqual([]);
    expect(hook!.pendingApprovals).toEqual([]);
  });

  it("换到另一个会话再问一次那个会话的；没有会话不问", () => {
    invokeCommand.mockResolvedValue([]);
    const view = render(<Harness sessionId="sess-1" />);
    view.rerender(<Harness sessionId="sess-2" />);
    const asked = invokeCommand.mock.calls.filter((call) => call[0] === "chat_pending_prompts").map((call) => call[1].sessionId);
    expect(asked).toEqual(["sess-1", "sess-2"]);
    invokeCommand.mockClear();
    view.rerender(<Harness sessionId={null} />);
    expect(invokeCommand).not.toHaveBeenCalled();
  });

  it("sess-1 的取回还在途时切到 sess-2：晚到的响应不套用（sess-1 的卡不进队）", async () => {
    // 打开会话 A、后端还没答「有没有挂着的卡」时切到 B：A 的响应晚到——已取消的那一问不套到
    // 现在的页面上（取消标记拿掉这条会红：A 的卡进了队，B 的页面头上挂着 A 的活卡）。
    let answerSess1: ((value: RestoredPrompt[]) => void) | null = null;
    invokeCommand.mockImplementation(async (command: string, args?: { sessionId?: string }) => {
      if (command !== "chat_pending_prompts") return null;
      if (args?.sessionId === "sess-1") {
        return new Promise<RestoredPrompt[]>((resolve) => {
          answerSess1 = resolve;
        });
      }
      return [];
    });
    const view = render(<Harness sessionId="sess-1" />);
    // sess-1 的问已发出、还没答，切到 sess-2。
    view.rerender(<Harness sessionId="sess-2" />);
    await act(async () => {
      answerSess1?.([restoredQuestion, restoredApproval]);
      await Promise.resolve();
    });
    // 断言消息写进 expect 的第二参数（toEqual 只收一个）。
    expect(hook!.pendingInteractions).toEqual([]);
    expect(hook!.pendingApprovals).toEqual([]);
  });
});
