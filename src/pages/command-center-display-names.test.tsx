/**
 * 显示名（DEVELOP_READ §5.2）：任务指挥台写到智能体与模型的地方只写名字，不写内部标识。
 * 智能体名与聊天页的智能体切换器同一来源（useAgent() 的智能体清单）；模型名与
 * 聊天页选模型同一来源（get_model_picker_options 的显示标签）。
 *
 * 复现截图里的情形：指挥台候选清单里没有这个智能体，详情一度显示了「jishu-self ·
 * zhipu/glm-5.4」。
 */
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
import { argsOf, installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { showBoard } from "@/features/command-center/__fixtures__/show-board";
import { openCreateFormUi } from "@/features/command-center/__fixtures__/open-create-form";
import { resetCenterViewForTests } from "@/features/command-center/command-center-view";
afterEach(() => resetCenterViewForTests());
import { makeDetail, makeStep, makeTask } from "@/features/command-center/__fixtures__/test-data";
import type { ModelPickerOption } from "@/features/chat-core/use-model-picker";
import type { CommandCenterAgent, TaskListItem } from "@/features/command-center/types";
import { closePickers, openPicker, pickerValue, pickerTrigger } from "@/features/command-center/__fixtures__/picker-helpers";

const { invokeMock, chatState } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  // 聊天作用域的智能体清单（agent_list_statuses 的形状，只留这里用得到的字段）。
  chatState: { agents: [] as Array<{ id: string; display_name: string }> },
}));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: chatState.agents }),
}));

// 智能体头像：真的 AgentLogo 要主题提供者，这里换成只画记号的替身（图标有没有接上靠记号核对）。
vi.mock("@/agents/AgentLogo", () => ({
  AgentLogo: ({ agentId }: { agentId: string }) => <span data-agent-logo={agentId} />,
}));
// 没选任务时会话页签里是常规新会话页（发起页）：换成只照发起适配画的替身。
vi.mock("@/pages/chat-page", async () => {
  const { ChatPageStub } = await import("@/features/command-center/__fixtures__/start-page-stub");
  return { ChatPage: ChatPageStub };
});

const GLM: ModelPickerOption = {
  value: "zhipu/glm-5.4",
  label: "智谱 AI · glm-5.4",
  thinking_levels: ["off"],
  reasoning: false,
};
const OTHER: ModelPickerOption = {
  value: "zhipu/other",
  label: "智谱 AI · other",
  thinking_levels: ["off"],
  reasoning: false,
};

const JISHU = { id: "jishu-self", display_name: "Jishu Agent" };

async function openTask(overrides: {
  task?: Partial<TaskListItem>;
  agents?: CommandCenterAgent[];
  modelOptions?: ModelPickerOption[];
} = {}) {
  const task = makeTask({ dispatcher_provider: "zhipu", dispatcher_model: "glm-5.4", ...overrides.task });
  installBackend(invokeMock, {
    tasks: [task],
    details: { "task-1": makeDetail({ steps: [makeStep()], task }) },
    // 指挥台自己的候选清单（默认故意不含这个智能体）。
    agents: overrides.agents ?? [],
    modelOptions: { "jishu-self": overrides.modelOptions ?? [GLM] },
  });
  const { container } = render(
    <CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />,
  );
  await showBoard("task-1");
  // 详情渲染出来的标志：中栏出现了「执行智能体」这一行（左栏现在按状态分组，标题不止一个）。
  await screen.findByText("执行智能体");
  return container;
}

/** 「执行智能体」那一行里标签后面的值。 */
function executorText(): string {
  const label = screen.getByText("执行智能体");
  return (label.nextElementSibling?.textContent ?? "").trim();
}

function bodyText(): string {
  return document.body.textContent ?? "";
}

