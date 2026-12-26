/**
 * 会话侧栏单测——对应用例：
 * S23-U27 「进入会话」的两个入口（搜索态才有的双击 / 右键菜单）与悬停完整标题。
 *
 * 侧栏里与这条用例无关的重模块（未读、插件注册表、页面请求）全部替身，只留列表与菜单。
 */
import i18n from "@/i18n";
import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";

import { ChatSidebar } from "./chat-sidebar";
import { catalogStub } from "@/components/sessions/__stubs__/tool-catalog";
import type { Session, SessionSearchResult } from "@/types";

vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: vi.fn(async () => false) }));
vi.mock("@/features/session-kernel/session-unread", () => ({ useSessionUnread: () => ({}) }));
const waiting = vi.hoisted(() => ({ map: {} as Record<string, { approvals: number; interactions: number }> }));
vi.mock("@/features/session-kernel/session-waiting", () => ({ useSessionWaiting: () => waiting.map }));
vi.mock("@/features/session-kernel/plugins/registry", () => ({ useEnabledSessionPlugins: () => new Set<string>() }));
vi.mock("@/features/session-kernel/shell/menu-page", () => ({ requestMenuPage: vi.fn() }));
vi.mock("@/features/session-kernel/capabilities/composition/loader", () => ({
  composedPlugins: () => [],
  composedVersion: () => 0,
  subscribeComposed: () => () => {},
}));
vi.mock("@/lib/tool-catalog", async () => await import("@/components/sessions/__stubs__/tool-catalog"));

const session = (id: string, name: string): Session => ({
  id,
  path: "",
  messages: [],
  display_name: name,
  started_at: null,
  last_active: null,
});
const sessions = [session("s1", "创建r2-steps与docs文件并补充说明"), session("s2", "身份询问")];

const hit = (sessionId: string): SessionSearchResult => ({
  sessionId,
  matchCount: 3,
  previewText: "……蓝鲸……",
  firstMatchIndex: 0,
});

const noop = () => {};

/** extra：这一条用例要换掉的属性（比如 displaySessions / sessionsLoaded），写在最后、盖掉前面的。 */
function mount(
  { query = "", results = [] as SessionSearchResult[], ...extra }: Partial<ComponentProps<typeof ChatSidebar>> & { query?: string; results?: SessionSearchResult[] } = {},
) {
  const handleSelectSession = vi.fn();
  const onEnterSession = vi.fn();
  const setSearchQuery = vi.fn();
  render(
    <ChatSidebar
      currentProject={{ name: "jishu-hub", path: "D:/p", encoded_name: "D--p", session_count: 2, last_active: null, has_claude_md: false, initialized: true } as never}
      projectDisplayName="jishu-hub"
      projectId="D--p"
      sidebarCollapsed={false}
      setSidebarCollapsed={noop}
      searchQuery={query}
      setSearchQuery={setSearchQuery}
      showMessageSearchControls={Boolean(query)}
      messageSearchLabel={query ? "1/3" : "0/0"}
      messageSearchTotal={query ? 3 : 0}
      requestMessageSearchNavigation={noop}
      searchResults={results}
      displaySessions={query ? sessions.filter((s) => results.some((r) => r.sessionId === s.id)) : sessions}
      sessionNames={null}
      selectedSession={null}
      streamingSessionIds={[]}
      refreshingSessionId={null}
      canForkSession={false}
      canDeleteSession={false}
      forking={false}
      handleNewSession={noop}
      handleRefresh={noop}
      onLaunchMenuPlugin={noop}
      handleSelectSession={handleSelectSession}
      onEnterSession={onEnterSession}
      handleFloatSession={noop}
      handleResumeSession={noop}
      handleForkSession={noop}
      handleDeleteSession={noop}
      handleDeleteSessions={async () => ({ deleted: [] })}
      onArchiveSessions={async () => 0}
      handleRefreshSession={noop}
      setRenameOpen={noop}
      {...extra}
    />,
  );
  return { handleSelectSession, onEnterSession, setSearchQuery };
}

