// v0.10.1 需求1 C-6：输入区的状态点——重试时悬停提示写明「多久以后重试」。
// v0.10.1 评审 P2-10：「几秒后重试」只说到点为止，到点换成「重试中」的说法。
import { act, render } from "@testing-library/react";
import i18n from "@/i18n";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { PluginStreamState, SessionKernelContext } from "../types";
import { streamStatusPlugin } from "./stream-status";

function mountWith(state: Partial<PluginStreamState>) {
  const ctx = {
    subscribe: {
      streamState: (listener: (next: PluginStreamState) => void) => {
        listener({ isStreaming: false, text: "", retry: null, error: null, steerTexts: [], ...state });
        return () => {};
      },
    },
  } as unknown as SessionKernelContext;
  const mount = streamStatusPlugin.mounts[0];
  if (mount.kind !== "composer-trailing") throw new Error("这个插件应该挂在输入区尾部");
  return render(<mount.Component ctx={ctx} />);
}

const retry = (attempt: number, max: number, reason: string, delayMs?: number) => ({ attempt, max, reason, delayMs });

/** 计时器用例用的活通道：挂上以后还能再推新状态（真订阅就是会一次次来）。 */
function mountLive(initial: Partial<PluginStreamState>) {
  const mount = streamStatusPlugin.mounts[0];
  if (mount.kind !== "composer-trailing") throw new Error("这个插件应该挂在输入区尾部");
  let listener: ((next: PluginStreamState) => void) | null = null;
  const ctx = {
    subscribe: {
      streamState: (cb: (next: PluginStreamState) => void) => {
        listener = cb;
        cb({ isStreaming: false, text: "", retry: null, error: null, steerTexts: [], ...initial });
        return () => {
          listener = null;
        };
      },
    },
  } as unknown as SessionKernelContext;
  const view = render(<mount.Component ctx={ctx} />);
  return {
    view,
    push: (next: Partial<PluginStreamState>) =>
      act(() => {
        listener?.({ isStreaming: false, text: "", retry: null, error: null, steerTexts: [], ...next });
      }),
  };
}

const titleOf = (view: { container: HTMLElement }) =>
  view.container.querySelector("span[title]")?.getAttribute("title") ?? "";

describe("输入区状态点的重试提示（v0.10.1 需求1 C-6）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  it("重试中：点在，悬停提示 = 重试 第几次 · 原因 · 多少秒后重试", () => {
    const view = mountWith({ retry: retry(1, 10, "请求过于频繁", 2000) });
    const dot = view.container.querySelector("span[title]");
    expect(dot).not.toBeNull();
    expect(dot?.getAttribute("title")).toBe("重试 1/10 · 请求过于频繁 · 2 秒后重试");
    view.unmount();
  });

  it("没有等待时间时不写秒数那一段", () => {
    const view = mountWith({ retry: retry(1, 10, "请求过于频繁") });
    expect(view.container.querySelector("span[title]")?.getAttribute("title")).toBe("重试 1/10 · 请求过于频繁");
    view.unmount();
  });

  it("不是整秒就向上取整", () => {
    const view = mountWith({ retry: retry(2, 10, "请求失败", 4001) });
    expect(view.container.querySelector("span[title]")?.getAttribute("title")).toBe("重试 2/10 · 请求失败 · 5 秒后重试");
    view.unmount();
  });
});

describe("状态点的「几秒后重试」只说到点为止（v0.10.1 评审 P2-10）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("到点之前写几秒后重试；到点以后不再写秒数（等待结束、重试的请求已经在路上）", () => {
    vi.useFakeTimers();
    const { view, push } = mountLive({ retry: retry(1, 10, "请求过于频繁", 2000) });
    expect(titleOf(view)).toBe("重试 1/10 · 请求过于频繁 · 2 秒后重试");
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(titleOf(view)).toBe("重试 1/10 · 请求过于频繁");
    // 新一轮等待来了（第 2 次，4 秒）：重新计时，先写新秒数
    push({ retry: retry(2, 10, "请求过于频繁", 4000) });
    expect(titleOf(view)).toBe("重试 2/10 · 请求过于频繁 · 4 秒后重试");
    // 4 秒的等待没到点，说法不变
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(titleOf(view)).toBe("重试 2/10 · 请求过于频繁 · 4 秒后重试");
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(titleOf(view)).toBe("重试 2/10 · 请求过于频繁");
    view.unmount();
  });

  it("挂载时起一个计时器、卸载清掉；没有等待时间（没有 / 0）不起计时器", () => {
    vi.useFakeTimers();
    const first = mountLive({ retry: retry(1, 10, "请求过于频繁", 2000) });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    first.view.unmount();
    expect(vi.getTimerCount()).toBe(0);
    const second = mountLive({ retry: retry(1, 10, "请求过于频繁", 0) });
    expect(vi.getTimerCount()).toBe(0);
    second.view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
