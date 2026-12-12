/**
 * 侧栏测试用的渲染助手：把会话模式的侧栏与任务模式的侧栏各渲染一份，后端全替身。
 * 只给同目录的测试用（组件本身不引用，不进安装包）。
 */
import type { ComponentProps } from "react";
import { render, waitFor } from "@testing-library/react";
import { expect, type Mock } from "vitest";
import { ChatSidebar } from "@/pages/chat-sidebar";
import { CommandCenterProvider } from "@/features/command-center/use-command-center";
import { CommandCenterSidebar } from "@/features/command-center/components/task-sidebar";
import { installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { makeTask } from "@/features/command-center/__fixtures__/test-data";

export const noop = () => {};

export const sessionFixtures = [
  { id: "s1", path: "", messages: [], display_name: "会话一", started_at: null, last_active: null },
  { id: "s2", path: "", messages: [], display_name: "会话二", started_at: null, last_active: null },
];

export function sessionSidebarProps(overrides: Partial<ComponentProps<typeof ChatSidebar>> = {}) {
  return {
    currentProject: { name: "jishu-hub", path: "D:/p", encoded_name: "D--p", session_count: 2, last_active: null, has_claude_md: false, initialized: true } as never,
    projectDisplayName: "jishu-hub",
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
    displaySessions: sessionFixtures as never,
    sessionNames: null,
    selectedSession: "s1",
    streamingSessionIds: [],
    refreshingSessionId: null,
    canForkSession: false,
    canDeleteSession: false,
    forking: false,
    handleNewSession: noop,
    handleRefresh: noop,
    onLaunchMenuPlugin: noop,
    onOpenCommandCenter: noop,
    handleSelectSession: noop,
    onEnterSession: noop,
    handleFloatSession: noop,
    handleResumeSession: noop,
    handleForkSession: noop,
    handleDeleteSession: noop,
    handleDeleteSessions: async () => ({ deleted: [] as string[] }),
    onArchiveSessions: async () => 0,
    handleRefreshSession: noop,
    setRenameOpen: noop,
    ...overrides,
  } satisfies ComponentProps<typeof ChatSidebar>;
}

/** 渲染会话侧栏；返回渲染工具和侧栏根。要换折叠状态，用返回的 `rerenderWith`。 */
export function renderSessionSidebar(overrides: Partial<ComponentProps<typeof ChatSidebar>> = {}) {
  const utils = render(<ChatSidebar {...sessionSidebarProps(overrides)} />);
  const root = () => utils.container.querySelector("[data-sidebar-mode='sessions']") as HTMLElement;
  return {
    ...utils,
    root,
    rerenderWith: (next: Partial<ComponentProps<typeof ChatSidebar>>) =>
      utils.rerender(<ChatSidebar {...sessionSidebarProps({ ...overrides, ...next })} />),
  };
}

/**
 * 渲染任务侧栏（两个任务，一选中一没选中）；等任务行画出来再返回。
 * `invoke` 是测试文件里那个替身（每个测试文件自己的 vi.hoisted 实例）。
 */
export async function renderTaskSidebar(
  invoke: Mock,
  { collapsed = false, onCollapsedChange = noop }: { collapsed?: boolean; onCollapsedChange?: (collapsed: boolean) => void } = {},
) {
  installBackend(invoke, { tasks: [makeTask(), makeTask({ id: "task-2", title: "另一个任务", updated_at: makeTask().updated_at + 5000 })] });
  const sidebarWith = (next: { collapsed: boolean }) => (
    <CommandCenterProvider>
      <CommandCenterSidebar collapsed={next.collapsed} onCollapsedChange={onCollapsedChange} onNewTask={noop} onOpenSessions={noop} />
    </CommandCenterProvider>
  );
  const utils = render(sidebarWith({ collapsed }));
  await waitFor(() => expect(utils.container.querySelectorAll("button[data-task-id]").length).toBe(2));
  const root = () => utils.container.querySelector("[data-sidebar-mode='tasks']") as HTMLElement;
  const rerenderWith = (next: { collapsed: boolean }) => utils.rerender(sidebarWith(next));
  return { ...utils, root, rerenderWith };
}
