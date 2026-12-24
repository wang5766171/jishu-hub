/**
 * 跳转指令 → 打开会话的时序（v0.10.3 需求5 ②「先列表、后正文」）。
 *
 * 打开函数替身只记调用；「现在选中的是谁」用一个 ref 替身（打开函数当场写它，与
 * handleSelectSession 同形）。核心时序：指令来时清单还没落定 → 不打开；清单落定
 * （读成 / 读失败兜底）→ 打开；等待期人去了别处 → 丢弃挂起；指令被撤掉（target 回
 * null）→ 挂起还在，落定了照开。
 */
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@/types";
import { useRememberedNavigation } from "./use-remembered-navigation";
import { useDeferredSessionOpen } from "./use-deferred-session-open";
import { getSessionRecovery, resetMessagesLoadingForTest } from "./use-session-selection";

interface Props {
  target: string | null;
  listIsCurrent: boolean;
  listSettled: boolean;
  /** 测试里直接改它来扮演「人点了别的会话」。 */
  selected: string | null;
}

afterEach(() => {
  cleanup();
  // 需求27 批次02：恢复态与加载态是同一份模块级单例（不随用例自动清）——每条用例后归零。
  resetMessagesLoadingForTest();
});

describe("useDeferredSessionOpen：先列表、后正文", () => {
  it("指令来时清单还没落定：不打开；清单读回来（手里的就是当前项目的）才打开", () => {
    const openSession = vi.fn();
    const selected = { current: null as string | null };
    const { rerender } = renderHook(
      (props: Props) =>
        useDeferredSessionOpen({
          target: props.target,
          listIsCurrent: props.listIsCurrent,
          listSettled: props.listSettled,
          selectedSessionRef: selected,
          openSession,
        }),
      {
        initialProps: { target: "s1", listIsCurrent: false, listSettled: false, selected: null } as Props,
      },
    );
    expect(openSession).not.toHaveBeenCalled();
    rerender({ target: "s1", listIsCurrent: true, listSettled: true, selected: null });
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledWith("s1");
  });

  it("跳转指令约 500ms 后会被撤掉（target 回 null）：挂起自己记着，清单落定了照开", () => {
    const openSession = vi.fn();
    const selected = { current: null as string | null };
    const { rerender } = renderHook(
      (props: Props) =>
        useDeferredSessionOpen({
          target: props.target,
          listIsCurrent: props.listIsCurrent,
          listSettled: props.listSettled,
          selectedSessionRef: selected,
          openSession,
        }),
      {
        initialProps: { target: "s1", listIsCurrent: false, listSettled: false, selected: null } as Props,
      },
    );
    rerender({ target: null, listIsCurrent: false, listSettled: false, selected: null });
    expect(openSession).not.toHaveBeenCalled();
    rerender({ target: null, listIsCurrent: true, listSettled: true, selected: null });
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledWith("s1");
  });

  it("清单读失败（不再等）也照开——读失败时手里清单永远不会是当前项目的，不能永远打不开", () => {
    const openSession = vi.fn();
    const selected = { current: null as string | null };
    const { rerender } = renderHook(
      (props: Props) =>
        useDeferredSessionOpen({
          target: props.target,
          listIsCurrent: props.listIsCurrent,
          listSettled: props.listSettled,
          selectedSessionRef: selected,
          openSession,
        }),
      {
        initialProps: { target: "s1", listIsCurrent: false, listSettled: false, selected: null } as Props,
      },
    );
    rerender({ target: null, listIsCurrent: false, listSettled: true, selected: null });
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledWith("s1");
  });

  it("等待期人自己去了别处：不替他做主，清单到了也不打开挂起的那条", () => {
    const openSession = vi.fn();
    const selected = { current: null as string | null };
    const { rerender } = renderHook(
      (props: Props) =>
        useDeferredSessionOpen({
          target: props.target,
          listIsCurrent: props.listIsCurrent,
          listSettled: props.listSettled,
          selectedSessionRef: selected,
          openSession,
        }),
      {
        initialProps: { target: "s1", listIsCurrent: false, listSettled: false, selected: null } as Props,
      },
    );
    // 人在等待期点了别的会话（选中态被打开函数写掉——这里直接改 ref 扮演）
    selected.current = "manual";
    rerender({ target: "s1", listIsCurrent: true, listSettled: true, selected: null });
    expect(openSession).not.toHaveBeenCalled();
  });

  it("清单本来就是当前项目的（同项目跳转 / 悬浮窗恢复回原项目）：当场打开，不等", () => {
    const openSession = vi.fn();
    const selected = { current: "other" as string | null };
    renderHook(() =>
      useDeferredSessionOpen({
        target: "s1",
        listIsCurrent: true,
        listSettled: true,
        selectedSessionRef: selected,
        openSession,
      }),
    );
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledWith("s1");
  });

  it("等待期又来一条新指令：只开最新的那条，旧的丢弃", () => {
    const openSession = vi.fn();
    const selected = { current: null as string | null };
    const { rerender } = renderHook(
      (props: Props) =>
        useDeferredSessionOpen({
          target: props.target,
          listIsCurrent: props.listIsCurrent,
          listSettled: props.listSettled,
          selectedSessionRef: selected,
          openSession,
        }),
      {
        initialProps: { target: "s1", listIsCurrent: false, listSettled: false, selected: null } as Props,
      },
    );
    rerender({ target: "s2", listIsCurrent: false, listSettled: false, selected: null });
    rerender({ target: null, listIsCurrent: true, listSettled: true, selected: null });
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledWith("s2");
  });
});

