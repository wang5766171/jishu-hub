/**
 * 「正在出方案…」分隔线在直播区怎么画（v0.10.0 需求2 装包后第七轮反馈第 2 条；用例：需求2 tests/06 §二十七
 * ST-G12i / ST-G12j）。
 *
 * 它不在内容数组里（见 event-pipeline.live-divider.test.ts），画在直播区最上面；人补的话、思考照常排在它后面。
 * 别的分隔线（流程规划等）照旧在内容数组里、画在气泡里。
 *
 * 组件用真的；流式状态仓库逐帧通知订阅者，推入增量后要跑一帧（与 streaming-message-scroll.test.tsx 同款）。
 */
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { streamStore } from "@/hooks/use-stream-store";
import type { StreamChunk } from "@/types";
import { StreamingMessage } from "./streaming-message";

const sessionId = "session-streaming-live-divider";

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

const planDivider = chunk({ kind: "phase_divider", phase: "task_plan", title: "正在出方案…" });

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
  streamStore.drop(sessionId);
  vi.unstubAllGlobals();
});

describe("StreamingMessage · 「正在出方案」分隔线画在直播区最上面", () => {
  it("ST-G12i 分派者还没出思考、没调工具：直播区有这一行，后面跟着一行在动的话", () => {
    expect(streamStore.pushTracked(sessionId, planDivider)).toBe(true);
    const view = render(<StreamingMessage sessionId={sessionId} />);

    const divider = view.container.querySelector('[data-phase="task_plan"]');
    expect(divider).not.toBeNull();
    expect(divider).toHaveTextContent("正在出方案…");
    const marquee = view.container.querySelector(".processing-marquee");
    expect(marquee).not.toBeNull();
    expect(divider!.compareDocumentPosition(marquee!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("ST-G12j 人补了一句话、之后才有思考：顺序是 分隔线 → 人补的话 → 助手的气泡", () => {
    streamStore.pushTracked(sessionId, planDivider);
    const view = render(<StreamingMessage sessionId={sessionId} />);
    push({ kind: "steer_injected", content: "顺便把注册页也改了" });
    push({ kind: "thinking", delta: "先看看项目结构" });

    const divider = view.container.querySelector('[data-phase="task_plan"]')!;
    const steerBubble = [...view.container.querySelectorAll('[data-user-message="true"]')].find((el) =>
      el.textContent?.includes("顺便把注册页也改了"),
    );
    expect(steerBubble).toBeDefined();
    expect(divider.compareDocumentPosition(steerBubble!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 助手的气泡（有思考后不再是占位那一行）：在人补的话后面。
    const bubbles = [...view.container.querySelectorAll("div")].filter((el) =>
      el.className.includes("bg-[var(--message-assistant-bg)]"),
    );
    expect(bubbles.length).toBeGreaterThan(0);
    expect(streamStore.getState(sessionId)?.content.map((b) => b.type)).toEqual(["thinking"]);
    const assistantBubble = bubbles[bubbles.length - 1];
    expect(steerBubble!.compareDocumentPosition(assistantBubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("ST-G12k 回合收尾的那一帧（isComplete）：这一行不画——它只在直播期间存在", () => {
    expect(streamStore.pushTracked(sessionId, planDivider)).toBe(true);
    const live = render(<StreamingMessage sessionId={sessionId} />);
    expect(live.container.querySelector('[data-phase="task_plan"]')).not.toBeNull();
    live.unmount();
    const done = render(<StreamingMessage sessionId={sessionId} isComplete />);
    expect(done.container.querySelector('[data-phase="task_plan"]')).toBeNull();
  });

  it("别的分隔线照旧在内容数组里、画在助手的气泡里（不是直播提示）", () => {
    streamStore.pushTracked(sessionId, planDivider);
    push({ kind: "phase_divider", phase: "plan", title: "流程规划" });
    const view = render(<StreamingMessage sessionId={sessionId} />);

    expect(streamStore.getState(sessionId)?.content).toEqual([
      { type: "phase_divider", phase: "plan", title: "流程规划" },
    ]);
    expect(streamStore.getState(sessionId)?.liveDivider).toEqual({ phase: "task_plan", title: "正在出方案…" });
    expect(view.container.querySelector('[data-phase="plan"]')).not.toBeNull();
    expect(view.container.querySelectorAll('[data-phase="task_plan"]')).toHaveLength(1);
  });
});
