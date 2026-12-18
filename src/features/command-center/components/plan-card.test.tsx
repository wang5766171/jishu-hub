/**
 * 会话里的方案卡片（v0.10.0 装包后第四轮反馈，用户：「方案应该在会话中直接渲染出来……用户可以在会话里
 * 直接确认方案没有问题，开始执行」。对应用例 CP-U2 ~ CP-U5；
 * 用户：「这个任务经过多次调整，但是会话中的卡片应该和右上角的任务卡片一致才对」「不留
 * 〔旧版〕」，对应用例 PC-G1 ~ PC-G3）。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import { CommandCenterPlanCard, CurrentPlanCard, LeadTaskContext, parsePlanCard, planCardStateOf } from "./plan-card";
import { formatRevisionTime, revisionWhoPhrase } from "./plan-revisions";
import { commandCenterPlanCardPlugin, PLAN_CARD_LANGUAGE } from "@/features/session-kernel/plugins/builtin/command-center-plan-card";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { onStepSessionNav } from "@/lib/command-center-nav";
import type { StepSessionNavDetail } from "@/lib/command-center-nav";
import { installBackend } from "../__fixtures__/mock-backend";
import { makeBatch, makeDetail, makePlanRevision, makePlanStep, makeStep, makeTask } from "../__fixtures__/test-data";
import i18n from "@/i18n";
import type { CommandCenterStep, TaskStatus } from "../types";

// 卡片里每一格都要「智能体显示名」那个钩子（use-agent-label：分步指定的「执行：X」、需求6 的「之前：A」都用它），它读
// @/agents 的上下文。这里的用例外面没有真的提供者（真钩子在 Provider 之外返回 null），换成固定的替身，用例自给自足。
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));

// v0.10.2 需求15：卡片上的版本行 / 调整记录读后端（plan-revisions.tsx），用夹具后端供数据。
const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));

const plan = (steps: Array<[id: string, title: string, deps?: string[]]>) => ({ title: "登录功能", steps: steps.map(([id, title, deps = []]) => ({ id, title, instruction: `执行：${title}`, project: "D:\\work\\jishu-hub", depends_on: deps })) });

const card = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ latest: true, batch_no: 1, reason: null, adjusted: false, plan: plan([["s1", "写接口"], ["s2", "写测试", ["s1"]]]), ...extra });

/** 任务当前的步骤（和代码块里那一版故意不一样：卡片要画的是这一份）。 */
const liveSteps = (): CommandCenterStep[] => [
  makeStep({ id: "task-1-s1", position: 1, title: "接口与测试", status: "completed", project_path: "D:\\work\\jishu-hub" }),
  makeStep({ id: "task-1-s2", position: 2, title: "登录页", status: "running", attention: "stuck", suspected_stuck: true }),
  makeStep({ id: "task-1-s3", position: 3, batch_no: 2, title: "收尾", status: "queued" }),
];

interface MountOptions {
  taskId?: string | null;
  status?: TaskStatus | null;
  /** `null` = 指挥台的数据层里没有这个任务的详情。 */
  steps?: CommandCenterStep[] | null;
  startTask?: ReturnType<typeof vi.fn>;
  latest?: boolean;
  /** 主会话的详情取得到（v0.10.2 需求15：消息里代码块那张不再画，末尾另有固定的一张）。 */
  detailReady?: boolean;
}

/** 夹具后端给这个任务的历次方案（默认两版：主智能体出的第 1 版、你追加的第 2 版）。 */
const T0 = 1_764_400_000_000;
const T1 = T0 + 3_600_000;
function fixtureRevisions() {
  return [
    makePlanRevision({ revision: 1, createdAt: T0, source: "initial", actor: "lead", summary: "出了方案，共 2 步" }),
    makePlanRevision({ revision: 2, createdAt: T1, source: "append", actor: "user", summary: "新增 1 步", reason: "把补文档加进去" }),
  ];
}

