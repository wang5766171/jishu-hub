/**
 * 会话列表的分区（v0.10.1 需求1 E-2）：置顶在前、按日期分区、标题可收起且记着、搜索时平铺；
 * 键盘：整份列表只占 Tab 的一站，↑ / ↓ 在会话之间走。
 * 只动 jsdom 的内存存储。
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import { SessionListSections, type SessionRowProps } from "./session-list-sections";
import { setPinnedSessions, toggleSessionPin } from "./session-list-prefs";

type Row = { id: string; last_active: string | null; started_at: null };

/** 「今天」的行用此刻——不用「几分钟前」，刚过 0 点那几分钟里那个会落到昨天。 */
const nowIso = () => new Date().toISOString();
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
/** 昨天 23:59（本地）。 */
const yesterdayLate = () => new Date(new Date().setHours(0, 0, 0, 0) - 60_000).toISOString();

const row = (id: string, lastActive: string | null): Row => ({ id, last_active: lastActive, started_at: null });

const sessions: Row[] = [
  row("earlier-1", daysAgo(30)),
  row("today-1", nowIso()),
  row("yesterday-1", yesterdayLate()),
  row("today-2", nowIso()),
  row("no-time", null),
];

const opened: string[] = [];

function Harness({
  list = sessions,
  selected = null as string | null,
  searching = false,
}: {
  list?: Row[];
  selected?: string | null;
  searching?: boolean;
}) {
  return (
    <SessionListSections sessions={list} selectedSession={selected} searching={searching}>
      {(session, pinned, rowProps: SessionRowProps) => (
        <button {...rowProps} data-pinned={pinned ? "" : undefined} onClick={() => opened.push(session.id)}>
          {session.id}
        </button>
      )}
    </SessionListSections>
  );
}

const sectionTitles = () =>
  [...document.querySelectorAll("[data-session-section]")].map((section) => ({
    key: section.getAttribute("data-session-section"),
    title: (section.querySelector("[data-sidebar-group]")?.textContent ?? "").replace(/\s+/g, ""),
  }));
const rowsOf = () => [...document.querySelectorAll<HTMLButtonElement>("button[data-session-id]")];
const rowIds = () => rowsOf().map((button) => button.dataset.sessionId);
const headerOf = (key: string) =>
  document.querySelector<HTMLButtonElement>(`[data-sidebar-group="session-${key}"]`) as HTMLButtonElement;

beforeEach(() => {
  window.localStorage.clear();
  act(() => {
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
  });
  opened.length = 0;
});

afterEach(() => {
  cleanup();
});

describe("分区：置顶在前，其余按日期；各组里照原来的先后", () => {
  it("没有置顶：今天 / 昨天 / 更早（本周没有会话就不画），组里照先后", () => {
    render(<Harness />);
    expect(sectionTitles()).toEqual([
      { key: "today", title: "今天(2)" },
      { key: "yesterday", title: "昨天(1)" },
      { key: "earlier", title: "更早(2)" },
    ]);
    expect(rowIds()).toEqual(["today-1", "today-2", "yesterday-1", "earlier-1", "no-time"]);
  });

  it("置顶的放到最前面的「置顶」分区，区里照原来的先后，日期组里不再有它们", () => {
    setPinnedSessions(["no-time", "today-1"]);
    render(<Harness />);
    expect(sectionTitles()).toEqual([
      { key: "pinned", title: "置顶(2)" },
      { key: "today", title: "今天(1)" },
      { key: "yesterday", title: "昨天(1)" },
      { key: "earlier", title: "更早(1)" },
    ]);
    expect(rowIds()).toEqual(["today-1", "no-time", "today-2", "yesterday-1", "earlier-1"]);
    // 只有置顶的那两行拿到「置顶」标记
    expect(rowsOf().filter((button) => button.hasAttribute("data-pinned")).map((button) => button.dataset.sessionId)).toEqual([
      "today-1",
      "no-time",
    ]);
  });

  it("一个会话都没有：什么都不画", () => {
    render(<Harness list={[]} />);
    expect(sectionTitles()).toEqual([]);
    expect(rowsOf()).toEqual([]);
  });
});

