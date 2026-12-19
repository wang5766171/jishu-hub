/**
 * 按步骤指定执行智能体的前端单测（S4–S7、E25–E30）、
 * 动作块还没写完时的占位（L2）、出方案没拿到方案时的状态行与「需要你处理」里的那张卡（L3 / L4）。
 *
 * 覆盖用例：组件层盖 B01-CU-1 / CU-2 和界面用例 B01-CG-5 ~ CG-10
 * 的组件层。新建任务表单（B01-CG-5）在 pages/command-center-executor-mode.test.tsx。
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { streamStore } from "@/hooks/use-stream-store";
import type { StreamChunk } from "@/types";
import { StreamingMessage } from "@/components/sessions/streaming-message";
import { BlockRenderersProvider } from "@/features/session-kernel/plugins/mounts/use-block-renderers";
import { COMMAND_CENTER_ACTION_NOTE_PLUGIN_ID } from "@/features/session-kernel/plugins/builtin/command-center-action-note";
import { CommandCenterContext, type CommandCenterState } from "./use-command-center";
import {
  canSwitchExecutor,
  executorIdOf,
  executorOptionOf,
  executorOptions,
  isPerStep,
  planFailureOf,
  planStatusOf,
  switchedExecutor,
} from "./executor-mode";
import { ACTION_BLOCK_PENDING_LANGUAGE, LeadActionStreamShield, shieldLeadActionBlocks } from "./lead-action-stream";
import { deriveAttentionItems } from "./attention-items";
import { AttentionPanel } from "./components/attention-panel";
import { PlanConfirmPanel } from "./components/plan-confirm-panel";
import { CommandCenterPlanCard, LeadTaskContext } from "./components/plan-card";
import { PlanStatusLine } from "./components/plan-status-line";
import { StepCard } from "./components/step-card";
import { CommandCenterStepPanelBody } from "./components/step-session-panel";
import { makeDetail, makeEvent, makeLeadInfo, makeStep, makeStepInfo, makeTask } from "./__fixtures__/test-data";
import type { CommandCenterAgent, CommandCenterStep, CommandCenterTask, TaskDetail, TaskStatus } from "./types";
import i18n from "@/i18n";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
// 智能体显示名和头像：和页面级用例同一个替身（真的 AgentLogo 要主题提供者）。
vi.mock("@/agents", () => ({
  useAgent: () => ({
    chatAgentId: "jishu-self",
    agents: [
      { id: "jishu-self", display_name: "Jishu Agent", capabilities: [] },
      { id: "claude_code", display_name: "Claude Code", capabilities: [] },
    ],
  }),
}));
vi.mock("@/agents/AgentLogo", () => ({
  AgentLogo: ({ agentId }: { agentId: string }) => <span data-agent-logo={agentId} />,
}));

const agents = (): CommandCenterAgent[] => [
  { id: "jishu-self", builtin: true, label: "Jishu Agent", usable: true, unusable_reason: null },
  { id: "claude_code", builtin: false, label: "Claude Code", usable: true, unusable_reason: null },
  { id: "codex", builtin: false, label: "Codex", usable: false, unusable_reason: "not_installed" },
];

function stateOf(overrides: Partial<CommandCenterState> = {}): CommandCenterState {
  return {
    agents: agents(),
    projects: [],
    candidatesReady: true,
    projectLabel: () => "jishu-hub",
    tasks: [],
    listLoading: false,
    listError: null,
    selectedTaskId: null,
    detail: null,
    detailLoading: false,
    detailError: null,
    setStepAgent: vi.fn(async () => {}),
    retryPlan: vi.fn(async () => {}),
    // v0.10.2 需求15：直接调整的动作（步骤卡「…」与编辑表单用；各用例按需覆盖断言）。
    updateStep: vi.fn(async () => {}),
    moveStep: vi.fn(async () => {}),
    removeStep: vi.fn(async () => {}),
    holdStep: vi.fn(async () => {}),
    releaseStep: vi.fn(async () => {}),
    ...overrides,
  } as unknown as CommandCenterState;
}

const perStepTask = (overrides: Partial<CommandCenterTask> = {}): CommandCenterTask =>
  makeTask({ status: "confirming", executor_mode: "per_step", ...overrides });

const step = (overrides: Partial<CommandCenterStep> = {}): CommandCenterStep =>
  makeStep({ session_id: null, status: "queued", started_at: null, ...overrides });

const executorLine = (container: HTMLElement, stepId: string) =>
  container.querySelector(`[data-step-id="${stepId}"] [data-step-executor]`)?.textContent ?? null;

const option = (value: string) => document.querySelector(`[role="option"][data-option="${value}"]`) as HTMLElement | null;

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string, args: Record<string, unknown> = {}) => {
    switch (cmd) {
      case "command_center_step_for_session":
        return stepInfoById[String(args.sessionId)] ?? null;
      case "command_center_lead_task_for_session":
        return null;
      case "get_model_picker_options":
        return [
          { value: "zhipu/glm-5.3", label: "智谱 · glm-5.3", thinking_levels: ["off"], reasoning: false },
          { value: "zhipu/flash", label: "智谱 · flash", thinking_levels: ["off"], reasoning: false },
        ];
      case "get_active":
        return activeModels[String(args.agentId)] ?? null;
      case "command_center_list_tasks":
        return [];
      case "command_center_attention_count":
        return 0;
      // v0.10.2 需求15：方案卡上多了版本行 / 调整记录（plan-revisions.tsx），卡片用例挂上时会读。
      case "command_center_plan_revisions":
        return [];
      case "command_center_plan_revision_plan":
        return [];
      default:
        return null;
    }
  });
});

/** 面板用例用的「会话 → 属于哪一步」。 */
let stepInfoById: Record<string, ReturnType<typeof makeStepInfo>> = {};
/** 「换了执行者的步骤」当前激活模型：按智能体 id。 */
let activeModels: Record<string, { provider: string; model: string } | null> = {};

afterEach(() => {
  stepInfoById = {};
  activeModels = {};
  vi.restoreAllMocks();
});

