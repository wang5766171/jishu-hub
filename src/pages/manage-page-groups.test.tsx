/**
 * 设置页分组（v0.10.1 需求1 E-1）：一级分组 + 组内页签，原来 13 个页签一个不少，深链逐个落得对；
 * 新加的「排版」「窗口」「快捷键」三页也在表里（排版页的页面内容是自定义外观那一部分写的，这里用替身）。
 * 页签怎么分组以 pages/settings-tabs.ts 为准，这里按设置页分组的口径对着核。
 * 「跳到主内容」在这页落到哪、到主操作要按几次 Tab（E-4）也在这里量（项目页用真的，别的页用替身）。
 */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { ManagePage } from "./manage-page";
import { SETTINGS_GROUPS, SETTINGS_TAB_IDS, isManageTab } from "./settings-tabs";
import { SkipToMainLink } from "@/components/skip-to-main";
import { openManagePage } from "@/lib/app-nav";
import { tabPressesTo, tabStops } from "@/lib/tab-order";
import type { AgentConfigSection, ManageTab, Project, ProjectMeta } from "@/types";

vi.mock("@/pages/config-page", () => ({
  ConfigPage: ({ configTab, onNavigateSection }: { configTab?: AgentConfigSection; onNavigateSection?: (s: AgentConfigSection) => void }) => (
    <div data-testid="stub-config" data-section={configTab}>
      <button onClick={() => onNavigateSection?.("advanced")}>去高级</button>
      <button onClick={() => onNavigateSection?.("models")}>去模型</button>
    </div>
  ),
}));
vi.mock("@/pages/commands-page", () => ({ CommandsPage: () => <div data-testid="stub-commands" /> }));
vi.mock("@/pages/plugins-page", () => ({
  PluginsPage: ({ onNavigateConfig }: { onNavigateConfig?: () => void }) => (
    <div data-testid="stub-plugins">
      <button onClick={() => onNavigateConfig?.()}>去配置</button>
    </div>
  ),
}));
vi.mock("@/pages/appearance-page", () => ({ AppearancePage: () => <div data-testid="stub-appearance" /> }));
vi.mock("@/pages/recommend-page", () => ({ RecommendPage: () => <div data-testid="stub-recommend" /> }));
vi.mock("@/pages/onboarding-wizard", () => ({ OnboardingWizard: () => <div data-testid="stub-onboarding" /> }));
vi.mock("@/pages/window-page", () => ({ WindowPage: () => <div data-testid="stub-window" /> }));
vi.mock("@/pages/typography-page", () => ({ TypographyPage: () => <div data-testid="stub-typography" /> }));
vi.mock("@/pages/shortcuts-page", () => ({ ShortcutsPage: () => <div data-testid="stub-shortcuts" /> }));
vi.mock("@/pages/memory-instruction-page", () => ({ MemoryInstructionPage: () => <div data-testid="stub-memory-instruction" /> }));
vi.mock("@/pages/memory-evolve-page", () => ({ MemoryEvolvePage: () => <div data-testid="stub-memory-evolve" /> }));
// 项目页用真的：它这一页的主操作（「打开目录」）离「跳到主内容」的落点几次 Tab 要在真的页面上数；卡片那几个重组件替身
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }));
vi.mock("@/components/projects/project-card", () => ({ ProjectCard: () => <div data-testid="project-card" /> }));
vi.mock("@/components/projects/project-detail", () => ({ ProjectDetail: () => <div data-testid="project-detail" /> }));
vi.mock("@/components/projects/merge-dialog", () => ({ MergeDialog: () => null }));
vi.mock("@/agents", () => ({ useAgent: () => ({ agents: [], manageAgentId: "jishu-self" }) }));

const invokeMock = vi.fn();

/** v0.10.1 之前就有的 13 个页签（ManageTab 原来的全集）。 */
const ORIGINAL_13: readonly ManageTab[] = [
  "projects", "plugins", "recommend", "commands",
  "agent-models", "agent-behavior", "agent-templates", "agent-backups", "agent-advanced",
  "memory-instruction", "memory-evolve",
  "appearance", "env",
];

