/**
 * 只读的「执行设置」胶囊（v0.10.2 需求15 批次01 第 9 条）：主会话输入框那一排挂着的那一枚。
 * 按钮上的字恒为「执行设置」；点开是只读面板（执行者方式、默认执行者和模型、自动执行、项目范围、
 * 分派者和模型、审批方式）。任务执行中、需要你处理、已完成都一样挂着——它只随任务建好出现，不看状态。
 */
import i18n from "@/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import { TaskSettingsChip } from "./task-settings-chip";
import { makeTask } from "../__fixtures__/test-data";
import type { CommandCenterTask, TaskStatus } from "../types";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
// 「智能体显示名」那个钩子读 @/agents 的上下文：换成固定的替身。
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));

function stateOf(): CommandCenterState {
  return {
    agents: [
      { id: "jishu-self", builtin: true, label: "Jishu Agent", usable: true, unusable_reason: null },
      { id: "claude_code", builtin: false, label: "Claude Code", usable: true, unusable_reason: null },
    ],
    projects: [
      { path: "D:\\work\\jishu-hub", name: "jishu-hub", display_name: "jishu-hub" },
      { path: "D:\\work\\alpha", name: "alpha", display_name: "alpha（work）" },
    ],
    projectLabel: (path: string | null) =>
      ({ "D:\\work\\jishu-hub": "jishu-hub", "D:\\work\\alpha": "alpha（work）" })[path ?? ""] ?? null,
  } as unknown as CommandCenterState;
}

function mount(task: CommandCenterTask) {
  return render(
    <CommandCenterContext.Provider value={stateOf()}>
      <TaskSettingsChip task={task} />
    </CommandCenterContext.Provider>,
  );
}

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  // 模型显示名走模型选择器候选（get_model_picker_options，只读）。
  invokeMock.mockImplementation(async (cmd: string) => {
    if (cmd === "get_model_picker_options") {
      return [
        { value: "zhipu/glm-5.3", label: "智谱 · glm-5.3", thinking_levels: ["off"], reasoning: false },
        { value: "zhipu/glm-5.3-flash", label: "智谱 · glm-5.3-flash", thinking_levels: ["off"], reasoning: false },
      ];
    }
    return null;
  });
});

describe("「执行设置」胶囊：按钮的字恒定", () => {
  it("按钮上只有「执行设置」四个字，不带任何后缀或记号；执行中、需要你处理、已完成都一样", () => {
    for (const status of ["active", "attention", "done"] as TaskStatus[]) {
      const view = mount(makeTask({ status }));
      const chip = view.container.querySelector("[data-task-settings-chip]") as HTMLElement;
      expect(chip.querySelector("[data-task-settings-label]")?.textContent).toBe("执行设置");
      expect(chip.textContent).toBe("执行设置");
      view.unmount();
    }
  });
});

