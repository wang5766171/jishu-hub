/**
 * 流式消息消失修复：直播区的用户气泡以后端报的「用户消息进了会话」为准
 *（用例 CU-G1 / CU-G2 / CU-G3 / CU-G6）。
 *
 * 公司实测反馈「流式输出阶段用户消息消失」：此前直播区的用户消息只有一个来源——输入框
 * 发送时前端自己记的草稿。后端从不告诉界面「这条存好了」，于是不是从输入框发出的回合
 * （指挥台派发、返工、推进）流式期间没有用户气泡，回合结束也不提交，刷新才出现。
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
const userMessage = (s: string, content: string) => emit(s, { kind: "user_message", content });
const textDelta = (s: string, delta: string) => emit(s, { kind: "text_delta", delta });
const steerInjected = (s: string, content: string) => emit(s, { kind: "steer_injected", content });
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
    // 能力位桩：原用例的事件智能体都是 jishu-self，按它声明了标题生成位返回 true（原断言语义不变）。
    canGenerateSessionTitle: vi.fn((agentId: string): boolean => agentId === "jishu-self"),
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
const userTexts = (messages: Message[]) =>
  messages.filter((m) => m.role === "user").map((m) => m.content.find((b) => b.type === "text")?.text);

describe("v0.10.0 流式消息消失修复（原「需求4」）：直播区的用户气泡以后端报的「用户消息进了会话」为准", () => {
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

  it("CU-G1：不是从输入框发出的回合（指挥台派发）——流式期间有用户气泡，回合结束提交进列表", () => {
    // 没有流状态（后端发起的回合，界面没记草稿）。
    expect(streamStore.getState("s1")).toBeNull();

    userMessage("s1", "把登录页的按钮改成蓝色");
    // 流起来了，用户消息记在流上：直播区的气泡就是它。
    expect(streamStore.getState("s1")?.pendingUserMessage).toBe("把登录页的按钮改成蓝色");
    textDelta("s1", "改好了");
    turnComplete("s1");

    expect(userTexts(committed())).toEqual(["上一轮的问题", "把登录页的按钮改成蓝色"]);
    expect(committed().slice(0, 2)).toEqual(base);
    expect(committed()[committed().length - 1]?.role).toBe("assistant");
  });

  it("CU-G2：聊天框发的消息——后端报的同一条不重复", () => {
    streamStore.start("s1", "把登录页的按钮改成蓝色");
    userMessage("s1", "把登录页的按钮改成蓝色");
    textDelta("s1", "改好了");
    turnComplete("s1");

    expect(userTexts(committed())).toEqual(["上一轮的问题", "把登录页的按钮改成蓝色"]);
  });

  it("CU-G3：打开会话时从磁盘已经读到这条（缓存的末尾就是它）——后端再报一次也不重复", () => {
    cacheMemory.set("s1", [...base, message("user", "把登录页的按钮改成蓝色")]);
    expect(streamStore.getState("s1")).toBeNull();

    userMessage("s1", "把登录页的按钮改成蓝色");
    // 这条流的用户消息按「已在缓存里」处理：流上不留草稿。
    expect(streamStore.getState("s1")?.pendingUserMessage).toBeNull();
    expect(streamStore.getState("s1")?.committedUserMessage).toBe(true);
    textDelta("s1", "改好了");
    turnComplete("s1");

    expect(userTexts(committed())).toEqual(["上一轮的问题", "把登录页的按钮改成蓝色"]);
  });

  it("缓存是旧的（末尾是更早的一条用户消息，文字恰好相同）——不算已有，照常记这一轮的", () => {
    cacheMemory.set("s1", [message("user", "上一轮的问题"), message("assistant", "上一轮的回答")]);
    userMessage("s1", "上一轮的问题");
    expect(streamStore.getState("s1")?.pendingUserMessage).toBe("上一轮的问题");
  });

  it("CU-G6：发出消息后紧接着点引导（本轮还没有任何输出）——引导显示在用户气泡之后，回合结束照常提交", () => {
    streamStore.start("s1", "把登录页的按钮改成蓝色");
    steerInjected("s1", "别动数据库");
    // 记在位置 0：用户气泡之后、正文之前。
    expect(streamStore.getState("s1")?.steerSplits).toEqual([0]);
    expect(streamStore.getState("s1")?.steerTexts).toEqual(["别动数据库"]);
    textDelta("s1", "改好了");
    turnComplete("s1");

    expect(userTexts(committed())).toEqual(["上一轮的问题", "把登录页的按钮改成蓝色", "别动数据库"]);
    // 顺序：用户消息 → 引导 → 回复。
    expect(committed().slice(2).map((m) => m.role)).toEqual(["user", "user", "assistant"]);
  });
});