/** 设置页分组的口径：五组、各组的名字和里面的页签（中文菜单名）。 */
const SPEC: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["项目与插件", ["项目管理", "插件中心", "插件推荐", "快捷命令"]],
  ["模型与渠道", ["模型设置", "行为与权限", "配置模版", "配置备份"]],
  ["指令与记忆", ["个性化指令", "记忆与进化"]],
  ["外观与排版", ["外观", "排版", "窗口"]],
  ["高级", ["高级设置", "安装引导", "快捷键"]],
];

const props = {
  onBack: vi.fn(),
  onEnterProject: vi.fn(),
  projects: [] as Project[],
  projectMetas: null as Record<string, ProjectMeta> | null,
  refetchProjects: vi.fn(async () => [] as Project[]),
  refetchProjectMetas: vi.fn(async () => ({}) as Record<string, ProjectMeta>),
};

/** 每个页签进去以后该看到什么：项目页的标题，或替身上的 testid；智能体设置那几页另看带进去的 configTab。 */
const pageOf = (tab: ManageTab): { testId?: string; section?: string } => {
  if (tab === "projects") return {};
  if (tab.startsWith("agent-")) return { testId: "stub-config", section: tab.slice("agent-".length) };
  // 「安装引导」（env）那一页画的是引导流程
  if (tab === "env") return { testId: "stub-onboarding" };
  return { testId: `stub-${tab}` };
};

/** 这一页此刻停在目标页签上没有：目标页画着、菜单上那一项标着「当前」。 */
const landedOn = (tab: ManageTab) => {
  const { testId, section } = pageOf(tab);
  if (testId) {
    const page = screen.getByTestId(testId);
    if (section) expect(page.getAttribute("data-section"), `${tab} 应该带 ${section}`).toBe(section);
  } else {
    expect(screen.getByRole("heading", { name: "项目" }), "项目页应该画着").toBeInTheDocument();
  }
  const current = document.querySelectorAll('[data-settings-tab][aria-current="page"]');
  expect([...current].map((el) => el.getAttribute("data-settings-tab"))).toEqual([tab]);
};

const menuButton = (name: string) => screen.getByRole("button", { name });
const navGroups = () =>
  [...document.querySelectorAll<HTMLElement>("[data-settings-group]")].map((group) => ({
    title: (group.firstElementChild?.textContent ?? "").trim(),
    tabs: [...group.querySelectorAll("button[data-settings-tab]")].map((button) => button.textContent?.trim()),
  }));

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  invokeMock.mockReset();
  // 项目页的那个读取（合并记录）让它一直挂着不回：这里不看它；让它在用例结束以后才回来，
  // React 会报「没包在 act 里」。
  invokeMock.mockImplementation(() => new Promise(() => {}));
});

afterEach(() => {
  cleanup();
});

describe("分组表：13 个页签一个不少，归成五组", () => {
  it("原来那 13 个页签都在，另加了「排版」「窗口」「快捷键」三页；没有重的", () => {
    expect(isManageTab("typography")).toBe(true);
    expect(isManageTab("window")).toBe(true);
    expect(isManageTab("shortcuts")).toBe(true);
    expect(isManageTab("不存在的页签")).toBe(false);
    const all = [...SETTINGS_TAB_IDS];
    expect(new Set(all).size).toBe(all.length);
    for (const tab of ORIGINAL_13) expect(all, tab).toContain(tab);
    expect([...all].sort()).toEqual([...ORIGINAL_13, "typography", "window", "shortcuts"].sort());
  });

  it("分组和设置页分组的口径逐组对上：组名、先后、组里的页签", () => {
    expect(
      SETTINGS_GROUPS.map((group) => [group.titleFallback, group.tabs.map((tab) => tab.fallback)] as const),
    ).toEqual(SPEC);
  });

  it("左栏画出来的就是这个：组名是说明字、页签是按钮，顺序一致", () => {
    render(<ManagePage {...props} />);
    expect(navGroups()).toEqual(SPEC.map(([title, tabs]) => ({ title, tabs })));
    // 旧的四个组名不再出现
    for (const old of ["工作区", "智能体设置", "记忆与指令", "系统"]) expect(screen.queryByText(old)).toBeNull();
  });
});

