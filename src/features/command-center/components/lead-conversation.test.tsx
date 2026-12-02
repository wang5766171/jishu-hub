/**
 * 会话页签的两件事（v0.10.0 装包后第四轮反馈）：新方案落地时重读消息（重挂会话页）；「调整方案」
 * 跳过来时光标落到输入框。对应用例 tests/06-测试清单.md §十九 CP-U6。
 */
import { useEffect } from "react";
import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import type { TaskStatus } from "../types";
import { LeadConversation, focusLeadComposer, lastPlanRecordSeq } from "./lead-conversation";
import { hasCachedSessionMessages, setCachedSessionMessages } from "@/features/session-kernel/kernel/session-cache";

const { mounts } = vi.hoisted(() => ({ mounts: [] as Array<{ key: string | null }> }));

vi.mock("@/pages/chat-page", () => ({
  ChatPage: () => {
    // 挂了一次就记一笔（重挂 = 重读消息）。key 是 React 内部的，测试里从 props 拿不到：用挂载次数判。
    useEffect(() => {
      mounts.push({ key: null });
    }, []);
    return (
      <div data-chat-page="">
        <textarea aria-label="message" />
      </div>
    );
  },
}));
vi.mock("../api", () => ({
  getLeadSession: async (taskId: string) => ({ task_id: taskId, session_id: "sess-lead", project_path: "", project_encoded: "", agent_id: "jishu-self" }),
}));

function stateOf(taskId: string, status: TaskStatus, planSeqs: number[] = []): CommandCenterState {
  const events: Array<{ seq: number; kind: string; text: string; data: unknown; step_id: string | null; at: number; task_id: string }> = planSeqs.map((seq) => ({ seq, kind: "plan_adopted", text: "", data: {}, step_id: null, at: 0, task_id: taskId }));
  // 中间夹着别的种类，确认只认方案记录
  events.splice(Math.min(1, events.length), 0, { seq: 999, kind: "step_started", text: "", data: null, step_id: null, at: 0, task_id: taskId });
  return { detail: { task: { id: taskId, status }, steps: [], events, open_requests: [], batches: [] } } as unknown as CommandCenterState;
}

function mount(taskId: string, status: TaskStatus, focusNonce = 0, planSeqs: number[] = []) {
  const view = render(
    <CommandCenterContext.Provider value={stateOf(taskId, status, planSeqs)}>
      <LeadConversation taskId={taskId} taskTitle="T" hasPlan focusNonce={focusNonce} />
    </CommandCenterContext.Provider>,
  );
  return {
    ...view,
    rerenderWith: (next: { status: TaskStatus; planSeqs?: number[] }) =>
      view.rerender(
        <CommandCenterContext.Provider value={stateOf(taskId, next.status, next.planSeqs ?? planSeqs)}>
          <LeadConversation taskId={taskId} taskTitle="T" hasPlan focusNonce={focusNonce} />
        </CommandCenterContext.Provider>,
      ),
  };
}

describe("会话页签", () => {
  beforeEach(() => {
    mounts.length = 0;
  });

  it("时间线里多了一笔方案记录（新方案落地）→ 会话页重挂一次（重读消息，新卡片才出现）；只换状态、多别的事件不重挂", async () => {
    const view = mount("task-1", "confirming", 0, [5]);
    await waitFor(() => expect(mounts.length).toBe(1));
    view.rerenderWith({ status: "dispatching" });
    view.rerenderWith({ status: "active" });
    view.rerenderWith({ status: "attention" });
    expect(mounts.length).toBe(1);
    view.rerenderWith({ status: "confirming", planSeqs: [5, 12] });
    expect(mounts.length).toBe(2);
    view.rerenderWith({ status: "active", planSeqs: [5, 12] });
    expect(mounts.length).toBe(2);
  });

  it("新方案落地时先清掉这条会话的消息缓存（重挂后读到的才是带新卡片的消息）", async () => {
    const key = "sess-lead";
    setCachedSessionMessages(key, []);
    expect(hasCachedSessionMessages(key)).toBe(true);
    const view = mount("task-1", "confirming", 0, [5]);
    await waitFor(() => expect(mounts.length).toBe(1));
    expect(hasCachedSessionMessages(key), "没有新方案时不动缓存").toBe(true);
    view.rerenderWith({ status: "confirming", planSeqs: [5, 12] });
    expect(hasCachedSessionMessages(key)).toBe(false);
    expect(mounts.length).toBe(2);
  });

  it("lastPlanRecordSeq：详情不是这个任务 / 没有详情 → 0", () => {
    expect(lastPlanRecordSeq(null, "task-1")).toBe(0);
    expect(lastPlanRecordSeq({ task: { id: "other" }, events: [{ seq: 3, kind: "plan_adopted" }] }, "task-1")).toBe(0);
    expect(lastPlanRecordSeq({ task: { id: "task-1" }, events: [{ seq: 3, kind: "plan_adopted" }, { seq: 9, kind: "step_started" }, { seq: 7, kind: "plan_adopted" }] }, "task-1")).toBe(7);
  });

  it("focusNonce 变了 → 光标落到输入框（会话号读到之后）", async () => {
    mount("task-1", "confirming", 1);
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector("[data-chat-page] textarea")));
  });

  it("focusNonce 没给（0）→ 不抢光标", async () => {
    mount("task-1", "confirming");
    await waitFor(() => expect(mounts.length).toBe(1));
    expect(document.activeElement).not.toBe(document.querySelector("[data-chat-page] textarea"));
  });
});

describe("focusLeadComposer", () => {
  it("输入框还没渲染时隔几拍再试，渲染了就聚焦；取消后不再试", () => {
    vi.useFakeTimers();
    try {
      const host = { setTimeout: window.setTimeout.bind(window), clearTimeout: window.clearTimeout.bind(window) } as Pick<Window, "setTimeout" | "clearTimeout">;
      const stop = focusLeadComposer("sess-lead", host);
      vi.advanceTimersByTime(600);
      expect(document.activeElement).toBe(document.body);
      const textarea = document.createElement("textarea");
      const root = document.createElement("div");
      root.setAttribute("data-lead-conversation", "sess-lead");
      root.appendChild(textarea);
      document.body.appendChild(root);
      vi.advanceTimersByTime(200);
      expect(document.activeElement).toBe(textarea);
      stop();
      root.remove();
      vi.advanceTimersByTime(2000);
    } finally {
      vi.useRealTimers();
    }
  });
});