/** 需求27 批次02 双钩联动台的参数（deferred open + remembered 核验，同 chat-page 的接线顺序）。 */
interface ChainProps {
  target: string | null;
  listIsCurrent: boolean;
  listSettled: boolean;
  sessions: Session[] | null;
}

/**
 * 需求27 批次02（切回会话区闪发起屏反馈）：恢复期 = 跳转指令挂起、会话还没打开。
 * 指令上层约 500ms 就撤（app 层 jumpToSession），挂起自己记着（pendingRef）、清单落定才开——
 * 这段窗口以前没人认领（pendingSessionOpen 只认指令、messagesLoading 只盖选中之后），
 * 发起屏判定把恢复期当成「新空会话」闪出（2026-12-24 晚反馈：指挥台切回会话区 骨架 → 空发起屏 → 内容）。
 * 现在恢复态由本钩子写进加载态单一来源 store（use-session-selection 的模块级，与 messagesLoading
 * 同一份订阅集合）：挂起在 → 置位；打开 / 丢弃 / 无挂起 / 卸载 → 复位。
 */
describe("useDeferredSessionOpen · 恢复期（需求27 批次02）：切回会话区不闪发起屏", () => {
  it("指令挂起即置位；指令被撤掉（约 500ms）、清单还没落定：恢复期续着（骨架不闪断、发起屏不上）", () => {
    const openSession = vi.fn();
    const selected = { current: null as string | null };
    const { rerender } = renderHook(
      (props: Props) =>
        useDeferredSessionOpen({
          target: props.target,
          listIsCurrent: props.listIsCurrent,
          listSettled: props.listSettled,
          selectedSessionRef: selected,
          openSession,
        }),
      {
        initialProps: { target: "s1", listIsCurrent: false, listSettled: false, selected: null } as Props,
      },
    );
    expect(getSessionRecovery()).toBe(true);
    rerender({ target: null, listIsCurrent: false, listSettled: false, selected: null });
    // 指令已经不在、会话还没打开：恢复期续着——这正是以前闪发起屏的那段窗口
    expect(getSessionRecovery()).toBe(true);
    expect(openSession).not.toHaveBeenCalled();
  });

  it("清单落定打开：恢复期即复位（画面交给选中态与「消息在读」，骨架无缝续住不闪断）", () => {
    const openSession = vi.fn();
    const selected = { current: null as string | null };
    const { rerender } = renderHook(
      (props: Props) =>
        useDeferredSessionOpen({
          target: props.target,
          listIsCurrent: props.listIsCurrent,
          listSettled: props.listSettled,
          selectedSessionRef: selected,
          openSession,
        }),
      {
        initialProps: { target: "s1", listIsCurrent: false, listSettled: false, selected: null } as Props,
      },
    );
    rerender({ target: null, listIsCurrent: true, listSettled: true, selected: null });
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledWith("s1");
    expect(getSessionRecovery()).toBe(false);
  });

  it("等待期人自己去了别处：丢弃挂起、恢复期一并结束（画面以人选的为准）", () => {
    const openSession = vi.fn();
    const selected = { current: null as string | null };
    const { rerender } = renderHook(
      (props: Props) =>
        useDeferredSessionOpen({
          target: props.target,
          listIsCurrent: props.listIsCurrent,
          listSettled: props.listSettled,
          selectedSessionRef: selected,
          openSession,
        }),
      {
        initialProps: { target: "s1", listIsCurrent: false, listSettled: false, selected: null } as Props,
      },
    );
    selected.current = "manual";
    rerender({ target: "s1", listIsCurrent: true, listSettled: true, selected: null });
    expect(openSession).not.toHaveBeenCalled();
    expect(getSessionRecovery()).toBe(false);
  });

  it("无跳转指令（无上次会话 / 离开时停在新对话页）：恢复期不置位——真空会话照旧出发起屏", () => {
    const openSession = vi.fn();
    const selected = { current: null as string | null };
    const { rerender } = renderHook(
      (props: Props) =>
        useDeferredSessionOpen({
          target: props.target,
          listIsCurrent: props.listIsCurrent,
          listSettled: props.listSettled,
          selectedSessionRef: selected,
          openSession,
        }),
      {
        initialProps: { target: null, listIsCurrent: false, listSettled: false, selected: null } as Props,
      },
    );
    expect(getSessionRecovery()).toBe(false);
    rerender({ target: null, listIsCurrent: true, listSettled: true, selected: null });
    expect(getSessionRecovery()).toBe(false);
    expect(openSession).not.toHaveBeenCalled();
  });

  it("卸载（切指挥台 / 管理页）：恢复期复位，不残留骨架到下一次挂载", () => {
    const openSession = vi.fn();
    const selected = { current: null as string | null };
    const { unmount } = renderHook(
      (props: Props) =>
        useDeferredSessionOpen({
          target: props.target,
          listIsCurrent: props.listIsCurrent,
          listSettled: props.listSettled,
          selectedSessionRef: selected,
          openSession,
        }),
      {
        initialProps: { target: "s1", listIsCurrent: false, listSettled: false, selected: null } as Props,
      },
    );
    expect(getSessionRecovery()).toBe(true);
    unmount();
    expect(getSessionRecovery()).toBe(false);
  });

  it("上次会话已删除：deferred open 打开挂起的那条 + remembered 核验不在 → onGone 进新对话，恢复期复位（发起屏判定不再被拦）", () => {
    const selected = { current: null as string | null };
    const openSession = vi.fn((id: string) => {
      // 与真实 handleSelectSession 同形：打开当场写选中态
      selected.current = id;
    });
    const onGone = vi.fn();
    const sessions = [{ id: "other" } as Session];
    const { rerender } = renderHook(
      (props: ChainProps) => {
        // 同 chat-page 的声明顺序：deferred open 在前（先打开），remembered 核验在后（同一轮提交里先后完成）
        useDeferredSessionOpen({
          target: props.target,
          listIsCurrent: props.listIsCurrent,
          listSettled: props.listSettled,
          selectedSessionRef: selected,
          openSession: (id: string) => openSession(id),
        });
        useRememberedNavigation({
          target: props.target,
          remembered: true,
          listIsCurrent: props.listIsCurrent,
          sessions: props.sessions,
          optimisticSessions: [],
          selectedSessionRef: selected,
          onGone,
        });
      },
      {
        initialProps: { target: "gone", listIsCurrent: false, listSettled: false, sessions: null } as ChainProps,
      },
    );
    expect(getSessionRecovery()).toBe(true);
    // 指令撤掉（约 500ms）+ 清单落定（清单里没有它）
    rerender({ target: null, listIsCurrent: true, listSettled: true, sessions });
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledWith("gone");
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(onGone).toHaveBeenCalledWith("gone");
    expect(getSessionRecovery()).toBe(false);
  });
});
