/**
 * 需求12 · 代码框右下角的复制按钮（直播侧）——v0.10.2。
 *
 * 直播和回放是两处画的（StreamingPre / MarkdownPreWithRenderers），按钮两边
 * 都要落（02 的约束：直播与回放必须同构，只改一边会出现两副面孔）。修前
 * 现状：直播中的代码框也没有任何复制按钮（本文件修前先红）。
 *
 * 组件用真的；流式状态仓库逐帧通知订阅者，推入增量后要跑一帧
 * （与 streaming-message-equip.test.tsx 同款）。
 */
import i18n from "@/i18n";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { streamStore } from "@/hooks/use-stream-store";
import type { StreamChunk } from "@/types";
import { StreamingMessage } from "./streaming-message";

vi.mock("@/lib/dev-log", () => ({ devLog: vi.fn() }));

const writeText = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

const CODE = "def hello():\n    print('world')";
const sessionId = "session-streaming-code-copy";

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
  writeText.mockClear();
});

afterEach(() => {
  streamStore.drop(sessionId);
  vi.unstubAllGlobals();
});

describe("直播中的代码框右下角复制按钮", () => {
  it("正在输出里的代码块：按钮在，点了剪贴板里是框里的原文", async () => {
    const { container } = render(<StreamingMessage sessionId={sessionId} />);
    push({ kind: "text_delta", delta: `来一段：\n\n\`\`\`python\n${CODE}\n\`\`\`\n` });

    expect(container.querySelector(".markdown-prose pre")).toBeTruthy();
    const button = container.querySelector("[data-code-copy-button]") as HTMLButtonElement | null;
    expect(button).toBeTruthy();
    fireEvent.click(button!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(CODE));
  });
});