describe("任务详情：分派模型 / 执行智能体写显示名，不写内部标识", () => {
  beforeEach(() => {
    chatState.agents = [];
    window.localStorage.clear();
  });

  it("智能体名取自聊天页的智能体清单，模型名取自模型选择器的显示标签", async () => {
    chatState.agents = [JISHU];
    await openTask();

    expect(await screen.findByText("Jishu Agent · 智谱 AI · glm-5.4")).toBeInTheDocument();
    expect(executorText()).toBe("Jishu Agent · 跟随聊天页的激活模型");
    // 页面文字里没有任何内部标识。
    expect(bodyText()).not.toContain("jishu-self");
    expect(bodyText()).not.toContain("zhipu/glm-5.4");
    expect(bodyText()).not.toContain("zhipu");
    // 模型名与聊天页选模型同源：同一条命令、按分派智能体取候选。
    expect(argsOf(invokeMock, "get_model_picker_options")).toContainEqual({ agentId: "jishu-self" });
  });

  it("候选清单里找不到这一项：只显示模型名", async () => {
    chatState.agents = [JISHU];
    await openTask({ modelOptions: [OTHER] });
    expect(await screen.findByText("Jishu Agent · glm-5.4")).toBeInTheDocument();
    expect(bodyText()).not.toContain("zhipu");
  });

  it("任务只记了模型、没记服务商：只显示模型名", async () => {
    chatState.agents = [JISHU];
    await openTask({ task: { dispatcher_provider: null } });
    expect(await screen.findByText("Jishu Agent · glm-5.4")).toBeInTheDocument();
  });

  it("任务没记模型：显示「智能体默认模型」", async () => {
    chatState.agents = [JISHU];
    await openTask({ task: { dispatcher_provider: null, dispatcher_model: null } });
    expect(await screen.findByText("Jishu Agent · 智能体默认模型")).toBeInTheDocument();
  });

  it("任务定格了执行模型：执行者一行写「执行者 · 模型」的显示名，不写内部标识", async () => {
    chatState.agents = [JISHU];
    await openTask({ task: { executor_provider: "zhipu", executor_model: "other" }, modelOptions: [GLM, OTHER] });
    expect(await screen.findByText("Jishu Agent · 智谱 AI · other")).toBeInTheDocument();
    expect(executorText()).toBe("Jishu Agent · 智谱 AI · other");
    expect(document.body.textContent).not.toContain("zhipu/other");
  });

  it("两处清单都没有这个智能体：中性占位，仍不显示标识", async () => {
    await openTask();
    expect(await screen.findByText("未识别的智能体 · 智谱 AI · glm-5.4")).toBeInTheDocument();
    expect(executorText()).toBe("未识别的智能体 · 跟随聊天页的激活模型");
    expect(bodyText()).not.toContain("jishu-self");
  });

  it("候选清单给的 label 就是原始 id：当作没有，改用聊天页的名字", async () => {
    chatState.agents = [JISHU];
    await openTask({ agents: [{ id: "jishu-self", builtin: true, label: "jishu-self", usable: true, unusable_reason: null }] });
    expect(await screen.findByText("Jishu Agent · 智谱 AI · glm-5.4")).toBeInTheDocument();
    expect(bodyText()).not.toContain("jishu-self");
  });

  it("聊天页清单里没有、候选清单里有正常的名字：用候选清单的", async () => {
    await openTask({ agents: [{ id: "jishu-self", builtin: true, label: "Jishu Agent", usable: true, unusable_reason: null }] });
    expect(await screen.findByText("Jishu Agent · 智谱 AI · glm-5.4")).toBeInTheDocument();
    expect(executorText()).toBe("Jishu Agent · 跟随聊天页的激活模型");
  });

  it("新建任务表单的两组选择器同样只写名字", async () => {
    chatState.agents = [JISHU];
    installBackend(invokeMock, {
      tasks: [],
      agents: [
        { id: "jishu-self", builtin: true, label: "jishu-self", usable: true, unusable_reason: null },
        { id: "claude_code", builtin: false, label: "Claude Code", usable: true, unusable_reason: null },
      ],
      modelOptions: { "jishu-self": [GLM] },
    });
    render(<CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />);
    await openCreateFormUi();
    await screen.findByRole("textbox", { name: "要做成什么" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // 触发件上写的是选中的那一项的名字。
    expect(pickerValue("dispatcher", "agent")).toBe("jishu-self");
    expect(pickerTrigger("dispatcher", "agent")).toHaveTextContent("Jishu Agent");
    expect(pickerTrigger("executor", "agent")).toHaveTextContent("Jishu Agent");
    // 点开执行者的智能体：两项都写名字，没有内部标识。
    const options = openPicker("executor", "agent");
    expect(options.map((option) => option.textContent?.trim())).toEqual(["Jishu Agent", "Claude Code"]);
    closePickers();
    expect(document.body.textContent).not.toContain("jishu-self");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});
