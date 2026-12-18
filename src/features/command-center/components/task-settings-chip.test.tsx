/**
 * 只读的「执行设置」胶囊（v0.10.2 需求15 批次01 第 9 条）：主会话输入框那一排挂着的那一枚。
 * 按钮上的字恒为「执行设置」；点开是只读面板（执行者方式、默认执行者和模型、自动执行、项目范围、
 * 分派者和模型、审批方式）。任务执行中、需要你处理、已完成都一样挂着——它只随任务建好出现，不看状态。
 */
import i18n from "@/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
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
  it("六节都在：执行者方式、默认执行者和模型、自动执行、项目范围、分派者和模型、审批方式", async () => {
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
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain("分步指定执行者");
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

  it("项目范围不限写「不限」；自动执行开着写「已开启」；统一执行者的任务写「统一执行者」", () => {
    mount(makeTask({ auto_run: true, project_scope: [], tier: "full_auto" }));
    fireEvent.click(screen.getByRole("button", { name: "执行设置" }));
    const panel = document.querySelector("[data-task-settings-popover]") as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain("统一执行者");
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
});
