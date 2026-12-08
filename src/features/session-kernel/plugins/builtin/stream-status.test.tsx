// v0.10.1 需求1 C-6：输入区的状态点——重试时悬停提示写明「多久以后重试」。
import { render } from "@testing-library/react";
import i18n from "@/i18n";
import { beforeAll, describe, expect, it } from "vitest";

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