function mount(code: string, { taskId = "task-1", status = "confirming", steps = liveSteps(), startTask = vi.fn(async () => {}), latest = true, detailReady = false }: MountOptions = {}) {
  installBackend(invokeMock, {
    planRevisions: { "task-1": fixtureRevisions() },
    planRevisionPlan: () => [makePlanStep(), makePlanStep({ id: "d2", position: 2, title: "接入登录页" })],
  });
  const state = {
    startTask,
    agents: [],
    detail:
      taskId !== null && steps !== null
        ? makeDetail({
            task: makeTask({ id: taskId, status: status ?? undefined }),
            steps,
            batches: [makeBatch(), makeBatch({ no: 2 })],
          })
        : null,
  } as unknown as CommandCenterState;
  const shownCode = latest ? code : JSON.stringify({ ...JSON.parse(code), latest: false });
  const tree = (value: CommandCenterState, taskStatus: TaskStatus | null) => (
    <CommandCenterContext.Provider value={value}>
      <LeadTaskContext.Provider value={{ taskId, taskStatus: taskStatus, detailReady }}>
        <CommandCenterPlanCard code={shownCode} />
      </LeadTaskContext.Provider>
    </CommandCenterContext.Provider>
  );
  const view = render(tree(state, status));
  return {
    ...view,
    startTask,
    rerenderWith: (nextSteps: CommandCenterStep[], nextStatus: TaskStatus | null = status) =>
      view.rerender(tree({ ...state, detail: { ...state.detail!, steps: nextSteps } } as unknown as CommandCenterState, nextStatus)),
  };
}

describe("方案卡片：数据与状态", () => {
  it("parsePlanCard：认得出那份数据；不是 JSON / 没有 steps → null；缺字段给默认值", () => {
    const data = parsePlanCard(card({ reason: "先只做登录页", adjusted: true, batch_no: 2 }));
    expect(data).toMatchObject({ latest: true, batch_no: 2, reason: "先只做登录页", adjusted: true });
    expect(data?.plan.steps.map((s) => s.title)).toEqual(["写接口", "写测试"]);
    expect(data?.plan.steps[1]?.depends_on).toEqual(["s1"]);
    expect(parsePlanCard("not json")).toBeNull();
    expect(parsePlanCard("{}")).toBeNull();
    expect(parsePlanCard(JSON.stringify({ plan: { steps: "x" } }))).toBeNull();
    expect(parsePlanCard(JSON.stringify({ plan: { steps: [{ bogus: 1 }] } }))?.plan.steps[0]).toMatchObject({ id: "", title: "", depends_on: [] });
  });

  it("planCardStateOf：跟着任务状态走", () => {
    expect(planCardStateOf("confirming")).toBe("awaiting");
    expect(planCardStateOf("dispatching")).toBe("adjusting");
    expect(planCardStateOf("pending")).toBe("adjusting");
    expect(planCardStateOf("active")).toBe("running");
    expect(planCardStateOf("attention")).toBe("running");
    expect(planCardStateOf("done")).toBe("done");
    expect(planCardStateOf("cancelled")).toBe("cancelled");
    expect(planCardStateOf(null)).toBe("adjusting");
  });
});

