/**
 * 待办面板 · 子代理面装配（v0.10.3 需求13 批次03）。
 *
 * 验收 #1/#2/#4/#8 的面板装配层：子代理行（谁、什么状态）出现在面板里；
 * 它名下的待办自成一批、行可点；点子代理（或它的待办）面板内容切成它的
 * 过程（常规会话页同一套 MessageView——源断言守「不自画」裁决），「回到
 * 待办」切回；子会话文件变大后正文跟着更新（还在跑就持续更新）；读不到
 * 如实显示，不猜。对话区不动是结构事实（本面板不渲染对话区），不在此验。
 *
 * invokeCommand 用测试内 mock（subagent_child_runs / subagent_child_messages
 * 两个命令；真实命令的行为在 Rust 侧单测）。MessageView 在 jsdom 挂真身
 * 太重（批次02 同款先例：command-center-start 用替身）——替身只数条数；
 * 「用的确实是常规会话页那套画法」由源断言用例钉住。
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionKernelContext } from "../types";
import { dockPanelsOf } from "../types";
import { todoBoardPlugin } from "./todo-board";

type HubMsg = Parameters<Parameters<NonNullable<SessionKernelContext["subscribe"]>["messages"]>[0]>[0];

const invokeMock = vi.fn();
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("@/components/sessions/message-view", () => ({
  MessageView: ({ messages }: { messages: Array<{ timestamp?: number | null }> }) => (
    <div data-testid="message-view-stub">子会话正文 {messages.length} 条</div>
  ),
}));

const Panel = dockPanelsOf(todoBoardPlugin)[0]!.Component as React.ComponentType<{
  ctx: SessionKernelContext;
}>;

const RUN_A = {
  run_id: "run-aaa",
  index: 0,
  session_file: "C:\\tmp\\run-aaa\\run-0\\session.jsonl",
  size_bytes: 100,
  modified_ms: 1,
  task_preview: "Task: 整理文档",
};

/** 子会话正文（Message[] 形态——get_session_messages 同形：块就是投影认识的
 * tool_use / tool_result 形状）：user(Task:…) + 助手建待办 + 汇报。 */
const CHILD_MESSAGES = [
  { role: "user", content: [{ type: "text", text: "Task: 整理文档", tool_ids: [] }], timestamp: 1 },
  {
    role: "assistant",
    content: [
      { type: "tool_use", id: "ct1", name: "todo", input: { action: "create", subject: "子任务A" } },
      {
        type: "tool_result",
        tool_use_id: "ct1",
        content: "Created #1: 子任务A (pending)",
        details: { action: "create", tasks: [{ id: 1, subject: "子任务A", status: "pending" }], nextId: 2 },
      },
      { type: "text", text: "子代理的汇报" },
    ],
    timestamp: 2,
  },
];

const subagentCallMsg = (id: string, running: boolean): HubMsg =>
  ({
    role: "assistant",
    blocks: [
      running
        ? { type: "tool_use", id, text: "subagent", input: { agent: "worker", task: "整理文档" } }
        : {
            type: "tool_use",
            id,
            text: "subagent",
            input: { agent: "worker", task: "整理文档" },
          },
      ...(!running
        ? [
            {
              type: "tool_result",
              id,
              isError: false,
              details: { runId: RUN_A.run_id, results: [{ agent: "worker", exitCode: 0, finalOutput: "做完了" }] },
            },
          ]
        : []),
    ],
  }) as unknown as HubMsg;

const ctxWith = (msgs: HubMsg[]): SessionKernelContext =>
  ({
    sessionId: "sess-1",
    sessionMeta: { projectPath: "C:\\proj", projectEncodedName: "enc-proj" },
    subscribe: { messages: (cb: (m: HubMsg[]) => void) => { cb(msgs); return () => {}; } },
  }) as unknown as SessionKernelContext;

function invokeRoutes(opts: { runs: unknown; messages: unknown[] | Error }) {
  invokeMock.mockImplementation((command: string) => {
    if (command === "subagent_child_runs") return Promise.resolve(opts.runs);
    if (command === "subagent_child_messages") {
      return opts.messages instanceof Error ? Promise.reject(opts.messages) : Promise.resolve(opts.messages);
    }
    return Promise.reject(new Error(`unexpected command ${command}`));
  });
}