// ── 纯规则 ─────────────────────────────────────────────────────────────────

describe("执行者方式的规则（和后端 executor_mode.rs 同口径）", () => {
  it("只有任务上记着分步指定才算；换没换执行者、能不能换都只看步骤自己", () => {
    expect(isPerStep(makeTask({ executor_mode: "per_step" }))).toBe(true);
    expect(isPerStep(makeTask({ executor_mode: "unified" }))).toBe(false);
    expect(isPerStep(null)).toBe(false);

    const task = perStepTask({ executor_agent_id: "jishu-self" });
    expect(executorIdOf(step(), task)).toBe("jishu-self");
    expect(executorIdOf(step({ agent_id: "claude_code" }), task)).toBe("claude_code");
    // 写的正是默认那一个、或只有空白：不算换。
    expect(switchedExecutor(step({ agent_id: "jishu-self" }), task)).toBe(false);
    expect(switchedExecutor(step({ agent_id: "   " }), task)).toBe(false);
    expect(switchedExecutor(step({ agent_id: "claude_code" }), task)).toBe(true);

    for (const status of ["queued", "ready", "running", "completed", "failed", "interrupted", "blocked", "skipped", "cancelled"] as const) {
      expect(canSwitchExecutor(step({ status })), status).toBe(status === "queued" || status === "ready");
    }
  });

  it("换执行者的候选：第一项是「默认（任务的默认执行者）」，不能用的照常列出、写明原因、禁用", () => {
    const options = executorOptions({
      agents: agents(),
      defaultLabel: "默认（Jishu Agent）",
      labelOf: (id) => ({ "jishu-self": "Jishu Agent", claude_code: "Claude Code", codex: "Codex" })[id] ?? "未识别的智能体",
      unusableOf: (agent) => `${agent.label}（未安装）`,
      iconOf: (id) => <i data-icon={id} />,
    });
    expect(options.map((item) => [item.value, item.label, item.disabled ?? false])).toEqual([
      ["", "默认（Jishu Agent）", false],
      ["jishu-self", "Jishu Agent", false],
      ["claude_code", "Claude Code", false],
      ["codex", "Codex（未安装）", true],
    ]);
    // 下拉当前选中的值：步骤指定了就是它，否则是「默认」那一项。
    expect(executorOptionOf(step())).toBe("");
    expect(executorOptionOf(step({ agent_id: "claude_code" }))).toBe("claude_code");
  });
});

// ── S5：步骤卡 ─────────────────────────────────────────────────────────────

