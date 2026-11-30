/**
 * 管理页侧栏（v0.10.0 需求1，MG-1）：「记忆与指令」是第四组，位置在「智能体设置」
 * 之后、「系统」之前；两个子页可进入；会话头徽标的深链（openManagePage）能直达
 * 「记忆与进化」。子页内容用替身（各自有测试），这里只看导航。
 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, ProjectMeta } from "@/types";
import { openManagePage } from "@/lib/app-nav";
import { ManagePage } from "@/pages/manage-page";

vi.mock("@/pages/projects-page", () => ({ ProjectsPage: () => <div data-testid="stub-projects" /> }));
vi.mock("@/pages/config-page", () => ({ ConfigPage: () => <div data-testid="stub-config" /> }));
vi.mock("@/pages/commands-page", () => ({ CommandsPage: () => <div data-testid="stub-commands" /> }));
vi.mock("@/pages/plugins-page", () => ({ PluginsPage: () => <div data-testid="stub-plugins" /> }));
vi.mock("@/pages/appearance-page", () => ({ AppearancePage: () => <div data-testid="stub-appearance" /> }));
vi.mock("@/pages/recommend-page", () => ({ RecommendPage: () => <div data-testid="stub-recommend" /> }));
vi.mock("@/pages/onboarding-wizard", () => ({ OnboardingWizard: () => <div data-testid="stub-onboarding" /> }));
vi.mock("@/pages/memory-instruction-page", () => ({ MemoryInstructionPage: () => <div data-testid="stub-memory-instruction" /> }));
vi.mock("@/pages/memory-evolve-page", () => ({ MemoryEvolvePage: () => <div data-testid="stub-memory-evolve" /> }));

const props = {
  onBack: vi.fn(),
  onEnterProject: vi.fn(),
  projects: [] as Project[],
  projectMetas: null as Record<string, ProjectMeta> | null,
  refetchProjects: vi.fn(async () => [] as Project[]),
  refetchProjectMetas: vi.fn(async () => ({}) as Record<string, ProjectMeta>),
};

describe("管理页「记忆与指令」分组", () => {
  beforeEach(() => {
    render(<ManagePage {...props} />);
  });

  it("分组顺序：工作区 / 智能体设置 / 记忆与指令 / 系统", () => {
    const nav = screen.getByRole("navigation");
    const groups = within(nav)
      .getAllByText(/^(工作区|智能体设置|记忆与指令|系统)$/)
      .map((node) => node.textContent);
    expect(groups).toEqual(["工作区", "智能体设置", "记忆与指令", "系统"]);
  });

  it("菜单顺序：「个性化指令」「记忆与进化」在「配置备份」之后、「快捷命令」之前", () => {
    const items = within(screen.getByRole("navigation"))
      .getAllByRole("button")
      .map((button) => button.textContent?.trim());
    expect(items).toEqual([
      "项目管理", "插件中心", "外观", "插件推荐",
      "模型设置", "行为与权限", "高级设置", "配置模版", "配置备份",
      "个性化指令", "记忆与进化",
      "快捷命令", "安装引导",
    ]);
  });

  it("两个子页可进入", () => {
    fireEvent.click(screen.getByRole("button", { name: "个性化指令" }));
    expect(screen.getByTestId("stub-memory-instruction")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "记忆与进化" }));
    expect(screen.getByTestId("stub-memory-evolve")).toBeInTheDocument();
    expect(screen.queryByTestId("stub-memory-instruction")).toBeNull();
  });
});

describe("深链", () => {
  it("会话头徽标「管理全部」→ 管理页直接停在「记忆与进化」", () => {
    openManagePage("memory-evolve");
    render(<ManagePage {...props} />);
    expect(screen.getByTestId("stub-memory-evolve")).toBeInTheDocument();
  });
});
