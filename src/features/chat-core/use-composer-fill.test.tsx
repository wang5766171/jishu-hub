/**
 * 「往输入框里填一句话」的钩子（v0.10.0 需求2 装包后第七轮反馈第 1 条；评审修复轮补的直接测试）。
 * 用例：需求2 tests/06-测试清单.md §二十七 CT-U1 ~ CT-U4。输入框是按真实句柄的形状做的替身（ focus / setText / isEmpty）。
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useComposerFill, type ComposerFillTarget } from "./use-composer-fill";

function makeInput(empty = true) {
  const input = {
    setText: vi.fn(),
    focus: vi.fn(),
    isEmpty: vi.fn(() => empty),
  };
  return input;
}

const tick = async (ms: number) => {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useComposerFill", () => {
  it("CT-U1 同一个序号重渲染不重填；换了序号才再填一次", () => {
    const input = makeInput();
    const targetRef = { current: input as ComposerFillTarget | null };
    const onConsumed = vi.fn();
    const { rerender } = renderHook(
      ({ fill }: { fill: { nonce: number; text: string } | null }) => useComposerFill(targetRef, fill, onConsumed),
      { initialProps: { fill: { nonce: 1, text: "验收标准先不填" } } },
    );
    expect(input.setText).toHaveBeenCalledTimes(1);
    expect(input.setText).toHaveBeenLastCalledWith("验收标准先不填");
    expect(onConsumed).toHaveBeenCalledTimes(1);

    rerender({ fill: { nonce: 1, text: "验收标准先不填" } });
    rerender({ fill: { nonce: 1, text: "验收标准先不填" } });
    expect(input.setText).toHaveBeenCalledTimes(1);
    expect(onConsumed).toHaveBeenCalledTimes(1);

    rerender({ fill: { nonce: 2, text: "验收标准先不填" } });
    expect(input.setText).toHaveBeenCalledTimes(2);
    expect(onConsumed).toHaveBeenCalledTimes(2);
  });

  it("CT-U2 输入框还没挂出来：隔几拍再填（最多 12 拍）；卸载后不再填", async () => {
    const input = makeInput();
    const targetRef: { current: ComposerFillTarget | null } = { current: null };
    const onConsumed = vi.fn();
    renderHook(() => useComposerFill(targetRef, { nonce: 1, text: "那句话" }, onConsumed));
    await tick(150);
    await tick(150);
    expect(input.setText).not.toHaveBeenCalled();
    expect(onConsumed).not.toHaveBeenCalled();

    // 第三拍之前输入框挂出来了：填上。
    targetRef.current = input;
    await tick(150);
    expect(input.setText).toHaveBeenCalledWith("那句话");
    expect(onConsumed).toHaveBeenCalledTimes(1);

    // 卸载后把没到点的计时器撤掉：之后输入框挂出来也不填。
    const late = makeInput();
    const lateRef: { current: ComposerFillTarget | null } = { current: null };
    const lateConsumed = vi.fn();
    const second = renderHook(() => useComposerFill(lateRef, { nonce: 7, text: "迟到的" }, lateConsumed));
    await tick(150);
    second.unmount();
    lateRef.current = late;
    await tick(2000);
    expect(late.setText).not.toHaveBeenCalled();
    expect(lateConsumed).not.toHaveBeenCalled();
  });

  it("CT-U3 重挂之后外部状态已经清掉：不再填", () => {
    const input = makeInput();
    const targetRef = { current: input as ComposerFillTarget | null };
    const onConsumed = vi.fn();
    const first = renderHook(() => useComposerFill(targetRef, { nonce: 1, text: "那句话" }, onConsumed));
    expect(input.setText).toHaveBeenCalledTimes(1);
    first.unmount();
    renderHook(() => useComposerFill(targetRef, null, onConsumed));
    expect(input.setText).toHaveBeenCalledTimes(1);
  });

  it("CT-U4 输入框里已经有字（人正在写）：不盖掉草稿，只当作填过了", () => {
    const input = makeInput(false);
    const targetRef = { current: input as ComposerFillTarget | null };
    const onConsumed = vi.fn();
    renderHook(() => useComposerFill(targetRef, { nonce: 1, text: "验收标准先不填" }, onConsumed));
    expect(input.isEmpty).toHaveBeenCalled();
    expect(input.setText).not.toHaveBeenCalled();
    expect(input.focus).not.toHaveBeenCalled();
    expect(onConsumed).toHaveBeenCalledTimes(1);
  });
});
