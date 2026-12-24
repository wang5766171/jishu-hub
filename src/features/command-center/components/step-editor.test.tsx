/**
 * 直接调整方案（v0.10.2 需求15 批次01 第 2、4、5 条）：追加 / 插入 / 编辑共用的一张表单（step-editor），
 * 步骤的「…」菜单（step-adjust），「追加步骤」（加号由图标承担，文案不带字面「＋」——v0.10.3 需求3 批次03），以及「已暂缓」的暂缓 / 取消暂缓。
 * 对应设计里的五句话：小调整不经过主智能体、点下去就完成；入口按任务与步骤两道门守着，不可用时置灰
 * 并写明原因；删除两步确认。
 */
import i18n from "@/i18n";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import { canAdjustStep, canReleaseStep, directAdjustBlocked } from "../executor-mode";
import { AppendStepControl } from "./step-adjust";
import { StepCard } from "./step-card";
import { tailStepIds } from "./step-editor";
import { makeDetail, makeStep, makeTask } from "../__fixtures__/test-data";
import type { CommandCenterStep, CommandCenterTask, TaskStatus } from "../types";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));
vi.mock("@/agents/AgentLogo", () => ({
  AgentLogo: ({ agentId }: { agentId: string }) => <span data-agent-logo={agentId} />,
}));

/** 动作都换成记下调用的替身；断言看这里。 */
const actions = {
  appendStep: vi.fn(async () => {}),
  insertStep: vi.fn(async () => {}),
  updateStep: vi.fn(async () => {}),
  moveStep: vi.fn(async () => {}),
  removeStep: vi.fn(async () => {}),
  holdStep: vi.fn(async () => {}),
  releaseStep: vi.fn(async () => {}),
  cloneStep: vi.fn(async () => {}),
  setStepAgent: vi.fn(async () => {}),
  startTask: vi.fn(async () => {}),
};

function stateOf(detail: ReturnType<typeof makeDetail> | null): CommandCenterState {
  return {
    agents: [
      { id: "jishu-self", builtin: true, label: "Jishu Agent", usable: true, unusable_reason: null },
      { id: "claude_code", builtin: false, label: "Claude Code", usable: true, unusable_reason: null },
    ],
    projects: [
      { path: "D:\\work\\jishu-hub", name: "jishu-hub", display_name: "jishu-hub" },
      { path: "D:\\work\\alpha", name: "alpha", display_name: "alpha" },
    ],
    candidatesReady: true,
    projectLabel: (path: string | null) => path?.split("\\").pop() ?? null,
    detail,
    ...actions,
  } as unknown as CommandCenterState;
}

const unifiedTask = (overrides: Partial<CommandCenterTask> = {}): CommandCenterTask =>
  makeTask({ id: "task-1", status: "active", project_scope: ["D:\\work\\jishu-hub"], ...overrides });

const perStepTask = (overrides: Partial<CommandCenterTask> = {}): CommandCenterTask =>
  makeTask({ id: "task-1", status: "active", executor_mode: "per_step", project_scope: ["D:\\work\\jishu-hub"], ...overrides });

function stepsOf(count = 2): CommandCenterStep[] {
  return Array.from({ length: count }, (_, index) =>
    makeStep({
      id: `task-1-s${index + 1}`,
      position: index + 1,
      title: ["写接口", "写测试", "收尾"][index] ?? `第 ${index + 1} 步`,
      status: "queued",
      session_id: null,
      depends_on: index > 0 ? [`task-1-s${index}`] : [],
    }),
  );
}

function mountCard(task: CommandCenterTask, steps: CommandCenterStep[], index = 0) {
  const detail = makeDetail({ task, steps, batches: [] });
  const view = render(
    <CommandCenterContext.Provider value={stateOf(detail)}>
      <StepCard step={steps[index]} steps={steps} executorAgentId={task.executor_agent_id} task={task} />
    </CommandCenterContext.Provider>,
  );
  return view;
}

function mountAppend(task: CommandCenterTask, steps: CommandCenterStep[]) {
  const detail = makeDetail({ task, steps, batches: [] });
  return render(
    <CommandCenterContext.Provider value={stateOf(detail)}>
      <AppendStepControl task={task} steps={steps} />
    </CommandCenterContext.Provider>,
  );
}

