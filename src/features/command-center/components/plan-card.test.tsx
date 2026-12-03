/**
 * 会话里的方案卡片（v0.10.0 装包后第四轮反馈，用户：「方案应该在会话中直接渲染出来……用户可以在会话中
 * 直接确认方案没有问题，开始执行」）。对应用例 tests/06-测试清单.md §十九 CP-U2 ~ CP-U5。
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import { CommandCenterPlanCard, LeadTaskContext, parsePlanCard, planCardStateOf } from "./plan-card";
import { commandCenterPlanCardPlugin, PLAN_CARD_LANGUAGE } from "@/features/session-kernel/plugins/builtin/command-center-plan-card";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import type { TaskStatus } from "../types";

// 智能体显示名来自聊天页那份清单（useAgent）：卡片上不露智能体的内部标识（收口批评审 R-B P1-4）。
const { agentState } = vi.hoisted(() => ({
  agentState: { agents: [] as Array<{ id: string; display_name: string }> },
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: agentState.agents }),
}));

const plan = (steps: Array<[id: string, title: string, deps?: string[]]>) => ({ title: "登录功能", steps: steps.map(([id, title, deps = []]) => ({ id, title, instruction: `执行：${title}`, project: "D:\\work\\jishu-hub", depends_on: deps })) });

const card = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ latest: true, batch_no: 1, reason: null, adjusted: false, plan: plan([["s1", "写接口"], ["s2", "写测试", ["s1"]]]), ...extra });

function mount(code: string, { taskId = "task-1" as string | null, status = "confirming" as TaskStatus | null, startTask = vi.fn(async () => {}) } = {}) {
  const state = { startTask, agents: [] } as unknown as CommandCenterState;
  const view = render(
    <CommandCenterContext.Provider value={state}>
      <LeadTaskContext.Provider value={{ taskId, taskStatus: status }}>
        <CommandCenterPlanCard code={code} />
      </LeadTaskContext.Provider>
    </CommandCenterContext.Provider>,
  );
  return { ...view, startTask };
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

  it("planCardStateOf：不是最新 → 被取代；最新的跟着任务状态走", () => {
    expect(planCardStateOf({ latest: false }, "confirming")).toBe("superseded");
    expect(planCardStateOf({ latest: false }, null)).toBe("superseded");
    expect(planCardStateOf({ latest: true }, "confirming")).toBe("awaiting");
    expect(planCardStateOf({ latest: true }, "dispatching")).toBe("adjusting");
    expect(planCardStateOf({ latest: true }, "pending")).toBe("adjusting");
    expect(planCardStateOf({ latest: true }, "active")).toBe("running");
    expect(planCardStateOf({ latest: true }, "attention")).toBe("running");
    expect(planCardStateOf({ latest: true }, "done")).toBe("done");
    expect(planCardStateOf({ latest: true }, "cancelled")).toBe("cancelled");
  });
});

describe("方案卡片：画出来什么", () => {
  it("CP-U2 待确认方案的最新一张：标题「分派方案」+ 步骤清单（项目、依赖）+「开始执行」，点了调用 startTask", () => {
    const { startTask } = mount(card());
    const section = screen.getByRole("region", { name: "分派方案" });
    expect(section).toHaveAttribute("data-plan-card-latest", "true");
    expect(section).toHaveAttribute("data-plan-card-state", "awaiting");
    expect(section).toHaveTextContent("写接口");
    expect(section).toHaveTextContent("写测试");
    expect(section).toHaveTextContent("jishu-hub");
    expect(section).toHaveTextContent("等第 1 步");
    expect(section).toHaveTextContent("共 2 步");
    const start = screen.getByRole("button", { name: "开始执行" });
    expect(section).toHaveTextContent("想调整就直接在下面说");
    fireEvent.click(start);
    expect(startTask).toHaveBeenCalledWith("task-1");
  });

  it("CP-U3 被取代的卡片：标「已被后面的方案取代」，没有开始执行", () => {
    mount(card({ latest: false }));
    const section = screen.getByRole("region", { name: "分派方案" });
    expect(section).toHaveAttribute("data-plan-card-state", "superseded");
    expect(section).toHaveTextContent("已被后面的方案取代");
    expect(screen.queryByRole("button", { name: "开始执行" })).toBeNull();
  });

  it("CP-U3 最新一张跟着任务状态：分派中 → 正在调整；进行中 → 已开始执行；已完成 / 已取消各写对应的话；都没有开始执行", () => {
    const cases: Array<[TaskStatus, string]> = [
      ["dispatching", "主智能体正在调整方案…"],
      ["active", "已开始执行"],
      ["attention", "已开始执行"],
      ["done", "已执行完"],
      ["cancelled", "已取消"],
    ];
    for (const [status, text] of cases) {
      const view = mount(card(), { status });
      expect(screen.getByRole("region", { name: "分派方案" })).toHaveTextContent(text);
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
    mount(card(), { taskId: null, status: null });
    const section = screen.getByRole("region", { name: "分派方案" });
    expect(screen.queryByRole("button", { name: "开始执行" })).toBeNull();
    expect(section).not.toHaveTextContent("已被后面的方案取代");
    expect(section).not.toHaveTextContent("正在调整");
  });

  it("代码认不出来：什么都不画", () => {
    const { container } = mount("not a plan");
    expect(container.querySelector("[data-plan-card]")).toBeNull();
  });

  it("步骤指定的执行智能体显示的是名字，不是内部标识——收口批评审 R-B P1-4", () => {
    agentState.agents = [{ id: "jishu-self", display_name: "Jishu Agent" }];
    try {
      const withAgent = JSON.stringify({
        latest: false,
        batch_no: 1,
        reason: null,
        adjusted: false,
        plan: { title: null, steps: [{ id: "s1", title: "写接口", instruction: "", project: "", depends_on: [], agent: "jishu-self" }] },
      });
      mount(withAgent);
      const section = screen.getByRole("region", { name: "分派方案" });
      expect(section).toHaveTextContent("Jishu Agent");
      expect(section).not.toHaveTextContent("jishu-self");
    } finally {
      agentState.agents = [];
    }
    // 查不到显示名：中性的占位，也不露内部标识
    mount(JSON.stringify({ latest: false, plan: { steps: [{ id: "s1", title: "写接口", agent: "codex" }] } }));
    const section = screen.getAllByRole("region")[1];
    expect(section).not.toHaveTextContent("codex");
  });

  it("在指挥台页面之外渲染（没有指挥台的 Provider）：不抛错——合法内容照画、认不出来什么都不画——收口批二轮评审 P1-1", () => {
    // 方案卡片是会话插件：普通会话里只要出现 ```jishu-plan 块就会渲染它，那时没有指挥台的 Provider
    const outside = (code: string) => render(<CommandCenterPlanCard code={code} />);
    expect(() => outside(card({ latest: false }))).not.toThrow();
    expect(screen.getByRole("region", { name: "分派方案" })).toBeInTheDocument();
    expect(() => outside("not a plan")).not.toThrow();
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
