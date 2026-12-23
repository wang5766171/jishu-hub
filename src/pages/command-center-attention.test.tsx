/**
 * 「需要你处理」面板去掉后的样子（v0.10.3 需求2 后半）：等答复的请求不再有面板和答复控件
 * （在主会话里由主智能体出提问卡问、答完转达）；看板右上角的角标亮、点进去落那个任务的主会话；
 * 出方案没拿到的卡挂到看板详情列；进指挥台的落点带「会话」页签。
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
import { installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { showBoard } from "@/features/command-center/__fixtures__/show-board";
import { resetCenterViewForTests } from "@/features/command-center/command-center-view";
import { openCommandCenterAtAttention } from "@/features/command-center/attention-jump";
import { makeDetail, makeRequest, makeStep, makeTask } from "@/features/command-center/__fixtures__/test-data";
import type { RequestRecord, TaskDetail } from "@/features/command-center/types";

afterEach(() => resetCenterViewForTests());

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));

const settle = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const QUESTION = "要不要顺带把日志也换成新接口";

function escalatedQuestion(overrides: Partial<RequestRecord> = {}): RequestRecord {
  return makeRequest({
    state: "escalated",
    dispatcher_summary: `执行者问：${QUESTION}？`,
    dispatcher_suggestion: "option:yes",
    payload: {
      prompt: QUESTION,
      options: [
        { id: "yes", label: "顺带改日志" },
        { id: "no", label: "只改登录页" },
      ],
      allow_multiple: false,
      allow_custom_text: true,
    },
    ...overrides,
  });
}

function detailWith(detail: Partial<TaskDetail> = {}): TaskDetail {
  return makeDetail({
    task: makeTask({ status: "attention", attention_steps: 1 }),
    steps: [
      makeStep({
        id: "task-1-s1",
        position: 1,
        status: "blocked",
        attention: "blocked",
        stop_note: { kind: "executor_blocked", text: "需要你决定：用哪个库", suggestion: null, by: "lead", at: Date.now() },
      }),
    ],
    open_requests: [escalatedQuestion()],
    ...detail,
  });
}

async function mountBoard(data: Parameters<typeof installBackend>[1]) {
  installBackend(invokeMock, data);
  render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />);
  await waitFor(() => expect(document.querySelector("[data-task-id]")).not.toBeNull());
  await showBoard();
  await settle();
}

describe("「需要你处理」面板去掉（v0.10.3 需求2 后半）", () => {
  it("等答复的请求不再出面板、没有答复控件；角标亮在看板右上角、带条数", async () => {
    await mountBoard({
      tasks: [makeTask({ status: "attention", attention_steps: 1 })],
      details: { "task-1": detailWith() },
    });
    // 面板整个不在：没有答复控件、没有「执行者的询问」这类面板文案。
    expect(screen.queryByRole("button", { name: "同意" })).toBeNull();
    expect(screen.queryByRole("button", { name: "不同意" })).toBeNull();
    expect(screen.queryByText("执行者的询问")).toBeNull();
    // 角标亮：铃铛钮带条数（等你的事 = 卡住的步骤 + 等答复的请求）。
    const badge = await waitFor(() => {
      const node = document.querySelector("[data-board-hub-attention]") as HTMLElement | null;
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(badge.querySelector("[data-board-hub-attention-count]")).toHaveTextContent("2");
  });

  it("点角标直接落到那个任务的主会话（页签切到「会话」、任务不变）", async () => {
    await mountBoard({
      tasks: [makeTask({ status: "attention", attention_steps: 1 })],
      details: { "task-1": detailWith() },
    });
    const badge = await waitFor(() => document.querySelector("[data-board-hub-attention]") as HTMLElement);
    fireEvent.click(badge);
    await settle();
    await waitFor(() => {
      const chat = document.querySelector('[data-task-view="chat"]');
      expect(chat).not.toBeNull();
    });
  });

  it("出方案没拿到的卡挂到看板详情列（重试 / 调整方案 / 取消都在），不再依赖面板", async () => {
    await mountBoard({
      tasks: [makeTask({ status: "attention" })],
      details: {
        "task-1": makeDetail({
          task: makeTask({ status: "attention" }),
          steps: [],
          events: [
            makeTimelineEvent("你点了停止，这次没有拿到方案，任务需要你处理。可以重试、调整方案或取消任务"),
          ],
        }),
      },
    });
    const card = document.querySelector("[data-plan-failed]") as HTMLElement;
    expect(card).not.toBeNull();
    expect(card).toHaveTextContent("你点了停止，这次没有拿到方案");
    expect(card).toHaveTextContent("重试");
  });

  it("进指挥台的落点带「会话」页签：有等你的事时落到那个任务的主会话", async () => {
    installBackend(invokeMock, { tasks: [makeTask()] });
    const seen: Array<Record<string, unknown>> = [];
    const listener = (e: Event) => seen.push((e as CustomEvent).detail ?? {});
    window.addEventListener("jishu:navigate-command-center", listener);
    try {
      await openCommandCenterAtAttention();
    } finally {
      window.removeEventListener("jishu:navigate-command-center", listener);
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[seen.length - 1]).toMatchObject({ taskId: "task-1", view: "chat" });
  });
});

function makeTimelineEvent(text: string) {
  return { seq: 3, kind: "dispatch_gave_up", text, at: Date.now(), task_id: "task-1", step_id: null };
}
