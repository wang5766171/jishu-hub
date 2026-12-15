/**
 * 会话侧栏上的置顶与日期分区（v0.10.1 需求1 E-2）+ 列表只占 Tab 的一站、「跳到主内容」（E-4）。
 * 在真的侧栏组件上量；和本目录里别的侧栏用例一样，后端全替身。只动 jsdom 的内存存储。
 * 「进入会话」那几条用例在 pages/chat-sidebar.test.tsx，这里不重复。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { ChatSidebar } from "./chat-sidebar";
import { SkipToMainLink } from "@/components/skip-to-main";
import { tabPressesTo, tabStops } from "@/lib/tab-order";
import { setPinnedSessions } from "@/components/sidebar/session-list-prefs";
import { sessionSidebarProps } from "@/components/sidebar/__fixtures__/render-sidebars";
import type { Session } from "@/types";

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

const nowIso = () => new Date().toISOString();
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const yesterdayLate = () => new Date(new Date().setHours(0, 0, 0, 0) - 60_000).toISOString();

const session = (id: string, name: string, lastActive: string | null): Session => ({
  id,
  path: "",
  messages: [],
  display_name: name,
  started_at: null,
  last_active: lastActive,
});

const list = [
  session("s-old", "上个月的会话", daysAgo(30)),
  session("s-today", "今天的会话", nowIso()),
  session("s-yesterday", "昨天的会话", yesterdayLate()),
];

const sidebar = (extra: Record<string, unknown> = {}) =>
  render(<ChatSidebar {...sessionSidebarProps({ displaySessions: list as never, ...extra })} />);
const rows = () => [...document.querySelectorAll<HTMLButtonElement>("[data-sidebar-list] button[data-session-id]")];
const rowIds = () => rows().map((button) => button.dataset.sessionId);
const sectionTitles = () =>
  [...document.querySelectorAll("[data-session-section]")].map(
    (section) => (section.querySelector("[data-sidebar-group]")?.textContent ?? "").replace(/\s+/g, ""),
  );
const resetPins = () =>
  act(() => {
    window.localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
  });

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve(null));
  resetPins();
});

afterEach(() => {
  cleanup();
  resetPins();
});

describe("会话侧栏 · 日期分区与置顶——E-2", () => {
  it("不搜索时按日期分区（今天 / 昨天 / 更早），各区里照原来的先后", () => {
    sidebar();
    expect(sectionTitles()).toEqual(["今天(1)", "昨天(1)", "更早(1)"]);
    expect(rowIds()).toEqual(["s-today", "s-yesterday", "s-old"]);
    // 外面那层「常规会话」的标题没有了（v0.10.1 需求11）：打开就是各个分区
    expect(document.querySelector('[data-sidebar-group="sessions"]')).toBeNull();
  });

  it("搜索时不分区：命中行照搜索结果的先后平铺，没有日期标题", () => {
    sidebar({ searchQuery: "会话" });
    expect(sectionTitles()).toEqual([]);
    expect(rowIds()).toEqual(["s-old", "s-today", "s-yesterday"]);
  });

  it("右键菜单「置顶」：这一行挪到最前面的「置顶」分区、带图钉；菜单项变成「取消置顶」；再点回到原处", () => {
    sidebar();
    fireEvent.contextMenu(screen.getByRole("button", { name: /^上个月的会话/ }), { button: 2, clientX: 120, clientY: 160 });
    fireEvent.click(screen.getByRole("menuitem", { name: "置顶" }));
    expect(sectionTitles()).toEqual(["置顶(1)", "今天(1)", "昨天(1)"]);
    expect(rowIds()).toEqual(["s-old", "s-today", "s-yesterday"]);
    expect(document.querySelector('[data-session-id="s-old"] [data-session-pin]')).not.toBeNull();
    expect(JSON.parse(window.localStorage.getItem("jishu-hub.session-list.pinned.v1") ?? "null")).toEqual(["s-old"]);

    fireEvent.contextMenu(screen.getByRole("button", { name: /^上个月的会话/ }), { button: 2, clientX: 120, clientY: 160 });
    fireEvent.click(screen.getByRole("menuitem", { name: "取消置顶" }));
    expect(sectionTitles()).toEqual(["今天(1)", "昨天(1)", "更早(1)"]);
    expect(rowIds()).toEqual(["s-today", "s-yesterday", "s-old"]);
    expect(document.querySelector("[data-session-pin]")).toBeNull();
  });

  it("置顶记在本机：重新挂上还在「置顶」分区；搜索结果里置顶的行也带图钉", () => {
    setPinnedSessions(["s-yesterday"]);
    const first = sidebar();
    expect(rowIds()).toEqual(["s-yesterday", "s-today", "s-old"]);
    first.unmount();

    sidebar({ searchQuery: "会话" });
    expect(sectionTitles()).toEqual([]);
    expect(rowIds()).toEqual(["s-old", "s-today", "s-yesterday"]);
    expect(document.querySelector('[data-session-id="s-yesterday"] [data-session-pin]')).not.toBeNull();
  });

  it("置顶的行，名字还是「标题 时间」——图钉不给读屏念，按名字找这一行的东西照旧找得到", () => {
    setPinnedSessions(["s-today"]);
    sidebar();
    const row = screen.getByRole("button", { name: /^今天的会话/ });
    expect(within(row).getByText("今天的会话")).toBeTruthy();
    // 行里第一个有字的叶子还是标题（界面自动化靠它读行标题）
    const firstText = [...row.querySelectorAll("*")].find((el) => el.children.length === 0 && (el.textContent || "").trim());
    expect(firstText?.textContent).toBe("今天的会话");
    // 整行的文字只有标题和时间（真机上是「标题 时间」两个格子），没有多出「置顶」
    expect(row.textContent?.replace(/\s+/g, "")).toBe("今天的会话刚刚");
    const pin = row.querySelector("[data-session-pin]") as HTMLElement;
    expect(pin.getAttribute("aria-hidden")).toBe("true");
    expect(pin.textContent).toBe("");
    expect(pin.closest("[data-session-id]")).toBe(row);
  });

  it("分区的标题能收起，收起后这一组的行没了；重新挂上还收着", () => {
    const first = sidebar();
    const earlier = screen.getByRole("button", { name: "更早(1)" });
    fireEvent.click(earlier);
    expect(rowIds()).toEqual(["s-today", "s-yesterday"]);
    expect(earlier.getAttribute("aria-expanded")).toBe("false");
    first.unmount();
    sidebar();
    expect(rowIds()).toEqual(["s-today", "s-yesterday"]);
  });
});

describe("会话列表只占 Tab 的一站——E-4", () => {
  /** 三种时间各占三分之一（今天 / 昨天 / 更早）：长清单和短清单分出来的分区一样多，只有行数不同。 */
  const stamps = [() => nowIso(), yesterdayLate, () => daysAgo(30)];
  const make = (count: number) =>
    Array.from({ length: count }, (_, index) => session(`s${index}`, `会话${index}`, stamps[index % 3]()));
  const many = make(30);
  const three = make(3);

  /** 侧栏 + 一个输入框（页面上主操作的替身），返回输入框。 */
  const mountWithComposer = (sessions: Session[]) => {
    render(
      <>
        <SkipToMainLink />
        <ChatSidebar {...sessionSidebarProps({ displaySessions: sessions as never })} />
        <div data-composer-panel="">
          <textarea aria-label="输入消息" />
        </div>
      </>,
    );
    return document.querySelector("textarea") as HTMLTextAreaElement;
  };

  it("会话再多，侧栏里能按 Tab 停的行只有一行；停在正在看的那一行", () => {
    const { container } = render(
      <ChatSidebar {...sessionSidebarProps({ displaySessions: many as never, selectedSession: "s7" })} />,
    );
    const stops = tabStops(container).filter((el) => el.matches("button[data-session-id]"));
    expect(stops.map((el) => el.dataset.sessionId)).toEqual(["s7"]);
    expect(container.querySelectorAll("button[data-session-id]")).toHaveLength(30);
  });

  it("从页首数到输入框要按的 Tab 次数，不随会话多少变（3 个和 30 个一样）", () => {
    const short = mountWithComposer(three);
    const shortPresses = tabPressesTo(short);
    cleanup();
    resetPins();
    const long = mountWithComposer(many);
    expect(tabPressesTo(long)).toBe(shortPresses);
    // 不靠「跳到主内容」硬按过去的账：跳过链接 1 + 侧栏固定控件 4（新对话 / 刷新 / 指挥台 / 搜索；收起侧栏在标题栏，
    // 这份侧栏里没有它）+ 三个分区标题 + 一行 = 10（v0.10.1 需求11：外面那层「常规会话」的总标题没有了，少一站）。
    // 列表再长也只多出这一行
    expect(shortPresses).toBe(10);
  });

  it("「跳到主内容」是页面上的第一站：点了焦点落在输入框上——按一次 Tab、一个回车就到", () => {
    const composer = mountWithComposer(many);
    const skip = document.querySelector("[data-skip-to-main]") as HTMLButtonElement;
    expect(tabStops(document)[0]).toBe(skip);
    // 不用跳的话要按很多次才到输入框
    expect(tabPressesTo(composer)).toBeGreaterThan(9);
    fireEvent.click(skip);
    expect(document.activeElement).toBe(composer);
  });
});

