/**
 * 管理页侧栏（v0.10.0 需求1，MG-1）：「个性化指令」「记忆与进化」两个子页可进入；会话头徽标的深链
 * （openManagePage）能直达「记忆与进化」。子页内容用替身（各自有测试），这里只看导航。
 *
 * 分组口径按 v0.10.1 需求1 E-1 改过：这两页在第三组「指令与记忆」里，排在「模型与渠道」之后、
 * 「外观与排版」之前（原来是第四组「记忆与指令」，在「智能体设置」之后、「系统」之前）。
 * 整个设置页怎么分组、15 个页签逐页核对，在 pages/manage-page-groups.test.tsx。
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
vi.mock("@/pages/window-page", () => ({ WindowPage: () => <div data-testid="stub-window" /> }));
vi.mock("@/pages/typography-page", () => ({ TypographyPage: () => <div data-testid="stub-typography" /> }));
vi.mock("@/pages/shortcuts-page", () => ({ ShortcutsPage: () => <div data-testid="stub-shortcuts" /> }));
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

const groupOf = (title: string) => screen.getByText(title).closest("[data-settings-group]") as HTMLElement;

describe("管理页「指令与记忆」分组", () => {
  beforeEach(() => {
    render(<ManagePage {...props} />);
  });

  it("分组顺序：项目与插件 / 模型与渠道 / 指令与记忆 / 外观与排版 / 高级", () => {
    const nav = screen.getByRole("navigation");
    const groups = within(nav)
      .getAllByText(/^(项目与插件|模型与渠道|指令与记忆|外观与排版|高级)$/)
      .map((node) => node.textContent);
    expect(groups).toEqual(["项目与插件", "模型与渠道", "指令与记忆", "外观与排版", "高级"]);
  });

  it("「个性化指令」「记忆与进化」是「指令与记忆」这一组里的两项，先后不变", () => {
    expect(within(groupOf("指令与记忆")).getAllByRole("button").map((button) => button.textContent?.trim())).toEqual([
      "个性化指令",
      "记忆与进化",
    ]);
    // 它们前面紧挨着的是「模型与渠道」那一组
    const nav = screen.getByRole("navigation");
    const items = within(nav).getAllByRole("button").map((button) => button.textContent?.trim());
    expect(items.indexOf("个性化指令")).toBe(items.indexOf("配置备份") + 1);
    expect(items.indexOf("个性化指令") + 2).toBe(items.indexOf("外观"));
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
