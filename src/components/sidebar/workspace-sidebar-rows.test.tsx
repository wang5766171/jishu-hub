/**
 * 侧栏行系统（v0.10.1 需求1 B2-1，风格「紧凑工作台」）：列表行 32px、圆角 10px、不画分隔线；
 * 分组标题是说明字、不是色带；「新对话 / 新建任务」是侧栏唯一的重按钮；小图标钮 28px 正方；
 * 搜索框描边 l3；列表底部还能往下滚时渐隐；安静滚动条的样式规则在 index.css 里。
 *
 * jsdom 里没有布局，几何靠类名和样式表文本来守；真实像素由场景包 `v0101-ui` 的 UL-11 在开发实例上量。
 * 折叠动画与图标栏在 workspace-sidebar-fold.test.tsx。
 */
import fs from "node:fs";
import path from "node:path";
import i18n from "@/i18n";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSidebar } from "@/pages/chat-sidebar";
import { renderSessionSidebar, renderTaskSidebar, sessionSidebarProps } from "./__fixtures__/render-sidebars";
import { usePublishSessionWaiting } from "@/features/session-kernel/session-waiting";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/features/session-kernel/session-unread", () => ({ useSessionUnread: () => ({}) }));
vi.mock("@/features/session-kernel/plugins/registry", () => ({ useEnabledSessionPlugins: () => new Set<string>() }));
vi.mock("@/features/session-kernel/shell/menu-page", () => ({ requestMenuPage: vi.fn() }));
vi.mock("@/features/session-kernel/capabilities/composition/loader", () => ({
  composedPlugins: () => [],
  composedVersion: () => 0,
  subscribeComposed: () => () => {},
}));

const norm = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
const has = (cls: string, token: string) => norm(cls).split(" ").includes(token);

const renderSessions = (selected: string | null = "s1") => renderSessionSidebar({ selectedSession: selected });
const renderTasks = (collapsed = false) => renderTaskSidebar(invokeMock, { collapsed });

/** jsdom 没有布局：把滚动框的三个数写成真的能滚 / 滚到底的样子。 */
function mockScrollBox(el: Element, { top, height, client }: { top: number; height: number; client: number }) {
  Object.defineProperty(el, "scrollTop", { configurable: true, get: () => top });
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => height });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => client });
}

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});
beforeEach(() => {
  // 没登记的命令一律回空（侧栏一挂上就会问「当前空间是不是默认空间」）
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve(null));
});

