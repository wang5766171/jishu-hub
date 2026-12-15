/**
 * 会话头右上角只读的模型名的数据来源（事件管线这一侧）：
 * - 引擎在每条助手消息开始时报的 `reply_model` 记在流上（直播时读它）；
 * - 回合结束提交的助手消息带着这一轮的渠道 / 模型（和从会话文件读出来的助手消息一样）；
 * - 页面接上一条进行中的回合时，把后端答的「这一轮在用哪个模型」补进流里。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MutableRefObject, Dispatch, SetStateAction } from "react";
import type { TFunction } from "i18next";
import type { AgentEventPayload, Message, Session } from "@/types";
import { streamStore } from "@/hooks/use-stream-store";
import { startAgentEventPipeline } from "./event-pipeline";

// 缓存替身的行为与真实缓存一致：写进去的读得回来（回合提交读的是缓存里此刻那一份）。
const cacheMemory = vi.hoisted(() => new Map<string, Message[]>());

let listenCallback: ((e: { payload: unknown }) => void) | null = null;

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_event: string, cb: (e: { payload: unknown }) => void) => {
    listenCallback = cb;
    return () => {};
  }),
}));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: vi.fn(async () => null),
}));

vi.mock("./session-cache", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./session-cache")>();
  return {
    ...orig,
    getCachedSessionMessages: vi.fn((key: string) => cacheMemory.get(key)),
    setCachedSessionMessages: vi.fn((key: string, messages: Message[]) => {
      cacheMemory.set(key, messages);
    }),
    deleteCachedSessionMessages: vi.fn((key: string) => {
      cacheMemory.delete(key);
    }),
  };
});

const emit = (sessionId: string, data: Record<string, unknown>) => {
  if (!listenCallback) throw new Error("pipeline not started");
  listenCallback({
    payload: {
      event_type: "chunk",
      agent_id: "jishu-self",
      session_id: sessionId,
      data,
    } as unknown as AgentEventPayload,
  });
};
const replyModel = (s: string, provider: string, model: string) => emit(s, { kind: "reply_model", provider, model });
const textDelta = (s: string, delta: string) => emit(s, { kind: "text_delta", delta });
const turnComplete = (s: string) => emit(s, { kind: "turn_complete", reason: "Complete", usage: null });

const message = (role: "user" | "assistant", text: string): Message => ({
  role,
  content: [{ type: "text", text }],
  timestamp: 1,
});

function makeDeps() {
  return {
    activeIdRef: { current: "jishu-self" } as MutableRefObject<string | null>,
    chatInputRef: { current: { restoreTexts: vi.fn() } } as unknown as MutableRefObject<{ restoreTexts: (t: string[]) => void } | null>,
    isAwayFromBottomRef: { current: false },
    lastRealSessionIdRef: { current: null },
    messageAreaRef: { current: null },
    newSessionStreamIdsRef: { current: new Set<string>() },
    pendingReplyStartedAtRef: { current: new Map<string, number>() } as MutableRefObject<Map<string, number>>,
    abortLocalCommitRef: { current: new Map<string, number>() } as MutableRefObject<Map<string, number>>,
    projectIdRef: { current: "proj" },
    projectPathRef: { current: "D:/x" },
    refetchSessionsRef: { current: null } as MutableRefObject<((silent?: boolean) => Promise<Session[]>) | null>,
    selectedSessionRef: { current: "s1" } as MutableRefObject<string | null>,
    sessionsRef: { current: null } as MutableRefObject<Session[] | null>,
    syncSessionListMessagesRef: { current: vi.fn<(sessionId: string, messages: Message[]) => void>() },
    runStagedCompactionRef: { current: null },
    takeCompactionRequest: () => true,
    stagedApiRef: { current: null },
    supportsSteerRef: { current: true } as MutableRefObject<boolean>,
    canGenerateSessionTitle: vi.fn((_agentId: string): boolean => false),
    visitedSessions: { current: new Set<string>() },
    setLiveThinkingLevel: vi.fn() as unknown as Dispatch<SetStateAction<string | null>>,
    setOptimisticSessions: vi.fn(),
    setPendingApprovals: vi.fn(),
    setPendingInteractions: vi.fn((update: (cur: unknown[]) => unknown[]) => update),
    setSelectedSession: vi.fn(),
    setSessionMessages: vi.fn(),
    refreshSessionUsage: vi.fn(),
    t: ((k: string) => k) as unknown as TFunction,
  };
}

/** 回合结束后提交进缓存的那一份。 */
const committed = (): Message[] => cacheMemory.get("s1") ?? [];
const lastAssistant = (): Message | undefined => {
  const all = committed().filter((m) => m.role === "assistant");
  return all[all.length - 1];
};

