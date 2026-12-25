/**
 * 会话里的方案卡片（v0.10.0 装包后第四轮反馈，用户：「方案应该在会话中直接渲染出来……用户可以在会话里
 * 直接确认方案没有问题，开始执行」。对应用例 CP-U2 ~ CP-U5；
 * 用户：「这个任务经过多次调整，但是会话中的卡片应该和右上角的任务卡片一致才对」「不留
 * 〔旧版〕」，对应用例 PC-G1 ~ PC-G3）。
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetBatchCollapseForTests } from "../batch-collapse";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import { CommandCenterPlanCard, LeadTaskContext, PlanCardBody, parsePlanCard, planCardStateOf } from "./plan-card";
import { formatRevisionTime, revisionWhoPhrase } from "./plan-revisions";
import { commandCenterPlanCardPlugin, PLAN_CARD_LANGUAGE } from "@/features/session-kernel/plugins/builtin/command-center-plan-card";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { onStepSessionNav } from "@/lib/command-center-nav";
import type { StepSessionNavDetail } from "@/lib/command-center-nav";
import { installBackend } from "../__fixtures__/mock-backend";
import { makeBatch, makeDetail, makePlanRevision, makePlanStep, makeStep, makeTask, sampleAgents } from "../__fixtures__/test-data";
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
// 两栏的候选里画智能体头像（批次03 起每张卡都有这两栏）：真的 AgentLogo 要主题提供者。
vi.mock("@/agents/AgentLogo", () => ({
  AgentLogo: ({ agentId }: { agentId: string }) => <span data-agent-logo={agentId} />,
}));

const plan = (steps: Array<[id: string, title: string, deps?: string[]]>) => ({ title: "登录功能", steps: steps.map(([id, title, deps = []]) => ({ id, title, instruction: `执行：${title}`, project: "D:\\work\\jishu-hub", depends_on: deps })) });

const card = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ latest: true, batch_no: 1, reason: null, adjusted: false, plan: plan([["s1", "写接口"], ["s2", "写测试", ["s1"]]]), ...extra });

afterEach(() => resetBatchCollapseForTests());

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
    makePlanRevision({ revision: 1, created_at: T0, source: "initial", actor: "lead", summary: "出了方案，共 2 步" }),
    makePlanRevision({ revision: 2, created_at: T1, source: "append", actor: "user", summary: "新增 1 步", reason: "把补文档加进去" }),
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
    // 头部是统一进度串（R25C-6）：liveSteps = 1 完成 + 1 进行中（带注意标记）+ 1 排队。
    expect(section).toHaveTextContent("1/3 · 进行中 1 · 排队 1 · 需要你处理 1");
    expect(section).not.toHaveTextContent("共 3 步");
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
    // 1 完成 + 1 排队：统一进度串（R25C-6）。
    expect(section).toHaveTextContent("1/2 · 排队 1");
    expect(section).not.toHaveTextContent("收尾");
  });

  it("PC-G2 旧版方案不留卡片", () => {
    const { container } = mount(card(), { latest: false });
    expect(container.querySelector("[data-plan-card]")).toBeNull();
  });

  it("PC-G3 卡片占满胶囊面板、步骤多列（列数跟卡片自己的宽度走：窄一列、宽两三列）", () => {
    mount(card());
    const section = screen.getByRole("region", { name: "分派方案" });
    expect(section.className.split(/\s+/)).toEqual(expect.arrayContaining(["flex", "w-full", "flex-col", "@container"]));
    const grid = section.querySelector("[data-plan-card-steps]") as HTMLElement;
    expect(grid.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["grid", "grid-cols-1", "@2xl:grid-cols-2", "@4xl:grid-cols-3"]),
    );
  });

  it("多个批次：批次之间有一行「第 N 批」（和「任务」面板同一个规矩；批次行可折叠、带步数，需求25）", () => {
    mount(card({ batch_no: 2 }));
    const section = screen.getByRole("region", { name: "第 2 批方案" });
    const rows = [...section.querySelectorAll("[data-plan-card-batch-toggle]")].map((node) => {
      const button = node as HTMLElement;
      return [
        button.getAttribute("data-plan-card-batch"),
        within(button).getByText(/第 \d+ 批/).textContent,
        within(button).getByText(/\d+ 步/).textContent,
        button.getAttribute("aria-expanded"),
      ];
    });
    // 两批都带着未完成的步骤（执行中 / 排队中）：都默认展开；执行中的步骤带呼吸点，排队中没有。
    expect(rows).toEqual([
      ["1", "第 1 批", "2 步", "true"],
      ["2", "第 2 批", "1 步", "true"],
    ]);
    const runningTile = section.querySelector('[data-plan-card-step="task-1-s2"]') as HTMLElement;
    expect(runningTile.querySelector("[data-running-pulse]")).not.toBeNull();
    const queuedTile = section.querySelector('[data-plan-card-step="task-1-s3"]') as HTMLElement;
    expect(queuedTile).not.toBeNull();
    expect(queuedTile.querySelector("[data-running-pulse]")).toBeNull();
  });

  it("全部完成的批次默认收起：只留批次行，点开见步骤卡；进行中的批次照旧展开（R25-4）", () => {
    const doneSteps = (): CommandCenterStep[] => [
      makeStep({ id: "task-1-s1", position: 1, title: "接口与测试", status: "completed", project_path: "D:\\work\\jishu-hub" }),
      makeStep({ id: "task-1-s2", position: 2, batch_no: 2, title: "登录页", status: "running" }),
    ];
    mount(card({ batch_no: 2 }), { status: "active", steps: doneSteps() });
    const section = screen.getByRole("region", { name: "第 2 批方案" });
    const firstRow = section.querySelector('[data-plan-card-batch-toggle="1"]') as HTMLElement;
    expect(firstRow).toHaveAttribute("aria-expanded", "false");
    expect(section.querySelector('[data-plan-card-step="task-1-s1"]')).toBeNull();
    // 第 2 批有执行中的步骤：默认展开，步骤卡在。
    expect(section.querySelector('[data-plan-card-batch-toggle="2"]')).toHaveAttribute("aria-expanded", "true");
    expect(section.querySelector('[data-plan-card-step="task-1-s2"]')).not.toBeNull();
    // 点开第 1 批：步骤卡出现，再点收起。
    fireEvent.click(firstRow);
    expect(firstRow).toHaveAttribute("aria-expanded", "true");
    expect(section.querySelector('[data-plan-card-step="task-1-s1"]')).not.toBeNull();
    fireEvent.click(firstRow);
    expect(section.querySelector('[data-plan-card-step="task-1-s1"]')).toBeNull();
  });

  it("全部批次都完成：最后一批默认展开、其余照旧收起；手动收起最后一批能记住（R25B-4，批次02）", () => {
    const allDoneSteps = (): CommandCenterStep[] => [
      makeStep({ id: "task-1-s1", position: 1, title: "接口与测试", status: "completed", project_path: "D:\\work\\jishu-hub" }),
      makeStep({ id: "task-1-b2-s1", position: 2, batch_no: 2, title: "登录页", status: "completed", project_path: "D:\\work\\jishu-hub" }),
    ];
    mount(card({ batch_no: 2 }), { status: "done", steps: allDoneSteps() });
    const section = screen.getByRole("region", { name: "第 2 批方案" });
    const firstRow = section.querySelector('[data-plan-card-batch-toggle="1"]') as HTMLElement;
    const lastRow = section.querySelector('[data-plan-card-batch-toggle="2"]') as HTMLElement;
    // 全部完成：第 1 批照批次01 收起；最后一批（第 2 批）默认展开，最后的结果不收掉。
    expect(firstRow).toHaveAttribute("aria-expanded", "false");
    expect(section.querySelector('[data-plan-card-step="task-1-s1"]')).toBeNull();
    expect(lastRow).toHaveAttribute("aria-expanded", "true");
    expect(section.querySelector('[data-plan-card-step="task-1-b2-s1"]')).not.toBeNull();
    // 手动收起最后一批：能记住（记忆优先于默认）。
    fireEvent.click(lastRow);
    expect(lastRow).toHaveAttribute("aria-expanded", "false");
    expect(section.querySelector('[data-plan-card-step="task-1-b2-s1"]')).toBeNull();
    // 第 1 批不受影响。
    expect(firstRow).toHaveAttribute("aria-expanded", "false");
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

  it("主会话详情取得到时，消息里 jishu-plan 代码块渲染的那张不再重复出现（胶囊里另有一张）；取不到照旧画", () => {
    // 详情取得到（detailReady）：代码块那张不画——输入框上方的胶囊里已经有一张。
    const hidden = mount(card(), { detailReady: true });
    expect(hidden.container.querySelector("[data-plan-card]")).toBeNull();
    hidden.unmount();
    // 详情取不到（任务已删、或不在指挥台里）：照旧按代码块画。
    const shown = mount(card(), { detailReady: false });
    expect(shown.container.querySelector("[data-plan-card]")).not.toBeNull();
  });
});

describe("方案卡片：点一步进它的会话（v0.10.0 需求2 装包后第九轮反馈，用户：「方案卡片，会话里的方案卡片，支持点击快速进入步骤会话」）", () => {
  it("PT-F6 带会话号的步骤，头部那一段是按钮，点了发「进入步骤会话」（带步骤所在项目、会话号、执行智能体）；没有会话号的步骤没有按钮", () => {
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
    // 步骤那一格是卡（两栏和「…」是按钮，包不进按钮里）：进会话的点头部那一段（批次03 起）。
    const firstTile = section.querySelector('[data-plan-card-step="task-1-s1"]');
    expect(firstTile?.tagName).toBe("DIV");
    const first = firstTile?.querySelector("button");
    expect(first).toHaveAttribute("data-plan-card-step-link", "task-1-s1");
    expect(first).toHaveAttribute("title", "进入会话");
    fireEvent.click(first!);
    fireEvent.click(section.querySelector('[data-plan-card-step="task-1-s2"] button')!);
    // 步骤没单独指定智能体 → 任务的执行智能体（夹具里是 jishu-self）；单独指定了就用它自己的。
    expect(seen).toEqual([
      { projectPath: "D:\\work\\alpha", sessionId: "sess-1", agentId: "jishu-self" },
      { projectPath: "D:\\work\\jishu-hub", sessionId: "sess-2", agentId: "claude_code" },
    ]);
    // 还没有会话的步骤：没有进会话的那一段，点了没反应。
    const pending = section.querySelector('[data-plan-card-step="task-1-s3"]');
    expect(pending?.querySelector("[data-plan-card-step-link]")).toBeNull();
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

// ── v0.10.2 需求15 批次03：方案卡的身体（胶囊展开的面板里画的就是它）──────────

describe("方案卡的身体（PlanCardBody，胶囊展开的面板里画的就是它）", () => {
  interface BodyOptions {
    taskId?: string;
    status?: TaskStatus;
    steps?: CommandCenterStep[] | null;
    task?: ReturnType<typeof makeTask>;
    revisions?: ReturnType<typeof fixtureRevisions> | null;
    lastPlanIssue?: { text: string; at: number } | null;
    setStepAgent?: ReturnType<typeof vi.fn>;
  }

  function mountBody({
    taskId = "task-1",
    status = "active",
    steps = liveSteps(),
    task,
    revisions = fixtureRevisions(),
    lastPlanIssue = null,
    setStepAgent = vi.fn(async () => {}),
  }: BodyOptions = {}) {
    installBackend(invokeMock, {
      planRevisions: revisions === null ? {} : { [taskId]: revisions },
      planRevisionPlan: () => [makePlanStep(), makePlanStep({ id: "d2", position: 2, title: "接入登录页" })],
    });
    const state = {
      startTask: vi.fn(async () => {}),
      setStepAgent,
      // v0.10.2 需求15：卡片上的「…」和追加表单要的几样（编辑表单的项目清单、直接调整的动作）。
      projects: [],
      projectLabel: () => null,
      updateStep: vi.fn(async () => {}),
      moveStep: vi.fn(async () => {}),
      removeStep: vi.fn(async () => {}),
      holdStep: vi.fn(async () => {}),
      releaseStep: vi.fn(async () => {}),
      agents: sampleAgents(),
      detail:
        steps !== null
          ? makeDetail({
              task: task ?? makeTask({ id: taskId, status, plan_revision: 2, last_plan_issue: lastPlanIssue }),
              steps,
              batches: [makeBatch(), makeBatch({ no: 2 })],
            })
          : null,
    } as unknown as CommandCenterState;
    const tree = (value: CommandCenterState, taskStatus: TaskStatus) => (
      <CommandCenterContext.Provider value={value}>
        <LeadTaskContext.Provider value={{ taskId, taskStatus, detailReady: true }}>
          <PlanCardBody title="调整后的方案" />
        </LeadTaskContext.Provider>
      </CommandCenterContext.Provider>
    );
    const view = render(tree(state, status));
    return {
      ...view,
      state,
      rerenderWith: (next: { steps?: CommandCenterStep[]; task?: ReturnType<typeof makeTask>; status?: TaskStatus }) =>
        view.rerender(
          tree(
            {
              ...state,
              detail:
                next.steps !== undefined || next.task !== undefined
                  ? { ...(state.detail ?? makeDetail()), steps: next.steps ?? state.detail?.steps ?? [], task: next.task ?? state.detail?.task }
                  : state.detail,
            } as unknown as CommandCenterState,
            next.status ?? status,
          ),
        ),
    };
  }

  it("画任务当前的步骤（活的）：序号、状态和代码块那张同一套；头部是统一进度串（R25C-6，原「共 N 步」）", () => {
    mountBody({});
    const section = screen.getByRole("region", { name: "调整后的方案" });
    expect(section).toHaveAttribute("data-plan-card-latest", "true");
    expect(section).toHaveAttribute("data-plan-card-state", "running");
    expect(section).toHaveTextContent("步骤 1 · 接口与测试");
    expect(section).toHaveTextContent("步骤 3 · 收尾");
    // 胶囊收起行同源同串（批次03）：跳过算了结、状态数列全；liveSteps = 1 完成 + 1 进行中（带注意标记）+ 1 排队。
    expect(section).toHaveTextContent("1/3 · 进行中 1 · 排队 1 · 需要你处理 1");
  });

  it("标题下有版本行「第 N 版 · 时间 · 谁改的」，旁边折叠的「调整记录」：每次一条（时间、谁改的、一句话），点开看那一版的完整方案（只读）", async () => {
    mountBody({});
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
    mountBody({ revisions: null });
    const section = screen.getByRole("region", { name: "调整后的方案" });
    expect(section.querySelector("[data-plan-card-revision]")).toHaveTextContent("第 2 版");
    expect(section.querySelector("[data-plan-revisions]")).toBeNull();
  });

  it("上次的调整没成功（v0.10.2 需求15 批次02 17.3）：卡片上显示同一句；清空后不显示", () => {
    const withIssue = mountBody({ lastPlanIssue: { text: "等待分派者回应超时，方案没有改动。", at: 1 } });
    const section = screen.getByRole("region", { name: "调整后的方案" });
    expect(section.querySelector("[data-plan-card-issue]")).toHaveTextContent(
      "上次的调整没有成功：等待分派者回应超时，方案没有改动。",
    );
    withIssue.unmount();

    mountBody({});
    const plain = screen.getByRole("region", { name: "调整后的方案" });
    expect(plain.querySelector("[data-plan-card-issue]")).toBeNull();
  });

  it("卡片上的直接调整（v0.10.2 需求15 第 2、4 条）：可调步骤的卡右下角有「…」，编辑表单画在那一步的下面；卡片底部有「追加步骤」（加号由图标承担）", () => {
    const steps = [
      makeStep({ id: "task-1-q", position: 1, title: "排队中的一步", status: "queued", session_id: null }),
      makeStep({ id: "task-1-r", position: 2, title: "正在跑的一步", status: "running", session_id: "sess-r" }),
    ];
    mountBody({ steps });
    const section = screen.getByRole("region", { name: "调整后的方案" });
    // 排队中的一步有「…」（在那一格里，右下角）；执行中的一步没有。
    expect(section.querySelector('[data-plan-card-step="task-1-q"] [data-step-adjust] [data-step-more]')).not.toBeNull();
    expect(section.querySelector('[data-plan-card-step="task-1-r"] [data-step-more]')).toBeNull();
    // 「…」里点编辑：表单出现在这一步的下面（占一整行）。
    fireEvent.click(section.querySelector('[data-plan-card-step="task-1-q"] [data-step-more]') as HTMLElement);
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑" }));
    const editor = section.querySelector('[data-step-editor="edit"]');
    expect(editor).not.toBeNull();
    expect(editor?.textContent).toContain("接在哪一步后面");
    // 卡片底部：「追加步骤」（加号由图标承担，文案不带字面「＋」——v0.10.3 需求3 批次03）。
    expect(screen.getByRole("button", { name: "追加步骤" })).toBeInTheDocument();
  });

  it("「…」里的编辑只管标题、内容和项目（批次03 F2）：执行者、模型在卡上的两栏里改，表单里没有这两栏", () => {
    const steps = [makeStep({ id: "task-1-q", position: 1, title: "排队中的一步", status: "queued", session_id: null })];
    mountBody({ steps, task: makeTask({ id: "task-1", status: "active", executor_mode: "per_step", plan_revision: 2 }) });
    const section = screen.getByRole("region", { name: "调整后的方案" });
    fireEvent.click(section.querySelector('[data-plan-card-step="task-1-q"] [data-step-more]') as HTMLElement);
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑" }));
    const editor = section.querySelector('[data-step-editor="edit"]') as HTMLElement;
    expect(editor.querySelector('[data-picker="step-editor-agent"]')).toBeNull();
    expect(editor.querySelector('[data-picker="step-editor-model"]')).toBeNull();
  });

  // ── 批次03 F1：改一步只重画那一张卡 ──────────────────────────────────────

  it("F1 改一步的模型后，只有那一张卡重画（别的卡 data-tile-renders 还是 1）；一行三张卡按行拉伸等高", () => {
    const perStep = () => makeTask({ id: "task-1", status: "active", executor_mode: "per_step", plan_revision: 2 });
    const baseSteps = () => [
      makeStep({ id: "task-1-a", position: 1, title: "甲", status: "queued", session_id: null }),
      makeStep({ id: "task-1-b", position: 2, title: "乙", status: "queued", session_id: null }),
      makeStep({ id: "task-1-c", position: 3, title: "丙", status: "queued", session_id: null }),
    ];
    const view = mountBody({ steps: baseSteps(), task: perStep() });
    const section = screen.getByRole("region", { name: "调整后的方案" });
    const rendersOf = (id: string) => section.querySelector(`[data-plan-card-step="${id}"]`)?.getAttribute("data-tile-renders");
    expect(rendersOf("task-1-a")).toBe("1");
    expect(rendersOf("task-1-b")).toBe("1");
    expect(rendersOf("task-1-c")).toBe("1");
    // 网格按行拉伸、卡占满格子（不再出现矮卡下面空出一大块）。
    const grid = section.querySelector("[data-plan-card-steps]") as HTMLElement;
    expect(grid.className.split(/\s+/)).toEqual(expect.arrayContaining(["grid", "items-stretch"]));
    expect(section.querySelector('[data-plan-card-step="task-1-a"]')?.className.split(/\s+/)).toContain("h-full");

    // 方案重读回来：详情是一份全新的对象（每一步、任务都是新引用），只有乙的模型变了。
    const nextSteps = baseSteps().map((one) => ({ ...one }));
    const changed = nextSteps[1]!;
    changed.provider = "zhipu";
    changed.model = "glm-5.4";
    view.rerenderWith({ steps: nextSteps, task: perStep() });
    expect(rendersOf("task-1-a")).toBe("1");
    expect(rendersOf("task-1-c")).toBe("1");
    expect(rendersOf("task-1-b")).toBe("2");
    // 动过的那张卡画上了新模型。
    expect(section.querySelector('[data-plan-card-step="task-1-b"] [data-picker="plan-card-agent-model"]')).toHaveAttribute(
      "data-value",
      "zhipu/glm-5.4",
    );
    view.unmount();
  });

  // ── 批次03 F2：每张步骤卡固定「执行智能体」「模型」两栏 ────────────────────

  it("F2 分步指定的任务：每张卡都有两栏；已开始的只读（禁用态）、没开始的（排队中 / 就绪 / 已暂缓）可以直接改", () => {
    const steps = [
      makeStep({ id: "task-1-done", position: 1, title: "做完的", status: "completed", session_id: "sess-1" }),
      makeStep({ id: "task-1-run", position: 2, title: "在跑的", status: "running", session_id: "sess-2" }),
      makeStep({ id: "task-1-queue", position: 3, title: "排队的", status: "queued" }),
      makeStep({ id: "task-1-hold", position: 4, title: "暂缓的", status: "paused" }),
    ];
    const setStepAgent = vi.fn(async () => {});
    const view = mountBody({ steps, setStepAgent, task: makeTask({ id: "task-1", status: "active", executor_mode: "per_step", plan_revision: 2 }) });
    const section = screen.getByRole("region", { name: "调整后的方案" });
    const pickerOf = (id: string) => section.querySelector(`[data-plan-card-step="${id}"] [data-picker="plan-card-agent"]`) as HTMLButtonElement;
    // 每张卡都有「执行智能体」这一栏（分步指定的任务）。
    expect(section.querySelectorAll("[data-plan-card-executor-picker]")).toHaveLength(4);
    // 已开始了的（做完 / 在跑）：只读。
    expect(pickerOf("task-1-done")).toBeDisabled();
    expect(pickerOf("task-1-run")).toBeDisabled();
    // 没开始的（排队 / 已暂缓）：可以直接改。
    expect(pickerOf("task-1-queue")).not.toBeDisabled();
    expect(pickerOf("task-1-hold")).not.toBeDisabled();
    // 在能改的那一栏上换执行者 = 一次直接调整（同一份操作）。
    fireEvent.click(pickerOf("task-1-queue"));
    fireEvent.click(document.querySelector('[role="option"][data-option="claude_code"]') as HTMLElement);
    expect(setStepAgent).toHaveBeenCalledWith("task-1-queue", "claude_code", { provider: null, model: null });
    view.unmount();
  });

  it("F2 每个任务都有两栏；方案待确认时不给「…」（这一格是选执行者的地界），有「开始执行」（v0.10.3 需求1：不再按方式分支）", () => {
    const steps = [
      makeStep({ id: "task-1-q", position: 1, title: "排队中的一步", status: "queued", session_id: null }),
    ];
    const view = mountBody({ steps, status: "confirming", task: makeTask({ id: "task-1", status: "confirming", plan_revision: 2 }) });
    const section = screen.getByRole("region", { name: "调整后的方案" });
    // 统一档案的任务也有执行者下拉（不再不多显示）。
    expect(section.querySelector("[data-plan-card-executor-picker]")).not.toBeNull();
    expect(section.querySelector("[data-step-more]")).toBeNull();
    expect(screen.getByRole("button", { name: "开始执行" })).toBeInTheDocument();
    view.unmount();

    // 旧档案的分步指定、待确认：每张卡的两栏可以改，同样不给「…」。
    const perStep = mountBody({
      steps,
      status: "confirming",
      task: makeTask({ id: "task-1", status: "confirming", executor_mode: "per_step", plan_revision: 2 }),
    });
    const perStepSection = screen.getByRole("region", { name: "调整后的方案" });
    const picker = perStepSection.querySelector('[data-plan-card-step="task-1-q"] [data-picker="plan-card-agent"]') as HTMLButtonElement;
    expect(picker).not.toBeDisabled();
    expect(perStepSection.querySelector("[data-step-more]")).toBeNull();
    perStep.unmount();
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
