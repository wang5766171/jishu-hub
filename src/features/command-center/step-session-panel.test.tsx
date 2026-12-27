/**
 * 任务导航面板（v0.10.0 需求2；装包实测反馈后改版；装包后第九轮反馈只显示当前任务、主会话也认得出）。
 *
 * 用户原话：「非任务会话，打开会一闪而逝，应该是有一个空态的展示，而不是一闪而逝」。
 * 用户原话：「任务步骤面板，去除其他任务的情况显示，只显示当前任务的情况。
 * 兼容两种会话形态显示，主会话和步骤会话均能识别到当前任务情况」。
 * 用户原话：「改成进入任务看板，呈现效果就是一个看板指挥部效果的图标，
 * 鼠标放上显示进入任务看板。点击后进入任务看板页面」。
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBatchCollapseForTests } from "./batch-collapse";
import { CommandCenterStepPanelBody } from "./components/step-session-panel";
import { commandCenterStepPanelPlugin } from "@/features/session-kernel/plugins/builtin/command-center-step-panel";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { onCommandCenterNav, onStepSessionNav, rememberViewedTask } from "@/lib/command-center-nav";
import type { CommandCenterNavDetail, StepSessionNavDetail } from "@/lib/command-center-nav";
import { argsOf, installBackend } from "./__fixtures__/mock-backend";
import { makeDetail, makeLeadInfo, makeStep, makeStepInfo, makeTask } from "./__fixtures__/test-data";
import type { SessionKernelContext } from "@/features/session-kernel/plugins/types";

// 面板里每一行都要「智能体显示名」那个钩子（use-agent-label：分步指定的「执行：X」、需求6 的「之前：A」都用它），它读
// @/agents 的上下文。这里的用例外面没有真的提供者（真钩子在 Provider 之外返回 null），换成固定的替身，用例自给自足。
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));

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

/** 档案里另有一个带步骤会话的任务（第一、二步都有会话）：面板不该把它列出来。 */
function anotherTaskInTheArchive() {
  return {
    tasks: [makeTask(), makeTask({ id: "task-2", title: "另一个任务", executor_agent_id: "claude_code", total_steps: 2 })],
    details: {
      "task-1": makeDetail(),
      "task-2": makeDetail({
        task: makeTask({ id: "task-2", title: "另一个任务", executor_agent_id: "claude_code", total_steps: 2 }),
        steps: [
          makeStep({ id: "task-2-s1", task_id: "task-2", position: 1, title: "画界面", session_id: "sess-9" }),
          makeStep({ id: "task-2-s2", task_id: "task-2", position: 2, title: "写接口", session_id: "sess-10" }),
        ],
      }),
    },
  };
}