describe("步骤卡：统一执行者的任务不多显示，分步指定的任务每一步都写执行者", () => {
  it("统一执行者：和以前一样，没有「执行：」那一行，也没有「…」", () => {
    const task = makeTask({ status: "active" });
    const { container } = render(
      <CommandCenterContext.Provider value={stateOf()}>
        <StepCard step={step({ status: "running" })} executorAgentId="jishu-self" task={task} />
      </CommandCenterContext.Provider>,
    );
    expect(container.querySelector("[data-step-executor]")).toBeNull();
    expect(container.querySelector("[data-step-more]")).toBeNull();
    expect(container.textContent).toContain("步骤 1 · 写验证码组件");
  });

  it("分步指定：每一步都写「执行：X」；「…」只在还没开始的步骤上（E26 / E27）", () => {
    const task = perStepTask({ status: "active" });
    const steps = [
      step({ id: "s-queued", position: 1 }),
      step({ id: "s-ready", position: 2, status: "ready" }),
      step({ id: "s-running", position: 3, status: "running", session_id: "sess-3" }),
      step({ id: "s-done", position: 4, status: "completed", agent_id: "claude_code" }),
      step({ id: "s-failed", position: 5, status: "failed" }),
    ];
    const { container } = render(
      <CommandCenterContext.Provider value={stateOf()}>
        <ul>
          {steps.map((item) => (
            <StepCard key={item.id} step={item} executorAgentId="jishu-self" task={task} />
          ))}
        </ul>
      </CommandCenterContext.Provider>,
    );
    expect(executorLine(container, "s-queued")).toBe("执行：Jishu Agent");
    expect(executorLine(container, "s-ready")).toBe("执行：Jishu Agent");
    expect(executorLine(container, "s-running")).toBe("执行：Jishu Agent");
    expect(executorLine(container, "s-done")).toBe("执行：Claude Code");
    expect(executorLine(container, "s-failed")).toBe("执行：Jishu Agent");
    expect([...container.querySelectorAll("[data-step-more]")].map((el) => el.closest("li")?.getAttribute("data-step-id"))).toEqual([
      "s-queued",
      "s-ready",
    ]);
  });

  it("分步指定：换了执行者的步骤写它自己当前的激活模型（S8）；任务定格的模型不往它身上套", async () => {
    activeModels = { claude_code: { provider: "anthropic", model: "claude-sonnet" } };
    const task = perStepTask({ status: "active", executor_provider: "zhipu", executor_model: "glm-5.3" });
    const { container } = render(
      <CommandCenterContext.Provider value={stateOf()}>
        <ul>
          <StepCard step={step({ id: "s-own" })} executorAgentId="jishu-self" task={task} />
          <StepCard step={step({ id: "s-switched", position: 2, agent_id: "claude_code" })} executorAgentId="jishu-self" task={task} />
        </ul>
      </CommandCenterContext.Provider>,
    );
    // 默认执行者那一步用的就是任务定格的模型：只写执行者，不重复写模型。
    expect(executorLine(container, "s-own")).toBe("执行：Jishu Agent");
    // 换了执行者、任务又定格了模型：问那一家自己的激活模型，写它（S8）。
    await waitFor(() => expect(executorLine(container, "s-switched")).toBe("执行：Claude Code · claude-sonnet"));
    // 问的是那一家自己的激活模型。
    expect(invokeMock.mock.calls.filter((call) => call[0] === "get_active").map((call) => call[1]?.agentId)).toEqual(["claude_code"]);
  });

  it("「…」里的「编辑」打开表单：换执行者在这里换（保存时把执行者随内容交给 updateStep）；选「默认」= 改回默认", () => {
    const updateStep = vi.fn(async () => {});
    const task = perStepTask({ status: "active" });
    const steps = [step({ id: "s-1" }), step({ id: "s-2", position: 2, agent_id: "claude_code" })];
    const { container } = render(
      <CommandCenterContext.Provider value={stateOf({ updateStep })}>
        <ul>
          {steps.map((item) => (
            <StepCard key={item.id} step={item} steps={steps} executorAgentId="jishu-self" task={task} />
          ))}
        </ul>
      </CommandCenterContext.Provider>,
    );
    fireEvent.click(container.querySelector('[data-step-id="s-1"] [data-step-more]') as HTMLElement);
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑" }));
    const editor = container.querySelector('[data-step-id="s-1"] [data-step-editor="edit"]') as HTMLElement;
    const picker = editor.querySelector('[data-picker="step-editor-agent"]') as HTMLElement;
    expect(picker).toHaveAttribute("data-value", "");
    // 候选：默认 + 全部智能体（不能用的禁用并写原因）。
    fireEvent.click(picker);
    expect(screen.getByRole("option", { name: "默认（Jishu Agent）" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Codex（未安装）" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(option("claude_code") as HTMLElement);
    expect(picker).toHaveAttribute("data-value", "claude_code");
    fireEvent.click(editor.querySelector('[data-step-editor-submit]') as HTMLElement);
    expect(updateStep).toHaveBeenCalledTimes(1);
    expect(updateStep).toHaveBeenCalledWith("s-1", expect.objectContaining({ agentId: "claude_code" }));

    // 已经换过的那一步：表单里选中的就是那一家；选「默认」改回去。
    fireEvent.click(container.querySelector('[data-step-id="s-2"] [data-step-more]') as HTMLElement);
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑" }));
    const switchedEditor = container.querySelector('[data-step-id="s-2"] [data-step-editor="edit"]') as HTMLElement;
    const switched = switchedEditor.querySelector('[data-picker="step-editor-agent"]') as HTMLElement;
    expect(switched).toHaveAttribute("data-value", "claude_code");
    fireEvent.click(switched);
    fireEvent.click(option("") as HTMLElement);
    fireEvent.click(switchedEditor.querySelector('[data-step-editor-submit]') as HTMLElement);
    expect(updateStep).toHaveBeenLastCalledWith("s-2", expect.objectContaining({ agentId: null }));
  });

  it("改不了的时候后端拒绝：原因写在表单里", async () => {
    const updateStep = vi.fn(async () => {
      throw new Error("只有还没开始的步骤可以改（步骤 2「写验证码组件」现在是「执行中」）");
    });
    const task = perStepTask({ status: "active" });
    const one = step({ id: "s-1", position: 2 });
    const { container } = render(
      <CommandCenterContext.Provider value={stateOf({ updateStep })}>
        <StepCard step={one} steps={[one]} executorAgentId="jishu-self" task={task} />
      </CommandCenterContext.Provider>,
    );
    fireEvent.click(container.querySelector("[data-step-more]") as HTMLElement);
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑" }));
    fireEvent.click(container.querySelector('[data-step-editor-submit]') as HTMLElement);
    expect(await screen.findByRole("alert")).toHaveTextContent("只有还没开始的步骤可以改");
  });

  it("方案待确认的卡片只读：没有「…」（换执行者由方案确认面板给的下拉负责）", () => {
    const task = perStepTask();
    const { container } = render(
      <CommandCenterContext.Provider value={stateOf()}>
        <StepCard step={step()} executorAgentId="jishu-self" task={task} locked />
      </CommandCenterContext.Provider>,
    );
    expect(container.querySelector("[data-step-more]")).toBeNull();
    expect(executorLine(container, "task-1-s1")).toBe("执行：Jishu Agent");
  });
});

// ── S4：方案确认面板 ────────────────────────────────────────────────────────

describe("方案确认面板：分步指定的任务每张卡带执行者选择，每一步默认选着默认执行者", () => {
  it("三张卡都带下拉、默认都是默认执行者；换完第 2 步才出「全部恢复默认」，恢复只动改过的", () => {
    const setStepAgent = vi.fn(async () => {});
    const task = perStepTask();
    const steps = [step({ id: "s-1", position: 1 }), step({ id: "s-2", position: 2 }), step({ id: "s-3", position: 3 })];
    const { container, rerender } = render(
      <CommandCenterContext.Provider value={stateOf({ setStepAgent })}>
        <PlanConfirmPanel task={task} steps={steps} executorAgentId="jishu-self" />
      </CommandCenterContext.Provider>,
    );
    const pickers = [...container.querySelectorAll('[data-picker="plan-agent"]')];
    expect(pickers).toHaveLength(3);
    for (const picker of pickers) expect(picker).toHaveAttribute("data-value", "");
    expect(container.querySelector("[data-step-more]")).toBeNull();
    expect(container.querySelector("[data-plan-reset-executors]")).toBeNull();
    expect(container.textContent).toContain("每一步默认用默认执行者，可以逐步切换");

    // 像真人那样把第 2 步换成 Claude Code。
    fireEvent.click(pickers[1] as HTMLElement);
    fireEvent.click(option("claude_code") as HTMLElement);
    expect(setStepAgent).toHaveBeenCalledWith("s-2", "claude_code", { provider: null, model: null });

    // 后端改完、界面重查：第 2 步是 Claude Code，这时才出「全部恢复默认」。
    rerender(
      <CommandCenterContext.Provider value={stateOf({ setStepAgent })}>
        <PlanConfirmPanel
          task={task}
          steps={[steps[0]!, step({ id: "s-2", position: 2, agent_id: "claude_code" }), steps[2]!]}
          executorAgentId="jishu-self"
        />
      </CommandCenterContext.Provider>,
    );
    const reset = container.querySelector("[data-plan-reset-executors]") as HTMLElement;
    expect(reset).toHaveTextContent("全部恢复默认");
    fireEvent.click(reset);
    expect(setStepAgent).toHaveBeenCalledTimes(2);
    expect(setStepAgent).toHaveBeenLastCalledWith("s-2", null, { provider: null, model: null });
  });

  it("执行者是内置智能体时多一个模型下拉（v0.10.2 需求15 第 8 条）：第一项「跟任务（模型名）」，选了随 set_step_agent 一起交；别家执行者不出", async () => {
    const setStepAgent = vi.fn(async () => {});
    // 任务定格了 glm-5.3-flash：第一项写它（候选里没有这一项时照抄模型名，绝不拼内部标识）。
    const task = perStepTask({ executor_provider: "zhipu", executor_model: "glm-5.3-flash" });
    const steps = [step({ id: "s-1" }), step({ id: "s-2", position: 2 })];
    const { container, rerender } = render(
      <CommandCenterContext.Provider value={stateOf({ setStepAgent })}>
        <PlanConfirmPanel task={task} steps={steps} executorAgentId="jishu-self" />
      </CommandCenterContext.Provider>,
    );
    const modelPickers = () => [...container.querySelectorAll('[data-picker="plan-agent-model"]')];
    await waitFor(() => expect(modelPickers()).toHaveLength(2));
    for (const picker of modelPickers()) expect(picker).toHaveAttribute("data-value", "");
    fireEvent.click(modelPickers()[0] as HTMLElement);
    expect(await screen.findByRole("option", { name: "跟任务（glm-5.3-flash）" })).toBeInTheDocument();
    // 选一个模型：只动模型，执行者照这一步现在的（默认的那一步给 null）。
    fireEvent.click(option("zhipu/flash") as HTMLElement);
    expect(setStepAgent).toHaveBeenCalledWith("s-1", null, { provider: "zhipu", model: "flash" });
    // 选回「跟任务」：清掉这一步自己定的模型（先等上一笔落定，下拉才不再暂禁）。
    await waitFor(() => expect(setStepAgent).toHaveBeenCalledTimes(1));
    fireEvent.click(modelPickers()[0] as HTMLElement);
    fireEvent.click(option("") as HTMLElement);
    expect(setStepAgent).toHaveBeenLastCalledWith("s-1", null, { provider: null, model: null });

    // 别家执行者不出这个下拉（第 2 步换成 Claude Code 后，只剩第 1 步有）。
    rerender(
      <CommandCenterContext.Provider value={stateOf({ setStepAgent })}>
        <PlanConfirmPanel
          task={task}
          steps={[steps[0]!, step({ id: "s-2", position: 2, agent_id: "claude_code" })]}
          executorAgentId="jishu-self"
        />
      </CommandCenterContext.Provider>,
    );
    await waitFor(() => expect(modelPickers()).toHaveLength(1));
  });

  it("统一执行者的任务：确认面板和以前一样，没有执行者选择，也没有「全部恢复默认」", () => {
    const { container } = render(
      <CommandCenterContext.Provider value={stateOf()}>
        <PlanConfirmPanel task={makeTask({ status: "confirming" })} steps={[step()]} executorAgentId="jishu-self" />
      </CommandCenterContext.Provider>,
    );
    expect(container.querySelector('[data-picker="plan-agent"]')).toBeNull();
    expect(container.querySelector("[data-step-executor]")).toBeNull();
    expect(container.querySelector("[data-plan-reset-executors]")).toBeNull();
  });
});

// ── S6：会话里的方案卡片 ───────────────────────────────────────────────────

describe("会话里的方案卡片：每一步固定「执行智能体」「模型」两栏（批次03 F2），待确认时可以直接切换", () => {
  const code = JSON.stringify({
    latest: true,
    batch_no: 1,
    reason: null,
    adjusted: false,
    plan: { title: "登录功能", steps: [{ id: "s1", title: "写接口", instruction: "做", project: "D:\\work\\jishu-hub", depends_on: [] }] },
  });

  function mount(task: CommandCenterTask, steps: CommandCenterStep[], status: TaskStatus, setStepAgent = vi.fn(async () => {})) {
    const state = stateOf({
      setStepAgent,
      detail: makeDetail({ task, steps, events: [] }),
    });
    return render(
      <CommandCenterContext.Provider value={state}>
        <LeadTaskContext.Provider value={{ taskId: task.id, taskStatus: status }}>
          <CommandCenterPlanCard code={code} />
        </LeadTaskContext.Provider>
      </CommandCenterContext.Provider>,
    );
  }

  it("分步指定、待确认：每一步的两栏都在，选着各自的执行者，换了调用同一份操作", () => {
    const setStepAgent = vi.fn(async () => {});
    const { container } = mount(
      perStepTask(),
      [step({ id: "s-1", position: 1 }), step({ id: "s-2", position: 2, agent_id: "claude_code" })],
      "confirming",
      setStepAgent,
    );
    const pickers = [...container.querySelectorAll('[data-picker="plan-card-agent"]')];
    expect(pickers.map((picker) => picker.getAttribute("data-value"))).toEqual(["", "claude_code"]);
    fireEvent.click(pickers[0] as HTMLElement);
    // 不能用的那一家选不了（禁用并写明原因），能选的选上就是改这一步。
    expect(screen.getByRole("option", { name: "Codex（未安装）" })).toBeDisabled();
    fireEvent.click(option("claude_code") as HTMLElement);
    expect(setStepAgent).toHaveBeenCalledWith("s-1", "claude_code", { provider: null, model: null });
  });

  it("分步指定、已经在跑：开始了的步骤两栏只读（样子一样、不能点）；没开始的可以改", () => {
    const { container } = mount(
      perStepTask({ status: "active" }),
      [
        step({ id: "s-1", position: 1, status: "running", session_id: "sess-1" }),
        step({ id: "s-2", position: 2, status: "queued" }),
      ],
      "active",
    );
    const pickers = [...container.querySelectorAll('[data-picker="plan-card-agent"]')] as HTMLButtonElement[];
    expect(pickers).toHaveLength(2);
    expect(pickers[0]).toBeDisabled();
    expect(pickers[0]).toHaveAttribute("data-value", "");
    expect(pickers[1]).not.toBeDisabled();
  });

  it("统一执行者：卡片上没有这两栏（E27）", () => {
    const { container } = mount(makeTask({ status: "confirming" }), [step()], "confirming");
    expect(container.querySelector("[data-plan-card-executor-picker]")).toBeNull();
    expect(container.querySelector('[data-picker="plan-card-agent"]')).toBeNull();
  });
});

// ── S7：右上角「任务」弹窗 ─────────────────────────────────────────────────

describe("右上角「任务」弹窗：分步指定的任务每一步显示执行者，「本步骤」也显示", () => {
  const ctx = (sessionId: string | null) => ({ sessionId, sessionMeta: { projectPath: "D:\\work\\jishu-hub" }, closePanel: vi.fn() }) as never;

  it("步骤会话：每一步的名字下面写「执行：X」；本步骤也写", async () => {
    stepInfoById = {
      "sess-step": makeStepInfo({
        executor_mode: "per_step",
        steps: [
          makeStepInfo().steps[0]!,
          { ...makeStepInfo().steps[1]!, agent_id: "claude_code" },
        ],
      }),
    };
    const { container } = render(<CommandCenterStepPanelBody ctx={ctx("sess-step")} />);
    await waitFor(() => expect(container.querySelectorAll("[data-panel-step-executor]")).toHaveLength(2));
    expect([...container.querySelectorAll("[data-panel-step-executor]")].map((el) => el.textContent)).toEqual([
      "执行：Jishu Agent",
      "执行：Claude Code",
    ]);
    expect(container.querySelector("[data-panel-step-executor-current]")).toHaveTextContent("执行：Jishu Agent");
  });

  it("主会话：同样每一步写；统一执行者的任务不写", async () => {
    stepInfoById = {};
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "command_center_lead_task_for_session" ? makeLeadInfo({ executor_mode: "per_step" }) : null,
    );
    const first = render(<CommandCenterStepPanelBody ctx={ctx("sess-lead")} />);
    await waitFor(() => expect(first.container.querySelectorAll("[data-panel-step-executor]")).toHaveLength(2));
    expect(first.container.querySelector("[data-panel-step-executor-current]")).toBeNull();
    first.unmount();

    invokeMock.mockImplementation(async (cmd: string) => (cmd === "command_center_lead_task_for_session" ? makeLeadInfo() : null));
    const unified = render(<CommandCenterStepPanelBody ctx={ctx("sess-lead")} />);
    await waitFor(() => expect(unified.container.querySelector("[data-panel-step-list]")).not.toBeNull());
    expect(unified.container.querySelector("[data-panel-step-executor]")).toBeNull();
    expect(unified.container.textContent).toContain("全部步骤");
  });
});

// ── L3 / L4：状态行与「没有拿到方案」的卡 ──────────────────────────────────

describe("出方案没拿到方案：会话里的状态行照时间线写，「需要你处理」里给重试 / 调整 / 取消", () => {
  const gaveUp = "等待分派者回应超时，任务需要处理：出方案超过 120 秒还没拿到可执行的方案。可以重试、调整方案或取消任务";

  it("planStatusOf：第 k 次没拿到、正在重试 → retrying；放弃后任务在「需要你处理」→ gaveUp；翻篇了就不写", () => {
    const task = (status: TaskStatus) => makeTask({ status });
    expect(planStatusOf(null)).toBeNull();
    expect(planStatusOf(makeDetail({ task: task("dispatching") }))).toBeNull();
    const retrying = makeDetail({
      task: task("dispatching"),
      events: [makeEvent({ seq: 1 }), makeEvent({ seq: 2, kind: "dispatch_failed", text: "第 1 次没有拿到可执行的方案：…，正在重试（第 1 / 3 次）" })],
    });
    expect(planStatusOf(retrying)).toEqual({ kind: "retrying", text: "第 1 次没有拿到可执行的方案：…，正在重试（第 1 / 3 次）" });
    // 任务已经不在出方案了：这一笔不再写。
    expect(planStatusOf(makeDetail({ task: task("attention"), events: retrying.events }))).toBeNull();

    const gave = makeDetail({
      task: task("attention"),
      steps: [],
      events: [makeEvent({ seq: 1 }), makeEvent({ seq: 5, kind: "dispatch_gave_up", text: gaveUp })],
    });
    expect(planStatusOf(gave)).toEqual({ kind: "gave_up", text: gaveUp });
    // 带步骤的任务放弃之后按步骤重算状态：不必一直提醒。
    expect(planStatusOf({ ...gave, task: task("active") })).toBeNull();
    // 人点了重试（新的一轮开始了）：上一笔翻篇。
    expect(planStatusOf({ ...gave, events: [...gave.events, makeEvent({ seq: 9, kind: "plan_retry_requested", text: "已重试" })] })).toBeNull();
    // 方案落地了：也不写。
    expect(planStatusOf({ ...gave, task: task("confirming"), events: [...gave.events, makeEvent({ seq: 9, kind: "plan_adopted", text: "" })] })).toBeNull();
  });

  it("planFailureOf：任务停在「需要你处理」且一个步骤都没有才算；原因取时间线上最后那一句", () => {
    expect(planFailureOf(null)).toBeNull();
    expect(planFailureOf(makeDetail())).toBeNull();
    const detail: TaskDetail = {
      ...makeDetail({ task: makeTask({ status: "attention" }) }),
      steps: [],
      events: [makeEvent({ kind: "dispatch_gave_up", text: "第一句" }), makeEvent({ seq: 2, kind: "plan_retry_requested", text: "已重试" }), makeEvent({ seq: 3, kind: "dispatch_gave_up", text: "你点了停止" })],
    };
    expect(planFailureOf(detail)).toBe("你点了停止");
    expect(planFailureOf({ ...detail, task: makeTask({ status: "active" }) })).toBeNull();
    // 处理面板里它排最前面。
    const items = deriveAttentionItems(detail, 0);
    expect(items[0]).toEqual({ type: "plan", key: "plan", reason: "你点了停止" });
  });

  it("状态行：照时间线那一句写，重试中带着在动的标记", () => {
    const retrying = render(<PlanStatusLine status={{ kind: "retrying", text: "第 1 次没有拿到可执行的方案，正在重试（第 1 / 3 次）" }} />);
    expect(retrying.container.querySelector("[data-plan-status]")).toHaveAttribute("data-plan-status", "retrying");
    expect(retrying.container.querySelector("[data-plan-status-text]")).toHaveTextContent("正在重试（第 1 / 3 次）");
    retrying.unmount();
    const gave = render(<PlanStatusLine status={{ kind: "gave_up", text: gaveUp }} />);
    expect(gave.container.querySelector("[data-plan-status]")).toHaveAttribute("data-plan-status", "gave_up");
    expect(gave.getByRole("status")).toHaveTextContent("出方案超过 120 秒");
  });

  it("lead_no_plan（这一轮结束了却没交方案）：不算出方案失败——状态行照记录说、等人接话；不进「需要你处理」", () => {
    const waitingText = "主智能体这一轮没有交方案，可能在等你回答。到会话页签接着说";
    const waiting = makeDetail({
      task: makeTask({ status: "pending" }),
      steps: [],
      events: [makeEvent({ seq: 1 }), makeEvent({ seq: 4, kind: "lead_no_plan", text: waitingText })],
    });
    expect(planStatusOf(waiting)).toEqual({ kind: "waiting_user", text: waitingText });
    // 不算「出方案失败」：不进「需要你处理」的方案卡（任务还停在「待分派」，本来也不该转那一档）。
    expect(planFailureOf(waiting)).toBeNull();
    expect(deriveAttentionItems(waiting, 0).some((item) => item.type === "plan")).toBe(false);
    // 方案落地 / 人又发起了新的一轮：翻篇不写。
    expect(planStatusOf({ ...waiting, events: [...waiting.events, makeEvent({ seq: 9, kind: "plan_adopted", text: "" })] })).toBeNull();
    expect(planStatusOf({ ...waiting, events: [...waiting.events, makeEvent({ seq: 9, kind: "dispatch_requested", text: "" })] })).toBeNull();
    // 任务取消 / 结束了：不再是等用户接话的事。
    expect(planStatusOf({ ...waiting, task: makeTask({ status: "cancelled" }) })).toBeNull();
    expect(planStatusOf({ ...waiting, task: makeTask({ status: "done" }) })).toBeNull();
    // 旧任务的时间线上还留着「点了停止」那一句（现在人点停止、还没出方案时什么都不记）：照样照写。
    const stoppedText = "你点了停止，这一轮没有出方案。到会话页签接着说";
    expect(
      planStatusOf(makeDetail({
        task: makeTask({ status: "pending" }),
        steps: [],
        events: [makeEvent({ seq: 6, kind: "lead_no_plan", text: stoppedText })],
      })),
    ).toEqual({ kind: "waiting_user", text: stoppedText });
  });

  it("lead_no_plan 与「没拿到」并存：时间线上谁最新听谁的", () => {
    const waitingText = "主智能体这一轮没有交方案，可能在等你回答。到会话页签接着说";
    // lead_no_plan 更新：写它（waiting_user），不写更早的失败。
    const waiting = makeDetail({
      task: makeTask({ status: "pending" }),
      steps: [],
      events: [
        makeEvent({ seq: 1, kind: "dispatch_failed", text: "第 1 次没有拿到可执行的方案：…，正在重试（第 1 / 3 次）" }),
        makeEvent({ seq: 6, kind: "lead_no_plan", text: waitingText }),
      ],
    });
    expect(planStatusOf(waiting)).toEqual({ kind: "waiting_user", text: waitingText });
    // 「没拿到」更新：写失败那笔（任务在出方案 → retrying）。
    const failed = makeDetail({
      task: makeTask({ status: "dispatching" }),
      steps: [],
      events: [
        makeEvent({ seq: 2, kind: "lead_no_plan", text: waitingText }),
        makeEvent({ seq: 6, kind: "dispatch_failed", text: "第 2 次没有拿到可执行的方案：…，正在重试（第 2 / 3 次）" }),
      ],
    });
    expect(planStatusOf(failed)).toEqual({ kind: "retrying", text: "第 2 次没有拿到可执行的方案：…，正在重试（第 2 / 3 次）" });
  });

  it("状态行：lead_no_plan 那笔没有「在动」的标记（不是在重试，是在等人）", () => {
    const waiting = render(<PlanStatusLine status={{ kind: "waiting_user", text: "主智能体这一轮没有交方案，可能在等你回答。到会话页签接着说" }} />);
    expect(waiting.container.querySelector("[data-plan-status]")).toHaveAttribute("data-plan-status", "waiting_user");
    expect(waiting.container.querySelector("[data-plan-status-text]")).toHaveTextContent("没有交方案");
    expect(waiting.container.querySelector(".animate-spin")).toBeNull();
  });

  it("英文界面下 waiting_user 的标记照在（data-plan-status 不随语言变；空文字的回退句走词典、不带汉字）", async () => {
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    try {
      const waiting = render(<PlanStatusLine status={{ kind: "waiting_user", text: "" }} />);
      expect(waiting.container.querySelector("[data-plan-status]")).toHaveAttribute("data-plan-status", "waiting_user");
      const text = waiting.container.querySelector("[data-plan-status-text]");
      expect(text?.textContent).not.toMatch(/[\u3400-\u9fff]/);
      expect(text?.textContent).not.toBe("");
    } finally {
      await act(async () => {
        await i18n.changeLanguage("zh");
      });
    }
  });

  it("「需要你处理」里的卡：写明原因；重试走重试、调整方案要写一句、取消是两段式", async () => {
    const retryPlan = vi.fn(async () => {});
    const replanTask = vi.fn(async () => {});
    const cancelTask = vi.fn(async () => {});
    const state = stateOf({
      retryPlan,
      replanTask,
      cancelTask,
      detail: makeDetail({
        task: makeTask({ status: "attention" }),
        steps: [],
        events: [makeEvent({ kind: "dispatch_gave_up", text: "你点了停止，这次没有拿到方案，任务需要你处理。可以重试、调整方案或取消任务" })],
      }),
    });
    const { container } = render(
      <CommandCenterContext.Provider value={state}>
        <AttentionPanel />
      </CommandCenterContext.Provider>,
    );
    const card = container.querySelector("[data-plan-failed]") as HTMLElement;
    expect(card).toHaveTextContent("没有拿到方案");
    expect(card).toHaveTextContent("你点了停止，这次没有拿到方案");

    fireEvent.click(within(card).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(retryPlan).toHaveBeenCalledWith("task-1"));
    // 点完一个动作要等按钮恢复可用再点下一个：动作的「进行中」收尾（useActionState 的
    // setPending(null)）是异步的一拍，整包并跑时 mock 已被调用 ≠ 界面已解锁，立刻点会撞上
    // 还没解开的 disabled（偶发红的根因——按钮在动作进行中禁用是组件本来的行为，不是缺陷）。
    const adjustButton = within(card).getByRole("button", { name: "调整方案" });
    await waitFor(() => expect(adjustButton).not.toBeDisabled());

    fireEvent.click(adjustButton);
    const note = within(card).getByRole("textbox", { name: "调整要求" });
    fireEvent.change(note, { target: { value: "先只做登录页" } });
    fireEvent.click(within(card).getByRole("button", { name: "按这句话重新分派" }));
    await waitFor(() => expect(replanTask).toHaveBeenCalledWith("task-1", "先只做登录页"));
    const cancelButton = within(card).getByRole("button", { name: "取消任务" });
    await waitFor(() => expect(cancelButton).not.toBeDisabled());

    fireEvent.click(cancelButton);
    fireEvent.click(within(card).getByRole("button", { name: "再点一次确认" }));
    await waitFor(() => expect(cancelTask).toHaveBeenCalledWith("task-1"));
  });
});

// ── L2：动作块还没写完 ─────────────────────────────────────────────────────

const FENCE = "```";

describe("L2：动作块围栏的扫描（只认带 jishu-action 语言标记的起始行）", () => {
  it("围栏起始之后、还没闭合：从起始行起换成占位；闭合了就不动", () => {
    const open = `${FENCE}jishu-action\n{"type": "replan", "inst`;
    expect(shieldLeadActionBlocks(`好的，我来调整。\n\n${open}`)).toBe(
      `好的，我来调整。\n\n${FENCE}${ACTION_BLOCK_PENDING_LANGUAGE}\n${FENCE}`,
    );
    // 只有起始行、内容还没来。
    expect(shieldLeadActionBlocks(`${FENCE}jishu-action`)).toBe(`${FENCE}${ACTION_BLOCK_PENDING_LANGUAGE}\n${FENCE}`);
    // 闭合了：原样（交给现有解析）。
    const closed = `${FENCE}jishu-action\n{"type": "replan", "instruction": "去掉依赖"}\n${FENCE}`;
    expect(shieldLeadActionBlocks(`好的。\n\n${closed}`)).toBeNull();
  });

  it("语言标记还没打完的那一行也收进占位；别的代码块一个字不动", () => {
    expect(shieldLeadActionBlocks(`等等。\n${FENCE}jishu-act`)).toBe(`等等。\n${FENCE}${ACTION_BLOCK_PENDING_LANGUAGE}\n${FENCE}`);
    // 只有三个反引号、还看不出是哪种：不动。
    expect(shieldLeadActionBlocks(`${FENCE}`)).toBeNull();
    // 普通代码块：没闭合也不动（B01-CU-2）。
    const js = `const a = 1;`;
    for (const language of ["js", "python", "json", "jishu-action-x", "Jishu-Action"]) {
      expect(shieldLeadActionBlocks(`${FENCE}${language}\n${js}`), language).toBeNull();
    }
    // 波浪线围栏里的反引号围栏是内容，不算。
    expect(shieldLeadActionBlocks(`~~~\n${FENCE}jishu-action\n{"a": 1}\n~~~`)).toBeNull();
    expect(shieldLeadActionBlocks(`~~~\n${FENCE}jishu-action\n{"a": 1}`)).toBeNull();
    // 句子中间的行内反引号不算围栏。
    expect(shieldLeadActionBlocks(`看 ${FENCE}jishu-action${FENCE} 这个格式`)).toBeNull();
    // 四个反引号的围栏：照样认，收尾要四个。
    expect(shieldLeadActionBlocks("````jishu-action\n{}\n``")).toBe(`${FENCE}${ACTION_BLOCK_PENDING_LANGUAGE}\n${FENCE}`);
  });
});

describe("L2：直播里的动作块", () => {
  const sessionId = "session-lead-action-stream";
  let frameSeq = 0;
  const queued = new Map<number, FrameRequestCallback>();
  const runFrames = () => {
    const due = [...queued.values()];
    queued.clear();
    for (const frame of due) frame(0);
  };
  const push = (delta: string) =>
    act(() => {
      streamStore.push(sessionId, { session_id: sessionId, event_type: "text_delta", data: { kind: "text_delta", delta } } as StreamChunk);
      runFrames();
    });
  // 这一组验的是直播：这一轮在输出（`live`）。回合结束以后换成列表的回放来画，那一头见
  // message-view-lead-action.test.tsx。
  const mount = (shielded: boolean) => {
    const message = <StreamingMessage sessionId={sessionId} />;
    return render(
      <BlockRenderersProvider enabled={new Set([COMMAND_CENTER_ACTION_NOTE_PLUGIN_ID])}>
        {shielded ? <LeadActionStreamShield live>{message}</LeadActionStreamShield> : message}
      </BlockRenderersProvider>,
    );
  };

  beforeEach(() => {
    frameSeq = 0;
    queued.clear();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      queued.set(++frameSeq, cb);
      return frameSeq;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      queued.delete(id);
    });
    streamStore.drop(sessionId);
    streamStore.flushNow();
    streamStore.start(sessionId, "把第 4 步换成 Codex");
  });

  afterEach(() => {
    streamStore.drop(sessionId);
    vi.unstubAllGlobals();
  });

  it("B01-CU-1：起始行之后不画代码块，先出占位；闭合后画成「主智能体的决定」", () => {
    const view = mount(true);
    push("好的，我来调整。\n\n");
    push(`${FENCE}jishu-action\n{"type": "replan", "inst`);
    // 起始后：占位在，代码块不在。
    expect(view.container.querySelector('[data-lead-action="pending"]')).toHaveTextContent("正在读取主智能体的决定…");
    expect(view.container.querySelector("pre")).toBeNull();
    expect(view.container.textContent).not.toContain("jishu-action");
    expect(view.container.textContent).toContain("好的，我来调整。");

    push(`ruction": "去掉依赖"}\n${FENCE}`);
    expect(view.container.querySelector('[data-lead-action="pending"]')).toBeNull();
    expect(view.container.querySelector('[data-lead-action="replan"]')).toHaveTextContent("主智能体的决定：调整方案——去掉依赖");
    expect(view.container.querySelector("pre")).toBeNull();
  });

  it("围栏闭上了但里面还是空的（读会话把没收尾的围栏补齐后的样子）：照占位画，不当空代码块、也不误报「附带了一个决定」", () => {
    const view = mount(true);
    push(`${FENCE}jishu-action\n${FENCE}`);
    expect(view.container.querySelector('[data-lead-action="pending"]')).toHaveTextContent("正在读取主智能体的决定…");
    expect(view.container.querySelector('[data-lead-action="unknown"]')).toBeNull();
    expect(view.container.querySelector("pre")).toBeNull();
  });

  it("包着这一层之外的会话照旧：没闭合的动作块也交给插件（和回放同一个判法，不露围栏里的 JSON）；普通代码块在两种情况下都不受影响", () => {
    const plain = mount(false);
    push(`${FENCE}jishu-action\n{"type": "replan"`);
    // 没包 shield：没有占位。v0.10.2 需求15 起直播也先问插件（与回放同构——见 plan-card-render-paths.test.tsx）：
    // 认不出类型的动作块按插件自己的规矩画成「附带了一个决定」，不再按普通代码块把围栏里的 JSON 露出来
    //（回放一直是这个画法）。
    expect(plain.container.querySelector('[data-lead-action="pending"]')).toBeNull();
    expect(plain.container.querySelector('[data-lead-action="unknown"]')).toHaveTextContent(
      "主智能体附带了一个决定",
    );
    expect(plain.container.querySelector("pre")).toBeNull();
    plain.unmount();

    // 另起一轮（同一条会话的新一轮）：普通代码块在包着这一层的会话里也不受影响（B01-CU-2）。
    streamStore.drop(sessionId);
    streamStore.flushNow();
    streamStore.start(sessionId, "写个脚本");
    const shielded = mount(true);
    push(`${FENCE}python\nprint(1)`);
    expect(shielded.container.querySelector("pre")).toHaveTextContent("print(1)");
    expect(shielded.container.querySelector('[data-lead-action="pending"]')).toBeNull();
  });
});

