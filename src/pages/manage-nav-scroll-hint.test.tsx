/**
 * 设置页左栏的滚动提示（v0.10.3 需求14）：窗口矮到左栏放不下时，导航底部要有看得见的
 * 提示（底部渐隐），滚到底后收掉——让人知道下面还有，而不是看着像到「安装引导」就到底了。
 *
 * 怎么判：jsdom 量不了真实布局（scrollHeight / clientHeight 都是 0），所以这里把导航元素的
 * scrollHeight / clientHeight / scrollTop 按场景钉住（放得下 / 放不下 / 滚到底），经滚动与窗口
 * resize 事件驱动重新测量，断言渐隐层的出现与收起。真实布局的「放不放得下」量数在真机上核
 * （R14-01 / R14-02，包上核对与截图重拍的固定一项）。
 */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ManagePage } from "./manage-page";
import type { Project } from "@/types";

vi.mock("@/pages/config-page", () => ({
  ConfigPage: () => <div data-testid="stub-config" />,
}));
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
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({})) }));
vi.mock("@/agents", () => ({ useAgent: () => ({ agents: [], manageAgentId: "jishu-self" }) }));

const props = {
  onBack: vi.fn(),
  onEnterProject: vi.fn(),
  projects: [] as Project[],
  projectMetas: null as Record<string, ProjectMeta> | null,
  refetchProjects: vi.fn(async () => [] as Project[]),
  refetchProjectMetas: vi.fn(async () => ({}) as Record<string, ProjectMeta>),
};
type ProjectMeta = Record<string, unknown>;

/** 把导航元素的布局读数钉成指定值（jsdom 没有布局，默认全是 0）。 */
const pinLayout = (nav: HTMLElement, scrollHeight: number, clientHeight: number, scrollTop = 0) => {
  Object.defineProperty(nav, "scrollHeight", { configurable: true, value: scrollHeight });
  Object.defineProperty(nav, "clientHeight", { configurable: true, value: clientHeight });
  Object.defineProperty(nav, "scrollTop", { configurable: true, value: scrollTop, writable: true });
};

const navOf = (container: HTMLElement): HTMLElement => {
  const nav = container.querySelector<HTMLElement>("[data-settings-nav]");
  expect(nav).not.toBeNull();
  return nav as HTMLElement;
};
const fadeOf = (container: HTMLElement): HTMLElement | null =>
  container.querySelector<HTMLElement>("[data-settings-nav-fade]");

describe("设置页左栏滚动提示（需求14）", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });
  beforeEach(() => {
    window.innerWidth = 1440;
    window.innerHeight = 900;
  });

  it("放得下时不画渐隐（1440×900 收紧后放得下）", () => {
    const { container } = render(<ManagePage {...props} />);
    const nav = navOf(container);
    pinLayout(nav, 826, 860);
    fireEvent.scroll(nav);
    expect(fadeOf(container)).toBeNull();
    expect(nav.hasAttribute("data-nav-scrollable")).toBe(false);
  });

  it("放不下时出渐隐、滚到底收、滚回来再出", () => {
    const { container } = render(<ManagePage {...props} />);
    const nav = navOf(container);
    pinLayout(nav, 1200, 400);

    // 还没滚：下面还有，渐隐在
    fireEvent.scroll(nav);
    expect(fadeOf(container)).not.toBeNull();
    expect(nav.getAttribute("data-nav-scrollable")).toBe("true");
    expect(nav.hasAttribute("data-nav-at-bottom")).toBe(false);

    // 滚到底：渐隐收掉
    pinLayout(nav, 1200, 400, 800);
    fireEvent.scroll(nav);
    expect(fadeOf(container)).toBeNull();
    expect(nav.getAttribute("data-nav-at-bottom")).toBe("true");

    // 滚回来：又出
    pinLayout(nav, 1200, 400, 100);
    fireEvent.scroll(nav);
    expect(fadeOf(container)).not.toBeNull();
    expect(nav.hasAttribute("data-nav-at-bottom")).toBe(false);
  });

  it("窗口矮下去（resize）也要量出放不下并出渐隐——不用先滚一下", () => {
    const { container } = render(<ManagePage {...props} />);
    const nav = navOf(container);
    // 初始放得下
    pinLayout(nav, 826, 860);
    fireEvent(window, new Event("resize"));
    expect(fadeOf(container)).toBeNull();

    // 窗口矮了：同一份内容放不下，挂载后没滚过也得出提示
    pinLayout(nav, 826, 600);
    fireEvent(window, new Event("resize"));
    expect(fadeOf(container)).not.toBeNull();
    expect(nav.getAttribute("data-nav-scrollable")).toBe("true");
  });
});