/** act 包住的时钟推进：轮询是异步状态更新，不包 act 的更新不会落 DOM。 */
async function flushTimers(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  invokeMock.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("待办面板 · 子代理面", () => {
  it("验收#1：子代理行进面板（名字 + 执行中），它名下的待办自成一批、标在它的节里", async () => {
    invokeRoutes({ runs: [RUN_A], messages: CHILD_MESSAGES });
    const { container } = render(<Panel ctx={ctxWith([subagentCallMsg("s1", true)])} />);
    await flushTimers(10);
    const row = container.querySelector('[data-subagent-row="s1"]');
    expect(row).toBeTruthy();
    expect(row!.textContent).toContain("worker");
    expect(row!.textContent).toContain("执行中");
    const section = container.querySelector('[data-subagent-section="s1"]');
    expect(section).toBeTruthy();
    // 它名下的待办：子会话消息派生出的「子任务A」（与主会话待办分节）。
    expect(section!.textContent).toContain("子任务A");
    expect(section!.textContent).toContain("正在进行");
  });

  it("验收#2：点子代理行 → 面板切成它的过程（MessageView 只读复用），「回到待办」切回", async () => {
    invokeRoutes({ runs: [RUN_A], messages: CHILD_MESSAGES });
    const { container } = render(<Panel ctx={ctxWith([subagentCallMsg("s1", true)])} />);
    await flushTimers(10);
    fireEvent.click(container.querySelector('[data-subagent-row="s1"]')!);
    expect(container.querySelector('[data-subagent-transcript="s1"]')).toBeTruthy();
    expect(screen.getByTestId("message-view-stub").textContent).toContain("2 条");
    fireEvent.click(screen.getByText("回到待办"));
    expect(container.querySelector('[data-subagent-transcript="s1"]')).toBeNull();
    expect(container.querySelector('[data-subagent-row="s1"]')).toBeTruthy();
  });

  it("验收#2：点它名下的待办行同样切到过程视图", async () => {
    invokeRoutes({ runs: [RUN_A], messages: CHILD_MESSAGES });
    const { container } = render(<Panel ctx={ctxWith([subagentCallMsg("s1", true)])} />);
    await flushTimers(10);
    fireEvent.click(screen.getByText("子任务A"));
    expect(container.querySelector('[data-subagent-transcript="s1"]')).toBeTruthy();
  });

  it("验收#3：还在跑时文件变大，正文跟着更新（轮询按 E(需求13)-5 的节奏）", async () => {
    invokeRoutes({ runs: [RUN_A], messages: CHILD_MESSAGES });
    const { container } = render(<Panel ctx={ctxWith([subagentCallMsg("s1", true)])} />);
    await flushTimers(10);
    fireEvent.click(container.querySelector('[data-subagent-row="s1"]')!);
    expect(screen.getByTestId("message-view-stub").textContent).toContain("2 条");
    // 子会话文件追加了新消息（size 100 → 200）。
    invokeRoutes({ runs: [{ ...RUN_A, size_bytes: 200 }], messages: [...CHILD_MESSAGES, { role: "assistant", content: [{ type: "text", text: "又做完一步" }], timestamp: 5 }] });
    await flushTimers(1600);
    expect(screen.getByTestId("message-view-stub").textContent).toContain("3 条");
  });

  it("验收#8：读不到子会话如实提示，不猜不吞", async () => {
    invokeRoutes({ runs: [RUN_A], messages: new Error("子会话文件读取或解析失败") });
    const { container } = render(<Panel ctx={ctxWith([subagentCallMsg("s1", true)])} />);
    await flushTimers(10);
    fireEvent.click(container.querySelector('[data-subagent-row="s1"]')!);
    expect(container.querySelector('[data-subagent-transcript-error=""]')).toBeTruthy();
  });

  it("文件没变大不重拉：还在跑的子代理过了两轮，正文只拉过一次（E(需求13)-5）", async () => {
    invokeRoutes({ runs: [RUN_A], messages: CHILD_MESSAGES });
    render(<Panel ctx={ctxWith([subagentCallMsg("s1", true)])} />);
    await flushTimers(10);
    await flushTimers(3200);
    const body = invokeMock.mock.calls.filter(([cmd]) => cmd === "subagent_child_messages").length;
    const runs = invokeMock.mock.calls.filter(([cmd]) => cmd === "subagent_child_runs").length;
    expect(runs).toBeGreaterThanOrEqual(3);
    expect(body).toBe(1);
  });

  it("都不在跑了：拉完一轮就停，不再每 1.5s 扫清单", async () => {
    invokeRoutes({ runs: [RUN_A], messages: CHILD_MESSAGES });
    render(<Panel ctx={ctxWith([subagentCallMsg("s1", false)])} />);
    await flushTimers(10);
    await flushTimers(3200);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "subagent_child_runs").length).toBe(1);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "subagent_child_messages").length).toBe(1);
  });

  it("面板上没有子代理调用时，行为与批次01 一致（空态照旧、不画子代理节）", () => {
    invokeRoutes({ runs: [], messages: [] });
    const { container } = render(
      <Panel ctx={ctxWith([])} />,
    );
    expect(screen.getByText(/暂无待办/)).toBeTruthy();
    expect(container.querySelector("[data-subagent-section]")).toBeNull();
  });
});

describe("源断言：画法与挂法的裁决钉（12-01/12-16「不自画会话界面」）", () => {
  it("过程视图的渲染器就是常规会话页的 MessageView（不是另画的一套）", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const source = fs.readFileSync(path.join(__dirname, "todo-board-subagent.tsx"), "utf8");
    expect(source).toContain('import { MessageView } from "@/components/sessions/message-view"');
    expect(source).toContain("<MessageView");
    // 不得出现手绘消息气泡之类的第二套渲染（本轮只认 MessageView 一个渲染器）。
    expect(source).not.toMatch(/role === "assistant"/);
  });

  it("面板挂法声明不变：dock-panel、默认停靠右缘、autoOpenOn 照批次01", () => {
    const mount = dockPanelsOf(todoBoardPlugin)[0]!;
    expect(mount.defaultSlot).toBe("right");
    expect(mount.autoOpenOn).toEqual({ tool: "todo", inputContains: { action: "create" } });
  });
});

