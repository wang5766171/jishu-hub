/**
 * 会话列表的两份本机清单（v0.10.1 需求1 E-2）：置顶、分区开合。
 * 只动 jsdom 的内存存储，不碰任何真实目录；两个键都是新的，不覆盖已有的键。
 */
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import {
  isSessionPinned,
  pinnedSessionIds,
  setPinnedSessions,
  toggleSessionPin,
  useSessionPins,
  useSessionGroupFold,
} from "./session-list-prefs";

const PINS_KEY = "jishu-hub.session-list.pinned.v1";
const FOLDED_KEY = "jishu-hub.session-list.folded-groups.v1";

/** 模拟别的窗口改了存储（或清空了）：清单要跟着换。 */
const syncFromStorage = (key: string | null = null) =>
  act(() => {
    window.dispatchEvent(new StorageEvent("storage", { key }));
  });

const reset = () => {
  window.localStorage.clear();
  syncFromStorage();
};

beforeEach(() => {
  reset();
});

describe("置顶", () => {
  it("置顶一条：清单里有它、记在本机；再点一次取消", () => {
    expect(isSessionPinned("s1")).toBe(false);
    toggleSessionPin("s1");
    expect(pinnedSessionIds()).toEqual(["s1"]);
    expect(JSON.parse(window.localStorage.getItem(PINS_KEY) ?? "null")).toEqual(["s1"]);
    toggleSessionPin("s2");
    expect(pinnedSessionIds()).toEqual(["s1", "s2"]);
    toggleSessionPin("s1");
    expect(pinnedSessionIds()).toEqual(["s2"]);
    expect(isSessionPinned("s1")).toBe(false);
  });

  it("订阅的组件跟着重画", () => {
    const { result } = renderHook(() => useSessionPins());
    expect(result.current.has("s1")).toBe(false);
    act(() => toggleSessionPin("s1"));
    expect(result.current.has("s1")).toBe(true);
    act(() => toggleSessionPin("s1"));
    expect(result.current.has("s1")).toBe(false);
  });

  it("整份换掉：去掉重复和空串", () => {
    setPinnedSessions(["a", "b", "a", ""]);
    expect(pinnedSessionIds()).toEqual(["a", "b"]);
    setPinnedSessions([]);
    expect(pinnedSessionIds()).toEqual([]);
  });

  it("存着的形状不对当没有：不是数组、不是字符串组成的", () => {
    window.localStorage.setItem(PINS_KEY, "{\"a\":1}");
    syncFromStorage();
    expect(pinnedSessionIds()).toEqual([]);
    window.localStorage.setItem(PINS_KEY, '["ok", 3, null, ""]');
    syncFromStorage();
    expect(pinnedSessionIds()).toEqual(["ok"]);
    window.localStorage.setItem(PINS_KEY, "不是 JSON");
    syncFromStorage();
    expect(pinnedSessionIds()).toEqual([]);
  });

  it("别的窗口改了，这边跟着换；清空存储也当清空", () => {
    toggleSessionPin("s1");
    window.localStorage.setItem(PINS_KEY, JSON.stringify(["s9"]));
    syncFromStorage(PINS_KEY);
    expect(pinnedSessionIds()).toEqual(["s9"]);
    window.localStorage.clear();
    syncFromStorage();
    expect(pinnedSessionIds()).toEqual([]);
  });

  it("只写自己那一个新键，不碰已有的键", () => {
    // 之前就有的两个键：项目标签的固定、会话未读
    window.localStorage.setItem("jishu-titlebar-pinned-projects", '["p"]');
    window.localStorage.setItem("jishu-session-unread", '{"s":"done"}');
    toggleSessionPin("s1");
    expect(window.localStorage.getItem("jishu-titlebar-pinned-projects")).toBe('["p"]');
    expect(window.localStorage.getItem("jishu-session-unread")).toBe('{"s":"done"}');
    expect(Object.keys(window.localStorage).sort()).toEqual([
      PINS_KEY,
      "jishu-session-unread",
      "jishu-titlebar-pinned-projects",
    ]);
  });
});

describe("分区的开合", () => {
  it("收起一组：记下来、读得出来；再点一次展开", () => {
    const { result } = renderHook(() => useSessionGroupFold());
    expect(result.current.isFolded("earlier")).toBe(false);
    act(() => result.current.toggleGroup("earlier"));
    expect(result.current.isFolded("earlier")).toBe(true);
    expect(JSON.parse(window.localStorage.getItem(FOLDED_KEY) ?? "null")).toEqual(["earlier"]);
    act(() => result.current.toggleGroup("earlier"));
    expect(result.current.isFolded("earlier")).toBe(false);
    expect(window.localStorage.getItem(FOLDED_KEY)).toBe("[]");
  });

  it("直接说要收起 / 展开哪一组；重复说收起不多记一遍", () => {
    const { result } = renderHook(() => useSessionGroupFold());
    act(() => result.current.setGroupFolded("pinned", true));
    act(() => result.current.setGroupFolded("pinned", true));
    act(() => result.current.setGroupFolded("today", true));
    expect(window.localStorage.getItem(FOLDED_KEY)).toBe(JSON.stringify(["pinned", "today"]));
    act(() => result.current.setGroupFolded("pinned", false));
    expect(window.localStorage.getItem(FOLDED_KEY)).toBe(JSON.stringify(["today"]));
    expect(result.current.folded.has("pinned")).toBe(false);
  });

  it("存着不认识的分区名（以后改名了）不算数", () => {
    window.localStorage.setItem(FOLDED_KEY, JSON.stringify(["week", "去年", "someday"]));
    syncFromStorage();
    const { result } = renderHook(() => useSessionGroupFold());
    expect(result.current.isFolded("week")).toBe(true);
    expect(result.current.folded.size).toBe(1);
  });

  it("置顶和开合各记各的键", () => {
    toggleSessionPin("s1");
    const { result } = renderHook(() => useSessionGroupFold());
    act(() => result.current.toggleGroup("pinned"));
    expect(JSON.parse(window.localStorage.getItem(PINS_KEY) ?? "null")).toEqual(["s1"]);
    expect(JSON.parse(window.localStorage.getItem(FOLDED_KEY) ?? "null")).toEqual(["pinned"]);
  });
});