describe("侧栏行系统：类名与样式表", () => {
  it("会话行 32px、圆角 10px、不画分隔线；选中用 bg-active", () => {
    const { container } = renderSessions();
    const rows = [...container.querySelectorAll("[data-sidebar-list] button:not([data-sidebar-group])")];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const cls = row.className;
      expect(has(cls, "h-(--row-h)"), cls).toBe(true);
      expect(has(cls, "rounded-md"), cls).toBe(true);
      expect(has(cls, "border-b"), cls).toBe(false);
    }
    expect(has(rows[0].className, "bg-active")).toBe(true);
    expect(has(rows[0].className, "font-medium")).toBe(true);
    expect(has(rows[1].className, "bg-active")).toBe(false);
    expect(has(rows[1].className, "hover:bg-hover")).toBe(true);
  });

  it("任务行带第二行：高度随内容走、下限 32px", async () => {
    const { container } = await renderTasks();
    for (const row of container.querySelectorAll("button[data-task-id]")) {
      expect(has(row.className, "min-h-(--row-h)"), row.className).toBe(true);
      expect(has(row.className, "h-(--row-h)"), row.className).toBe(false);
      expect(has(row.className, "rounded-md")).toBe(true);
      expect(has(row.className, "border-b")).toBe(false);
    }
  });

  it("分组标题是说明字：没有底色、没有上下线；任务列表自己也不画顶线", async () => {
    const sessions = renderSessions().container;
    // v0.10.1 需求11：外面那层「常规会话」的标题没有了，取一个分区的标题（样例会话都落在「更早」）
    const header = sessions.querySelector('button[data-sidebar-group="session-earlier"]') as HTMLElement;
    expect(norm(header.className)).toMatch(/text-2xs/);
    expect(norm(header.className)).not.toMatch(/(^|\s)bg-/);
    expect(norm(header.className)).not.toMatch(/(^|\s)border-(t|b|y)(\s|$)/);
    const tasks = (await renderTasks()).container;
    for (const group of tasks.querySelectorAll("button[data-sidebar-group]")) {
      expect(norm(group.className)).not.toMatch(/(^|\s)bg-/);
      expect(norm(group.className)).not.toMatch(/(^|\s)border-(t|b|y)(\s|$)/);
    }
    expect(norm((tasks.querySelector("[data-task-list]") as HTMLElement).className)).not.toMatch(/border-/);
  });

  it("主动作是侧栏唯一的重按钮：38px、12px 圆角、抬起的面、字加重；两边一样", async () => {
    const sessions = renderSessions().container.querySelector("[data-sidebar-mode='sessions']") as HTMLElement;
    const tasks = (await renderTasks()).container.querySelector("[data-sidebar-mode='tasks']") as HTMLElement;
    for (const root of [sessions, tasks]) {
      const primary = root.querySelector("[data-sidebar-actions] > button:first-child") as HTMLElement;
      const cls = norm(primary.className);
      for (const token of ["h-(--sidebar-primary-h)", "rounded-(--sidebar-primary-radius)", "bg-layer-4", "shadow-panel", "font-medium"]) {
        expect(has(cls, token), `${root.dataset.sidebarMode}：${cls}`).toBe(true);
      }
    }
  });

  it("小图标钮 28px 正方、圆角 10px；入口行 32px；搜索框描边 l3", async () => {
    const sessions = renderSessions().container.querySelector("[data-sidebar-mode='sessions']") as HTMLElement;
    const tasks = (await renderTasks()).container.querySelector("[data-sidebar-mode='tasks']") as HTMLElement;
    for (const root of [sessions, tasks]) {
      for (const button of root.querySelectorAll("[data-sidebar-actions] > button:not(:first-child)")) {
        expect(has(button.className, "h-(--control-h-sm)"), button.className).toBe(true);
        expect(has(button.className, "w-(--control-h-sm)"), button.className).toBe(true);
        expect(has(button.className, "rounded-md"), button.className).toBe(true);
      }
      const entry = root.querySelector("[data-workspace-entry]") as HTMLElement;
      expect(has(entry.className, "h-(--row-h)")).toBe(true);
      expect(has(entry.className, "rounded-md")).toBe(true);
      expect(root.querySelector("[data-sidebar-entries]")).not.toBeNull();
      expect(has(root.querySelector('[data-sidebar-search] input')!.className, "border-l3")).toBe(true);
    }
  });

  it("「新对话」「任务指挥台」和搜索框三行的左边让得一样多（盒子左右对齐，图标落在同一条左沿上）", async () => {
    // jsdom 里没有布局：三行各自所在的容器用同一条留白规则、按钮自己的左内边距相同，左边就对齐。
    const css = fs.readFileSync(path.resolve(__dirname, "../../index.css"), "utf8");
    expect(css).toMatch(
      /\.chat-sidebar \[data-sidebar-actions\],\s*\.chat-sidebar \[data-sidebar-entries\],\s*\.chat-sidebar \[data-sidebar-search\]\s*\{\s*padding-inline:\s*calc\(0\.75rem \+ var\(--sidebar-paint-inset\)\);/,
    );
    for (const root of [renderSessions().container, (await renderTasks()).container]) {
      const actions = root.querySelector("[data-sidebar-actions]") as HTMLElement;
      const entries = root.querySelector("[data-sidebar-entries]") as HTMLElement;
      const search = root.querySelector("[data-sidebar-search]") as HTMLElement;
      expect(actions).not.toBeNull();
      expect(entries).not.toBeNull();
      expect(search).not.toBeNull();
      // 这三个容器自己不再另写横向留白（px-*），留白只来自上面那条规则
      for (const el of [actions, entries, search]) expect(norm(el.className)).not.toMatch(/(^|\s)p(x|l|r)-/);
      const primary = actions.querySelector(":scope > button:first-child") as HTMLElement;
      const entry = entries.querySelector("[data-workspace-entry]") as HTMLElement;
      const leftOf = (cls: string) => norm(cls).split(" ").filter((c) => /^p[lx]-/.test(c)).join(" ");
      expect(leftOf(primary.className)).toBe("pl-2.5");
      expect(leftOf(entry.className)).toBe("pl-2.5");
      // 放大镜离搜索框左边也是 10px
      expect(norm(search.querySelector("svg")!.getAttribute("class")).split(" ")).toContain("left-2.5");
    }
  });

  it("样式表：行色块缩进、入口行对齐、安静滚动条、底部渐隐、折叠过渡的规则都在", () => {
    const css = fs.readFileSync(path.resolve(__dirname, "../../index.css"), "utf8");
    expect(css).toMatch(/\.chat-sidebar \[data-sidebar-list\]\s*\{[^}]*padding-inline:\s*var\(--sidebar-paint-inset\)/);
    expect(css).toMatch(/\.chat-sidebar \[data-sidebar-search\]\s*\{[^}]*calc\(0\.75rem \+ var\(--sidebar-paint-inset\)\)/);
    expect(css).toMatch(/\[data-sidebar-list-fade\]\s*\{[^}]*linear-gradient\(to bottom, transparent, var\(--color-layer-2\)\)/);
    expect(css).toMatch(/@property --sidebar-scrollbar\s*\{[^}]*syntax:\s*"<color>"/);
    expect(css).toMatch(/\.chat-sidebar \[data-sidebar-list\]\s*\{[^}]*--sidebar-scrollbar:\s*transparent[^}]*transition:\s*--sidebar-scrollbar var\(--dur\) linear 500ms/);
    expect(css).toMatch(/\.chat-sidebar \[data-sidebar-list\]:hover\s*\{[^}]*--sidebar-scrollbar:\s*var\(--border-l3\)/);
    expect(css).toMatch(/\.chat-sidebar \[data-sidebar-list\]::-webkit-scrollbar-thumb\s*\{[^}]*background:\s*var\(--sidebar-scrollbar\)/);
    // 折叠：宽度滑动；过渡中两边都透明；停稳后各自藏起
    expect(css).toMatch(/\n\.chat-sidebar\s*\{[^}]*transition:\s*width var\(--dur-slow\) var\(--ease\)/);
    expect(css).toMatch(/\[data-sidebar-fold="collapsing"\],[^{]*\[data-sidebar-fold="expanding"\],[^{]*\[data-sidebar-rail\]\[data-fold="faded"\]\s*\{\s*opacity:\s*0;/);
    expect(css).toMatch(/\[data-sidebar-fold="collapsed"\],[^{]*\[data-sidebar-rail\]\[data-fold="hidden"\]\s*\{\s*display:\s*none;/);
    for (const name of ["--sidebar-paint-inset", "--sidebar-primary-h", "--sidebar-primary-radius", "--sidebar-width", "--sidebar-rail-width", "--row-h", "--control-h-sm", "--control-h-md"]) {
      expect(new RegExp(`^\\s*${name}\\s*:`, "m").test(css), name).toBe(true);
    }
  });
});

describe("侧栏列表底部的渐隐", () => {
  it("还能往下滚时画、滚到底就收、再往上滚又出现", async () => {
    const { container } = renderSessions();
    const scroller = container.querySelector("[data-sidebar-list]") as HTMLElement;
    const fade = () => container.querySelector("[data-sidebar-list-fade]");
    // jsdom 里三个数都是 0（贴着底）：不画
    expect(fade()).toBeNull();

    mockScrollBox(scroller, { top: 0, height: 900, client: 300 });
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    await waitForFade(fade, true);

    mockScrollBox(scroller, { top: 600, height: 900, client: 300 });
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    await waitForFade(fade, false);

    mockScrollBox(scroller, { top: 100, height: 900, client: 300 });
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    await waitForFade(fade, true);
    expect(fade()!.className).toContain("pointer-events-none");
  });

  it("收起时列表不画渐隐（哪怕滚动位置看着还能往下滚）", async () => {
    const { container } = await renderTasks(true);
    const wrapper = container.querySelector("[data-sidebar-list]")!.parentElement as HTMLElement;
    expect(wrapper.getAttribute("data-sidebar-fold")).toBe("collapsed");
    const scroller = container.querySelector("[data-sidebar-list]") as HTMLElement;
    mockScrollBox(scroller, { top: 0, height: 900, client: 300 });
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(container.querySelector("[data-sidebar-list-fade]")).toBeNull();
  });
});

/** 状态更新在事件监听里发生：轮询到期望值或超时。 */
function waitForFade(fade: () => Element | null, wanted: boolean) {
  return new Promise<void>((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (Boolean(fade()) === wanted) return resolve();
      if (Date.now() - started > 1000) return reject(new Error(`渐隐层没有变成「${wanted ? "有" : "没有"}」`));
      setTimeout(tick, 20);
    };
    tick();
  });
}

/**
 * 「等你处理」的黄和「需要你处理」的红（v0.10.1 需求1 C-8；评审 ⑪ 与域外第一条）。
 * 两件事各记各的数，颜色也分开：会话里有事等你回答 = 黄（--attention-waiting），任务层面需要你处理 = 红。
 * 以前这几处写死色板的黄，指挥台左栏「会话工作区」入口的角标是通用红角标——两种事看着一样。
 */
describe("「等你处理」的黄 / 「需要你处理」的红", () => {
  type WaitingMap = Record<string, { approvals: number; interactions: number }>;
  /** 一个「会话页」替身：把「哪个会话里有事等你」登记进真的登记处；卸载就撤。 */
  function Waiting({ map }: { map: WaitingMap }) {
    usePublishSessionWaiting(map);
    return null;
  }
  const classes = (el: Element | null | undefined) => (el?.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  const PALETTE_YELLOW = /^(bg|text|border|hover:bg)-(amber|yellow|orange)-\d+/;

  afterEach(() => {
    cleanup();
  });

  it("会话列表行首的黄点读 --attention-waiting，不再写死色板的黄", () => {
    const { container } = render(
      <>
        <Waiting map={{ s1: { approvals: 0, interactions: 1 } }} />
        <ChatSidebar {...sessionSidebarProps()} />
      </>,
    );
    const light = container.querySelector('[data-session-id="s1"] [data-row-light="waiting"] > span') as HTMLElement;
    expect(light).not.toBeNull();
    expect(classes(light)).toContain("bg-(--attention-waiting)");
    expect(classes(light).some((name) => PALETTE_YELLOW.test(name))).toBe(false);
  });

  it("会话模式的侧栏：「任务指挥台」入口上是红角标（需要你处理的任务数）——照旧", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "command_center_attention_count" ? 3 : null));
    const { container } = render(
      <>
        <Waiting map={{ s1: { approvals: 0, interactions: 1 } }} />
        <ChatSidebar {...sessionSidebarProps()} />
      </>,
    );
    // 任务数是挂上以后才读回来的：角标要等它画出来再取
    const badgeOf = () => container.querySelector('[data-workspace-entry="command-center"] [data-attention-count]') as HTMLElement | null;
    await waitFor(() => expect(badgeOf()?.textContent).toBe("3"));
    const badge = badgeOf() as HTMLElement;
    expect(badge.getAttribute("data-badge-tone")).toBe("attention");
    expect(classes(badge)).toContain("bg-destructive");
    expect(classes(badge)).toContain("text-destructive-foreground");
  });

  it("任务模式的侧栏：「会话工作区」入口上的角标用「等你处理」的琥珀字色——和行首黄点同族的令牌", async () => {
    const source = render(<Waiting map={{ s1: { approvals: 0, interactions: 1 }, s2: { approvals: 1, interactions: 0 } }} />);
    const { container } = await renderTaskSidebar(invokeMock);
    const entry = container.querySelector('[data-workspace-entry="sessions"]') as HTMLElement;
    const badge = entry.querySelector("[data-attention-count]") as HTMLElement;
    expect(badge.textContent).toBe("2");
    // 锚点没变：场景包靠 data-attention-count 读这个数
    expect(badge.getAttribute("data-attention-count")).toBe("2");
    expect(badge.getAttribute("data-badge-tone")).toBe("waiting");
    expect(classes(badge)).toContain("bg-fill");
    expect(classes(badge)).toContain("text-(--state-warn-ink)");
    expect(classes(badge)).not.toContain("bg-destructive");
    expect(entry.getAttribute("title")).toContain("2 个会话里有事等你处理");
    source.unmount();
  });
});
