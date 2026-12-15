/**
 * 会话头右上角只读的模型名读哪个值：正在回答 / 最近回答用的模型；这个会话还没回复过才是输入框此刻选的。
 * 在输入框里换了模型但还没发出去，名字不变（公司体验反馈第 2 条的更正）。
 */
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { Message } from "@/types";
import { streamStore } from "@/hooks/use-stream-store";
import { getCachedSessionMessages, setCachedSessionMessages } from "@/features/session-kernel/kernel/session-cache";
import { lastReplyModel, replyModelLabel, useReplyModel } from "./use-reply-model";

const message = (role: "user" | "assistant", text: string, extra: Partial<Message> = {}): Message => ({
  role,
  content: [{ type: "text", text }],
  timestamp: 1,
  ...extra,
});

afterEach(() => {
  cleanup();
  streamStore.drop("s1");
});

const labelFor = (value: string) =>
  ({
    "zhipu/glm-5.3-flash": "智谱 AI · glm-5.3-flash",
    "zhipu/glm-5.3": "智谱 AI · glm-5.3",
  })[value] ?? value;

describe("最近一条回复用的模型", () => {
  it("取最后一条带模型的助手回复；用户消息、不带模型的分隔线越过去", () => {
    const messages = [
      message("user", "问"),
      message("assistant", "答一", { provider: "zhipu", model: "glm-5.3-flash" }),
      message("user", "问二"),
      message("assistant", "", { content: [{ type: "phase_divider", phase: "compaction", title: "上下文已压缩" }] }),
      message("assistant", "答二", { provider: "zhipu", model: "glm-5.3" }),
      message("user", "问三"),
    ];
    expect(lastReplyModel(messages)).toEqual({ provider: "zhipu", model: "glm-5.3" });
  });

  it("一条回复都没有、或只有不带模型的（别家智能体的会话）：null", () => {
    expect(lastReplyModel([])).toBeNull();
    expect(lastReplyModel([message("user", "问"), message("assistant", "答")])).toBeNull();
  });

  it("界面上的叫法和输入框的菜单一字不差；清单里没有的模型只写模型名", () => {
    expect(replyModelLabel({ provider: "zhipu", model: "glm-5.3" }, labelFor)).toBe("智谱 AI · glm-5.3");
    expect(replyModelLabel({ provider: "gone", model: "old-model" }, labelFor)).toBe("old-model");
    expect(replyModelLabel(null, labelFor)).toBeNull();
  });
});

describe("useReplyModel：这个会话此刻该显示的模型", () => {
  it("空闲：读会话里最后一条回复用的模型——不是输入框此刻选的", () => {
    setCachedSessionMessages("s1", [
      message("user", "问"),
      message("assistant", "答", { provider: "zhipu", model: "glm-5.3" }),
    ]);
    const { result } = renderHook(() => useReplyModel("s1"));
    expect(result.current).toEqual({ provider: "zhipu", model: "glm-5.3" });
    // 人在输入框里换了模型、没发：缓存没变，读数不变
    expect(result.current).toEqual({ provider: "zhipu", model: "glm-5.3" });
  });

  it("回合进行中：读流上记的（引擎在这一轮开始回答时报的）", async () => {
    setCachedSessionMessages("s1", [
      message("user", "问"),
      message("assistant", "答", { provider: "zhipu", model: "glm-5.3" }),
    ]);
    const { result } = renderHook(() => useReplyModel("s1"));
    act(() => {
      streamStore.start("s1", "再问一句");
    });
    // 流刚起、引擎还没报模型：先按上一条回复的显示
    await waitFor(() => expect(result.current).toEqual({ provider: "zhipu", model: "glm-5.3" }));
    act(() => {
      streamStore.push("s1", {
        session_id: "s1",
        event_type: "chunk",
        data: { kind: "reply_model", provider: "zhipu", model: "glm-5.3-flash" },
      });
    });
    await waitFor(() => expect(result.current).toEqual({ provider: "zhipu", model: "glm-5.3-flash" }));
  });

  it("回合结束：流撤了、提交的助手消息带着模型，读数还是这一轮的", async () => {
    setCachedSessionMessages("s1", [message("user", "问")]);
    const { result } = renderHook(() => useReplyModel("s1"));
    expect(result.current).toBeNull();
    act(() => {
      streamStore.start("s1", "问");
      streamStore.push("s1", {
        session_id: "s1",
        event_type: "chunk",
        data: { kind: "reply_model", provider: "zhipu", model: "glm-5.3-flash" },
      });
    });
    await waitFor(() => expect(result.current).toEqual({ provider: "zhipu", model: "glm-5.3-flash" }));
    act(() => {
      streamStore.drop("s1");
      // 收口提交（事件管线做的那一步）之后的缓存
      setCachedSessionMessages("s1", [
        message("user", "问"),
        message("assistant", "答", { provider: "zhipu", model: "glm-5.3-flash" }),
      ]);
    });
    expect(result.current).toEqual({ provider: "zhipu", model: "glm-5.3-flash" });
    const cached = getCachedSessionMessages("s1") ?? [];
    expect(cached[cached.length - 1]?.model).toBe("glm-5.3-flash");
  });

  it("没有会话（新对话页）：null", () => {
    const { result } = renderHook(() => useReplyModel(null));
    expect(result.current).toBeNull();
  });
});
