/**
 * 任务导航面板（v0.10.0 需求2；装包实测反馈后改版）与两个导航事件。
 *
 * 用户原话（2026-11-29 晚）：「非任务会话，打开会一闪而逝，应该是有一个空态的展示，而不是一闪而逝」
 * 「这个弹窗，应该支持直接切换到不同任务的会话，而不是只显示出列表」。
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterStepPanelBody } from "./components/step-session-panel";
import { commandCenterStepPanelPlugin } from "@/features/session-kernel/plugins/builtin/command-center-step-panel";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { onCommandCenterNav, onStepSessionNav, rememberViewedTask } from "@/lib/command-center-nav";
import type { CommandCenterNavDetail, StepSessionNavDetail } from "@/lib/command-center-nav";
import { argsOf, installBackend } from "./__fixtures__/mock-backend";
import { makeDetail, makeStep, makeStepInfo, makeTask } from "./__fixtures__/test-data";
import type { SessionKernelContext } from "@/features/session-kernel/plugins/types";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));

function makeCtx(sessionId: string | null, projectPath = "D:\\work\\jishu-hub") {
  const ctx = {
    sessionId,
    sessionMeta: { projectPath },
    closePanel: vi.fn(),
    switchSession: vi.fn(),
  };
  return ctx as unknown as SessionKernelContext & {
    closePanel: ReturnType<typeof vi.fn>;
    switchSession: ReturnType<typeof vi.fn>;
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

/** 另一个任务：两步，第一步有会话、第二步还没有。 */
function otherTaskDetail() {
  return makeDetail({
    task: makeTask({ id: "task-2", title: "另一个任务", executor_agent_id: "claude_code", total_steps: 2 }),
    steps: [
      makeStep({ id: "task-2-s1", task_id: "task-2", position: 1, title: "画界面", session_id: "sess-9" }),
      makeStep({ id: "task-2-s2", task_id: "task-2", position: 2, title: "写接口", status: "queued", session_id: null }),
    ],
  });
}