describe("逐页核对：每一页都点得进去，菜单上标着当前页", () => {
  it("16 个页签逐个点", () => {
    render(<ManagePage {...props} />);
    for (const tab of SETTINGS_TAB_IDS) {
      fireEvent.click(document.querySelector(`[data-settings-tab="${tab}"]`) as HTMLElement);
      landedOn(tab);
    }
  });

  it("默认落在「项目管理」；「返回工作区」回去以后再进来也落在它", () => {
    const onBack = vi.fn();
    render(<ManagePage {...props} onBack={onBack} />);
    landedOn("projects");
    fireEvent.click(menuButton("记忆与进化"));
    fireEvent.click(menuButton("返回工作区"));
    expect(onBack).toHaveBeenCalledTimes(1);
    landedOn("projects");
  });
});

describe("深链逐个核对：从别处跳进来，落在对的那一页", () => {
  it("openManagePage(页签 id) 逐个：页面还没挂上时发来的（挂载时补办）", () => {
    for (const tab of SETTINGS_TAB_IDS) {
      openManagePage(tab);
      render(<ManagePage {...props} />);
      landedOn(tab);
      cleanup();
    }
  });

  it("页面已经开着时发来的：当场切过去", () => {
    render(<ManagePage {...props} />);
    for (const tab of ["window", "typography", "shortcuts", "memory-evolve", "appearance", "plugins"] as ManageTab[]) {
      act(() => openManagePage(tab));
      landedOn(tab);
    }
  });

  it("不带页签的（左栏图标栏那个「管理」）：停在当前这一页", () => {
    render(<ManagePage {...props} />);
    fireEvent.click(menuButton("快捷键"));
    act(() => openManagePage());
    landedOn("shortcuts");
  });

  it("认不出来的页签 id：不切、内容区不变成空白", () => {
    openManagePage("no-such-tab");
    render(<ManagePage {...props} />);
    landedOn("projects");
  });

  it("会话页「前往配置」（navigateToAgentModels）落「模型设置」；项目页入口（navigateToProjects）落「项目管理」", () => {
    const view = render(<ManagePage {...props} />);
    fireEvent.click(menuButton("快捷键"));
    view.rerender(<ManagePage {...props} navigateToAgentModels={1} />);
    landedOn("agent-models");
    view.rerender(<ManagePage {...props} navigateToAgentModels={1} navigateToProjects={1} />);
    landedOn("projects");
  });

  it("配置页内部跳子页：「前往高级设置修改」落到「高级设置」（现在在「高级」组里）", () => {
    render(<ManagePage {...props} />);
    fireEvent.click(menuButton("模型设置"));
    fireEvent.click(screen.getByText("去高级"));
    landedOn("agent-advanced");
    fireEvent.click(screen.getByText("去模型"));
    landedOn("agent-models");
  });

  it("插件中心「需要配置」一键到配置位：落「模型设置」", () => {
    render(<ManagePage {...props} />);
    fireEvent.click(menuButton("插件中心"));
    fireEvent.click(screen.getByText("去配置"));
    landedOn("agent-models");
  });
});

describe("英文界面", () => {
  afterEach(async () => {
    await act(async () => {
      await i18n.changeLanguage("zh");
    });
  });

  it("组名、页签名都是英文，没有汉字；组名和页签名跟词表对得上", async () => {
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    render(<ManagePage {...props} />);
    expect(navGroups()).toEqual([
      // 左栏每个菜单名只有 123 像素可用：放得下的短说法用短的（Projects / Instructions），
      // 「A & B」两个词并列、缩短就得换词或丢一半的照旧写全、靠悬浮看全称（Behavior & Permissions / Memory & Evolution）
      { title: "Projects & Plugins", tabs: ["Projects", "Plugins", "Plugin picks", "Quick Commands"] },
      { title: "Models & Channels", tabs: ["Models", "Behavior & Permissions", "Templates", "Config Backups"] },
      { title: "Instructions & Memory", tabs: ["Instructions", "Memory & Evolution"] },
      { title: "Appearance & Typography", tabs: ["Appearance", "Typography", "Window"] },
      { title: "Advanced", tabs: ["Advanced", "Setup Guide", "Shortcuts"] },
    ]);
    for (const name of screen.getAllByRole("button").map((button) => button.textContent ?? "")) {
      // 语言切换钮上写的是另一种语言的名字，是故意的
      if (name === "中文") continue;
      expect(name).not.toMatch(/[\u3400-\u9fff]/);
    }
  });
});