const openMenu = (container: HTMLElement, stepId: string) => {
  fireEvent.click(container.querySelector(`[data-step-id="${stepId}"] [data-step-more]`) as HTMLElement);
};

const menuItem = (key: string) => screen.getByRole("menuitem", { name: new RegExp(key) }) as HTMLElement;

const fillAppendForm = (editor: HTMLElement) => {
  fireEvent.change(editor.querySelector("[data-step-editor-title]")!, { target: { value: "补一份说明文档" } });
  fireEvent.change(editor.querySelector("[data-step-editor-instruction]")!, { target: { value: "把这次的改动写成文档" } });
};

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  vi.clearAllMocks();
  // 步骤卡带执行历史（session-handoff）按「没有历史」答；模型候选给内置智能体那两个（第 8 条的表单要读）。
  invokeMock.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
    if (cmd === "get_model_picker_options") {
      return [
        { value: "zhipu/glm-5.3", label: "智谱 · glm-5.3", thinking_levels: ["off"], reasoning: false },
        { value: "zhipu/flash", label: "智谱 · flash", thinking_levels: ["off"], reasoning: false },
      ];
    }
    if (cmd === "get_active") return { provider: "zhipu", model: "glm-5.3" };
    void args;
    return null;
  });
});

describe("直接调整的门（纯函数，和后端 command_center_*_step 命令的守卫同一口径）", () => {
  it("任务在分派中 / 方案待确认 / 已完成 / 已取消时直接调整不可用；进行中可用", () => {
    for (const status of ["dispatching", "confirming", "done", "cancelled"] as TaskStatus[]) {
      expect(directAdjustBlocked(unifiedTask({ status }))).toBe(true);
    }
    for (const status of ["pending", "active", "attention"] as TaskStatus[]) {
      expect(directAdjustBlocked(unifiedTask({ status }))).toBe(false);
    }
  });

  it("步骤排队中 / 就绪 / 已暂缓能直接改；执行中、已结束的不能", () => {
    for (const status of ["queued", "ready", "paused"] as const) {
      expect(canAdjustStep(makeStep({ status }))).toBe(true);
    }
    for (const status of ["running", "completed", "failed", "interrupted", "blocked", "skipped", "cancelled"] as const) {
      expect(canAdjustStep(makeStep({ status }))).toBe(false);
    }
    expect(canReleaseStep(makeStep({ status: "paused" }))).toBe(true);
    expect(canReleaseStep(makeStep({ status: "queued" }))).toBe(false);
  });

  it("「接在最后」该依赖哪些步骤：后面没有别的步骤依赖它的那些（不含自己）", () => {
    const steps = [
      makeStep({ id: "a", depends_on: [] }),
      makeStep({ id: "b", depends_on: ["a"] }),
      makeStep({ id: "c", depends_on: [] }),
      makeStep({ id: "d", depends_on: ["c"] }),
    ];
    // a、c 各有人依赖，不是尾；b、d 没人依赖，是尾。
    expect(tailStepIds(steps, null)).toEqual(["b", "d"]);
    // 编辑 d 时把它自己的依赖排除在外：c 只被 d 依赖，也算尾。
    expect(tailStepIds(steps, "d")).toEqual(["b", "c"]);
  });
});

