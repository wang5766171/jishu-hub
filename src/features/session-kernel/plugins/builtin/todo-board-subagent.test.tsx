/**
 * 待办面板 · 子代理面装配（v0.10.3 需求13 批次03；批次04 改侧边栏口径）。
 *
 * 验收口径（批次04，用户裁决「点子智能体查看是参考产物中心的逻辑，实现
 * 侧边栏查看」）：悬浮卡片里点子代理行（或它的待办）→ 右侧侧边栏打开该
 * 子智能体会话的只读视图（MessageView——源断言守「不自画」裁决），卡片
 * 内容不切换（仍是待办列表）；「回到待办」关侧栏、卡片是落点。子代理待办
 * 进面板（自成一批、标执行者名）照批次03。还在跑时侧栏正文持续更新；读不
 * 到如实显示，不猜。
 *
 * invokeCommand 用测试内 mock（subagent_child_runs / subagent_child_messages
 * 两个命令；真实命令的行为在 Rust 侧单测）。MessageView 在 jsdom 挂真身
 * 太重（批次02 同款先例：command-center-start 用替身）——替身只数条数；
 * 「用的确实是常规会话页那套画法」由源断言用例钉住。
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionKernelContext, SidebarPanelProps } from "../types";
import { dockPanelsOf, sidebarPanelsOf } from "../types";
import { todoBoardPlugin } from "./todo-board";
import { JISHU_SELF_AGENT_ID, resetTranscriptSelectionForTest } from "./todo-board-subagent";
import { clearTodoStepSelection, openTodoStepTranscript, toTodoSteps } from "@/features/command-center/todo-task-steps";
import type { LeadInfo } from "@/features/command-center/types";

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

/** 悬浮卡片（dock 挂载的 Component）。 */
const Panel = dockPanelsOf(todoBoardPlugin)[0]!.Component as React.ComponentType<{
  ctx: SessionKernelContext;
}>;
/** 子代理过程侧栏（sidebar-panel 挂载的 Component）。 */
const Sidebar = sidebarPanelsOf(todoBoardPlugin)[0]!.Component as React.ComponentType<SidebarPanelProps>;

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

interface CtxSpy {
  openPanel: ReturnType<typeof vi.fn>;
  closePanel: ReturnType<typeof vi.fn>;
}

const ctxWith = (msgs: HubMsg[]): { ctx: SessionKernelContext; spy: CtxSpy } => {
  const spy: CtxSpy = { openPanel: vi.fn(), closePanel: vi.fn() };
  const ctx = {
    sessionId: "sess-1",
    sessionMeta: { projectPath: "C:\\proj", projectEncodedName: "enc-proj" },
    subscribe: { messages: (cb: (m: HubMsg[]) => void) => { cb(msgs); return () => {}; } },
    openPanel: spy.openPanel,
    closePanel: spy.closePanel,
  } as unknown as SessionKernelContext;
  return { ctx, spy };
};

/** 一个任务（主会话结论）：两步有会话号（一步跑完、一步在跑），一步还没开跑。 */
const LEAD_INFO: LeadInfo = {
  task_id: "task-1",
  task_title: "待办演练",
  executor_agent_id: "jishu-self",
  executor_mode: "unified",
  steps: [
    {
      id: "s1",
      position: 1,
      batch_no: 1,
      title: "创建并完成两条待办后汇报",
      status: "completed",
      attention: "none",
      project_path: "C:\\proj",
      session_id: "sess-s1",
      agent_id: null,
      suspected_stuck: false,
    },
    {
      id: "s2",
      position: 2,
      batch_no: 1,
      title: "在跑的那步",
      status: "running",
      attention: "none",
      project_path: "C:\\proj",
      session_id: "sess-s2",
      agent_id: null,
      suspected_stuck: false,
    },
    { id: "s3", position: 3, batch_no: 1, title: "还没开跑", status: "queued", attention: "none", project_path: "C:\\proj", session_id: null, agent_id: null, suspected_stuck: false },
  ],
};

const STEP_MESSAGES = [
  { role: "user", content: [{ type: "text", text: "在项目里做一件小事…" }], timestamp: 1 },
  { role: "assistant", content: [{ type: "text", text: "两条待办都完成了" }], timestamp: 2 },
];