// ── D27 甲：步骤卡的复核摘要最多两行 ─────────────────────────────────────

describe("已暂缓的步骤加「跳过」入口（v0.10.2 需求15 批次02）", () => {
  it("已暂缓的卡上有「跳过」（两段式，点两次才跳）；没有推进 / 重试；别的状态照旧", async () => {
    const task = makeTask({ status: "active" });
    const skipStep = vi.fn(async () => {});
    const paused = makeStep({ id: "s-paused", position: 1, status: "paused", session_id: null });
    const { container } = render(
      <CommandCenterContext.Provider value={stateOf({ skipStep })}>
        <StepCard step={paused} executorAgentId="jishu-self" task={task} />
      </CommandCenterContext.Provider>,
    );
    const card = container.querySelector('[data-step-id="s-paused"]') as HTMLElement;
    expect(within(card).queryByRole("button", { name: "推进" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "重试" })).toBeNull();
    const skip = within(card).getByRole("button", { name: "跳过" });
    fireEvent.click(skip);
    expect(skipStep).not.toHaveBeenCalled();
    fireEvent.click(within(card).getByRole("button", { name: "再点一次确认" }));
    await waitFor(() => expect(skipStep).toHaveBeenCalledWith("s-paused"));
  });
});

describe("步骤卡的复核摘要：最多两行，全文在 title 里（D27 甲）", () => {
  const summary =
    "已核对 C:\\Users\\someone\\projects\\a-really-long-project-directory-name\\src\\components\\very\\deep\\nested\\file.tsx：" +
    "文件已建好，内容核对无误；另外把 docs 下的说明补了一段，命令跑过一遍没有报错。";
  const noteOf = (container: HTMLElement) =>
    Array.from(container.querySelectorAll("[data-step-id] > p")).find((p) => p.textContent === summary) ?? null;

  it("做完了的一步：摘要限两行，悬浮看得到全文", () => {
    const { container } = render(
      <CommandCenterContext.Provider value={stateOf()}>
        <StepCard step={step({ status: "completed", result_summary: summary })} executorAgentId="jishu-self" task={makeTask({ status: "active" })} />
      </CommandCenterContext.Provider>,
    );
    const note = noteOf(container);
    expect(note).not.toBeNull();
    expect(note).toHaveClass("line-clamp-2");
    expect(note).not.toHaveClass("line-clamp-3");
    expect(note?.getAttribute("title")).toBe(summary);
  });

  it("出错的说明照旧限三行", () => {
    const { container } = render(
      <CommandCenterContext.Provider value={stateOf()}>
        <StepCard step={step({ status: "failed", error: summary })} executorAgentId="jishu-self" task={makeTask({ status: "active" })} />
      </CommandCenterContext.Provider>,
    );
    const note = noteOf(container);
    expect(note).not.toBeNull();
    expect(note).toHaveClass("line-clamp-3");
    expect(note).not.toHaveClass("line-clamp-2");
    expect(note?.getAttribute("title")).toBe(summary);
  });
});