const row = (name: string) => screen.getByRole("button", { name: new RegExp(name) });
/** React 的 onDoubleClick 监听的是 dblclick 事件（testing-library 的 doubleClick 只发 click）。 */
const dblclick = (el: HTMLElement) => fireEvent(el, new MouseEvent("dblclick", { bubbles: true, cancelable: true }));

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("会话侧栏 · 进入会话——S23-U27", () => {
  it("搜索时双击结果行：触发「进入会话」；单击仍是打开会话", () => {
    const m = mount({ query: "蓝鲸", results: [hit("s1")] });
    const target = row("创建r2-steps");
    dblclick(target);
    expect(m.onEnterSession).toHaveBeenCalledTimes(1);
    expect(m.onEnterSession).toHaveBeenCalledWith("s1");
    fireEvent.click(target);
    expect(m.handleSelectSession).toHaveBeenCalledWith("s1");
    expect(m.onEnterSession).toHaveBeenCalledTimes(1);
  });

  it("不搜索时双击会话行：不触发「进入会话」——S23-G21", () => {
    const m = mount();
    dblclick(row("创建r2-steps"));
    expect(m.onEnterSession).not.toHaveBeenCalled();
    fireEvent.click(row("身份询问"));
    expect(m.handleSelectSession).toHaveBeenCalledWith("s2");
  });

  it("搜索时右键结果行：菜单里有「进入会话」，点了就触发", () => {
    const m = mount({ query: "蓝鲸", results: [hit("s1")] });
    fireEvent.contextMenu(row("创建r2-steps"), { button: 2, clientX: 120, clientY: 160 });
    const item = screen.getByRole("menuitem", { name: "进入会话" });
    fireEvent.click(item);
    expect(m.onEnterSession).toHaveBeenCalledWith("s1");
    expect(m.handleSelectSession).not.toHaveBeenCalled();
  });

  it("不搜索时右键会话行：菜单里没有「进入会话」——S23-G21", () => {
    mount();
    fireEvent.contextMenu(row("身份询问"), { button: 2, clientX: 120, clientY: 200 });
    expect(screen.queryByRole("menuitem", { name: "进入会话" })).toBeNull();
    // 菜单本身是开着的（原有的项在）
    expect(screen.getByRole("menuitem", { name: /悬浮窗口/ })).toBeTruthy();
  });

  it("会话标题带完整标题的悬停提示——S23-G17", () => {
    mount();
    const title = row("创建r2-steps").querySelector("span.truncate[title]");
    expect(title?.getAttribute("title")).toBe("创建r2-steps与docs文件并补充说明");
  });
});