/**
 * 键盘置顶一条会话、而「置顶」分区收着（v0.10.1 评审 ⑳）：这一行挪进收着的分区以后不渲染，
 * 焦点曾经掉到页面上。现在分区连焦点一起展开。
 */
describe("会话侧栏 · 置顶以后焦点跟着行走", () => {
  const focusedId = () => (document.activeElement as HTMLElement | null)?.dataset.sessionId ?? null;

  it("右键菜单置顶一条会话，「置顶」分区本来收着：分区展开，焦点落在挪过去的那一行上", async () => {
    // 让「置顶」分区出现，再把它收起（开合记在本机，重新挂上还是收着的）
    sidebar();
    fireEvent.contextMenu(screen.getByRole("button", { name: /^上个月的会话/ }), { button: 2, clientX: 120, clientY: 160 });
    fireEvent.click(screen.getByRole("menuitem", { name: "置顶" }));
    fireEvent.click(screen.getByRole("button", { name: "置顶(1)" }));
    cleanup();
    sidebar();
    expect(rowIds()).toEqual(["s-today", "s-yesterday"]);
    expect(screen.getByRole("button", { name: "置顶(1)" }).getAttribute("aria-expanded")).toBe("false");

    // 键盘：停在一行上，打开右键菜单，置顶
    const target = screen.getByRole("button", { name: /^昨天的会话/ });
    act(() => {
      target.focus();
    });
    fireEvent.contextMenu(target, { button: 2, clientX: 120, clientY: 160 });
    fireEvent.click(screen.getByRole("menuitem", { name: "置顶" }));
    await waitFor(() => expect(focusedId()).toBe("s-yesterday"));
    expect(screen.getByRole("button", { name: "置顶(2)" }).getAttribute("aria-expanded")).toBe("true");
    expect(rowIds()).toEqual(["s-old", "s-yesterday", "s-today"]);
  });

  it("取消置顶、落回去的日期分区收着：同样展开并把焦点跟过去", async () => {
    setPinnedSessions(["s-pin"]);
    sidebar({
      displaySessions: [
        session("s-pin", "置顶的那条", daysAgo(30)),
        session("s-old", "上个月另一条", daysAgo(30)),
        session("s-today", "今天的会话", nowIso()),
      ] as never,
    });
    // 让「更早」分区出现，再把它收起；置顶的那条取消置顶以后要落回这一组
    const earlier = screen.getByRole("button", { name: "更早(1)" });
    fireEvent.click(earlier);
    expect(earlier.getAttribute("aria-expanded")).toBe("false");
    expect(rowIds()).toEqual(["s-pin", "s-today"]);

    fireEvent.contextMenu(screen.getByRole("button", { name: /^置顶的那条/ }), { button: 2, clientX: 120, clientY: 160 });
    fireEvent.click(screen.getByRole("menuitem", { name: "取消置顶" }));
    await waitFor(() => expect(focusedId()).toBe("s-pin"));
    expect(screen.getByRole("button", { name: "更早(2)" }).getAttribute("aria-expanded")).toBe("true");
    expect(rowIds()).toEqual(["s-today", "s-pin", "s-old"]);
  });
});