describe("方案卡片：画出来什么", () => {
  it("PC-G1 画的是任务当前的步骤：序号、标题、状态和右上角「任务」面板同一套说法；不是代码块里落地那一版", () => {
    mount(card());
    const section = screen.getByRole("region", { name: "分派方案" });
    expect(section).toHaveAttribute("data-plan-card-latest", "true");
    expect(section).toHaveAttribute("data-plan-card-state", "awaiting");
    // 和 step-session-panel 同一个写法：「步骤 N · 标题」+ 状态文字。
    expect(section).toHaveTextContent("步骤 1 · 接口与测试");
    expect(section).toHaveTextContent("已完成");
    expect(section).toHaveTextContent("步骤 2 · 登录页");
    expect(section).toHaveTextContent("进行中");
    expect(section).toHaveTextContent("步骤 3 · 收尾");
    expect(section).toHaveTextContent("排队中");
    expect(section).toHaveTextContent("共 3 步");
    // 代码块那一版里的步骤不出现：卡片不画快照。
    expect(section).not.toHaveTextContent("写接口");
    expect(section).not.toHaveTextContent("写测试");
    expect(section).not.toHaveTextContent("步骤说明");
  });

  it("PC-G1 方案调整后（删一步、加一步）卡片跟着变——不用等会话重读", () => {
    const { rerenderWith } = mount(card({ adjusted: true }));
    expect(screen.getByRole("region", { name: "调整后的方案" })).toHaveTextContent("步骤 3 · 收尾");
    rerenderWith(
      [
        liveSteps()[0]!,
        makeStep({ id: "task-1-s9", position: 2, title: "补一份说明", status: "queued", attention: "none", suspected_stuck: false }),
      ],
      "confirming",
    );
    const section = screen.getByRole("region", { name: "调整后的方案" });
    expect(section).toHaveTextContent("步骤 2 · 补一份说明");
    expect(section).toHaveTextContent("共 2 步");
    expect(section).not.toHaveTextContent("收尾");
  });

  it("PC-G2 旧版方案不留卡片", () => {
    const { container } = mount(card(), { latest: false });
    expect(container.querySelector("[data-plan-card]")).toBeNull();
  });

  it("PC-G3 卡片有宽度上限、步骤多列（列数跟卡片自己的宽度走：窄一列、宽两三列）", () => {
    mount(card());
    const section = screen.getByRole("region", { name: "分派方案" });
    expect(section.className.split(/\s+/)).toEqual(expect.arrayContaining(["max-w-5xl", "w-full", "@container"]));
    const grid = section.querySelector("[data-plan-card-steps]") as HTMLElement;
    expect(grid.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["grid", "grid-cols-1", "@3xl:grid-cols-2", "@4xl:grid-cols-3"]),
    );
  });

  it("多个批次：批次之间有一行「第 N 批」（和「任务」面板同一个规矩）", () => {
    mount(card({ batch_no: 2 }));
    const section = screen.getByRole("region", { name: "第 2 批方案" });
    const labels = [...section.querySelectorAll("[data-plan-card-batch]")].map((node) => [
      node.getAttribute("data-plan-card-batch"),
      node.textContent,
    ]);
    expect(labels).toEqual([
      ["1", "第 1 批"],
      ["2", "第 2 批"],
    ]);
  });

  it("CP-U2 待确认方案：有「开始执行」，点了调用 startTask", () => {
    const { startTask } = mount(card());
    const section = screen.getByRole("region", { name: "分派方案" });
    const start = screen.getByRole("button", { name: "开始执行" });
    expect(section).toHaveTextContent("想调整就直接在下面说");
    fireEvent.click(start);
    expect(startTask).toHaveBeenCalledWith("task-1");
  });

  it("CP-U3 跟着任务状态：分派中 → 正在调整；进行中 → 已开始执行；已完成 / 已取消各写对应的话；都没有开始执行", () => {
    const cases: Array<[TaskStatus, string, string]> = [
      ["dispatching", "adjusting", "主智能体正在调整方案…"],
      ["active", "running", "已开始执行"],
      ["attention", "running", "已开始执行"],
      ["done", "done", "已执行完"],
      ["cancelled", "cancelled", "已取消"],
    ];
    for (const [status, state, text] of cases) {
      const view = mount(card(), { status });
      const section = screen.getByRole("region", { name: "分派方案" });
      expect(section).toHaveAttribute("data-plan-card-state", state);
      expect(section).toHaveTextContent(text);
      expect(screen.queryByRole("button", { name: "开始执行" })).toBeNull();
      view.unmount();
    }
  });

  it("CP-U4 调整后的方案：标题「调整后的方案」（不重复人自己那句要求）；第 2 批起标题带批次", () => {
    const first = mount(card({ adjusted: true, reason: "先只做登录页" }));
    const section = screen.getByRole("region", { name: "调整后的方案" });
    expect(section).not.toHaveTextContent("先只做登录页");
    first.unmount();
    mount(card({ batch_no: 2 }));
    expect(screen.getByRole("region", { name: "第 2 批方案" })).toBeInTheDocument();
  });

  it("不在任务里（没有任务号）：不画开始执行，也不报任务状态", () => {
    mount(card(), { taskId: null, status: null, steps: null });
    const section = screen.getByRole("region", { name: "分派方案" });
    expect(screen.queryByRole("button", { name: "开始执行" })).toBeNull();
    expect(section).not.toHaveTextContent("正在调整");
    expect(section.querySelector("[data-plan-card-step]")).toBeNull();
  });

  it("代码认不出来：画出失败态——一句说明 + 可展开的原文，不是只有一个角标的空壳（v0.10.1 需求1 A2-3）", () => {
    const { container } = mount("这不是一份方案");
    const broken = container.querySelector("[data-plan-card-broken]") as HTMLElement;
    expect(broken).not.toBeNull();
    expect(broken).toHaveTextContent("这张方案卡片的内容读不出来");
    // 原文默认收着，展开才看；收着的时候内容也在页面里
    const details = broken.querySelector("details") as HTMLDetailsElement;
    expect(details).not.toHaveAttribute("open");
    expect(details.querySelector("summary")?.textContent).toBe("查看原文");
    expect(details.querySelector("pre")?.textContent).toBe("这不是一份方案");
    expect(container.querySelector("[data-plan-card]")).toBeNull();
  });

  it("内容是 JSON 但没有步骤列表：也是失败态", () => {
    const code = JSON.stringify({ latest: true, batch_no: 1, plan: { title: "没有步骤" } });
    const { container } = mount(code);
    expect(container.querySelector("[data-plan-card-broken]")).not.toBeNull();
    expect(container.querySelector("[data-plan-card-broken] pre")?.textContent).toBe(code);
    expect(container.querySelector("[data-plan-card]")).toBeNull();
  });

  it("在指挥台页面之外渲染（没有指挥台的 Provider）：不抛错——收口批二轮评审 P1-1", () => {
    // 方案卡片是会话插件：普通会话里只要出现 ```jishu-plan 块就会渲染它，那时没有指挥台的 Provider
    expect(() => render(<CommandCenterPlanCard code={card()} />)).not.toThrow();
    expect(screen.getByRole("region", { name: "分派方案" })).toBeInTheDocument();
    expect(() => render(<CommandCenterPlanCard code="not a plan" />)).not.toThrow();
  });
});