function invokeRoutes(opts: { runs: unknown; messages: unknown[] | Error; lead?: LeadInfo | null }) {
  invokeMock.mockImplementation((command: string) => {
    if (command === "subagent_child_runs") return Promise.resolve(opts.runs);
    if (command === "subagent_child_messages") {
      return opts.messages instanceof Error ? Promise.reject(opts.messages) : Promise.resolve(opts.messages);
    }
    // 批次05：会话属于哪个任务（先问属于哪一步，再问是不是主会话）与步骤会话正文。
    if (command === "command_center_step_for_session") return Promise.resolve(null);
    if (command === "command_center_lead_task_for_session") return Promise.resolve(opts.lead ?? null);
    if (command === "command_center_step_session_messages") return Promise.resolve(STEP_MESSAGES);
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
  resetTranscriptSelectionForTest();
  clearTodoStepSelection();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("待办面板 · 子代理面（悬浮卡片）", () => {
  it("验收#1：子代理行进面板（名字 + 执行中），它名下的待办自成一批、标在它的节里", async () => {
    invokeRoutes({ runs: [RUN_A], messages: CHILD_MESSAGES });
    const { ctx } = ctxWith([subagentCallMsg("s1", true)]);
    const { container } = render(<Panel ctx={ctx} />);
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

  it("验收#4：点子代理行 → 卡片内容不切换（仍是待办列表），openPanel 带 target:\"sidebar\"", async () => {
    invokeRoutes({ runs: [RUN_A], messages: CHILD_MESSAGES });
    const { ctx, spy } = ctxWith([subagentCallMsg("s1", true)]);
    const { container } = render(<Panel ctx={ctx} />);
    await flushTimers(10);
    fireEvent.click(container.querySelector('[data-subagent-row="s1"]')!);
    // 卡片不再内容切换（批次03 的「面板切成过程」退役）——列表还在
    expect(container.querySelector('[data-subagent-row="s1"]')).toBeTruthy();
    expect(container.querySelector('[data-subagent-section="s1"]')).toBeTruthy();
    expect(container.querySelector("[data-subagent-transcript]")).toBeNull();
    // 过程视图开到右侧侧栏：照产物中心的路（openPanel + target）
    expect(spy.openPanel).toHaveBeenCalledWith("session.todo-board", { target: "sidebar" });
  });

  it("验收#4：点它名下的待办行同样开侧栏（不是切卡片内容）", async () => {
    invokeRoutes({ runs: [RUN_A], messages: CHILD_MESSAGES });
    const { ctx, spy } = ctxWith([subagentCallMsg("s1", true)]);
    const { container } = render(<Panel ctx={ctx} />);
    await flushTimers(10);
    fireEvent.click(screen.getByText("子任务A"));
    expect(container.querySelector("[data-subagent-transcript]")).toBeNull();
    expect(spy.openPanel).toHaveBeenCalledWith("session.todo-board", { target: "sidebar" });
  });

  it("文件没变大不重拉：还在跑的子代理过了两轮，正文只拉过一次（E(需求13)-5）", async () => {
    invokeRoutes({ runs: [RUN_A], messages: CHILD_MESSAGES });
    const { ctx } = ctxWith([subagentCallMsg("s1", true)]);
    render(<Panel ctx={ctx} />);
    await flushTimers(10);
    await flushTimers(3200);
    const body = invokeMock.mock.calls.filter(([cmd]) => cmd === "subagent_child_messages").length;
    const runs = invokeMock.mock.calls.filter(([cmd]) => cmd === "subagent_child_runs").length;
    expect(runs).toBeGreaterThanOrEqual(3);
    expect(body).toBe(1);
  });

  it("都不在跑了：拉完一轮就停，不再每 1.5s 扫清单", async () => {
    invokeRoutes({ runs: [RUN_A], messages: CHILD_MESSAGES });
    const { ctx } = ctxWith([subagentCallMsg("s1", false)]);
    render(<Panel ctx={ctx} />);
    await flushTimers(10);
    await flushTimers(3200);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "subagent_child_runs").length).toBe(1);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "subagent_child_messages").length).toBe(1);
  });

  it("卡片上没有子代理调用时，行为与批次01 一致（空态照旧、不画子代理节）", () => {
    invokeRoutes({ runs: [], messages: [] });
    const { ctx } = ctxWith([]);
    const { container } = render(
      <Panel ctx={ctx} />,
    );
    expect(screen.getByText(/暂无待办/)).toBeTruthy();
    expect(container.querySelector("[data-subagent-section]")).toBeNull();
  });
});

describe("待办面板 · 子代理过程侧栏（TodoTranscriptSidebar）", () => {
  /** 点卡片行（设置选中态）再渲染侧栏——真实顺序：卡片选中 → 侧栏顶开渲染。 */
  async function openSidebar(running: boolean) {
    invokeRoutes({ runs: [RUN_A], messages: CHILD_MESSAGES });
    const card = ctxWith([subagentCallMsg("s1", running)]);
    const cardView = render(<Panel ctx={card.ctx} />);
    await flushTimers(10);
    fireEvent.click(cardView.container.querySelector('[data-subagent-row="s1"]')!);
    expect(card.spy.openPanel).toHaveBeenCalledWith("session.todo-board", { target: "sidebar" });
    const side = ctxWith([subagentCallMsg("s1", running)]);
    const sideView = render(<Sidebar ctx={side.ctx} requested />);
    await flushTimers(10);
    return { sideView, side };
  }

  it("验收#4：选中后侧栏渲染过程视图（MessageView 只读复用），能从头看到内容", async () => {
    const { sideView } = await openSidebar(true);
    expect(sideView.container.querySelector('[data-subagent-transcript="s1"]')).toBeTruthy();
    expect(screen.getByTestId("message-view-stub").textContent).toContain("2 条");
  });

  it("验收#5：「回到待办」清选中 + closePanel(target:\"sidebar\")（只收侧栏，卡片是落点）", async () => {
    const { sideView, side } = await openSidebar(true);
    fireEvent.click(sideView.container.querySelector("[data-subagent-back]")!);
    expect(side.spy.closePanel).toHaveBeenCalledWith({ target: "sidebar" });
    // 选中已清：侧栏再渲染显示空态（不猜、不留旧内容）
    expect(sideView.container.querySelector('[data-subagent-transcript="s1"]')).toBeNull();
    expect(sideView.container.querySelector('[data-subagent-transcript-empty=""]')).toBeTruthy();
  });

  it("验收#3：还在跑时文件变大，侧栏正文跟着更新（轮询按 E(需求13)-5 的节奏）", async () => {
    await openSidebar(true);
    expect(screen.getByTestId("message-view-stub").textContent).toContain("2 条");
    // 子会话文件追加了新消息（size 100 → 200）。
    invokeRoutes({ runs: [{ ...RUN_A, size_bytes: 200 }], messages: [...CHILD_MESSAGES, { role: "assistant", content: [{ type: "text", text: "又做完一步" }], timestamp: 5 }] });
    await flushTimers(1600);
    expect(screen.getByTestId("message-view-stub").textContent).toContain("3 条");
  });

  it("验收#8：读不到子会话如实提示，不猜不吞", async () => {
    const opened = await (async () => {
      invokeRoutes({ runs: [RUN_A], messages: CHILD_MESSAGES });
      const card = ctxWith([subagentCallMsg("s1", true)]);
      const cardView = render(<Panel ctx={card.ctx} />);
      await flushTimers(10);
      fireEvent.click(cardView.container.querySelector('[data-subagent-row="s1"]')!);
      invokeRoutes({ runs: [RUN_A], messages: new Error("子会话文件读取或解析失败") });
      const side = ctxWith([subagentCallMsg("s1", true)]);
      const sideView = render(<Sidebar ctx={side.ctx} requested />);
      await flushTimers(10);
      return sideView;
    })();
    expect(opened.container.querySelector('[data-subagent-transcript-error=""]')).toBeTruthy();
  });

  it("验收#8：没有选中（切了会话 / 未点过）如实显示空态提示，不猜", async () => {
    invokeRoutes({ runs: [RUN_A], messages: CHILD_MESSAGES });
    const { ctx } = ctxWith([subagentCallMsg("s1", true)]);
    const { container } = render(<Sidebar ctx={ctx} requested />);
    await flushTimers(10);
    expect(container.querySelector('[data-subagent-transcript-empty=""]')).toBeTruthy();
    expect(container.querySelector("[data-subagent-transcript]")).toBeNull();
  });
});

describe("源断言：画法与挂法的裁决钉（12-01/12-16「不自画会话界面」；批次04 口径）", () => {
  it("过程视图的渲染器就是常规会话页的 MessageView（不是另画的一套）", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    // 批次05 起过程视图在独立模块（指挥台的任务步骤侧栏也用它），待办子代理面按原路径再导出。
    const view = fs.readFileSync(path.join(__dirname, "subagent-transcript-view.tsx"), "utf8");
    expect(view).toContain('import { MessageView } from "@/components/sessions/message-view"');
    expect(view).toContain("<MessageView");
    const source = fs.readFileSync(path.join(__dirname, "todo-board-subagent.tsx"), "utf8");
    expect(source).toContain('from "./subagent-transcript-view"');
    // 不得出现手绘消息气泡之类的第二套渲染（本轮只认 MessageView 一个渲染器）。
    expect(view).not.toMatch(/role === "assistant"/);
    expect(source).not.toMatch(/role === "assistant"/);
  });

  it("挂法声明（批次04 改口径）：dock 悬浮 floatOnly + autoOpenOn 照批次01；第二条 sidebar-panel 挂载（过程视图）", () => {
    const mount = dockPanelsOf(todoBoardPlugin)[0]!;
    expect(mount.defaultSlot).toBe("float");
    expect(mount.floatOnly).toBe(true);
    expect(mount.autoOpenOn).toEqual({ tool: "todo", inputContains: { action: "create" } });
    const side = sidebarPanelsOf(todoBoardPlugin);
    expect(side).toHaveLength(1);
    expect(side[0]!.titleKey).toBe("sessionPlugins.todoBoard.transcriptTitle");
  });

  it("卡片不再内容切换：todo-board.tsx 不渲染过程视图（批次03 的面板内切换退役）", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const source = fs.readFileSync(path.join(__dirname, "todo-board.tsx"), "utf8");
    expect(source).not.toContain("SubagentTranscriptView");
    expect(source).not.toContain("useSubagentSelection");
  });
});