/** 「进入会话」的说法与项目卡上的那一个一致——v0.9.8 评审修复轮 R2（tests/V-用例清单 V6-U3）。 */
describe("会话侧栏 · 「进入会话」的说法一致", () => {
  afterEach(async () => {
    await i18n.changeLanguage("zh");
  });

  it("中英文都与 projects.enterChat 是同一个说法——V6-U3", async () => {
    expect(i18n.t("sessions.enterSession")).toBe(i18n.t("projects.enterChat"));
    await i18n.changeLanguage("en");
    expect(i18n.t("sessions.enterSession")).toBe("Enter Chat");
    expect(i18n.t("projects.enterChat")).toBe("Enter Chat");
  });

  it("英文下右键菜单项是 Enter Chat", async () => {
    await i18n.changeLanguage("en");
    mount({ query: "蓝鲸", results: [hit("s1")] });
    fireEvent.contextMenu(row("创建r2-steps"), { button: 2, clientX: 120, clientY: 160 });
    expect(screen.getByRole("menuitem", { name: "Enter Chat" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Open session" })).toBeNull();
  });
});

/** 侧栏搜索认得出消息里的工具标签——v0.9.8 评审修复轮 R2（tests/V-用例清单 V9-U5）。 */
describe("会话侧栏 · 工具目录", () => {
  beforeEach(() => {
    catalogStub.reset();
  });

  it("侧栏一挂上就用到工具目录：会话还没打开过，搜索也认得出消息里的标签", () => {
    mount();
    expect(catalogStub.ensured).toHaveLength(1);
    expect(catalogStub.ensured[0]).toBeNull();
  });
});

/** 分区标题的文字（比如「更早(2)」），计数在括号里。 */
const sectionTitles = () =>
  [...document.querySelectorAll("[data-session-section]")].map(
    (section) => (section.querySelector("[data-sidebar-group]")?.textContent ?? "").replace(/\s+/g, ""),
  );

describe("会话侧栏 · 会话清单还没读到的那一下（8 镜头的加载镜头查出来的；同 D9 丙的规矩：不下「一个会话都没有」的结论）", () => {
  afterEach(cleanup);

  it("外面那层「常规会话 (N)」的标题没有了（v0.10.1 需求11）：打开就是各个分区，没有哪里再写一个总数", () => {
    mount();
    expect(document.querySelector('[data-sidebar-group="sessions"]')).toBeNull();
    expect(document.body.textContent).not.toContain("常规会话");
    expect(sectionTitles()).toEqual(["更早(2)"]);
  });

  it("清单还没读到、或者确实一个会话都没有：不画任何分区标题——没有哪个地方写着「(0)」；两种情况在容器上分得清", () => {
    mount({ displaySessions: [], sessionsLoaded: false });
    expect(sectionTitles()).toEqual([]);
    expect(document.querySelector("[data-sessions-loaded]")).toHaveAttribute("data-sessions-loaded", "false");
    expect(document.querySelector("[data-sidebar-list]")?.textContent ?? "").not.toContain("(0)");
    cleanup();
    mount({ displaySessions: [], sessionsLoaded: true });
    expect(sectionTitles()).toEqual([]);
    expect(document.querySelector("[data-sessions-loaded]")).toHaveAttribute("data-sessions-loaded", "true");
  });

  it("会话页把「清单读到了没有」告诉侧栏：读到过且是现在这个项目读回来的才算到了（源码守卫，需求31 C1）", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "chat-page.tsx"), "utf8");
    // 需求31 C1/R6：不再用 sessions !== null——keepStale 手里的旧清单不算「到了」，
    // 换项目重读期间侧栏回行骨架，不留旧清单（错数据帧退役）
    expect(source).toContain("sessionsLoaded={sessionListIsCurrent}");
    expect(source).not.toContain("sessionsLoaded={sessions !== null}");
  });

  it("需求31 C1/R31-9 · 换项目重读期间：侧栏画行骨架、不留旧项目的行（手里挂着旧清单也不当「到了」）", () => {
    // keepStale：换项目那一刻 displaySessions 还是上一个项目的行——loaded=false 时侧栏必须回骨架，
    // 不把旧行画在新组头底下（T5 的错数据帧）
    mount({ displaySessions: sessions, sessionsLoaded: false });
    expect(document.querySelector("[data-sessions-loaded]")).toHaveAttribute("data-sessions-loaded", "false");
    expect(document.querySelector("[data-sessions-skeleton]")).not.toBeNull();
    // 旧行不在：行按钮一个都没有（旧清单没被画出来）
    expect(document.querySelectorAll("[data-sidebar-list] [data-session-id]")).toHaveLength(0);
  });

  it("读到了之后每个分区的计数是这一组里真实的条数", () => {
    mount({ displaySessions: sessions.filter((s) => s.id === "s1") });
    expect(sectionTitles()).toEqual(["更早(1)"]);
  });
});

/** 有事等你回答的会话（权限审批 / 智能体的提问）在行首点黄点——v0.10.1 需求1 C-8。 */
describe("会话侧栏 · 有事等你回答的会话——C-8", () => {
  afterEach(() => {
    waiting.map = {};
    cleanup();
  });

  const lightOf = (name: string) => row(name).querySelector("[data-row-light]");

  it("会话里有事等你回答：行首是黄点，悬停写「有事项等你处理」；别的会话的行没有点", () => {
    waiting.map = { s1: { approvals: 0, interactions: 1 } };
    mount();
    expect(lightOf("创建r2-steps")?.getAttribute("data-row-light")).toBe("waiting");
    expect(lightOf("创建r2-steps")?.getAttribute("title")).toBe("有事项等你处理");
    expect(lightOf("身份询问")).toBeNull();
  });

  it("黄点压过「进行中」的蓝点；正在看的会话也点着", () => {
    waiting.map = { s1: { approvals: 1, interactions: 0 } };
    mount({ streamingSessionIds: ["s1"], selectedSession: "s1" });
    expect(lightOf("创建r2-steps")?.getAttribute("data-row-light")).toBe("waiting");
  });

  it("答了以后（登记没了）行首回到原样：进行中又是蓝点", () => {
    mount({ streamingSessionIds: ["s1"] });
    expect(lightOf("创建r2-steps")?.getAttribute("data-row-light")).toBe("running");
  });

  it("英文界面下悬停是英文", async () => {
    waiting.map = { s1: { approvals: 0, interactions: 2 } };
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    try {
      mount();
      expect(lightOf("创建r2-steps")?.getAttribute("title")).toBe("Waiting for you");
    } finally {
      await act(async () => {
        await i18n.changeLanguage("zh");
      });
    }
  });
});
