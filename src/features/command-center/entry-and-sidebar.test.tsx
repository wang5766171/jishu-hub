/**
 * 入口跳转（v0.10.0 评审 R4 ②；公司实测反馈轮第 11 条修订，用户裁决「甲」）与侧栏入口（评审 S1）。
 *
 * 跳转：先问「哪些任务需要你处理」，有就带着第一个的 id 打开指挥台（页面会选中它）；
 * 没有 → 带着上次看过的任务打开（这次运行内）；都没看过或问不到就不带任务打开，
 * 页面自己落在最近有动静的任务上。侧栏入口：带字、带「需要你处理」的任务数，点击走这条路。
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openCommandCenter, onCommandCenterNav, rememberNewTask, rememberViewedTask } from "@/lib/command-center-nav";
import { openCommandCenterAtAttention } from "./attention-jump";
import { CommandCenterSidebarEntry } from "./components/sidebar-entry";
import { ChatSidebar } from "@/pages/chat-sidebar";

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

function listenNav() {
  const seen: unknown[] = [];
  const off = onCommandCenterNav((detail) => seen.push(detail));
  return { seen, off };
}

describe("入口跳转：需要你处理的优先，没有落上次看过的，都没有就不带任务", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    // 「上次看过的任务」记在模块里：每条用例从「这次运行还没看过」开始。
    rememberViewedTask(null);
  });

  it("有需要你处理的任务 → 带着第一个的 id 打开", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "command_center_attention_tasks" ? ["task-9", "task-3"] : null,
    );
    const { seen, off } = listenNav();
    await openCommandCenterAtAttention();
    off();
    expect(invokeMock.mock.calls.map((call) => call[0])).toEqual(["command_center_attention_tasks"]);
    expect(seen).toEqual([{ taskId: "task-9", view: "chat" }]);
  });

  it("没有需要你处理的任务、这次运行也没看过任务 → 不带任务打开（页面落到最近有动静的那个）", async () => {
    invokeMock.mockImplementation(async () => []);
    const { seen, off } = listenNav();
    await openCommandCenterAtAttention();
    off();
    expect(seen).toEqual([{ view: "chat" }]);
  });

  it("没有需要你处理的任务、但这次运行里看过某个任务 → 带着它打开（用户：「默认进入最近的一个任务中」）", async () => {
    rememberViewedTask("task-4");
    invokeMock.mockImplementation(async () => []);
    const { seen, off } = listenNav();
    await openCommandCenterAtAttention();
    off();
    expect(seen).toEqual([{ taskId: "task-4", view: "chat" }]);
  });

  it("需要你处理的优先于上次看过的（用户答「甲」）", async () => {
    rememberViewedTask("task-4");
    invokeMock.mockImplementation(async () => ["task-9"]);
    const { seen, off } = listenNav();
    await openCommandCenterAtAttention();
    off();
    expect(seen).toEqual([{ taskId: "task-9", view: "chat" }]);
  });

  it("停在新建任务页离开的、没有需要你处理的任务 → 不带任务、带着「落在新建任务页」打开", async () => {
    rememberViewedTask("task-4");
    rememberNewTask();
    invokeMock.mockImplementation(async () => []);
    const { seen, off } = listenNav();
    await openCommandCenterAtAttention();
    off();
    expect(seen).toEqual([{ newTask: true, view: "chat" }]);
  });

  it("停在新建任务页离开的、又有需要你处理的任务 → 照旧落需要处理的那一个", async () => {
    rememberNewTask();
    invokeMock.mockImplementation(async () => ["task-9"]);
    const { seen, off } = listenNav();
    await openCommandCenterAtAttention();
    off();
    expect(seen).toEqual([{ taskId: "task-9", view: "chat" }]);
  });

  it("查不到（命令失败）→ 照样打开，不带任务，不抛出", async () => {
    invokeMock.mockImplementation(async () => {
      throw "boom";
    });
    const { seen, off } = listenNav();
    await expect(openCommandCenterAtAttention()).resolves.toBeUndefined();
    off();
    expect(seen).toEqual([{ view: "chat" }]);
  });

  it("返回里混着空串 / 非字符串 → 只认非空的字符串 id", async () => {
    invokeMock.mockImplementation(async () => ["", 42, "task-7"]);
    const { seen, off } = listenNav();
    await openCommandCenterAtAttention();
    off();
    expect(seen).toEqual([{ taskId: "task-7", view: "chat" }]);
  });

  it("openCommandCenter() 不带参数时不带任务", () => {
    const { seen, off } = listenNav();
    openCommandCenter();
    off();
    expect(seen).toEqual([{}]);
  });
});

describe("侧栏的「任务指挥台」入口（S1）", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("带文字、带需要你处理的任务数；点击走打开指挥台", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "command_center_attention_count" ? 3 : null));
    const onOpen = vi.fn();
    const { container } = render(<CommandCenterSidebarEntry onOpen={onOpen} />);

    const entry = container.querySelector('[data-command-center-entry="sidebar"]') as HTMLButtonElement;
    expect(entry).not.toBeNull();
    expect(entry).toHaveTextContent("任务指挥台");
    // 任务数在挂载之后读到。
    await waitFor(() => expect(container.querySelector("[data-attention-count]")?.textContent).toBe("3"));
    fireEvent.click(entry);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("没有需要你处理的任务：不显示数字", async () => {
    invokeMock.mockImplementation(async () => 0);
    const { container } = render(<CommandCenterSidebarEntry onOpen={vi.fn()} />);
    await waitFor(() => expect(invokeMock.mock.calls.some((call) => call[0] === "command_center_attention_count")).toBe(true));
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector("[data-attention-count]")).toBeNull();
  });

  it("数字很大时显示 99+", async () => {
    invokeMock.mockImplementation(async () => 140);
    const { container } = render(<CommandCenterSidebarEntry onOpen={vi.fn()} />);
    await waitFor(() => expect(container.querySelector("[data-attention-count]")?.textContent).toBe("99+"));
  });

  it("会话侧栏拿到回调时渲染入口，点击调用它；没有回调时不显示", async () => {
    const noop = () => {};
    const base = {
      currentProject: { name: "p", path: "D:/p", encoded_name: "D--p", session_count: 0, last_active: null, has_claude_md: false, initialized: true },
      projectDisplayName: "p",
      projectId: "D--p",
      sidebarCollapsed: false,
      setSidebarCollapsed: noop,
      searchQuery: "",
      setSearchQuery: noop,
      showMessageSearchControls: false,
      messageSearchLabel: "",
      messageSearchTotal: 0,
      requestMessageSearchNavigation: noop,
      searchResults: [],
      displaySessions: [],
      sessionNames: {},
      selectedSession: null,
      streamingSessionIds: [],
      refreshingSessionId: null,
      canForkSession: false,
      canDeleteSession: false,
      forking: false,
      handleNewSession: noop,
      handleRefresh: noop,
      onLaunchMenuPlugin: noop,
      handleSelectSession: noop,
      onEnterSession: noop,
      handleFloatSession: noop,
      handleResumeSession: noop,
      handleForkSession: noop,
      handleDeleteSession: noop,
      handleDeleteSessions: async () => ({ deleted: [] }),
      onArchiveSessions: async () => 0,
      handleRefreshSession: noop,
      setRenameOpen: noop,
    };
    invokeMock.mockImplementation(async () => 2);
    const onOpenCommandCenter = vi.fn();
    const first = render(<ChatSidebar {...base} onOpenCommandCenter={onOpenCommandCenter} />);
    const entry = screen.getByRole("button", { name: /任务指挥台/ });
    expect(entry).toHaveAttribute("data-command-center-entry", "sidebar");
    fireEvent.click(entry);
    expect(onOpenCommandCenter).toHaveBeenCalledTimes(1);
    await act(async () => {
      await Promise.resolve();
    });
    first.unmount();

    const second = render(<ChatSidebar {...base} />);
    expect(screen.queryByRole("button", { name: /任务指挥台/ })).toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
    second.unmount();
  });

  it("任务入口只在侧栏：标题栏不设单独的入口（App 源码）", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const app = readFileSync(join(__dirname, "..", "..", "app.tsx"), "utf-8");
    // v0.10.0 用户实测反馈轮裁决：「按这个架构，上方菜单栏就不需要单独的任务菜单的按钮了」。
    expect(app).not.toContain('data-command-center-entry="titlebar"');
    expect(app).toContain("openCommandCenterAtAttention()");
    expect(app).toContain("onOpenCommandCenter={");
  });
});
