/**
 * 两个工作区的左栏是同一副骨架（v0.10.0 用户实测反馈轮，用户裁决「复用会话的左栏」）。
 *
 * 把会话模式的侧栏与任务模式的侧栏各渲染一份，逐行比对几何类名：根、名称行、
 * 动作行、主动作、入口行、搜索行与输入框、分组标题条、列表行、收起态。
 * 哪一边单独改了样式（比如入口字号又比「新对话」小一档），这里就红。
 */
import i18n from "@/i18n";
import { render, waitFor } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ChatSidebar } from "@/pages/chat-sidebar";
import { CommandCenterProvider } from "@/features/command-center/use-command-center";
import { CommandCenterSidebar } from "@/features/command-center/components/task-sidebar";
import { installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { makeTask } from "@/features/command-center/__fixtures__/test-data";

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

const noop = () => {};

function renderSessionSidebar(selectedId: string | null = null, withSecond = false) {
  const sessions = [
    { id: "s1", path: "", messages: [], display_name: "会话一", started_at: null, last_active: null },
    ...(withSecond ? [{ id: "s2", path: "", messages: [], display_name: "会话二", started_at: null, last_active: null }] : []),
  ];
  const utils = render(
    <ChatSidebar
      currentProject={{ name: "jishu-hub", path: "D:/p", encoded_name: "D--p", session_count: 1, last_active: null, has_claude_md: false, initialized: true } as never}
      projectDisplayName="jishu-hub"
      projectId="D--p"
      sidebarCollapsed={false}
      setSidebarCollapsed={noop}
      searchQuery=""
      setSearchQuery={noop}
      showMessageSearchControls={false}
      messageSearchLabel=""
      messageSearchTotal={0}
      requestMessageSearchNavigation={noop}
      searchResults={[]}
      displaySessions={sessions as never}
      sessionNames={null}
      selectedSession={selectedId}
      streamingSessionIds={[]}
      refreshingSessionId={null}
      regularSessionsOpen
      setRegularSessionsOpen={() => true}
      canForkSession={false}
      canDeleteSession={false}
      forking={false}
      handleNewSession={noop}
      handleRefresh={noop}
      onLaunchMenuPlugin={noop}
      onOpenCommandCenter={noop}
      handleSelectSession={noop}
      onEnterSession={noop}
      handleFloatSession={noop}
      handleResumeSession={noop}
      handleForkSession={noop}
      handleDeleteSession={noop}
      handleRefreshSession={noop}
      setRenameOpen={noop}
    />,
  );
  return utils.container.querySelector("[data-sidebar-mode='sessions']") as HTMLElement;
}

function renderTaskSidebar() {
  const utils = render(
    <CommandCenterProvider>
      <CommandCenterSidebar collapsed={false} onCollapsedChange={noop} onNewTask={noop} onOpenSessions={noop} />
    </CommandCenterProvider>,
  );
  return utils.container.querySelector("[data-sidebar-mode='tasks']") as HTMLElement;
}

const norm = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
const classOf = (root: Element, selector: string) => {
  // 用 querySelectorAll 取第一个：jsdom 的 querySelector 对「兄弟 + 首个子元素」这类组合选择器偶有取不到的时候。
  const el = root.querySelectorAll(selector)[0] as HTMLElement | undefined;
  if (!el) throw new Error(`侧栏里找不到 ${selector}（mode=${root.getAttribute("data-sidebar-mode")}）`);
  return norm(el.className);
};
/** 分组标题条的边线：会话列表只有一组（上下都画），任务列表多组相邻（只画底线）——这部分不比。 */
const withoutBorders = (cls: string) => cls.replace(/border-(y|t|b)\b/g, "").replace(/border-border\/20/g, "").trim();

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

describe("会话侧栏与任务侧栏是同一副骨架", () => {
  it("根、名称行、动作行、主动作、入口行、搜索行的几何类名两边一致；主动作与入口都是 text-sm", async () => {
    installBackend(invokeMock, { tasks: [makeTask()] });
    const sessions = renderSessionSidebar();
    const tasks = renderTaskSidebar();
    await waitFor(() => expect(tasks.querySelector("button[data-task-id]")).not.toBeNull());

    // 根：同样的宽度与底色钩子。
    expect(norm(tasks.className)).toBe(norm(sessions.className));
    expect(norm(tasks.className)).toContain("w-60");
    expect(norm(tasks.className)).toContain("chat-sidebar");

    // 头部块及其四行。
    const rows: Array<[string, string]> = [
      ["[data-sidebar-title-row]", "[data-sidebar-title-row]"],
      ["[data-sidebar-title-row] + div", "[data-sidebar-title-row] + div"],
      ["[data-sidebar-title-row] + div > button:first-child", "[data-sidebar-title-row] + div > button:first-child"],
      ["[data-sidebar-title-row] ~ div:nth-child(3)", "[data-sidebar-title-row] ~ div:nth-child(3)"],
      ["[data-sidebar-title-row] ~ div:nth-child(3) > div:first-child > [data-workspace-entry]", "[data-sidebar-title-row] ~ div:nth-child(3) > div:first-child > [data-workspace-entry]"],
      ["[data-sidebar-title-row] ~ div:nth-child(4)", "[data-sidebar-title-row] ~ div:nth-child(4)"],
      ["[data-sidebar-title-row] ~ div:nth-child(4) input", "[data-sidebar-title-row] ~ div:nth-child(4) input"],
    ];
    for (const [sessionSel, taskSel] of rows) {
      expect(classOf(tasks, taskSel), taskSel).toBe(classOf(sessions, sessionSel));
    }

    // 字号：主动作（新对话 / 新建任务）与入口（任务指挥台 / 会话工作区）都是 14px。
    for (const root of [sessions, tasks]) {
      const primary = classOf(root, "[data-sidebar-title-row] + div > button:first-child");
      const entry = classOf(root, "[data-workspace-entry]");
      for (const cls of [primary, entry]) {
        expect(cls).toMatch(/(^|\s)text-sm(\s|$)/);
        expect(cls).not.toMatch(/(^|\s)text-xs(\s|$)/);
      }
    }

    // 名称行的图标与文字也是同一套几何（图标本身不同：文件夹 / 剪贴板，颜色也不同——只比尺寸与位置类）。
    const titleIcon = (root: Element) =>
      norm((root.querySelectorAll("[data-sidebar-title-row] > svg")[0] as HTMLElement).getAttribute("class"))
        .split(" ")
        .filter((c) => !c.startsWith("lucide") && !c.startsWith("text-"))
        .join(" ");
    expect(titleIcon(tasks)).toBe(titleIcon(sessions));
    const titleText = (root: Element) =>
      norm((root.querySelectorAll("[data-sidebar-title-row] > span")[0] as HTMLElement).className)
        .split(" ")
        .filter((c) => c.startsWith("text-"))
        .join(" ");
    expect(titleText(tasks)).toBe(titleText(sessions));
  });

  it("列表区：分组标题条与列表行的几何类名两边一致", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask(), makeTask({ id: "task-2", title: "另一个任务", updated_at: makeTask().updated_at + 5000 })],
    });
    // 两边都是「一个选中、一个没选中」：进指挥台没带任务时默认落在最近的任务上（v0.10.0 公司实测
    // 反馈轮第 11 条），任务这边一定有一行是选中态——选中比选中，没选比没选。
    const sessions = renderSessionSidebar("s1", true);
    const tasks = renderTaskSidebar();
    await waitFor(() => expect(tasks.querySelector('button[data-task-id][data-selected="true"]')).not.toBeNull());

    expect(withoutBorders(classOf(tasks, 'button[data-sidebar-group="running"]'))).toBe(
      withoutBorders(classOf(sessions, 'button[data-sidebar-group="sessions"]')),
    );
    const sessionRows = [...sessions.querySelectorAll("[data-sidebar-list] button:not([data-sidebar-group])")];
    const taskRows = [...tasks.querySelectorAll("button[data-task-id]")];
    expect(sessionRows).toHaveLength(2);
    expect(taskRows).toHaveLength(2);
    const selectedTask = taskRows.find((row) => row.getAttribute("data-selected") === "true") as HTMLElement;
    const plainTask = taskRows.find((row) => row.getAttribute("data-selected") !== "true") as HTMLElement;
    expect(norm(plainTask.className)).toBe(norm(sessionRows[1].className));
    expect(norm(selectedTask.className)).toBe(norm(sessionRows[0].className));
    // 行首灯槽同一个尺寸（选中 / 没选中各比一次）。
    const light = (row: Element) =>
      norm((row.firstElementChild?.firstElementChild as HTMLElement | null)?.className);
    expect(light(plainTask)).toBe(light(sessionRows[1]));
    expect(light(selectedTask)).toBe(light(sessionRows[0]));
  });

  it("收起态：三行的几何类名两边一致", async () => {
    installBackend(invokeMock, { tasks: [makeTask()] });
    const sessions = renderSessionSidebar();
    const tasks = renderTaskSidebar();
    await waitFor(() => expect(tasks.querySelector("button[data-task-id]")).not.toBeNull());

    const rail = (root: Element) => root.querySelector(":scope > div[aria-hidden='true']") as HTMLElement;
    expect(rail(tasks)).not.toBeNull();
    expect(norm(rail(tasks).className)).toBe(norm(rail(sessions).className));
    const taskRows = [...rail(tasks).children];
    const sessionRows = [...rail(sessions).children];
    expect(taskRows).toHaveLength(3);
    expect(sessionRows).toHaveLength(3);
    for (const [index] of taskRows.entries()) {
      expect(norm(taskRows[index].className), `收起态第 ${index + 1} 行`).toBe(norm(sessionRows[index].className));
    }
    // 展开钮与主动作钮。
    expect(classOf(rail(tasks), "div:nth-child(2) button")).toBe(classOf(rail(sessions), "div:nth-child(2) button"));
    expect(classOf(rail(tasks), "div:nth-child(3) button")).toBe(classOf(rail(sessions), "div:nth-child(3) button"));
  });
});
