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
import { useDeferredSessionOpen } from "./use-deferred-session-open";

interface Props {
  target: string | null;
  listIsCurrent: boolean;
  listSettled: boolean;
  /** 测试里直接改它来扮演「人点了别的会话」。 */
  selected: string | null;
}

afterEach(() => {
  cleanup();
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