describe("任务导航面板内容件", () => {
  beforeEach(() => installBackend(invokeMock));
  afterEach(() => resetBatchCollapseForTests());

  it("多批次：已完成批次默认收起只留批次行，点开见步骤；正看步骤所在批次强制展开；批次行可再收起（R25-5）", async () => {
    installBackend(invokeMock, {
      stepForSession: {
        // 正看第 1 批的第 1 步（已完成）；第 1 批两步都已完成；第 2 批有排队中的步骤。
        "sess-step": makeStepInfo({
          step_id: "task-1-s1",
          step_status: "completed",
          steps: [
            { ...makeStepInfo().steps[0], status: "completed" },
            { ...makeStepInfo().steps[1], id: "task-1-s2x", position: 2, title: "接入登录页二", status: "completed", session_id: "sess-4" },
            {
              id: "task-1-b2-s1",
              position: 3,
              batch_no: 2,
              title: "补测试",
              status: "queued",
              attention: "none",
              project_path: "D:\\work\\jishu-hub",
              session_id: null,
              agent_id: null,
              suspected_stuck: false,
            },
          ],
        }),
      },
    });
    const { container } = render(<CommandCenterStepPanelBody ctx={makeCtx("sess-step")} />);
    expect(await screen.findByText("给登录页加验证码")).toBeInTheDocument();
    // 正看的步骤在第 1 批（全部完成）：强制默认展开（E(需求25)-3）。
    const firstToggle = container.querySelector('[data-panel-batch-toggle="1"]') as HTMLElement;
    expect(firstToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/步骤 1 · 写验证码组件/)).toBeInTheDocument();
    // 第 2 批有未完成步骤：照旧展开；执行中 / 排队中的呼吸点只跟状态走。
    expect(container.querySelector('[data-panel-batch-toggle="2"]')).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/步骤 3 · 补测试/)).toBeInTheDocument();
    // 手动收起第 1 批：步骤行收走，批次行还在；再点展开。
    fireEvent.click(firstToggle);
    expect(firstToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/步骤 1 · 写验证码组件/)).toBeNull();
    expect(screen.queryByText(/步骤 3 · 补测试/)).toBeInTheDocument();
    fireEvent.click(firstToggle);
    expect(screen.getByText(/步骤 1 · 写验证码组件/)).toBeInTheDocument();
  });

  it("没有正看步骤（主会话）时：全完成 → 最后一批默认展开、其余照旧收起；多批次才出批次行（R25-5 / R25B-5）", async () => {
    installBackend(invokeMock, {
      stepForSession: { "sess-lead": null },
      leadTaskForSession: {
        "sess-lead": makeLeadInfo({
          steps: [
            { ...makeStepInfo().steps[0], status: "completed" },
            { ...makeStepInfo().steps[1], id: "task-1-s2x", position: 2, title: "接入登录页二", status: "completed", session_id: null },
            {
              id: "task-1-b2-s1",
              position: 3,
              batch_no: 2,
              title: "补测试",
              status: "completed",
              attention: "none",
              project_path: "D:\\work\\jishu-hub",
              session_id: null,
              agent_id: null,
              suspected_stuck: false,
            },
          ],
        }),
      },
    });
    const { container } = render(<CommandCenterStepPanelBody ctx={makeCtx("sess-lead")} />);
    expect(await screen.findByText("给登录页加验证码")).toBeInTheDocument();
    // 两个批次都已完成：第 1 批照批次01 默认收起；最后一批（第 2 批）默认展开（批次02：最后的结果不收掉）。
    const toggle = container.querySelector('[data-panel-batch-toggle="1"]') as HTMLElement;
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/步骤 1 · 写验证码组件/)).toBeNull();
    const lastToggle = container.querySelector('[data-panel-batch-toggle="2"]') as HTMLElement;
    expect(lastToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/步骤 3 · 补测试/)).toBeInTheDocument();
    // 手动收起最后一批：能记住（记忆优先于默认）。折叠记忆走模块级 store + effect，
    // 重渲染慢一拍（CPU 争抢下同步断言会抢读）——等它落地再断言（评审 F-33-3）。
    fireEvent.click(lastToggle);
    await waitFor(() => {
      expect(container.querySelector('[data-panel-batch-toggle="2"]')).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      expect(screen.queryByText(/步骤 3 · 补测试/)).toBeNull();
    });
    // 点开第 1 批见步骤。
    fireEvent.click(toggle);
    expect(screen.getByText(/步骤 1 · 写验证码组件/)).toBeInTheDocument();
  });

  it("「全部步骤」标题旁显示统一进度串：跳过算了结、状态数列全（R25C-5，原处不报进度）；批次行步数照旧", async () => {
    installBackend(invokeMock, {
      stepForSession: { "sess-lead": null },
      leadTaskForSession: {
        "sess-lead": makeLeadInfo({
          steps: [
            { ...makeStepInfo().steps[0], status: "completed" },
            { ...makeStepInfo().steps[1], id: "task-1-s2x", position: 2, title: "接入登录页二", status: "skipped", session_id: null },
            {
              id: "task-1-b2-s1",
              position: 3,
              batch_no: 2,
              title: "补测试",
              status: "running",
              attention: "none",
              project_path: "D:\\work\\jishu-hub",
              session_id: "sess-5",
              agent_id: null,
              suspected_stuck: false,
            },
          ],
        }),
      },
    });
    const { container } = render(<CommandCenterStepPanelBody ctx={makeCtx("sess-lead")} />);
    expect(await screen.findByText("给登录页加验证码")).toBeInTheDocument();
    // 与胶囊收起行 / 看板表头同一份计算同一串（1 完成 + 1 跳过 + 1 进行中 = 3 → 2/3）。
    const progress = container.querySelector("[data-panel-progress]") as HTMLElement;
    expect(progress.textContent).toBe("2/3 · 进行中 1 · 跳过 1");
    // 批次行步数是批内总数（无完成口径），照旧。
    expect(container.querySelector('[data-panel-batch="1"]')).toHaveTextContent("2 步");
  });

  it("单批次的任务不出批次行、也不折叠：全部步骤照常列（没有批次行就没有展开入口）", async () => {
    installBackend(invokeMock, {
      stepForSession: { "sess-lead": null },
      leadTaskForSession: {
        "sess-lead": makeLeadInfo({
          steps: [
            { ...makeStepInfo().steps[0], status: "completed" },
            { ...makeStepInfo().steps[1], id: "task-1-s2x", position: 2, title: "接入登录页二", status: "completed", session_id: null },
          ],
        }),
      },
    });
    const { container } = render(<CommandCenterStepPanelBody ctx={makeCtx("sess-lead")} />);
    expect(await screen.findByText("给登录页加验证码")).toBeInTheDocument();
    expect(container.querySelector("[data-panel-batch-toggle]")).toBeNull();
    expect(screen.getByText(/步骤 1 · 写验证码组件/)).toBeInTheDocument();
    expect(screen.getByText(/步骤 2 · 接入登录页二/)).toBeInTheDocument();
  });

  it("普通会话里打开：显示空态（标题 / 说明 / 打开指挥台），不收起面板（用户：「打开会一闪而逝，应该是有一个空态的展示」）", async () => {
    const ctx = makeCtx("sess-plain");
    const { container } = render(<CommandCenterStepPanelBody ctx={ctx} />);

    expect(await screen.findByText("这个会话不是任务的步骤")).toBeInTheDocument();
    expect(screen.getByText(/在指挥台里点某个步骤的「进入会话」/)).toBeInTheDocument();
    expect(container.querySelector('[data-panel="command-center-step"][data-panel-state="empty"]')).not.toBeNull();
    // 空态里没有任务可看：没有进看板的入口，进指挥台只有「打开指挥台」那一个钮。
    expect(screen.queryByRole("button", { name: "进入任务看板" })).toBeNull();
    await flush();
    expect(ctx.closePanel).not.toHaveBeenCalled();
    expect(argsOf(invokeMock, "command_center_step_for_session")).toEqual([{ sessionId: "sess-plain" }]);
    expect(argsOf(invokeMock, "command_center_lead_task_for_session")).toEqual([{ sessionId: "sess-plain" }]);
  });

  it("空态里的「打开指挥台」与左栏入口同一个落点：需要你处理的 → 上次看过的 → 不带任务（公司实测反馈轮第 11 条）", async () => {
    const seen: CommandCenterNavDetail[] = [];
    const off = onCommandCenterNav((detail) => seen.push(detail));
    rememberViewedTask("task-4");
    render(<CommandCenterStepPanelBody ctx={makeCtx("sess-plain")} />);
    fireEvent.click(await screen.findByRole("button", { name: "打开指挥台" }));
    await waitFor(() => expect(seen).toEqual([{ taskId: "task-4", view: "chat" }]));
    off();
    rememberViewedTask(null);
  });

  it("PT-F2 空态里不列任务：档案里有带步骤会话的任务也不列，也不去读任务清单（用户：「去除其他任务的情况显示，只显示当前任务的情况」）", async () => {
    installBackend(invokeMock, anotherTaskInTheArchive());
    const { container } = render(<CommandCenterStepPanelBody ctx={makeCtx("sess-plain")} />);
    expect(await screen.findByText("这个会话不是任务的步骤")).toBeInTheDocument();
    await flush();
    expect(screen.queryByText("另一个任务")).toBeNull();
    expect(screen.queryByText("给登录页加验证码")).toBeNull();
    expect(screen.queryByText("带步骤会话的任务")).toBeNull();
    expect(container.querySelector("[data-panel-other-tasks]")).toBeNull();
    expect(argsOf(invokeMock, "command_center_list_tasks")).toEqual([]);
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([]);
  });

  it("还没选中会话（新对话）：不渲染，也不下结论（不收起面板）", async () => {
    const ctx = makeCtx(null);
    const { container } = render(<CommandCenterStepPanelBody ctx={ctx} />);
    await flush();
    expect(container).toBeEmptyDOMElement();
    expect(ctx.closePanel).not.toHaveBeenCalled();
    expect(argsOf(invokeMock, "command_center_step_for_session")).toEqual([]);
    expect(argsOf(invokeMock, "command_center_lead_task_for_session")).toEqual([]);
  });

  it("PT-F1 步骤会话：任务名、本步骤（标题 + 状态）、全部步骤的状态、右上角的看板图标钮；没有别的任务，也不读全部任务", async () => {
    installBackend(invokeMock, {
      ...anotherTaskInTheArchive(),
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
    // 只显示当前任务：档案里另一个任务不出现，也不为它读清单。
    await flush();
    expect(screen.queryByText("另一个任务")).toBeNull();
    expect(screen.queryByText("画界面")).toBeNull();
    expect(screen.queryByText("其他任务")).toBeNull();
    expect(container.querySelector("[data-panel-other-tasks]")).toBeNull();
    expect(argsOf(invokeMock, "command_center_list_tasks")).toEqual([]);
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([]);
    expect(argsOf(invokeMock, "command_center_lead_task_for_session")).toEqual([]);

    expect(ctx.closePanel).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-panel="command-center-step"][data-panel-state="task"][data-panel-role="step"][data-panel-task="task-1"]'),
    ).not.toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();

    // 右上角进看板的入口：图标钮——里面只有图标没有文字，悬停提示（title）和读屏名字都是「进入任务看板」；
    // 原先的文字按钮「返回指挥台」不在了。
    const boardLink = screen.getByRole("button", { name: "进入任务看板" });
    expect(boardLink).toHaveAttribute("title", "进入任务看板");
    expect(boardLink).toHaveAttribute("data-panel-board-link");
    expect(boardLink.querySelector("svg")).not.toBeNull();
    expect(boardLink.textContent).toBe("");
    expect(screen.queryByRole("button", { name: "返回指挥台" })).toBeNull();
    expect(screen.queryByText("进入任务看板")).toBeNull();
  });

  it("PT-F9 点面板上的看板图标：导航请求带任务号和「看板」；步骤会话里点了是 { taskId, view: \"board\" }", async () => {
    installBackend(invokeMock, { stepForSession: { "sess-step": makeStepInfo() } });
    const seen: CommandCenterNavDetail[] = [];
    const off = onCommandCenterNav((detail) => seen.push(detail));
    render(<CommandCenterStepPanelBody ctx={makeCtx("sess-step")} />);
    fireEvent.click(await screen.findByRole("button", { name: "进入任务看板" }));

    expect(seen).toEqual([{ taskId: "task-1", view: "board" }]);
    off();
  });

  it("PT-F10 步骤会话里有「进入主会话」：点了带任务号和「会话」页签（v0.10.2 需求15 第 6 条，E3）", async () => {
    installBackend(invokeMock, { stepForSession: { "sess-step": makeStepInfo() } });
    const seen: CommandCenterNavDetail[] = [];
    const off = onCommandCenterNav((detail) => seen.push(detail));
    render(<CommandCenterStepPanelBody ctx={makeCtx("sess-step")} />);
    const leadLink = await screen.findByRole("button", { name: "进入主会话" });
    expect(leadLink).toHaveAttribute("title", "进入主会话");
    expect(leadLink).toHaveAttribute("data-panel-lead-link");
    // 和「进入任务看板」并排。
    expect(screen.getByRole("button", { name: "进入任务看板" })).toBeInTheDocument();
    fireEvent.click(leadLink);
    expect(seen).toEqual([{ taskId: "task-1", view: "chat" }]);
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

  it("执行中的步骤行带呼吸点，其它状态没有；「本步骤」徽标同套（R25-6）", async () => {
    installBackend(invokeMock, {
      stepForSession: {
        // 步骤会话：正看的这一步在执行中；清单里第一步执行中、第二步排队中。
        "sess-step": makeStepInfo({
          step_status: "running",
          steps: [
            { ...makeStepInfo().steps[0], status: "running" },
            { ...makeStepInfo().steps[1], id: "task-1-s2x", position: 2, title: "接入登录页二", status: "queued", session_id: null },
          ],
        }),
      },
    });
    const { container } = render(<CommandCenterStepPanelBody ctx={makeCtx("sess-step")} />);
    expect(await screen.findByText("给登录页加验证码")).toBeInTheDocument();
    const rows = [...container.querySelectorAll("li")];
    const runningRow = rows.find((row) => row.textContent?.includes("写验证码组件")) as HTMLElement;
    expect(runningRow.querySelector("[data-running-pulse]")).not.toBeNull();
    const queuedRow = rows.find((row) => row.textContent?.includes("接入登录页二")) as HTMLElement;
    expect(queuedRow.querySelector("[data-running-pulse]")).toBeNull();
    // 「本步骤」块的状态徽标（StepStatusBadge）里也带同一枚点。
    const currentSection = screen.getByText("本步骤").closest("section") as HTMLElement;
    expect(currentSection.querySelector("[data-running-pulse]")).not.toBeNull();
  });

  it("点一步就进它的会话：带会话号的步骤都能点——包括在别的项目里的；没有会话号的不能点", async () => {
    const info = makeStepInfo({
      // 任务没有定格执行智能体、步骤也没记：进去时不带智能体（按会话区当前的那家）。
      executor_agent_id: null,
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

    const list = screen.getByRole("list");
    fireEvent.click(within(list).getByRole("button", { name: /步骤 2 · 接入登录页/ }));
    fireEvent.click(within(list).getByRole("button", { name: /步骤 3 · 别的项目/ }));
    expect(seen).toEqual([
      { projectPath: "D:\\work\\jishu-hub", sessionId: "sess-2", agentId: null },
      { projectPath: "D:\\work\\other", sessionId: "sess-3", agentId: null },
    ]);
    expect(within(list).queryByRole("button", { name: /步骤 4/ })).toBeNull();
    // 本步骤（当前会话）自己也列成了可点的行，但这里没有点它
    expect(within(list).getByRole("button", { name: /步骤 1 · 写验证码组件/ })).toBeInTheDocument();
    // 不再走会话上下文的切换命令（那条路切不了项目）。
    expect(ctx.switchSession).not.toHaveBeenCalled();
    off();
  });

  it("PT-F10 点一步带上这一步的执行智能体：步骤自己记了用它；没记的用任务定格的那家（终审 Z-P1-4）", async () => {
    // 执行者是别家智能体时，不带智能体进去 = 按会话区当前的那家去读，读出来是一段空会话。
    const info = makeStepInfo({
      executor_agent_id: "jishu-self",
      steps: [
        // 这一步记了自己的执行者：以它为准（哪怕和任务定格的不是同一家）。
        { ...makeStepInfo().steps[0], session_id: "sess-1", agent_id: "claude-code" },
        // 旧步骤没记执行者：用任务定格的那家，和看板「进入会话」、方案卡片同一条规则。
        { ...makeStepInfo().steps[1], status: "running", session_id: "sess-2", agent_id: null },
      ],
    });
    installBackend(invokeMock, { stepForSession: { "sess-step": info } });
    const seen: StepSessionNavDetail[] = [];
    const off = onStepSessionNav((detail) => seen.push(detail));
    render(<CommandCenterStepPanelBody ctx={makeCtx("sess-step")} />);
    await screen.findByText("给登录页加验证码");

    const list = screen.getByRole("list");
    fireEvent.click(within(list).getByRole("button", { name: /步骤 1 · 写验证码组件/ }));
    fireEvent.click(within(list).getByRole("button", { name: /步骤 2 · 接入登录页/ }));
    expect(seen).toEqual([
      { projectPath: "D:\\work\\jishu-hub", sessionId: "sess-1", agentId: "claude-code" },
      { projectPath: "D:\\work\\jishu-hub", sessionId: "sess-2", agentId: "jishu-self" },
    ]);
    off();
  });

  it("PT-F3 主会话里打开：任务名 + 全部步骤，没有「本步骤」；带会话号的行点了进它的会话，看板图标钮带着任务和「看板」", async () => {
    installBackend(invokeMock, {
      ...anotherTaskInTheArchive(),
      stepForSession: { "sess-lead": null },
      leadTaskForSession: { "sess-lead": makeLeadInfo() },
    });
    const seen: StepSessionNavDetail[] = [];
    const off = onStepSessionNav((detail) => seen.push(detail));
    const nav: CommandCenterNavDetail[] = [];
    const offNav = onCommandCenterNav((detail) => nav.push(detail));
    const { container } = render(<CommandCenterStepPanelBody ctx={makeCtx("sess-lead")} />);

    expect(await screen.findByText("给登录页加验证码")).toBeInTheDocument();
    expect(screen.getByText("全部步骤")).toBeInTheDocument();
    expect(screen.queryByText("本步骤")).toBeNull();
    expect(screen.queryByText("写验证码组件")).toBeNull();
    expect(
      container.querySelector('[data-panel="command-center-step"][data-panel-state="lead"][data-panel-role="lead"][data-panel-task="task-1"]'),
    ).not.toBeNull();
    // 同样只显示当前任务，不读清单。
    await flush();
    expect(screen.queryByText("另一个任务")).toBeNull();
    expect(argsOf(invokeMock, "command_center_list_tasks")).toEqual([]);

    // 点一步：进它的会话，带上任务定格的执行智能体（主会话里的面板同一条规则）。
    const list = screen.getByRole("list");
    fireEvent.click(within(list).getByRole("button", { name: /步骤 1 · 写验证码组件/ }));
    expect(seen).toEqual([{ projectPath: "D:\\work\\jishu-hub", sessionId: "sess-1", agentId: "jishu-self" }]);
    expect(within(list).queryByRole("button", { name: /步骤 2/ })).toBeNull();

    // 主会话里自己就是主会话：不出「进入主会话」那一枚（v0.10.2 需求15 第 6 条）。
    expect(screen.queryByRole("button", { name: "进入主会话" })).toBeNull();
    // 主会话里的面板也有同一个进看板的图标钮（PT-F9 的另一半）。
    const boardLink = screen.getByRole("button", { name: "进入任务看板" });
    expect(boardLink).toHaveAttribute("title", "进入任务看板");
    expect(boardLink.textContent).toBe("");
    fireEvent.click(boardLink);
    expect(nav).toEqual([{ taskId: "task-1", view: "board" }]);
    off();
    offNav();
  });

  it("PT-F5 从主会话切到普通会话：面板收起", async () => {
    installBackend(invokeMock, { stepForSession: { "sess-lead": null }, leadTaskForSession: { "sess-lead": makeLeadInfo() } });
    const ctxLead = makeCtx("sess-lead");
    const { rerender } = render(<CommandCenterStepPanelBody ctx={ctxLead} />);
    await screen.findByText("给登录页加验证码");
    expect(ctxLead.closePanel).not.toHaveBeenCalled();

    const ctxPlain = makeCtx("sess-plain");
    rerender(<CommandCenterStepPanelBody ctx={ctxPlain} />);
    await waitFor(() => expect(ctxPlain.closePanel).toHaveBeenCalledTimes(1));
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

  it("PT-F3 插件清单里的说明写上了主会话（用户：「主会话和步骤会话均能识别到当前任务情况」）", () => {
    const { descriptionKey, descriptionFallback } = commandCenterStepPanelPlugin;
    expect(descriptionFallback).toContain("主会话");
    expect(descriptionKey).toBe("commandCenter.stepSessionPanel.description");
  });
});
