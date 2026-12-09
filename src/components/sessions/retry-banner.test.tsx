// v0.10.1 需求1 C-6：限流 / 重试可见——重试横幅和输入区的状态点都写明「多久以后重试」。
// 样本是引擎探针 rate-limit 场景录下来的真事件形状（auto_retry_start：第几次、等多久、失败原因的原话）。
import { act, render } from "@testing-library/react";
import i18n from "@/i18n";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { streamStore } from "@/hooks/use-stream-store";
import type { StreamChunk } from "@/types";
import { StreamingMessage } from "./streaming-message";

const SID = "session-retry-wait";
const RATE_LIMITED = '429: {"code":"1302","message":"您的API请求并发数过高，请降低并发，或联系客服增加限额。"}';

function chunk(data: StreamChunk["data"]): StreamChunk {
  return { session_id: SID, event_type: data.kind, data };
}

const retryStart = (attempt: number, delay_ms: number, error_message = RATE_LIMITED) =>
  chunk({ kind: "auto_retry_status", active: true, attempt, max_attempts: 10, delay_ms, error_message, success: false });

/** 流状态按帧（requestAnimationFrame）推给订阅者：渲染之后再推事件，要等两帧才看得到。 */
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

describe("重试横幅写明多久以后重试（v0.10.1 需求1 C-6）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  afterEach(() => {
    streamStore.drop(SID);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("限流：原因分类 + 多少秒后自动重试 + 第几次", () => {
    streamStore.start(SID, null);
    streamStore.push(SID, retryStart(1, 2000));
    const view = render(<StreamingMessage sessionId={SID} />);
    expect(view.container.textContent).toContain("请求过于频繁，2 秒后自动重试（第 1/10 次）");
    expect(view.container.textContent).not.toContain("次自动重试中");
    view.unmount();
  });

  it("第二次重试等的更久：秒数跟着换（引擎的退避 2 秒 → 4 秒）", () => {
    streamStore.start(SID, null);
    streamStore.push(SID, retryStart(1, 2000));
    streamStore.push(SID, retryStart(2, 4000));
    const view = render(<StreamingMessage sessionId={SID} />);
    expect(view.container.textContent).toContain("请求过于频繁，4 秒后自动重试（第 2/10 次）");
    expect(view.container.textContent).not.toContain("2 秒后");
    view.unmount();
  });

  it("别的原因也写等多久：网络连不上等的是同一个退避", () => {
    streamStore.start(SID, null);
    streamStore.push(SID, retryStart(3, 8000, "connect ECONNREFUSED 127.0.0.1:1"));
    const view = render(<StreamingMessage sessionId={SID} />);
    expect(view.container.textContent).toContain("网络无法连接，8 秒后自动重试（第 3/10 次）");
    view.unmount();
  });

  it("不是整秒就向上取整；原始报错照旧放在悬停提示里", () => {
    streamStore.start(SID, null);
    streamStore.push(SID, retryStart(1, 2500));
    const view = render(<StreamingMessage sessionId={SID} />);
    expect(view.container.textContent).toContain("3 秒后自动重试");
    expect(view.container.querySelector("span[title]")?.getAttribute("title")).toBe(RATE_LIMITED);
    view.unmount();
  });

  it("没有等待时间（旧事件 / 压缩的重试）就退回原来的说法，不写秒数", () => {
    streamStore.start(SID, null);
    streamStore.push(SID, retryStart(1, 0));
    const view = render(<StreamingMessage sessionId={SID} />);
    expect(view.container.textContent).toContain("请求过于频繁，第 1/10 次自动重试中");
    expect(view.container.textContent).not.toContain("秒后");
    view.unmount();
  });

  it("重试成功后横幅消失", async () => {
    streamStore.start(SID, null);
    streamStore.push(SID, retryStart(1, 2000));
    const view = render(<StreamingMessage sessionId={SID} />);
    // 流状态是按帧推给订阅者的：先让第一帧到了再读
    await act(async () => {
      await frame();
    });
    expect(view.container.textContent).toContain("2 秒后自动重试");
    await act(async () => {
      streamStore.push(
        SID,
        chunk({ kind: "auto_retry_status", active: false, attempt: 1, max_attempts: 10, delay_ms: 0, error_message: "", success: true }),
      );
      await frame();
    });
    expect(view.container.textContent).not.toContain("秒后自动重试");
    view.unmount();
  });

  it("英文界面下是英文", async () => {
    await i18n.changeLanguage("en");
    try {
      streamStore.start(SID, null);
      streamStore.push(SID, retryStart(1, 2000));
      const view = render(<StreamingMessage sessionId={SID} />);
      expect(view.container.textContent).toContain("Rate limited — retrying in 2s (attempt 1/10)");
      view.unmount();
    } finally {
      await i18n.changeLanguage("zh");
    }
  });

  // v0.10.1 评审 P2-10：「N 秒后自动重试」只说到点为止——等待结束、重试的请求已经在路上，
  // 横幅就退回「第 N/M 次自动重试中」的说法（整个等待阶段之外这句话才是准的）。
  it("等待到点以后不再写「几秒后」，换成「第 N/M 次自动重试中」（假计时器）", () => {
    vi.useFakeTimers();
    streamStore.start(SID, null);
    streamStore.push(SID, retryStart(1, 2000));
    const view = render(<StreamingMessage sessionId={SID} />);
    expect(view.container.textContent).toContain("请求过于频繁，2 秒后自动重试（第 1/10 次）");
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(view.container.textContent).toContain("请求过于频繁，第 1/10 次自动重试中");
    expect(view.container.textContent).not.toContain("2 秒后");
    view.unmount();
  });

  it("新一轮重试带来新的等待：重新计时——先写新秒数，到点再换（假计时器）", () => {
    vi.useFakeTimers();
    streamStore.start(SID, null);
    streamStore.push(SID, retryStart(1, 2000));
    const view = render(<StreamingMessage sessionId={SID} />);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(view.container.textContent).toContain("第 1/10 次自动重试中");
    view.unmount();
    streamStore.push(SID, retryStart(2, 4000));
    const second = render(<StreamingMessage sessionId={SID} />);
    expect(second.container.textContent).toContain("请求过于频繁，4 秒后自动重试（第 2/10 次）");
    expect(second.container.textContent).not.toContain("自动重试中");
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(second.container.textContent).toContain("第 2/10 次自动重试中");
    second.unmount();
  });
});
