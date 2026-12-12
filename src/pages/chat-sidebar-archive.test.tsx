/**
 * 会话侧栏上的归档与多选（v0.10.1 需求11）：右键「归档 / 取消归档」、默认收起的「已归档」、
 * 右键 →「多选」之后勾完一键归档 / 取消归档 / 删除。在真的侧栏组件上量；后端全替身
 * （归档和删除是页面那边的两个函数，这里原样交回给用例去数调用）。
 * 「已归档」怎么归组在 components/sidebar/session-groups-archive.test.ts，多选的规矩在
 * components/sidebar/sidebar-multi-select.test.tsx，这里不重复。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import i18n from "@/i18n";
import { ChatSidebar } from "./chat-sidebar";
import { sessionSidebarProps } from "@/components/sidebar/__fixtures__/render-sidebars";
import type { Session, SessionSearchResult } from "@/types";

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

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const session = (id: string, name: string, lastActive: string, archived = false): Session => ({
  id,
  path: "",
  messages: [],
  display_name: name,
  started_at: null,
  last_active: lastActive,
  archived,
});

const list = [
  session("s-old", "上个月的会话", daysAgo(30)),
  session("s-yesterday", "昨天的会话", daysAgo(1)),
  session("s-arch", "归档的会话", daysAgo(5), true),
];

/** 画一份侧栏；归档、批量删除、打开会话各是一份替身，原样交回给用例去数调用。 */
function mount(extra: Partial<ComponentProps<typeof ChatSidebar>> = {}) {
  const onArchiveSessions = vi.fn(async () => 1);
  const handleDeleteSessions = vi.fn(async () => ({ deleted: [] as string[] }));
  const handleSelectSession = vi.fn();
  const props = (next: Partial<ComponentProps<typeof ChatSidebar>> = {}) =>
    sessionSidebarProps({ displaySessions: list as never, onArchiveSessions, handleDeleteSessions, handleSelectSession, ...next });
  const utils = render(<ChatSidebar {...props(extra)} />);
  return { onArchiveSessions, handleDeleteSessions, handleSelectSession, rerenderWith: (next: Partial<ComponentProps<typeof ChatSidebar>>) => utils.rerender(<ChatSidebar {...props({ ...extra, ...next })} />) };
}

const row = (name: string) => screen.getByRole("button", { name: new RegExp(name) });
const rightClick = (name: string) => fireEvent.contextMenu(row(name), { button: 2, clientX: 10, clientY: 10 });
const menuItem = (name: string | RegExp) => screen.getByRole("menuitem", { name });
const archivedHeader = () => screen.getByRole("button", { name: /^已归档\(\d+\)/ });
const bar = () => screen.queryByRole("toolbar", { name: "批量操作" });
/** 右键某一行 →「多选」：进多选态并把这一行勾上。 */
const enterMulti = (name: string) => {
  rightClick(name);
  fireEvent.click(menuItem("多选"));
};

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve(null));
  window.localStorage.clear();
});

afterEach(cleanup);