describe("会话头只读模型名的数据来源", () => {
  let deps: ReturnType<typeof makeDeps>;
  let stop: (() => void) | null = null;
  const base = [message("user", "上一轮的问题"), message("assistant", "上一轮的回答")];

  beforeEach(() => {
    vi.clearAllMocks();
    cacheMemory.clear();
    deps = makeDeps();
    cacheMemory.set("s1", [...base]);
    stop = startAgentEventPipeline(deps as never);
  });

  afterEach(() => {
    stop?.();
    streamStore.drop("s1");
  });

  it("引擎报「开始回答的模型」：记在流上（第一个字还没出来就能读到）", () => {
    streamStore.start("s1", "问");
    expect(streamStore.getState("s1")?.replyModel).toBeNull();
    replyModel("s1", "zhipu", "glm-5.3-flash");
    expect(streamStore.getState("s1")?.replyModel).toEqual({ provider: "zhipu", model: "glm-5.3-flash" });
  });

  it("一轮里报了两次（引擎退到了别的模型）：以最新的一条为准", () => {
    streamStore.start("s1", "问");
    replyModel("s1", "zhipu", "glm-5.3");
    replyModel("s1", "zhipu", "glm-5.3-flash");
    expect(streamStore.getState("s1")?.replyModel?.model).toBe("glm-5.3-flash");
  });

  it("回合结束提交的助手消息带着这一轮用的渠道 / 模型", () => {
    streamStore.start("s1", "问");
    replyModel("s1", "zhipu", "glm-5.3-flash");
    textDelta("s1", "答");
    turnComplete("s1");
    expect(lastAssistant()?.content.map((b) => (b.type === "text" ? b.text : b.type))).toEqual(["答"]);
    expect(lastAssistant()?.provider).toBe("zhipu");
    expect(lastAssistant()?.model).toBe("glm-5.3-flash");
    // 原有的消息没被动
    expect(committed().slice(0, 2)).toEqual(base);
  });

  it("这一轮拆成几段提交（中间插了引导）：每一段助手消息都带着模型", () => {
    streamStore.start("s1", "问");
    replyModel("s1", "zhipu", "glm-5.3");
    textDelta("s1", "前一半");
    emit("s1", { kind: "steer_injected", content: "补一句" });
    textDelta("s1", "后一半");
    turnComplete("s1");
    // 原有两条 + 这一轮的：用户那句、前一半、引导、后一半
    expect(committed().slice(2).map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    const assistants = committed().slice(2).filter((m) => m.role === "assistant");
    expect(assistants.map((m) => m.content.map((b) => (b.type === "text" ? b.text : b.type)))).toEqual([
      ["前一半"],
      ["后一半"],
    ]);
    expect(assistants.map((m) => m.model)).toEqual(["glm-5.3", "glm-5.3"]);
  });

  it("带问答卡的回合（智能体问了一句、人答了）：提交的助手消息也带着这一轮的模型", () => {
    streamStore.start("s1", "问");
    replyModel("s1", "zhipu", "glm-5.3");
    textDelta("s1", "先答复一段");
    emit("s1", { kind: "interaction_request", request_id: "ask_tool:1", prompt: "要继续吗？", options: [] });
    expect(streamStore.recordInteractionResponse("s1", "ask_tool:1", "继续")).toBe(true);
    textDelta("s1", "接着做");
    turnComplete("s1");
    const committedNow = committed().slice(2);
    // 走的是带问答卡那条提交路：卡片在提交里
    expect(JSON.stringify(committedNow)).toContain("要继续吗？");
    const assistants = committedNow.filter((m) => m.role === "assistant");
    expect(assistants.length).toBeGreaterThan(0);
    expect(assistants.filter((m) => m.provider === "zhipu" && m.model === "glm-5.3")).toHaveLength(assistants.length);
    // 回合结束后右上角读的就是它：最后一条带模型的助手消息是这一轮的
    expect(lastAssistant()?.model).toBe("glm-5.3");
  });

  it("没报过模型的回合（别家智能体的传输）：提交的助手消息不带这两个字段", () => {
    streamStore.start("s1", "问");
    textDelta("s1", "答");
    turnComplete("s1");
    expect(lastAssistant()?.content.map((b) => (b.type === "text" ? b.text : b.type))).toEqual(["答"]);
    expect("provider" in (lastAssistant() ?? {})).toBe(false);
    expect("model" in (lastAssistant() ?? {})).toBe(false);
  });

  it("页面接上一条进行中的回合：后端答的模型补进流里；没答就留空", () => {
    streamStore.attachRunning("s1", undefined, { provider: "zhipu", model: "glm-5.3" });
    expect(streamStore.getState("s1")?.replyModel).toEqual({ provider: "zhipu", model: "glm-5.3" });
    expect(streamStore.getState("s1")?.isStreaming).toBe(true);
    streamStore.drop("s1");
    streamStore.attachRunning("s1");
    expect(streamStore.getState("s1")?.replyModel).toBeNull();
    // 接下来引擎报了，流里照常记上
    replyModel("s1", "zhipu", "glm-5.3-flash");
    expect(streamStore.getState("s1")?.replyModel?.model).toBe("glm-5.3-flash");
  });
});
