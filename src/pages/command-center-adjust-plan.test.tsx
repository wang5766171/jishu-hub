/**
 * 待确认方案时看板上的「调整方案」（装包后用户反馈：「在面板上增加按钮，用户点击后跳转
 * 会话页签。这个按钮要让用户能看到是调整方案用的」）。对应用例 CP-U1。
 */
import { fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
import { argsOf, installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { showBoard } from "@/features/command-center/__fixtures__/show-board";
import { makeBatch, makeDetail, makeStep, makeTask } from "@/features/command-center/__fixtures__/test-data";
import { getViewMode, resetCenterViewForTests } from "@/features/command-center/command-center-view";
import type { TaskStatus } from "@/features/command-center/types";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));
// 会话页签那一页是常规会话页（很重，这里只关心「切没切过去、带没带聚焦」）：换成记下 focusNonce 的替身。
vi.mock("@/features/command-center/components/lead-conversation", () => ({
  LeadConversation: ({ focusNonce }: { focusNonce?: number }) => <div data-lead-stub="" data-focus-nonce={focusNonce ?? 0} />,
  // 需求31 B3：main 的 launchSkeleton（会话页签）用的读取期骨架件也要在 mock 里
  LeadConversationSkeleton: () => <div data-lead-session-skeleton="" />,
}));

const QUEUED = makeStep({ id: "task-1-s1", status: "queued", session_id: null, title: "写接口" });

async function openDetail(status: TaskStatus) {
  const detail = makeDetail({
    steps: [status === "confirming" ? QUEUED : makeStep({ id: "task-1-s1", status: "completed", session_id: null })],
    batches: [makeBatch({ no: 1, status: status === "confirming" ? "confirming" : "done" })],
    task: makeTask({ id: "task-1", status }),
  });
  installBackend(invokeMock, { tasks: [makeTask(detail.task)], details: { "task-1": detail } });
  const view = render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
  await showBoard("task-1");
  await waitFor(() => expect(document.querySelector("section[data-plan-confirm], [data-detail-steps]")).not.toBeNull());
  return view;
}

describe("看板「分派方案」面板上的「调整方案」", () => {
  beforeEach(() => resetCenterViewForTests());
  afterEach(() => resetCenterViewForTests());

  it("CP-U1 待确认方案：面板里有「调整方案」和一句提示；点了切到会话页签，并带着一次聚焦", async () => {
    await openDetail("confirming");
    const panel = document.querySelector("section[data-plan-confirm]") as HTMLElement;
    const button = within(panel).getByRole("button", { name: "调整方案" });
    expect(button).toHaveAttribute("data-plan-adjust");
    expect(panel).toHaveTextContent("跟主智能体说");
    expect(within(panel).getByRole("button", { name: "开始执行" })).toBeInTheDocument();
    expect(getViewMode()).toBe("board");

    fireEvent.click(button);
    await waitFor(() => expect(getViewMode()).toBe("chat"));
    const stub = await waitFor(() => {
      const node = document.querySelector("[data-lead-stub]") as HTMLElement | null;
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(stub.getAttribute("data-focus-nonce")).toBe("1");
    expect(document.querySelector("section[data-plan-confirm]")).toBeNull();
    expect(argsOf(invokeMock, "command_center_start_task")).toEqual([]);
  });

  it("不是待确认方案的任务：面板和按钮都不出现", async () => {
    await openDetail("done");
    expect(document.querySelector("section[data-plan-confirm]")).toBeNull();
    expect(document.querySelector("[data-plan-adjust]")).toBeNull();
  });
});
