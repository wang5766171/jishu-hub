/**
 * useInvoke 的 loadedArgsKey：手里的数据是按哪一份参数读回来的（v0.10.1 BUG-点项目标签打开了已经不存在的会话）。
 * 会话页靠它判断「手里的清单是不是现在这个项目的」——keepStale 下换了参数以后旧数据还挂着、loading 要到提交之后
 * 才翻真，光看 loading 和数据都分不出来。只动 jsdom 的内存，后端换成替身、什么时候回由测试说了算。
 */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }));

import { useInvoke } from "./use-invoke";

interface Pending {
  args: Record<string, unknown> | undefined;
  resolve: (value: unknown) => void;
}
let pending: Pending[] = [];

/** 让最早那一次调用回一份结果。 */
const answer = async (value: unknown) => {
  await act(async () => {
    pending.shift()?.resolve(value);
  });
};

beforeEach(() => {
  pending = [];
  invokeMock.mockReset();
  invokeMock.mockImplementation(
    (_cmd: string, args: Record<string, unknown> | undefined) => new Promise((resolve) => { pending.push({ args, resolve }); }),
  );
});

afterEach(() => cleanup());

const keyOf = (args: Record<string, unknown>) => JSON.stringify(args);

describe("useInvoke：手里的数据是按哪一份参数读回来的", () => {
  it("一次都没读回来的时候是 null；读回来以后是那一份参数的 JSON", async () => {
    const { result } = renderHook(() => useInvoke<string[]>("list_sessions", { project: "a" }, "k"));
    expect(result.current.loadedArgsKey).toBeNull();
    await answer(["a1"]);
    expect(result.current.loadedArgsKey).toBe(keyOf({ project: "a" }));
    expect(result.current.data).toEqual(["a1"]);
  });

  it("keepStale 下换了参数：新的一份读回来之前，旧数据还挂着、键也还是旧参数的；读回来以后数据和键一起换", async () => {
    const { result, rerender } = renderHook(
      ({ project }: { project: string }) => useInvoke<string[]>("list_sessions", { project }, "k", { keepStale: true }),
      { initialProps: { project: "a" } },
    );
    await answer(["a1"]);
    expect(result.current.loadedArgsKey).toBe(keyOf({ project: "a" }));

    await act(async () => { rerender({ project: "b" }); });
    // 换了参数、新的一份还没回来：数据和键都还是 a 的（调用方据此知道「现在这份清单不能当 b 的用」）
    expect(result.current.data).toEqual(["a1"]);
    expect(result.current.loadedArgsKey).toBe(keyOf({ project: "a" }));
    expect(result.current.loadedArgsKey).not.toBe(keyOf({ project: "b" }));

    await answer(["b1"]);
    expect(result.current.data).toEqual(["b1"]);
    expect(result.current.loadedArgsKey).toBe(keyOf({ project: "b" }));
  });

  it("没有命令可调（空串）的时候是 null", async () => {
    const { result } = renderHook(() => useInvoke<string[]>("", undefined, "k"));
    await act(async () => {});
    expect(result.current.loadedArgsKey).toBeNull();
    expect(result.current.data).toBeNull();
  });
});