describe("「追加步骤」与追加表单", () => {
  it("任务进行中：点开表单，标题和内容必填，项目默认任务的主项目；保存调 appendStep（接在最后）", async () => {
    const task = unifiedTask();
    const steps = stepsOf(2);
    const { container } = mountAppend(task, steps);
    fireEvent.click(screen.getByRole("button", { name: "追加步骤" }));
    const editor = container.querySelector('[data-step-editor="append"]') as HTMLElement;
    expect(editor).not.toBeNull();
    // 执行者那一栏每个任务都有（v0.10.3 需求1：执行者方式退休）。
    expect(editor.querySelector('[data-picker="step-editor-agent"]')).not.toBeNull();
    // 空着就保存：标题先提示。
    fireEvent.click(editor.querySelector("[data-step-editor-submit]") as HTMLElement);
    expect(await screen.findByRole("alert")).toHaveTextContent("请写标题");
    fillAppendForm(editor);
    fireEvent.click(editor.querySelector("[data-step-editor-submit]") as HTMLElement);
    expect(actions.appendStep).toHaveBeenCalledWith("task-1", { title: "补一份说明文档", instruction: "把这次的改动写成文档", project: "D:\\work\\jishu-hub", agentId: null, provider: null, model: null }, undefined);
  });

  it("展开「接在某一步后面」改成只接在那一步：保存带 afterStepIds", () => {
    const task = unifiedTask();
    const steps = stepsOf(2);
    const { container } = mountAppend(task, steps);
    fireEvent.click(screen.getByRole("button", { name: "追加步骤" }));
    const editor = container.querySelector('[data-step-editor="append"]') as HTMLElement;
    fillAppendForm(editor);
    fireEvent.click(editor.querySelector('[data-step-editor-placement="after"]') as HTMLInputElement);
    fireEvent.click(editor.querySelector('[data-picker="step-placement"]') as HTMLElement);
    fireEvent.click(screen.getByRole("option", { name: /步骤 2 · 写测试/ }));
    fireEvent.click(editor.querySelector("[data-step-editor-submit]") as HTMLElement);
    expect(actions.appendStep).toHaveBeenCalledWith(
      "task-1",
      expect.objectContaining({ title: "补一份说明文档" }),
      ["task-1-s2"],
    );
  });

  it("执行者是内置智能体时表单里也能选模型（第 8 条）：随内容一起交给 appendStep；换到别家执行者清掉、不出下拉", async () => {
    const task = perStepTask();
    const steps = stepsOf(2);
    const first = mountAppend(task, steps);
    const container = first.container;
    fireEvent.click(screen.getByRole("button", { name: "追加步骤" }));
    const editor = container.querySelector('[data-step-editor="append"]') as HTMLElement;
    // 默认执行者是内置智能体：模型下拉在，第一项「跟任务（智谱 · glm-5.3）」——任务没定格模型，写这家此刻的激活模型。
    const modelPicker = editor.querySelector('[data-picker="step-editor-model"]') as HTMLElement;
    expect(modelPicker).toHaveAttribute("data-value", "");
    fireEvent.click(modelPicker);
    expect(await screen.findByRole("option", { name: "跟任务（智谱 · glm-5.3）" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "智谱 · flash" }));
    fillAppendForm(editor);
    fireEvent.click(editor.querySelector("[data-step-editor-submit]") as HTMLElement);
    await waitFor(() => expect(actions.appendStep).toHaveBeenCalledTimes(1));
    expect(actions.appendStep).toHaveBeenCalledWith(
      "task-1",
      expect.objectContaining({ agentId: null, provider: "zhipu", model: "flash" }),
      undefined,
    );

    first.unmount();
    // 换到别家执行者（Claude Code）：模型下拉不出，之前选的清掉（随内容交的是「跟任务」）。
    const reopen = render(
      <CommandCenterContext.Provider value={stateOf(makeDetail({ task, steps, batches: [] }))}>
        <AppendStepControl task={task} steps={steps} />
      </CommandCenterContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "追加步骤" }));
    const second = reopen.container.querySelector('[data-step-editor="append"]') as HTMLElement;
    const agentPicker = second.querySelector('[data-picker="step-editor-agent"]') as HTMLElement;
    fireEvent.click(agentPicker);
    fireEvent.click(screen.getByRole("option", { name: "Claude Code" }));
    expect(second.querySelector('[data-picker="step-editor-model"]')).toBeNull();
    fillAppendForm(second);
    fireEvent.click(second.querySelector("[data-step-editor-submit]") as HTMLElement);
    await waitFor(() => expect(actions.appendStep).toHaveBeenCalledTimes(2));
    expect(actions.appendStep).toHaveBeenLastCalledWith(
      "task-1",
      expect.objectContaining({ agentId: "claude_code", provider: null, model: null }),
      undefined,
    );
  });

  it("任务在分派中：按钮置灰，写明「等主智能体出完方案」；方案待确认、已结束也各写各的原因", () => {
    for (const [status, reason] of [
      ["dispatching", "等主智能体出完方案"],
      ["confirming", "方案待确认，确认以后再改步骤"],
      ["done", "任务已结束，不能改步骤"],
    ] as Array<[TaskStatus, string]>) {
      const view = mountAppend(unifiedTask({ status }), stepsOf(2));
      const button = screen.getByRole("button", { name: "追加步骤" });
      expect(button).toBeDisabled();
      expect(screen.getByText(reason)).toBeInTheDocument();
      view.unmount();
    }
  });

  it("还没有方案（步骤数为 0）时不出现这一枚", () => {
    const view = mountAppend(unifiedTask(), []);
    expect(view.container.querySelector("[data-step-append]")).toBeNull();
  });
});