describe("任务导航面板内容件", () => {
  beforeEach(() => installBackend(invokeMock));

  it("普通会话里打开：显示空态（标题 / 说明 / 打开指挥台），不收起面板（用户：「打开会一闪而逝，应该是有一个空态的展示」）", async () => {
    const ctx = makeCtx("sess-plain");
    const { container } = render(<CommandCenterStepPanelBody ctx={ctx} />);

    expect(await screen.findByText("这个会话不是任务的步骤")).toBeInTheDocument();
    expect(screen.getByText(/在指挥台里点某个步骤的「进入会话」/)).toBeInTheDocument();
    expect(container.querySelector('[data-panel="command-center-step"][data-panel-state="empty"]')).not.toBeNull();
    await flush();
    expect(ctx.closePanel).not.toHaveBeenCalled();
    expect(argsOf(invokeMock, "command_center_step_for_session")).toEqual([{ sessionId: "sess-plain" }]);
  });

  it("空态里的「打开指挥台」与左栏入口同一个落点：需要你处理的 → 上次看过的 → 不带任务（公司实测反馈轮第 11 条）", async () => {
    const seen: CommandCenterNavDetail[] = [];
    const off = onCommandCenterNav((detail) => seen.push(detail));
    rememberViewedTask("task-4");
    render(<CommandCenterStepPanelBody ctx={makeCtx("sess-plain")} />);
    fireEvent.click(await screen.findByRole("button", { name: "打开指挥台" }));
    await waitFor(() => expect(seen).toEqual([{ taskId: "task-4" }]));
    off();
    rememberViewedTask(null);
  });

  it("空态里没有带步骤会话的任务：不出这一块（标题、「下面是…」的指路都不出，公司实测反馈轮第 12 条）", async () => {
    const { container } = render(<CommandCenterStepPanelBody ctx={makeCtx("sess-plain")} />);
    expect(await screen.findByText("这个会话不是任务的步骤")).toBeInTheDocument();
    // 读完清单之前先出加载态；读完发现没有 → 整块消失。
    await waitFor(() => expect(container.querySelector("[data-panel-other-tasks]")).toBeNull());
    expect(screen.queryByText("带步骤会话的任务")).toBeNull();
    expect(screen.queryByText("还没有带步骤会话的任务")).toBeNull();
    expect(screen.queryByText(/下面是带步骤会话的任务/)).toBeNull();
  });

  it("还没选中会话（新对话）：不渲染，也不下结论（不收起面板）", async () => {
    const ctx = makeCtx(null);
    const { container } = render(<CommandCenterStepPanelBody ctx={ctx} />);
    await flush();
    expect(container).toBeEmptyDOMElement();
    expect(ctx.closePanel).not.toHaveBeenCalled();
    expect(argsOf(invokeMock, "command_center_step_for_session")).toEqual([]);
  });

  it("步骤会话：任务名、本步骤（标题 + 状态）、全部步骤的状态、「返回指挥台」", async () => {
    installBackend(invokeMock, {
      stepForSession: {
        "sess-step": makeStepInfo({
          attention: "stuck",
          steps: [
            { ...makeStepInfo().steps[0], status: "running" },
            { ...makeStepInfo().steps[1], status: "queued", attention: "blocked" },
            { ...makeStepInfo().steps[0], id: "task-1-s3", position: 3, title: "补测试", status: "completed" },
          ],
        }),
      },
    });
    const ctx = makeCtx("sess-step");
    const { container } = render(<CommandCenterStepPanelBody ctx={ctx} />);

    expect(await screen.findByText("给登录页加验证码")).toBeInTheDocument();
    expect(screen.getByText("写验证码组件")).toBeInTheDocument();
    expect(screen.getByText("步骤 1 · 写验证码组件")).toBeInTheDocument();
    expect(screen.getByText("步骤 2 · 接入登录页")).toBeInTheDocument();
    expect(screen.getByText("步骤 3 · 补测试")).toBeInTheDocument();
    // 步骤状态文案。
    expect(screen.getAllByText("进行中").length).toBeGreaterThan(0);
    expect(screen.getByText("排队中")).toBeInTheDocument();
    expect(screen.getByText("已完成")).toBeInTheDocument();
    // 注意标记。
    expect(screen.getAllByText("疑似卡住").length).toBeGreaterThan(0);
    expect(screen.getByText("受阻")).toBeInTheDocument();

    expect(ctx.closePanel).not.toHaveBeenCalled();
    expect(container.querySelector('[data-panel="command-center-step"][data-panel-state="task"]')).not.toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("「返回指挥台」带着任务 id 发导航事件；订阅方收到", async () => {
    installBackend(invokeMock, { stepForSession: { "sess-step": makeStepInfo() } });
    const seen: CommandCenterNavDetail[] = [];
    const off = onCommandCenterNav((detail) => seen.push(detail));
    render(<CommandCenterStepPanelBody ctx={makeCtx("sess-step")} />);
    fireEvent.click(await screen.findByRole("button", { name: "返回指挥台" }));

    expect(seen).toEqual([{ taskId: "task-1" }]);
    off();
  });

  it("从步骤会话切到普通会话：内容清掉并收起面板（面板是因为那个步骤才出现的）", async () => {
    installBackend(invokeMock, { stepForSession: { "sess-step": makeStepInfo() } });
    const ctxStep = makeCtx("sess-step");
    const { rerender } = render(<CommandCenterStepPanelBody ctx={ctxStep} />);
    await screen.findByText("给登录页加验证码");

    const ctxPlain = makeCtx("sess-plain");
    rerender(<CommandCenterStepPanelBody ctx={ctxPlain} />);
    await waitFor(() => expect(ctxPlain.closePanel).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("给登录页加验证码")).toBeNull();
  });

  it("点一步就进它的会话：带会话号的步骤都能点——包括在别的项目里的；没有会话号的不能点（用户：「应该支持直接切换到不同任务的会话，而不是只显示出列表」）", async () => {
    const info = makeStepInfo({
      steps: [
        makeStepInfo().steps[0],
        // 另一个步骤已有执行者会话：从这里可以点开
        { ...makeStepInfo().steps[1], status: "running", session_id: "sess-2" },
        // 带会话号、在别的项目里：也能点开（切项目由 App 经「进入会话」那条路做）
        { ...makeStepInfo().steps[0], id: "task-1-s3", position: 3, title: "别的项目", project_path: "D:\\work\\other", session_id: "sess-3" },
        // 还没有会话号的步骤：点不进去
        { ...makeStepInfo().steps[1], id: "task-1-s4", position: 4, title: "还没开始", session_id: null },
      ],
    });
    installBackend(invokeMock, { stepForSession: { "sess-step": info } });
    const seen: StepSessionNavDetail[] = [];
    const off = onStepSessionNav((detail) => seen.push(detail));
    const ctx = makeCtx("sess-step");
    render(<CommandCenterStepPanelBody ctx={ctx} />);
    await screen.findByText("给登录页加验证码");

    const list = within(screen.getByRole("list"));
    fireEvent.click(list.getByRole("button", { name: /步骤 2 · 接入登录页/ }));
    fireEvent.click(list.getByRole("button", { name: /步骤 3 · 别的项目/ }));
    expect(seen).toEqual([
      { projectPath: "D:\\work\\jishu-hub", sessionId: "sess-2", agentId: null },
      { projectPath: "D:\\work\\other", sessionId: "sess-3", agentId: null },
    ]);
    expect(list.queryByRole("button", { name: /步骤 4/ })).toBeNull();
    // 本步骤（当前会话）自己也列成了可点的行，但这里没有点它
    expect(list.getByRole("button", { name: /步骤 1 · 写验证码组件/ })).toBeInTheDocument();
    // 不再走会话上下文的切换命令（那条路切不了项目）。
    expect(ctx.switchSession).not.toHaveBeenCalled();
    off();
  });

  it("「其他任务」：列出带步骤会话的其他任务；点开它、点一步，进那一步的会话（带上那个任务的执行智能体）；当前任务和没有步骤会话的任务不列", async () => {
    installBackend(invokeMock, {
      stepForSession: { "sess-step": makeStepInfo() },
      tasks: [
        makeTask(),
        makeTask({ id: "task-2", title: "另一个任务", total_steps: 2 }),
        makeTask({ id: "task-3", title: "还没开始的", status: "active", total_steps: 1 }),
      ],
      details: {
        "task-1": makeDetail(),
        "task-2": otherTaskDetail(),
        "task-3": makeDetail({ task: makeTask({ id: "task-3", total_steps: 1 }), steps: [makeStep({ id: "task-3-s1", task_id: "task-3", session_id: null })] }),
      },
    });
    const seen: StepSessionNavDetail[] = [];
    const off = onStepSessionNav((detail) => seen.push(detail));
    render(<CommandCenterStepPanelBody ctx={makeCtx("sess-step")} />);
    await screen.findByText("给登录页加验证码");

    const others = (await screen.findByText("另一个任务")).closest('[data-panel-other-tasks="task-1"]') as HTMLElement;
    expect(others).not.toBeNull();
    // 没有步骤会话的任务不列；当前任务不列在「其他任务」里。
    expect(within(others).queryByText("还没开始的")).toBeNull();
    expect(within(others).queryByText("给登录页加验证码")).toBeNull();

    // 点开那个任务：只列带会话的步骤（列了就能点）；没有会话的步骤不列。
    const entry = within(others).getByText("另一个任务").closest("details") as HTMLElement;
    expect(entry).not.toBeNull();
    fireEvent.click(within(entry).getByText("另一个任务"));
    fireEvent.click(within(entry).getByRole("button", { name: /步骤 1 · 画界面/ }));
    expect(seen).toEqual([{ projectPath: "D:\\work\\jishu-hub", sessionId: "sess-9", agentId: "claude_code" }]);
    expect(within(entry).queryByText(/步骤 2/)).toBeNull();
    off();
  });

  it("步骤会话里没有别的带步骤会话的任务：「其他任务」整块不显示（用户：「这个需要明确下是做什么的，为何还有这个内容」）", async () => {
    installBackend(invokeMock, {
      stepForSession: { "sess-step": makeStepInfo() },
      tasks: [makeTask()],
      details: { "task-1": makeDetail() },
    });
    const { container } = render(<CommandCenterStepPanelBody ctx={makeCtx("sess-step")} />);
    await screen.findByText("给登录页加验证码");
    await waitFor(() => expect(container.querySelector("[data-panel-other-tasks]")).toBeNull());
    expect(screen.queryByText("其他任务")).toBeNull();
    expect(screen.queryByText("还没有带步骤会话的任务")).toBeNull();
    // 任务自己那两块照常在。
    expect(screen.getByText("本步骤")).toBeInTheDocument();
    expect(screen.getByText("全部步骤")).toBeInTheDocument();
  });

  it("空态里也列出带步骤会话的任务：标题下指路「点一步就能进它的会话」；点一步进它的会话", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask({ id: "task-2", title: "另一个任务", total_steps: 2 })],
      details: { "task-2": otherTaskDetail() },
    });
    const seen: StepSessionNavDetail[] = [];
    const off = onStepSessionNav((detail) => seen.push(detail));
    render(<CommandCenterStepPanelBody ctx={makeCtx("sess-plain")} />);

    const section = (await screen.findByText("另一个任务")).closest('[data-panel-other-tasks="all"]') as HTMLElement;
    expect(within(section).getByText("带步骤会话的任务")).toBeInTheDocument();
    expect(within(section).getByText("点一步就能进它的会话")).toBeInTheDocument();
    // 指路只在真的有这样的任务时出（没有的时候整块不出）。
    expect(within(section).queryByText("还没有带步骤会话的任务")).toBeNull();
    const entry = within(section).getByText("另一个任务").closest("details") as HTMLElement;
    fireEvent.click(within(section).getByText("另一个任务"));
    fireEvent.click(within(entry).getByRole("button", { name: /步骤 1 · 画界面/ }));
    expect(seen).toEqual([{ projectPath: "D:\\work\\jishu-hub", sessionId: "sess-9", agentId: "claude_code" }]);
    off();
  });
});

describe("任务导航面板的插件条目", () => {
  it("登记在会话插件注册表里，经停靠面板挂载点进入", () => {
    const registered = listSessionPlugins().find((plugin) => plugin.id === "session.command-center-step");
    expect(registered).toBe(commandCenterStepPanelPlugin);
    expect(registered?.source).toBe("builtin");
    expect(registered?.mounts).toHaveLength(1);
    expect(registered?.mounts[0]?.kind).toBe("dock-panel");
  });
});