describe("批次05：后端命令用内置智能体的真号（子代理面此前一次也没读成）", () => {
  it("前端常量与后端 JISHU_SELF_AGENT_ID 逐字一致（跨端契约锚定；批次03 写成 \"jishu\" 时这里红）", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const rust = fs.readFileSync(path.join(__dirname, "..", "..", "..", "..", "..", "src-tauri", "src", "agent", "mod.rs"), "utf8");
    const m = /pub const JISHU_SELF_AGENT_ID: &str = "([^"]+)"/.exec(rust);
    if (!m) throw new Error("src-tauri/src/agent/mod.rs 里找不到 JISHU_SELF_AGENT_ID");
    expect(JISHU_SELF_AGENT_ID).toBe(m[1]);
    expect(JISHU_SELF_AGENT_ID).not.toBe("jishu");
  });

  it("subagent_child_runs / subagent_child_messages 两条命令带的 agentId 就是这个号", async () => {
    invokeRoutes({ runs: [RUN_A], messages: CHILD_MESSAGES });
    const { ctx } = ctxWith([subagentCallMsg("s1", false)]);
    render(<Panel ctx={ctx} />);
    await flushTimers(10);
    for (const cmd of ["subagent_child_runs", "subagent_child_messages"]) {
      const call = invokeMock.mock.calls.find(([c]) => c === cmd);
      expect(call, cmd).toBeTruthy();
      expect(call![1]).toMatchObject({ agentId: JISHU_SELF_AGENT_ID });
    }
  });
});

