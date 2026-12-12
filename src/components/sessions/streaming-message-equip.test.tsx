/**
 * 直播区里的推荐块：回复还在输出时，块里的话（标记、JSON）不画出来，画的是「整理中」的占位——
 * 没写完是这样，写完了也还是占位：卡片要等这一轮结束、消息列表接手以后才画（卡一挂上去就会记
 * 「这个会话推过这些」，直播区先挂一次、列表里再挂一次，第二次会被「已推过不再推」挡掉，卡反而没了）。
 * 修前直播区把整段文字直接交给 Markdown，块的标记和半截 JSON 原样画出来。
 *
 * 组件用真的；流式状态仓库逐帧通知订阅者，推入增量后要跑一帧（与 streaming-message-live-divider.test.tsx 同款）。
 */
import i18n from "@/i18n";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { streamStore } from "@/hooks/use-stream-store";
import type { StreamChunk } from "@/types";
import { StreamingMessage } from "./streaming-message";

const OPEN = "<JISHU-EQUIP-RECOMMEND>";
const CLOSE = "</JISHU-EQUIP-RECOMMEND>";
const sessionId = "session-streaming-equip";

function chunk(data: StreamChunk["data"]): StreamChunk {
  return { session_id: sessionId, event_type: data.kind, data };
}

let frameSeq = 0;
const queued = new Map<number, FrameRequestCallback>();

function runFrames() {
  const due = [...queued.values()];
  queued.clear();
  for (const frame of due) frame(0);
}

const push = (data: StreamChunk["data"]) =>
  act(() => {
    streamStore.push(sessionId, chunk(data));
    runFrames();
  });

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  frameSeq = 0;
  queued.clear();
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    queued.set(++frameSeq, cb);
    return frameSeq;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    queued.delete(id);
  });
  streamStore.drop(sessionId);
  streamStore.flushNow();
});

afterEach(() => {
  cleanup();
  streamStore.drop(sessionId);
  vi.unstubAllGlobals();
});

describe("StreamingMessage · 推荐块在直播区怎么画", () => {
  it("块没写完：画占位，标记和半截的 JSON 不露出来", () => {
    const view = render(<StreamingMessage sessionId={sessionId} />);
    push({ kind: "text_delta", delta: `先看一下这个项目\n${OPEN}{"items":[{"ref":"curated:secret","reason":"半截的理` });

    const pending = view.container.querySelector('[data-equip-recommend="pending"]');
    expect(pending).toBeTruthy();
    expect(pending?.textContent).toContain("正在整理插件推荐");
    expect(view.container.textContent).toContain("先看一下这个项目");
    expect(view.container.textContent).not.toContain("JISHU-EQUIP-RECOMMEND");
    expect(view.container.textContent).not.toContain("curated:secret");
  });

  it("块写完了、这一轮还没结束：还是占位（卡片不在这里画），标记和 JSON 不露出来，前后的文字都在", () => {
    const view = render(<StreamingMessage sessionId={sessionId} />);
    push({ kind: "text_delta", delta: `先看一下这个项目\n${OPEN}{"items":[{"ref":"curated:secret","reason":"半截的理` });
    push({ kind: "text_delta", delta: `由"}]}${CLOSE}\n后面还有一句` });

    expect(view.container.querySelector('[data-equip-recommend="pending"]')).toBeTruthy();
    expect(view.container.textContent).not.toContain("JISHU-EQUIP-RECOMMEND");
    expect(view.container.textContent).not.toContain("curated:secret");
    expect(view.container.textContent).toContain("先看一下这个项目");
    expect(view.container.textContent).toContain("后面还有一句");
  });

  it("标记名写短了（JISHU-EQUIP-RECOMM，模型真写过的）：同样只画占位，标记和 JSON 不露出来", () => {
    const view = render(<StreamingMessage sessionId={sessionId} />);
    push({
      kind: "text_delta",
      delta: '顺带推荐给你\n<JISHU-EQUIP-RECOMM>{"items":[{"ref":"skillhub:secret","reason":"贴合这条任务"}]}</JISHU-EQUIP-RECOMM>\n装不装都行',
    });

    expect(view.container.querySelector('[data-equip-recommend="pending"]')).toBeTruthy();
    expect(view.container.textContent).toContain("顺带推荐给你");
    expect(view.container.textContent).toContain("装不装都行");
    expect(view.container.textContent).not.toContain("JISHU-EQUIP-RECOMM");
    expect(view.container.textContent).not.toContain("skillhub:secret");
  });

  it("没有推荐块的回复：文字照常按 Markdown 画，没有占位", () => {
    const view = render(<StreamingMessage sessionId={sessionId} />);
    push({ kind: "text_delta", delta: "这是一段普通的回复，**带一点粗体**。" });

    expect(view.container.querySelector('[data-equip-recommend="pending"]')).toBeNull();
    expect(view.container.textContent).toContain("这是一段普通的回复");
    expect(view.container.querySelector("strong")?.textContent).toBe("带一点粗体");
  });
});