describe("「…」菜单：编辑 / 上移 / 下移 / 在后面插入 / 删除 / 暂缓", () => {
  it("排队中的步骤：菜单六项；上移到顶 / 下移到底各写明原因；点「下移」调 moveStep", () => {
    const task = unifiedTask();
    const steps = stepsOf(2);
    const { container } = mountCard(task, steps);
    openMenu(container, "task-1-s1");
    for (const name of ["编辑", "上移", "下移", "在后面插入", "从这一步克隆出一步", "暂缓", "删除"]) {
      expect(screen.getByRole("menuitem", { name })).toBeInTheDocument();
    }
    // 克隆对「还没开跑过」的步骤灰掉并写明原因（没有会话可带）。
    expect(menuItem("从这一步克隆出一步")).toBeDisabled();
    expect(menuItem("从这一步克隆出一步")).toHaveAttribute("title", "这一步还没开跑过，没有会话可带");
    // 第一步的上移：写明已经在最前面。
    expect(menuItem("上移")).toHaveAttribute("title", "已经在最前面");
    fireEvent.click(menuItem("下移"));
    expect(actions.moveStep).toHaveBeenCalledWith("task-1-s1", "down");
  });

  it("「在后面插入」默认接在那一步：保存调 insertStep", () => {
    const task = unifiedTask();
    const steps = stepsOf(2);
    const { container } = mountCard(task, steps);
    openMenu(container, "task-1-s1");
    fireEvent.click(menuItem("在后面插入"));
    const editor = container.querySelector('[data-step-editor="insert"]') as HTMLElement;
    expect(editor).not.toBeNull();
    expect(editor.querySelector('[data-step-editor-placement="after"]')).toHaveProperty("checked", true);
    fillAppendForm(editor);
    fireEvent.click(editor.querySelector("[data-step-editor-submit]") as HTMLElement);
    expect(actions.insertStep).toHaveBeenCalledWith("task-1", "task-1-s1", {
      title: "补一份说明文档",
      instruction: "把这次的改动写成文档",
      project: "D:\\work\\jishu-hub",
      // 执行者 / 模型现在每个任务都随表单交（v0.10.3 需求1）：空着 = 跟默认 / 跟任务。
      agentId: null,
      provider: null,
      model: null,
    });
  });

  it("编辑：表单先照这一步现在的样子填好；没动「接在哪一步」就不重写依赖，动了才写", async () => {
    const task = perStepTask();
    const steps = [
      makeStep({ id: "task-1-s1", position: 1, title: "写接口", instruction: "实现接口", status: "queued", depends_on: [] }),
      makeStep({ id: "task-1-s2", position: 2, title: "写测试", instruction: "补上测试", status: "queued", depends_on: ["task-1-s1"] }),
    ];
    const { container } = mountCard(task, steps, 1);
    openMenu(container, "task-1-s2");
    fireEvent.click(menuItem("编辑"));
    const editor = container.querySelector('[data-step-editor="edit"]') as HTMLElement;
    expect(editor.querySelector("[data-step-editor-title]")).toHaveValue("写测试");
    expect(editor.querySelector("[data-step-editor-instruction]")).toHaveValue("补上测试");
    // 现在接在步骤 1 后面：表单选中的就是它。
    expect(editor.querySelector('[data-step-editor-placement="after"]')).toHaveProperty("checked", true);
    // 只改标题、不动位置：不重写依赖。
    fireEvent.change(editor.querySelector("[data-step-editor-title]")!, { target: { value: "补单元测试" } });
    fireEvent.click(editor.querySelector("[data-step-editor-submit]") as HTMLElement);
    expect(actions.updateStep).toHaveBeenCalledWith("task-1-s2", expect.not.objectContaining({ dependsOn: expect.anything() }));
    // 保存成功表单就收起（等它收完）；再开一次，改成「接在最后」：依赖重写成当下的尾步骤。
    await waitFor(() => expect(container.querySelector('[data-step-editor="edit"]')).toBeNull());
    openMenu(container, "task-1-s2");
    fireEvent.click(menuItem("编辑"));
    const reopened = container.querySelector('[data-step-editor="edit"]') as HTMLElement;
    fireEvent.click(reopened.querySelector('[data-step-editor-placement="tail"]') as HTMLInputElement);
    fireEvent.click(reopened.querySelector("[data-step-editor-submit]") as HTMLElement);
    expect(actions.updateStep).toHaveBeenLastCalledWith("task-1-s2", expect.objectContaining({ dependsOn: ["task-1-s1"] }));
  });

  it("编辑里也能换执行者（分步指定的任务）：保存随内容一起交给 updateStep", () => {
    const task = perStepTask();
    const steps = stepsOf(2);
    const { container } = mountCard(task, steps);
    openMenu(container, "task-1-s1");
    fireEvent.click(menuItem("编辑"));
    const editor = container.querySelector('[data-step-editor="edit"]') as HTMLElement;
    const picker = editor.querySelector('[data-picker="step-editor-agent"]') as HTMLElement;
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole("option", { name: "Claude Code" }));
    fireEvent.click(editor.querySelector("[data-step-editor-submit]") as HTMLElement);
    expect(actions.updateStep).toHaveBeenCalledWith("task-1-s1", expect.objectContaining({ agentId: "claude_code" }));
  });

  it("删除两步确认：第一次点变成「再点一次确认」，再点才调 removeStep", () => {
    vi.useFakeTimers();
    try {
      const task = unifiedTask();
      const steps = stepsOf(2);
      const { container } = mountCard(task, steps);
      openMenu(container, "task-1-s1");
      fireEvent.click(menuItem("删除"));
      expect(actions.removeStep).not.toHaveBeenCalled();
      const armed = screen.getByRole("menuitem", { name: "再点一次确认" });
      expect(armed.className).toContain("state-err");
      fireEvent.click(armed);
      expect(actions.removeStep).toHaveBeenCalledWith("task-1-s1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("暂缓：排队中 / 就绪的步骤菜单里是「暂缓」，点了调 holdStep；已暂缓的是「取消暂缓」，调 releaseStep", () => {
    const task = unifiedTask();
    const queued = [makeStep({ id: "task-1-s1", status: "queued", session_id: null }), makeStep({ id: "task-1-s2", position: 2, status: "queued", session_id: null })];
    const first = mountCard(task, queued);
    openMenu(first.container, "task-1-s1");
    fireEvent.click(menuItem("暂缓"));
    expect(actions.holdStep).toHaveBeenCalledWith("task-1-s1");
    first.unmount();

    const paused = [makeStep({ id: "task-1-p1", status: "paused", session_id: null }), makeStep({ id: "task-1-p2", position: 2, status: "queued", session_id: null })];
    const second = render(
      <CommandCenterContext.Provider value={stateOf(makeDetail({ task, steps: paused, batches: [] }))}>
        <StepCard step={paused[0]} steps={paused} executorAgentId={task.executor_agent_id} task={task} />
      </CommandCenterContext.Provider>,
    );
    // 状态徽标写「已暂缓」。
    expect(second.container.querySelector('[data-step-id="task-1-p1"]')?.textContent).toContain("已暂缓");
    fireEvent.click(second.container.querySelector('[data-step-id="task-1-p1"] [data-step-more]') as HTMLElement);
    fireEvent.click(menuItem("取消暂缓"));
    expect(actions.releaseStep).toHaveBeenCalledWith("task-1-p1");
  });

  it("任务在分派中：菜单里的直接调整都置灰并写明原因（暂缓 / 取消暂缓不受这道门）", () => {
    const task = unifiedTask({ status: "dispatching" });
    const steps = stepsOf(2);
    const { container } = mountCard(task, steps);
    openMenu(container, "task-1-s1");
    for (const key of ["编辑", "上移", "下移", "在后面插入", "删除"]) {
      expect(menuItem(key)).toBeDisabled();
      expect(menuItem(key)).toHaveAttribute("title", "等主智能体出完方案");
    }
    expect(menuItem("暂缓")).toBeEnabled();
  });

  it("带会话的步骤都有「…」（克隆用，v0.10.3 需求10）；没有会话又不可调整的不出", () => {
    const task = unifiedTask();
    const steps = [
      makeStep({ id: "task-1-run", status: "running", session_id: "sess-run" }),
      makeStep({ id: "task-1-ok", position: 2, status: "queued", session_id: null }),
      makeStep({ id: "task-1-done", position: 3, status: "completed", session_id: "sess-done" }),
    ];
    const { container } = render(
      <CommandCenterContext.Provider value={stateOf(makeDetail({ task, steps, batches: [] }))}>
        <ul>
          {steps.map((step) => (
            <StepCard key={step.id} step={step} steps={steps} executorAgentId={task.executor_agent_id} task={task} />
          ))}
        </ul>
      </CommandCenterContext.Provider>,
    );
    // 带会话号的执行中 / 已完成步骤也有菜单（里面只有「克隆」这一项能用）。
    expect(container.querySelector('[data-step-id="task-1-run"] [data-step-more]')).not.toBeNull();
    expect(container.querySelector('[data-step-id="task-1-ok"] [data-step-more]')).not.toBeNull();
    expect(container.querySelector('[data-step-id="task-1-done"] [data-step-more]')).not.toBeNull();
    // 没有会话、又不可调整（已完成）的步骤：菜单整个不出。
    const done = makeStep({ id: "task-1-plain", position: 4, status: "completed", session_id: null });
    const view = render(
      <CommandCenterContext.Provider value={stateOf(makeDetail({ task, steps: [...steps, done], batches: [] }))}>
        <StepCard step={done} steps={[...steps, done]} executorAgentId={task.executor_agent_id} task={task} />
      </CommandCenterContext.Provider>,
    );
    expect(view.container.querySelector('[data-step-id="task-1-plain"] [data-step-more]')).toBeNull();
  });
});

// ── 沿用会话与克隆（v0.10.3 需求10）───────────────────────────────────

describe("沿用会话与克隆", () => {
  it("做完的步骤也有「…」：克隆项可用，点它调 cloneStep；还在跑的灰掉写明原因", () => {
    const task = unifiedTask();
    const steps = [
      makeStep({ id: "task-1-s1", position: 1, title: "写接口", status: "completed", session_id: "native-1", session_from: null }),
      makeStep({ id: "task-1-s2", position: 2, title: "写测试", status: "queued", session_id: null, depends_on: ["task-1-s1"] }),
    ];
    const { container } = mountCard(task, steps);
    // 已完成的步骤（不可调整）也有菜单，且只有克隆这一项。
    openMenu(container, "task-1-s1");
    expect(screen.getByRole("menuitem", { name: "从这一步克隆出一步" })).toBeEnabled();
    expect(screen.queryByRole("menuitem", { name: "编辑" })).toBeNull();
    fireEvent.click(menuItem("从这一步克隆出一步"));
    expect(actions.cloneStep).toHaveBeenCalledWith("task-1-s1");

    // 执行中的步骤：克隆灰掉写明原因。
    const running = makeStep({ id: "task-1-s3", position: 3, title: "收尾", status: "running", session_id: "native-3" });
    const view = mountCard(task, [...steps, running], 2);
    openMenu(view.container, "task-1-s3");
    expect(menuItem("从这一步克隆出一步")).toBeDisabled();
    expect(menuItem("从这一步克隆出一步")).toHaveAttribute("title", "还在跑，等它停下来再克隆");
  });

  it("沿用了谁的会话：卡片上小字可点，跳到那一步", () => {
    const jump = vi.fn();
    (HTMLElement.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView = jump;
    const task = unifiedTask();
    const steps = [
      makeStep({ id: "task-1-s1", position: 1, title: "写接口", status: "completed", session_id: "native-1" }),
      makeStep({
        id: "task-1-s2",
        position: 2,
        title: "写测试",
        status: "queued",
        session_id: "native-1",
        session_from: "task-1-s1",
        depends_on: ["task-1-s1"],
      }),
    ];
    // 两张卡都在文档里：点沿用小字跳到来源那张。
    const detail = makeDetail({ task, steps, batches: [] });
    const { container } = render(
      <CommandCenterContext.Provider value={stateOf(detail)}>
        <ul>
          {steps.map((step) => (
            <StepCard key={step.id} step={step} steps={steps} executorAgentId={task.executor_agent_id} task={task} />
          ))}
        </ul>
      </CommandCenterContext.Provider>,
    );
    const link = container.querySelector("[data-step-session-from='task-1-s2']") as HTMLElement;
    expect(link).toHaveTextContent("沿用第 1 步的会话");
    fireEvent.click(link);
    expect(jump).toHaveBeenCalled();
  });

  it("编辑表单的会话一栏：默认照现在的沿用画；改回新会话时 updateStep 带 session: null；没动不发", async () => {
    const task = unifiedTask();
    const steps = [
      makeStep({ id: "task-1-s1", position: 1, title: "写接口", status: "completed", session_id: "native-1" }),
      makeStep({
        id: "task-1-s2",
        position: 2,
        title: "写测试",
        status: "paused",
        session_id: "native-1",
        session_from: "task-1-s1",
        depends_on: ["task-1-s1"],
      }),
    ];
    const { container } = mountCard(task, steps, 1);
    openMenu(container, "task-1-s2");
    fireEvent.click(menuItem("编辑"));
    const editor = container.querySelector('[data-step-editor="edit"]') as HTMLElement;
    // 会话候选里列出带会话的步骤（不含它自己）。
    fireEvent.click(editor.querySelector('[data-picker="step-editor-session"]') as HTMLElement);
    const option = screen.getByRole("option", { name: "新会话" });
    fireEvent.click(option);
    fireEvent.change(editor.querySelector("[data-step-editor-title]")!, { target: { value: "写测试" } });
    fireEvent.change(editor.querySelector("[data-step-editor-instruction]")!, { target: { value: "补测试" } });
    fireEvent.click(editor.querySelector("[data-step-editor-submit]") as HTMLElement);
    await waitFor(() => expect(actions.updateStep).toHaveBeenCalled());
    expect(actions.updateStep).toHaveBeenLastCalledWith("task-1-s2", expect.objectContaining({ session: null }));

    // 没动会话一栏就保存：不发 session 字段。
    actions.updateStep.mockClear();
    const view2 = mountCard(task, steps, 1);
    openMenu(view2.container, "task-1-s2");
    fireEvent.click(menuItem("编辑"));
    const editor2 = view2.container.querySelector('[data-step-editor="edit"]') as HTMLElement;
    fireEvent.change(editor2.querySelector("[data-step-editor-title]")!, { target: { value: "写测试" } });
    fireEvent.change(editor2.querySelector("[data-step-editor-instruction]")!, { target: { value: "补测试" } });
    fireEvent.click(editor2.querySelector("[data-step-editor-submit]") as HTMLElement);
    await waitFor(() => expect(actions.updateStep).toHaveBeenCalled());
    const calls = actions.updateStep.mock.calls as unknown as Array<[string, Record<string, unknown>]>;
    const last = calls[calls.length - 1];
    expect(last).toBeDefined();
    expect("session" in last[1]).toBe(false);
  });

  it("追加表单的会话一栏：默认新会话，选了来源随内容交给 appendStep", async () => {
    const task = unifiedTask();
    const steps = [
      makeStep({ id: "task-1-s1", position: 1, title: "写接口", status: "completed", session_id: "native-1" }),
    ];
    const { container } = mountAppend(task, steps);
    fireEvent.click(screen.getByRole("button", { name: "追加步骤" }));
    const editor = container.querySelector('[data-step-editor="append"]') as HTMLElement;
    fillAppendForm(editor);
    fireEvent.click(editor.querySelector('[data-picker="step-editor-session"]') as HTMLElement);
    fireEvent.click(screen.getByRole("option", { name: "沿用第 1 步 · 写接口" }));
    fireEvent.click(editor.querySelector("[data-step-editor-submit]") as HTMLElement);
    await waitFor(() => expect(actions.appendStep).toHaveBeenCalled());
    expect(actions.appendStep).toHaveBeenLastCalledWith(
      "task-1",
      expect.objectContaining({ sessionFrom: "task-1-s1" }),
      undefined,
    );
  });
});