describe("方案卡片：点一步进它的会话（v0.10.0 需求2 装包后第九轮反馈，用户：「方案卡片，会话里的方案卡片，支持点击快速进入步骤会话」）", () => {
  it("PT-F6 带会话号的步骤是按钮，点了发「进入步骤会话」（带步骤所在项目、会话号、执行智能体）；没有会话号的步骤不是按钮", () => {
    const seen: StepSessionNavDetail[] = [];
    const off = onStepSessionNav((detail) => seen.push(detail));
    mount(card(), {
      status: "active",
      steps: [
        makeStep({ id: "task-1-s1", position: 1, title: "接口与测试", status: "completed", session_id: "sess-1", project_path: "D:\\work\\alpha" }),
        makeStep({ id: "task-1-s2", position: 2, title: "登录页", status: "running", session_id: "sess-2", agent_id: "claude_code" }),
        makeStep({ id: "task-1-s3", position: 3, title: "收尾", status: "queued", session_id: null }),
      ],
    });
    const section = screen.getByRole("region", { name: "分派方案" });
    const first = section.querySelector('[data-plan-card-step="task-1-s1"]');
    expect(first?.tagName).toBe("BUTTON");
    expect(first).toHaveAttribute("data-plan-card-step-link");
    expect(first).toHaveAttribute("title", "进入会话");
    fireEvent.click(first!);
    fireEvent.click(section.querySelector('[data-plan-card-step="task-1-s2"]')!);
    // 步骤没单独指定智能体 → 任务的执行智能体（夹具里是 jishu-self）；单独指定了就用它自己的。
    expect(seen).toEqual([
      { projectPath: "D:\\work\\alpha", sessionId: "sess-1", agentId: "jishu-self" },
      { projectPath: "D:\\work\\jishu-hub", sessionId: "sess-2", agentId: "claude_code" },
    ]);
    // 还没有会话的步骤：照旧只是一块文字，点了没反应。
    const pending = section.querySelector('[data-plan-card-step="task-1-s3"]');
    expect(pending?.tagName).toBe("DIV");
    expect(pending).not.toHaveAttribute("data-plan-card-step-link");
    fireEvent.click(pending!);
    expect(seen).toHaveLength(2);
    off();
  });
});

describe("方案卡片是会话插件（CP-U5）", () => {
  it("描述符：接管代码块语言 jishu-plan；内容件在指挥台目录；注册表里有它", () => {
    expect(PLAN_CARD_LANGUAGE).toBe("jishu-plan");
    expect(commandCenterPlanCardPlugin.id).toBe("session.command-center-plan-card");
    expect(commandCenterPlanCardPlugin.mounts).toHaveLength(1);
    expect(commandCenterPlanCardPlugin.mounts[0]).toMatchObject({ kind: "block-renderer", matching: "code", languages: ["jishu-plan"] });
    expect(commandCenterPlanCardPlugin.mounts[0]).toHaveProperty("Component", CommandCenterPlanCard);
    expect(listSessionPlugins().some((p) => p.id === "session.command-center-plan-card")).toBe(true);
  });
});

// ── v0.10.2 需求15 第 7 条：卡片固定在主会话末尾；版本行 + 调整记录 ──────────