describe("批次05：任务指挥台的步骤当子智能体列（主会话 / 步骤会话都认）", () => {
  it("会话属于任务：卡片列有会话号的步骤（已完成 / 在跑都在、没会话号的不列），点行开右侧侧栏", async () => {
    invokeRoutes({ runs: [], messages: [], lead: LEAD_INFO });
    const { ctx, spy } = ctxWith([]);
    const { container } = render(<Panel ctx={ctx} />);
    await flushTimers(10);
    // 没有待办、没有子代理调用，但任务有步骤 → 不是空态，画任务步骤节。
    expect(screen.queryByText(/暂无待办/)).toBeNull();
    const rows = [...container.querySelectorAll("[data-todo-step-row]")];
    expect(rows.map((r) => r.getAttribute("data-todo-step-row"))).toEqual(["s1", "s2"]);
    expect(rows[0]!.getAttribute("data-todo-step-status")).toBe("completed");
    expect(rows[0]!.textContent).toContain("第 1 步");
    expect(rows[0]!.textContent).toContain("创建并完成两条待办后汇报");
    // 概要头的「N 个子代理执行中」把在跑的步骤也算进去。
    expect(container.textContent).toContain("1 个子代理执行中");
    fireEvent.click(rows[0]!);
    expect(spy.openPanel).toHaveBeenCalledWith("session.todo-board", { target: "sidebar" });
  });

  it("普通会话（不属于任务）：不画任务步骤节，空态照旧", async () => {
    invokeRoutes({ runs: [], messages: [] });
    const { ctx } = ctxWith([]);
    const { container } = render(<Panel ctx={ctx} />);
    await flushTimers(10);
    expect(container.querySelector('[data-todo-steps-section=""]')).toBeNull();
    expect(screen.getByText(/暂无待办/)).toBeTruthy();
  });

  it("侧栏：选中一步任务步骤时画它的会话（步骤会话正文 + MessageView 替身）；「回到待办」清选中只收侧栏", async () => {
    invokeRoutes({ runs: [], messages: [], lead: LEAD_INFO });
    const card = ctxWith([]);
    const cardView = render(<Panel ctx={card.ctx} />);
    await flushTimers(10);
    fireEvent.click(cardView.container.querySelector('[data-todo-step-row="s1"]')!);
    expect(card.spy.openPanel).toHaveBeenCalledWith("session.todo-board", { target: "sidebar" });
    const side = ctxWith([]);
    const sideView = render(<Sidebar ctx={side.ctx} requested />);
    await flushTimers(10);
    expect(invokeMock).toHaveBeenCalledWith("command_center_step_session_messages", { stepId: "s1" });
    expect(sideView.container.querySelector('[data-subagent-transcript="step:s1"]')).toBeTruthy();
    expect(sideView.container.textContent).toContain("第 1 步 · 创建并完成两条待办后汇报");
    expect(screen.getByTestId("message-view-stub").textContent).toContain("2 条");
    fireEvent.click(sideView.container.querySelector("[data-subagent-back]")!);
    expect(side.spy.closePanel).toHaveBeenCalledWith({ target: "sidebar" });
    expect(sideView.container.querySelector("[data-subagent-transcript]")).toBeNull();
  });

  it("两种选中互斥：点了任务步骤再点子代理行，侧栏画的是子代理那一路", async () => {
    invokeRoutes({ runs: [RUN_A], messages: CHILD_MESSAGES, lead: LEAD_INFO });
    const card = ctxWith([subagentCallMsg("s1", false)]);
    const cardView = render(<Panel ctx={card.ctx} />);
    await flushTimers(10);
    fireEvent.click(cardView.container.querySelector('[data-todo-step-row="s1"]')!);
    openTodoStepTranscript(card.ctx, toTodoSteps(LEAD_INFO)[0]!, "session.todo-board");
    fireEvent.click(cardView.container.querySelector('[data-subagent-row="s1"]')!);
    const side = ctxWith([subagentCallMsg("s1", false)]);
    const sideView = render(<Sidebar ctx={side.ctx} requested />);
    await flushTimers(10);
    // 子代理行与第一步的 callId 都叫 s1：按前缀分得清——画的是子代理（无 step: 前缀）。
    expect(sideView.container.querySelector('[data-subagent-transcript="s1"]')).toBeTruthy();
    expect(sideView.container.querySelector('[data-subagent-transcript="step:s1"]')).toBeNull();
    expect(sideView.container.textContent).toContain("worker");
  });
});
