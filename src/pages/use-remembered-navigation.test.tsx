/**
 * 点项目标签「凭记忆挑的会话」核一次还在不在（v0.10.1 BUG-点项目标签打开了已经不存在的会话）。
 *
 * 标签条记着「每个项目上一次有回合在跑的会话」，只增不删；会话被删掉以后点标签照它去打开，以前页面上是一个空的、
 * 标题是那串会话号的对话。现在：清单是当前项目的、里面没有它 → 进新对话（onGone）。
 * 这里把「打开会话」那一步替掉，只给钩子：跳转指令、清单是不是现在的、清单里有什么、现在选中的是谁。
 */
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamStore } from "@/hooks/use-stream-store";
import type { Session } from "@/types";
import { rememberedSessionIsLive, useRememberedNavigation } from "./use-remembered-navigation";

const session = (id: string) => ({ id } as Session);

/** 一个会话页替身：「现在选中的是谁」（打开会话的函数当场就写它）。 */
const selectedOf = (id: string | null) => ({ current: id });
const none: never[] = [];

afterEach(() => {
  cleanup();
  streamStore.drop("streaming");
});

describe("useRememberedNavigation：凭记忆挑的会话还在不在", () => {
  it("清单已经是当前项目的、里面没有它，而且它就是现在选中的：报一次，带着会话号", () => {
    const selected = selectedOf("gone");
    const onGone = vi.fn();
    renderHook(() =>
      useRememberedNavigation({
        target: "gone", remembered: true, listIsCurrent: true, sessions: [session("s1")], optimisticSessions: none,
        selectedSessionRef: selected, onGone,
      }),
    );
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(onGone).toHaveBeenCalledWith("gone");
  });

  it("清单里有它：不报", () => {
    const onGone = vi.fn();
    renderHook(() =>
      useRememberedNavigation({
        target: "s1", remembered: true, listIsCurrent: true, sessions: [session("s1")], optimisticSessions: none,
        selectedSessionRef: selectedOf("s1"), onGone,
      }),
    );
    expect(onGone).not.toHaveBeenCalled();
  });

  it("从别的项目切过来的（清单还不是现在这个项目的）：先不报；清单读回来了才核，跳转指令已经被撤掉也照核", () => {
    const onGone = vi.fn();
    const { rerender } = renderHook(
      ({ listIsCurrent, target }: { listIsCurrent: boolean; target: string | null }) =>
        useRememberedNavigation({
          target, remembered: true, listIsCurrent, sessions: [session("s1")], optimisticSessions: none,
          selectedSessionRef: selectedOf("gone"), onGone,
        }),
      { initialProps: { listIsCurrent: false, target: "gone" } as { listIsCurrent: boolean; target: string | null } },
    );
    expect(onGone).not.toHaveBeenCalled();
    // 跳转指令过一会儿被撤掉（target 回到 null），清单还没读回来
    rerender({ listIsCurrent: false, target: null });
    expect(onGone).not.toHaveBeenCalled();
    // 清单读回来了
    rerender({ listIsCurrent: true, target: null });
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(onGone).toHaveBeenCalledWith("gone");
  });

  it("清单读回来之前人已经去了新对话：不核、不打扰", () => {
    const onGone = vi.fn();
    const { rerender } = renderHook(
      ({ listIsCurrent }: { listIsCurrent: boolean }) =>
        useRememberedNavigation({
          target: "gone", remembered: true, listIsCurrent, sessions: [session("s1")], optimisticSessions: none,
          selectedSessionRef: selectedOf("new"), onGone,
        }),
      { initialProps: { listIsCurrent: false } },
    );
    rerender({ listIsCurrent: true });
    expect(onGone).not.toHaveBeenCalled();
  });

  it("清单还是 null（这一份读失败了）：不核", () => {
    const onGone = vi.fn();
    renderHook(() =>
      useRememberedNavigation({
        target: "gone", remembered: true, listIsCurrent: true, sessions: null, optimisticSessions: none,
        selectedSessionRef: selectedOf("gone"), onGone,
      }),
    );
    expect(onGone).not.toHaveBeenCalled();
  });

  it("不是凭记忆挑的（从清单里点的、任务步骤的会话）：哪怕清单里暂时没有它也不报", () => {
    const onGone = vi.fn();
    renderHook(() =>
      useRememberedNavigation({
        target: "step-session", remembered: false, listIsCurrent: true, sessions: [session("s1")], optimisticSessions: none,
        selectedSessionRef: selectedOf("step-session"), onGone,
      }),
    );
    expect(onGone).not.toHaveBeenCalled();
  });

  it("前端这次运行里正拿着它的算在：刚建的（乐观条目里有）、正在输出的（流里有）", () => {
    const onGone = vi.fn();
    renderHook(() =>
      useRememberedNavigation({
        target: "fresh", remembered: true, listIsCurrent: true, sessions: [session("s1")],
        optimisticSessions: [session("fresh")], selectedSessionRef: selectedOf("fresh"), onGone,
      }),
    );
    expect(onGone).not.toHaveBeenCalled();

    streamStore.start("streaming", "在输出");
    const onGone2 = vi.fn();
    renderHook(() =>
      useRememberedNavigation({
        target: "streaming", remembered: true, listIsCurrent: true, sessions: [session("s1")],
        optimisticSessions: none, selectedSessionRef: selectedOf("streaming"), onGone: onGone2,
      }),
    );
    expect(onGone2).not.toHaveBeenCalled();
  });

  it("核过一次就完：之后清单再变，不再报第二遍", () => {
    const onGone = vi.fn();
    const { rerender } = renderHook(
      ({ sessions }: { sessions: Session[] }) =>
        useRememberedNavigation({
          target: "gone", remembered: true, listIsCurrent: true, sessions, optimisticSessions: none,
          selectedSessionRef: selectedOf("gone"), onGone,
        }),
      { initialProps: { sessions: [session("s1")] } },
    );
    expect(onGone).toHaveBeenCalledTimes(1);
    rerender({ sessions: [session("s1"), session("s2")] });
    expect(onGone).toHaveBeenCalledTimes(1);
  });

  it("指令撤掉以后又一次跳到同一个会话：那是新的一次跳转，照报", () => {
    const onGone = vi.fn();
    const { rerender } = renderHook(
      ({ target }: { target: string | null }) =>
        useRememberedNavigation({
          target, remembered: true, listIsCurrent: true, sessions: [session("s1")], optimisticSessions: none,
          selectedSessionRef: selectedOf("gone"), onGone,
        }),
      { initialProps: { target: "gone" } as { target: string | null } },
    );
    expect(onGone).toHaveBeenCalledTimes(1);
    rerender({ target: null });
    rerender({ target: "gone" });
    expect(onGone).toHaveBeenCalledTimes(2);
  });
});

describe("rememberedSessionIsLive", () => {
  it("清单是 null（还没读到）的时候只看乐观条目和流", () => {
    expect(rememberedSessionIsLive("s1", null, [])).toBe(false);
    expect(rememberedSessionIsLive("s1", null, [session("s1")])).toBe(true);
  });
});