describe("会话侧栏 · 归档——需求11", () => {
  it("归档的会话收在最后、默认收起的「已归档」里：不展开看不到它，点标题才展开", () => {
    mount();
    expect([...document.querySelectorAll("[data-session-section]")].map((node) => node.getAttribute("data-session-section"))).toEqual([
      "yesterday",
      "earlier",
      "archived",
    ]);
    expect(screen.queryByRole("button", { name: /归档的会话/ })).toBeNull();
    expect(archivedHeader()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(archivedHeader());
    expect(archivedHeader()).toHaveAttribute("aria-expanded", "true");
    expect(row("归档的会话")).toBeInTheDocument();
  });

  it("没有归档的会话就不画「已归档」这一组", () => {
    mount({ displaySessions: list.slice(0, 2) as never });
    expect(screen.queryByRole("button", { name: /已归档/ })).toBeNull();
  });

  it("收起来的「已归档」里有会话还在跑：标题上点一个小圆点；没有要看的就不点", () => {
    mount({ streamingSessionIds: ["s-arch"] });
    expect(archivedHeader().querySelector("[data-archived-activity]")).not.toBeNull();
    cleanup();
    mount({ streamingSessionIds: ["s-yesterday"] });
    expect(archivedHeader().querySelector("[data-archived-activity]")).toBeNull();
  });

  it("右键「归档」：把这一条交给页面去归档；已归档的行右键是「取消归档」", async () => {
    const { onArchiveSessions } = mount();
    rightClick("上个月的会话");
    fireEvent.click(menuItem("归档"));
    await waitFor(() => expect(onArchiveSessions).toHaveBeenCalledWith(["s-old"], true));

    fireEvent.click(archivedHeader());
    rightClick("归档的会话");
    expect(screen.queryByRole("menuitem", { name: "归档" })).toBeNull();
    fireEvent.click(menuItem("取消归档"));
    await waitFor(() => expect(onArchiveSessions).toHaveBeenCalledWith(["s-arch"], false));
  });

  it("搜索结果不分分区：归档的行带着「已归档」小标，没归档的不带", () => {
    const hit: SessionSearchResult = { sessionId: "s-arch", matchCount: 1, previewText: "", firstMatchIndex: 0 };
    mount({ searchQuery: "会话", searchResults: [hit] });
    expect(row("归档的会话").querySelector("[data-session-archived]")).toHaveTextContent("已归档");
    expect(row("上个月的会话").querySelector("[data-session-archived]")).toBeNull();
    expect(screen.queryByRole("button", { name: /已归档\(/ })).toBeNull();
  });
});

describe("会话侧栏 · 多选——需求11", () => {
  it("右键 →「多选」是进多选态的入口：进去以后这一行已经勾上；点别的行是勾 / 不勾，不会打开会话", () => {
    const { handleSelectSession } = mount();
    enterMulti("上个月的会话");
    expect(bar()).toHaveTextContent("已选 1 项");
    expect(row("上个月的会话")).toHaveAttribute("aria-pressed", "true");
    // 多选态里行首是勾选框，状态灯不显示
    expect(document.querySelector("[data-sidebar-list] [data-row-light]")).toBeNull();
    expect(document.querySelector("[data-sidebar-list] [data-row-check]")).not.toBeNull();

    fireEvent.click(row("昨天的会话"));
    expect(row("昨天的会话")).toHaveAttribute("aria-pressed", "true");
    expect(bar()).toHaveTextContent("已选 2 项");
    fireEvent.click(row("上个月的会话"));
    expect(row("上个月的会话")).toHaveAttribute("aria-pressed", "false");
    expect(bar()).toHaveTextContent("已选 1 项");
    expect(handleSelectSession).not.toHaveBeenCalled();
  });

  it("操作栏点「归档」：把勾着的交出去归档，做完退出多选", async () => {
    const { onArchiveSessions } = mount();
    enterMulti("上个月的会话");
    fireEvent.click(row("昨天的会话"));
    fireEvent.click(screen.getByRole("button", { name: "归档" }));
    await waitFor(() => expect(onArchiveSessions).toHaveBeenCalledWith(["s-old", "s-yesterday"], true));
    await waitFor(() => expect(bar()).toBeNull());
    expect(row("昨天的会话")).not.toHaveAttribute("aria-pressed");
  });

  it("归档一条都没改成（出了错，页面那边已经告诉人）：留在多选态里，勾着的不动", async () => {
    const failing = vi.fn(async () => 0);
    mount({ onArchiveSessions: failing });
    enterMulti("上个月的会话");
    fireEvent.click(screen.getByRole("button", { name: "归档" }));
    await waitFor(() => expect(failing).toHaveBeenCalledWith(["s-old"], true));
    expect(bar()).toHaveTextContent("已选 1 项");
  });

  it("勾的全是已归档的：操作栏的按钮是「取消归档」；混着勾的时候按钮是「归档」，只归档其中没归档的那些", async () => {
    const { onArchiveSessions } = mount();
    fireEvent.click(archivedHeader());
    enterMulti("归档的会话");
    expect(screen.getByRole("button", { name: "取消归档" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "归档" })).toBeNull();

    fireEvent.click(row("昨天的会话"));
    expect(screen.getByRole("button", { name: "归档" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "归档" }));
    await waitFor(() => expect(onArchiveSessions).toHaveBeenCalledWith(["s-yesterday"], true));
    await waitFor(() => expect(bar()).toBeNull());
    expect(onArchiveSessions).toHaveBeenCalledTimes(1);
  });

  it("分组标题前的勾选框一次勾上整组、再按一次整组去掉；Esc 退出多选", () => {
    mount();
    enterMulti("上个月的会话");
    // 多选态里每个分区标题前有一个勾选框，先后的次序照分区的次序：昨天 / 更早 / 已归档
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes.map((box) => box.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
    fireEvent.click(boxes[0]);
    expect(bar()).toHaveTextContent("已选 2 项");
    expect(screen.getAllByRole("checkbox").map((box) => box.getAttribute("aria-checked"))).toEqual(["true", "true", "false"]);
    fireEvent.click(screen.getAllByRole("checkbox")[1]);
    expect(row("上个月的会话")).toHaveAttribute("aria-pressed", "false");
    expect(bar()).toHaveTextContent("已选 1 项");

    fireEvent.keyDown(document.querySelector("[data-session-sections]") as HTMLElement, { key: "Escape" });
    expect(bar()).toBeNull();
    expect(document.querySelector("[data-multi-select]")).toBeNull();
  });

  it("多选态里右键：只列对已勾的这些生效的项，后面跟数量；点哪一项就把已勾的交出去", async () => {
    const { onArchiveSessions } = mount({ canDeleteSession: true });
    enterMulti("上个月的会话");
    fireEvent.click(row("昨天的会话"));
    rightClick("昨天的会话");
    expect(menuItem("归档 2 项")).toBeInTheDocument();
    expect(menuItem("删除 2 项")).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "置顶" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "多选" })).toBeNull();
    fireEvent.click(menuItem("归档 2 项"));
    await waitFor(() => expect(onArchiveSessions).toHaveBeenCalledWith(["s-old", "s-yesterday"], true));
  });

  it("操作栏「删除」：把勾着的交给页面去确认和删除；真删掉了才退出多选，点了取消就留在多选态", async () => {
    const handleDeleteSessions = vi.fn().mockResolvedValueOnce({ deleted: [] }).mockResolvedValueOnce({ deleted: ["s-old"] });
    mount({ canDeleteSession: true, handleDeleteSessions });
    enterMulti("上个月的会话");
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(handleDeleteSessions).toHaveBeenCalledWith(["s-old"]));
    expect(bar()).toHaveTextContent("已选 1 项");
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(handleDeleteSessions).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(bar()).toBeNull());
  });

  it("这家智能体不支持删除会话：多选态里没有「删除」", () => {
    mount({ canDeleteSession: false });
    enterMulti("上个月的会话");
    expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
  });

  it("换了项目或智能体（清单换了）：退出多选", () => {
    const view = mount();
    enterMulti("上个月的会话");
    view.rerenderWith({ selectionScope: "another-project:jishu-self" });
    expect(bar()).toBeNull();
  });
});