describe("键盘：这一页上「跳到主内容」和 Tab 顺序——E-4", () => {
  const mountShell = () =>
    render(
      <>
        <SkipToMainLink />
        <ManagePage {...props} />
      </>,
    );

  it("内容区是「跳到主内容」的落点（自己不占 Tab 的站）；它里面第一个能停的是「刷新项目」", () => {
    mountShell();
    const region = document.querySelector("[data-main-region]") as HTMLElement;
    expect(region.getAttribute("tabindex")).toBe("-1");
    expect(tabStops(region)[0]?.getAttribute("title")).toBe(i18n.t("projects.refresh"));
  });

  it("主操作「打开目录」：硬按要穿过左栏 16 个页签，不止 10 次；用「跳到主内容」之后 3 次就到", () => {
    mountShell();
    const add = screen.getByRole("button", { name: "打开目录" }) as HTMLElement;
    expect(tabPressesTo(add)).toBeGreaterThan(10);

    const skip = screen.getByRole("button", { name: "跳到主内容" });
    expect(tabStops(document)[0]).toBe(skip);
    fireEvent.click(skip);
    const region = document.querySelector("[data-main-region]") as HTMLElement;
    expect(document.activeElement).toBe(region);
    // 落点之后：刷新项目 → 管理 → 打开目录
    const after = tabPressesTo(add, region);
    expect(after).toBe(3);
    expect(after).toBeLessThanOrEqual(10);
    expect(within(region).getAllByRole("button").map((button) => button.textContent?.trim() || button.getAttribute("title"))).toEqual([
      i18n.t("projects.refresh"),
      i18n.t("projects.management"),
      i18n.t("projects.addProject"),
    ]);
  });
});

/**
 * 「返回」回哪去（v0.10.1 需求1，用户 2026-12-15 晚：「在哪来回哪去」）。从哪进来由 App 记着、经 `backTo` 传进来：
 * 会话工作区 → 按钮写「返回工作区」；任务指挥台 → 写「返回任务指挥台」。点了都是调 onBack，回哪去由 App 定。
 */
describe("返回回哪去：按钮照来处写", () => {
  const backButton = () => document.querySelector("[data-manage-back]") as HTMLButtonElement;

  it("没给 backTo（老用法）：写「返回工作区」，点了调 onBack", () => {
    const onBack = vi.fn();
    render(<ManagePage {...props} onBack={onBack} />);
    expect(backButton().textContent?.trim()).toBe("返回工作区");
    expect(backButton().getAttribute("title")).toBe("返回工作区");
    expect(backButton().getAttribute("data-back-target")).toBe("chat");
    fireEvent.click(backButton());
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("从任务指挥台进来的：写「返回任务指挥台」；从会话工作区进来的还是「返回工作区」", () => {
    const onBack = vi.fn();
    const view = render(<ManagePage {...props} onBack={onBack} backTo="command" />);
    expect(backButton().textContent?.trim()).toBe("返回任务指挥台");
    expect(backButton().getAttribute("title")).toBe("返回任务指挥台");
    expect(backButton().getAttribute("data-back-target")).toBe("command");
    expect(screen.queryByText("返回工作区")).toBeNull();
    fireEvent.click(backButton());
    expect(onBack).toHaveBeenCalledTimes(1);
    view.unmount();
    render(<ManagePage {...props} onBack={onBack} backTo="chat" />);
    expect(backButton().textContent?.trim()).toBe("返回工作区");
  });
});