describe("主会话末尾固定的当前方案卡（CurrentPlanCard）", () => {
  function mountCurrent({
    taskId = "task-1",
    status = "active",
    steps = liveSteps(),
    revisions = fixtureRevisions(),
    planRevisionPlan,
    lastPlanIssue = null,
  }: {
    taskId?: string;
    status?: TaskStatus;
    steps?: CommandCenterStep[] | null;
    revisions?: ReturnType<typeof fixtureRevisions> | null;
    planRevisionPlan?: () => ReturnType<typeof makePlanStep>[];
    lastPlanIssue?: { text: string; at: number } | null;
  } = {}) {
    installBackend(invokeMock, {
      planRevisions: revisions === null ? {} : { [taskId]: revisions },
      planRevisionPlan: planRevisionPlan ?? (() => [makePlanStep(), makePlanStep({ id: "d2", position: 2, title: "接入登录页" })]),
    });
    const state = {
      startTask: vi.fn(async () => {}),
      // v0.10.2 需求15：卡片上的「…」和追加表单要的几样（编辑表单的项目清单、直接调整的动作）。
      projects: [],
      projectLabel: () => null,
      updateStep: vi.fn(async () => {}),
      moveStep: vi.fn(async () => {}),
      removeStep: vi.fn(async () => {}),
      holdStep: vi.fn(async () => {}),
      releaseStep: vi.fn(async () => {}),
      agents: [],
      detail:
        steps !== null
          ? makeDetail({ task: makeTask({ id: taskId, status, plan_revision: 2, last_plan_issue: lastPlanIssue }), steps, batches: [makeBatch(), makeBatch({ no: 2 })] })
          : null,
    } as unknown as CommandCenterState;
    const view = render(
      <CommandCenterContext.Provider value={state}>
        <LeadTaskContext.Provider value={{ taskId, taskStatus: status, detailReady: true }}>
          <CurrentPlanCard taskId={taskId} />
        </LeadTaskContext.Provider>
      </CommandCenterContext.Provider>,
    );
    return { ...view, state };
  }

  it("画任务当前的步骤（活的）：序号、状态和代码块那张同一套；第 2 版起标题写「调整后的方案」", () => {
    mountCurrent();
    const section = screen.getByRole("region", { name: "调整后的方案" });
    expect(section).toHaveAttribute("data-plan-card-latest", "true");
    expect(section).toHaveAttribute("data-plan-card-state", "running");
    expect(section).toHaveTextContent("步骤 1 · 接口与测试");
    expect(section).toHaveTextContent("步骤 3 · 收尾");
    expect(section).toHaveTextContent("共 3 步");
  });

  it("标题下有版本行「第 N 版 · 时间 · 谁改的」，旁边折叠的「调整记录」：每次一条（时间、谁改的、一句话），点开看那一版的完整方案（只读）", async () => {
    mountCurrent();
    const section = screen.getByRole("region", { name: "调整后的方案" });
    const line = section.querySelector("[data-plan-card-revision]") as HTMLElement;
    // 历次方案是异步读的：先落「第 2 版」，读到后补上时间与谁改的。
    await waitFor(() => expect(line).toHaveTextContent(`第 2 版 · ${formatRevisionTime(T1)} · 你追加的`));
    const details = section.querySelector("[data-plan-revisions]") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    fireEvent.click(details.querySelector("summary")!);
    // 两条记录：旧前新后；每条是「时间 · 谁改的 · 一句话」。
    const entries = [...section.querySelectorAll("[data-plan-revision]")].map((node) => node.getAttribute("data-plan-revision"));
    expect(entries).toEqual(["1", "2"]);
    const entryText = (revision: string) => section.querySelector(`[data-plan-revision="${revision}"] button`)?.textContent ?? "";
    expect(entryText("1")).toContain(formatRevisionTime(T0));
    expect(entryText("1")).toContain("主智能体出的方案");
    expect(entryText("1")).toContain("出了方案，共 2 步");
    expect(entryText("2")).toContain(formatRevisionTime(T1));
    expect(entryText("2")).toContain("你追加的");
    expect(entryText("2")).toContain("新增 1 步");
    // 点开第 1 版：读那一版的完整方案（只读）。
    fireEvent.click(section.querySelector('[data-plan-revision="1"] button')!);
    const plan = await waitFor(() => {
      const node = section.querySelector("[data-plan-revision-plan='1']");
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(plan.textContent).toContain("步骤 1 · 写验证码组件");
    expect(plan.textContent).toContain("步骤 2 · 接入登录页");
  });

  it("历次方案读不到（后端还没有这一条命令）：版本行只写「第 N 版」，不报错", () => {
    mountCurrent({ revisions: null });
    const section = screen.getByRole("region", { name: "调整后的方案" });
    expect(section.querySelector("[data-plan-card-revision]")).toHaveTextContent("第 2 版");
    expect(section.querySelector("[data-plan-revisions]")).toBeNull();
  });

  it("还没有方案（步骤数为 0）不画；详情取不到也不画", () => {
    const empty = mountCurrent({ steps: [] });
    expect(empty.container.querySelector("[data-plan-card]")).toBeNull();
    empty.unmount();
    const gone = mountCurrent({ steps: null });
    expect(gone.container.querySelector("[data-plan-card]")).toBeNull();
  });

  it("主会话详情取得到时，消息里 jishu-plan 代码块渲染的那张不再重复出现；取不到照旧画", () => {
    // 详情取得到（detailReady）：代码块那张不画——末尾固定的一张已经在了。
    const hidden = mount(card(), { detailReady: true });
    expect(hidden.container.querySelector("[data-plan-card]")).toBeNull();
    hidden.unmount();
    // 详情取不到（任务已删、或不在指挥台里）：照旧按代码块画。
    const shown = mount(card(), { detailReady: false });
    expect(shown.container.querySelector("[data-plan-card]")).not.toBeNull();
  });

  it("卡片上的直接调整（v0.10.2 需求15 第 2、4 条）：可调步骤的格子右上角有「…」，编辑表单画在那一格下面；卡片底部有「＋ 追加步骤」", () => {
    const steps = [
      makeStep({ id: "task-1-q", position: 1, title: "排队中的一步", status: "queued", session_id: null }),
      makeStep({ id: "task-1-r", position: 2, title: "正在跑的一步", status: "running", session_id: "sess-r" }),
    ];
    mountCurrent({ steps });
    const section = screen.getByRole("region", { name: "调整后的方案" });
    // 排队中的一步有「…」（画在格子右上角）；执行中的一步没有。
    expect(section.querySelector('[data-step-adjust="task-1-q"] [data-step-more]')).not.toBeNull();
    expect(section.querySelector('[data-step-adjust="task-1-r"] [data-step-more]')).toBeNull();
    // 「…」里点编辑：表单出现在那一格的下面（占一整行）。
    fireEvent.click(section.querySelector('[data-step-adjust="task-1-q"] [data-step-more]') as HTMLElement);
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑" }));
    const editor = section.querySelector('[data-step-editor="edit"]');
    expect(editor).not.toBeNull();
    expect(editor?.textContent).toContain("接在哪一步后面");
    // 卡片底部：「＋ 追加步骤」。
    expect(screen.getByRole("button", { name: "＋ 追加步骤" })).toBeInTheDocument();
  });

  it("上次的调整没成功（v0.10.2 需求15 批次02 17.3）：卡片上显示同一句；清空后不显示", () => {
    const withIssue = mountCurrent({ lastPlanIssue: { text: "等待分派者回应超时，方案没有改动。", at: 1 } });
    const section = screen.getByRole("region", { name: "调整后的方案" });
    expect(section.querySelector("[data-plan-card-issue]")).toHaveTextContent(
      "上次的调整没有成功：等待分派者回应超时，方案没有改动。",
    );
    withIssue.unmount();

    mountCurrent({});
    const plain = screen.getByRole("region", { name: "调整后的方案" });
    expect(plain.querySelector("[data-plan-card-issue]")).toBeNull();
  });
});

describe("修订记录的文案（纯函数）", () => {
  it("formatRevisionTime：MM-DD HH:mm（「12-18 00:04」这个样子）", () => {
    const at = new Date(2026, 11, 18, 0, 4).getTime();
    expect(formatRevisionTime(at)).toBe("12-18 00:04");
    expect(formatRevisionTime(0)).toBe("");
  });

  it("revisionWhoPhrase：谁 + 哪种改动（「你追加的」「主智能体调整的」）", async () => {
    await i18n.changeLanguage("zh");
    const t = (key: string, options?: Record<string, string>) => i18n.t(key, options);
    expect(revisionWhoPhrase(t, makePlanRevision({ actor: "user", source: "append" }))).toBe("你追加的");
    expect(revisionWhoPhrase(t, makePlanRevision({ actor: "lead", source: "lead_replan" }))).toBe("主智能体调整的");
    expect(revisionWhoPhrase(t, makePlanRevision({ actor: "system", source: "upgrade" }))).toBe("系统重排的");
  });
});