describe("「执行设置」胶囊：点开是只读面板", () => {
  it("五节都在：默认执行者和模型、自动执行、项目范围、分派者和模型、审批方式（执行者方式退休，v0.10.3 需求1）", async () => {
    mount(
      makeTask({
        executor_mode: "per_step",
        executor_provider: "zhipu",
        executor_model: "glm-5.3-flash",
        auto_run: false,
        project_scope: ["D:\\work\\alpha"],
        dispatcher_provider: "zhipu",
        dispatcher_model: "glm-5.3",
        tier: "smart_review",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "执行设置" }));
    const panel = document.querySelector("[data-task-settings-popover]") as HTMLElement;
    expect(panel).not.toBeNull();
    // 旧任务行上还存着方式，面板不再列它（v0.10.3 需求1）。
    expect(panel.textContent).not.toContain("分步指定执行者");
    expect(panel.textContent).toContain("默认执行者");
    // 模型显示名按模型选择器里的那一项（读取是异步的：等它落进来）。
    await screen.findByText(/智谱 · glm-5.3-flash/);
    expect(panel.textContent).toContain("自动执行");
    expect(panel.textContent).toContain("未开启");
    expect(panel.textContent).toContain("alpha（work）");
    expect(panel.textContent).toContain("分派者和模型");
    expect(panel.textContent).toContain("审批方式");
    expect(panel.textContent).toContain("智能审核");
    // 只读的那句说明。
    expect(panel.textContent).toContain("要改审批方式还在看板改");
  });

  it("「开启时 / 现在」两份（v0.10.2 需求15 批次02）：审批档后来改过的那一项两个都写，其余只写一份", async () => {
    // 快照除了审批档都和现在一样（执行模型都没定格）——只有审批档一项改过。
    const snapshot = {
      executor_mode: "unified",
      worktreeMode: false,
      executor_agent_id: "jishu-self",
      executor_provider: null,
      executor_model: null,
      auto_run: false,
      project_scope: [],
      tier: "full_auto",
      dispatcher_agent_id: "jishu-self",
      dispatcher_provider: "zhipu",
      dispatcher_model: "glm-5.3",
    };
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "command_center_execution_settings") return { started: snapshot, current: { ...snapshot, tier: "manual_review" } };
      if (cmd === "get_model_picker_options") {
        return [{ value: "zhipu/glm-5.3", label: "智谱 · glm-5.3", thinking_levels: ["off"], reasoning: false }];
      }
      return null;
    });
    mount(makeTask({ tier: "manual_review" }));
    fireEvent.click(screen.getByRole("button", { name: "执行设置" }));
    const panel = await waitFor(() => {
      const el = document.querySelector("[data-task-settings-popover]") as HTMLElement | null;
      if (!el || !el.textContent?.includes("开启时")) throw new Error("快照还没到");
      return el;
    });
    expect(invokeMock).toHaveBeenCalledWith("command_center_execution_settings", { taskId: "task-1" });
    // 改过的那一项：「开启时 全托管 · 现在 人工审核」。
    expect(panel.textContent).toContain("开启时 全托管 · 现在 人工审核");
    expect(panel.textContent).toContain("「开启时」是点「开始执行」那一刻的设置");
    // 没改过的项只写一份（不出现第二个「开启时」）。
    expect(panel.textContent?.match(/开启时/g)?.length).toBe(2);
  });

  it("还没有「开启时」的那一份（没点过开始执行）：只显示现在的那份，不写两份的说明", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "command_center_execution_settings") return { started: null, current: null };
      if (cmd === "get_model_picker_options") return [];
      return null;
    });
    mount(makeTask({ tier: "full_auto" }));
    fireEvent.click(screen.getByRole("button", { name: "执行设置" }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("command_center_execution_settings", { taskId: "task-1" }));
    const panel = document.querySelector("[data-task-settings-popover]") as HTMLElement;
    expect(panel.textContent).toContain("全托管");
    expect(panel.textContent).not.toContain("开启时");
    expect(panel.querySelector("[data-task-settings-started]")).toBeNull();
  });

  it("项目范围不限写「不限」；自动执行开着写「已开启」；不再写执行者方式（v0.10.3 需求1）", () => {
    mount(makeTask({ auto_run: true, project_scope: [], tier: "full_auto" }));
    fireEvent.click(screen.getByRole("button", { name: "执行设置" }));
    const panel = document.querySelector("[data-task-settings-popover]") as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.textContent).not.toContain("统一执行者");
    expect(panel.textContent).toContain("已开启");
    expect(panel.textContent).toContain("不限");
    expect(panel.textContent).toContain("全托管");
  });

  it("旧任务没有定格的执行模型：写「跟随聊天页的激活模型」；分派模型没记写「智能体默认模型」", () => {
    mount(makeTask({ executor_provider: null, executor_model: null, dispatcher_provider: null, dispatcher_model: null }));
    fireEvent.click(screen.getByRole("button", { name: "执行设置" }));
    const panel = document.querySelector("[data-task-settings-popover]") as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain("跟随聊天页的激活模型");
    expect(panel.textContent).toContain("智能体默认模型");
  });

  it("Worktree 模式（v0.10.2 需求16）：开着写「开」和集成分支，关着写「关」", () => {
    mount(makeTask({ worktree_mode: true, integration_branch: "main" }));
    fireEvent.click(screen.getByRole("button", { name: "执行设置" }));
    const panel = document.querySelector("[data-task-settings-popover]") as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain("Worktree 模式");
    expect(panel.textContent).toContain("开（集成分支 main）");

    cleanup();
    mount(makeTask({ worktree_mode: false, integration_branch: null }));
    fireEvent.click(screen.getByRole("button", { name: "执行设置" }));
    const plain = document.querySelector("[data-task-settings-popover]") as HTMLElement;
    expect(plain).not.toBeNull();
    expect(plain.textContent).toContain("Worktree 模式");
    expect(plain.textContent).toContain("关");
    expect(plain.textContent).not.toContain("集成分支");
  });
});