describe("分区标题可收起，开合记在本机", () => {
  it("点标题收起：这一组的行没了；再点展开；重新挂上还是收着的样子", () => {
    toggleSessionPin("today-1");
    const first = render(<Harness />);
    fireEvent.click(headerOf("pinned"));
    expect(rowIds()).toEqual(["today-2", "yesterday-1", "earlier-1", "no-time"]);
    expect(headerOf("pinned").getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(headerOf("today"));
    expect(rowIds()).toEqual(["yesterday-1", "earlier-1", "no-time"]);
    first.unmount();

    render(<Harness />);
    expect(rowIds()).toEqual(["yesterday-1", "earlier-1", "no-time"]);
    fireEvent.click(headerOf("pinned"));
    expect(rowIds()).toEqual(["today-1", "yesterday-1", "earlier-1", "no-time"]);
  });

  it("收起只记分区名，不记会话：换一批会话，收着的还是收着", () => {
    const first = render(<Harness />);
    fireEvent.click(headerOf("earlier"));
    first.unmount();
    render(<Harness list={[row("old-a", daysAgo(40)), row("new-a", nowIso())]} />);
    expect(rowIds()).toEqual(["new-a"]);
    expect(sectionTitles().map((section) => section.key)).toEqual(["today", "earlier"]);
  });
});

describe("搜索时不分区：命中行照先后平铺", () => {
  it("没有分区标题，顺序就是传进来的顺序；置顶的行照旧带标记", () => {
    setPinnedSessions(["yesterday-1"]);
    render(<Harness searching />);
    expect(sectionTitles()).toEqual([]);
    expect(rowIds()).toEqual(["earlier-1", "today-1", "yesterday-1", "today-2", "no-time"]);
    expect(rowsOf().filter((button) => button.hasAttribute("data-pinned")).map((button) => button.dataset.sessionId)).toEqual([
      "yesterday-1",
    ]);
    // 搜索态照旧每一行都能按 Tab 停
    expect(rowsOf().every((button) => button.tabIndex === 0)).toBe(true);
  });
});

describe("键盘：整份列表只占 Tab 的一站，↑ / ↓ 在会话之间走", () => {
  it("平时只有一行能按 Tab 停：正在看的那一行；没在看就是第一行", () => {
    const view = render(<Harness />);
    expect(rowsOf().filter((button) => button.tabIndex === 0).map((button) => button.dataset.sessionId)).toEqual(["today-1"]);
    expect(rowsOf().filter((button) => button.tabIndex === -1)).toHaveLength(4);
    view.unmount();

    render(<Harness selected="yesterday-1" />);
    expect(rowsOf().filter((button) => button.tabIndex === 0).map((button) => button.dataset.sessionId)).toEqual(["yesterday-1"]);
  });

  it("容器自己不占 Tab 的站（脚本可以聚焦它）", () => {
    render(<Harness />);
    const list = document.querySelector("[data-session-sections]") as HTMLElement;
    expect(list.tabIndex).toBe(-1);
    expect(screen.getByRole("button", { name: "今天(2)" })).toBeTruthy();
  });

  it("↓ 挪到下一行、↑ 回到上一行；焦点挪过去，Tab 的站跟着挪", () => {
    render(<Harness />);
    const first = rowsOf()[0];
    act(() => {
      first.focus();
    });
    fireEvent.keyDown(first, { key: "ArrowDown" });
    const second = rowsOf()[1];
    expect(document.activeElement).toBe(second);
    expect(rowsOf().filter((button) => button.tabIndex === 0).map((button) => button.dataset.sessionId)).toEqual(["today-2"]);

    fireEvent.keyDown(second, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toBe("yesterday-1");
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowUp" });
    expect(document.activeElement).toBe(second);
  });

  it("↑ / ↓ 跳过收起的分区里的行；到两头就停住", () => {
    render(<Harness />);
    fireEvent.click(headerOf("yesterday"));
    const first = rowsOf()[0];
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toBe("today-2");
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toBe("earlier-1");
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toBe("no-time");
    // 已经是最后一行
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toBe("no-time");
    fireEvent.keyDown(document.activeElement as Element, { key: "Home" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "ArrowUp" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "End" });
    expect(document.activeElement?.textContent).toBe("no-time");
  });

  it("回车打开停着的那一行（行是按钮）；↑ / ↓ 不触发打开", () => {
    render(<Harness />);
    const first = rowsOf()[0];
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(opened).toEqual([]);
    fireEvent.click(rowsOf()[1]);
    expect(opened).toEqual(["today-2"]);
  });

  it("焦点落到哪一行，Tab 就停在哪一行", () => {
    render(<Harness />);
    const third = rowsOf()[2];
    act(() => {
      third.focus();
    });
    expect(rowsOf().filter((button) => button.tabIndex === 0).map((button) => button.dataset.sessionId)).toEqual(["yesterday-1"]);
  });
});

describe("正在看的会话落在收起的分区里", () => {
  it("换到那一条时把那一组展开——正在看的行要看得见；刚挂上那一下不动", () => {
    const view = render(<Harness />);
    fireEvent.click(headerOf("earlier"));
    view.unmount();

    // 刚挂上：收着的还是收着的（尊重上次留下的开合）
    const again = render(<Harness selected="no-time" />);
    expect(rowIds()).toEqual(["today-1", "today-2", "yesterday-1"]);

    // 从别处换到「更早」里的一条：这一组展开
    again.rerender(<Harness selected="earlier-1" />);
    expect(rowIds()).toEqual(["today-1", "today-2", "yesterday-1", "earlier-1", "no-time"]);
    expect(headerOf("earlier").getAttribute("aria-expanded")).toBe("true");
    // 展开这件事也记下来：重新挂上还是展开的
    again.unmount();
    render(<Harness />);
    expect(rowIds()).toEqual(["today-1", "today-2", "yesterday-1", "earlier-1", "no-time"]);
  });

  it("换到别的分区的会话，不去动收着的那一组", () => {
    const view = render(<Harness />);
    fireEvent.click(headerOf("earlier"));
    view.rerender(<Harness selected="yesterday-1" />);
    expect(rowIds()).toEqual(["today-1", "today-2", "yesterday-1"]);
  });
});

describe("两种语言下分区的标题", () => {
  afterEach(async () => {
    await act(async () => {
      await i18n.changeLanguage("zh");
    });
  });

  it("英文界面是英文", async () => {
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    setPinnedSessions(["today-1"]);
    render(<Harness />);
    expect(sectionTitles()).toEqual([
      { key: "pinned", title: "Pinned(1)" },
      { key: "today", title: "Today(1)" },
      { key: "yesterday", title: "Yesterday(1)" },
      { key: "earlier", title: "Earlier(2)" },
    ]);
  });
});
