/**
 * 「正在出方案」的阶段分隔线只在直播期间存在（v0.10.0 需求2 装包后第七轮反馈第 2 条，用户：「一开始分配阶段
 * 用户啥也看不到，应该在会话页面直接流式输出」）。用例：ST-G12。
 *
 * 分派者不出思考、不调工具时，出方案那一轮在方案出来之前没有任何内容事件，会话页上什么都没有。
 * 后端在这一轮开头先发一条阶段分隔线（阶段 `task_plan`）：直播区靠它起流、有一行「正在出方案…」在动。
 * 它不是消息内容，也不进直播的内容数组（`liveDivider` 单独记）——那个数组的下标被「人在回合里补的话」
 * 「交互插入点」引用着。回合结束什么都不留，刷新重读磁盘也不会有它。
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
const planDivider = (s: string, title = "正在出方案…") =>
  emit(s, { kind: "phase_divider", phase: "task_plan", title });
const thinking = (s: string, delta: string) => emit(s, { kind: "thinking", delta });
const turnEnds = (s: string, reason: "Complete" | "Error" | "Aborted") =>
  emit(s, { kind: "turn_complete", reason, usage: null });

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
const lastCommitted = (): Message => committed()[committed().length - 1];

describe("「正在出方案」的阶段分隔线：只在直播期间存在（ST-G12）", () => {
  let deps: ReturnType<typeof makeDeps>;
  let stop: (() => void) | null = null;
  const base = [message("user", "把登录页加上验证码"), message("assistant", "好的，验收标准是什么？")];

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

  it("ST-G12a 直播期间：分隔线起了流，单独记在直播提示上（不进内容；回合在进行）", () => {
    expect(streamStore.getState("s1")).toBeNull();

    planDivider("s1");

    const state = streamStore.getState("s1");
    expect(state?.liveDivider).toEqual({ phase: "task_plan", title: "正在出方案…" });
    // 内容数组里没有它：这个数组的下标被「人在回合里补的话」「交互插入点」引用着，多一块就全偏一位。
    expect(state?.content).toEqual([]);
    expect(state?.isStreaming).toBe(true);
    expect(state?.pendingUserMessage).toBeNull();
  });

  it("ST-G12b 流里只有这一条分隔线的回合结束：不提交任何消息，流收走", () => {
    planDivider("s1");
    turnEnds("s1", "Complete");

    expect(committed().map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(committed()).toEqual(base);
    expect(streamStore.getState("s1")).toBeNull();
  });

  it("ST-G12c 分隔线 + 思考：提交的消息里只有思考", () => {
    planDivider("s1");
    thinking("s1", "先看看项目结构");
    turnEnds("s1", "Complete");

    expect(committed().length).toBe(base.length + 1);
    expect(lastCommitted().role).toBe("assistant");
    expect(lastCommitted().content).toEqual([{ type: "thinking", thinking: "先看看项目结构" }]);
  });

  it("ST-G12d 流里只有分隔线、以失败收场：失败气泡照常提交，没有被分隔线顶掉", () => {
    planDivider("s1");
    turnEnds("s1", "Error");

    expect(committed().length).toBe(base.length + 1);
    expect(lastCommitted().role).toBe("assistant");
    expect(lastCommitted().content).toEqual([
      { type: "text", text: "sessions.turnFailedBubble" },
    ]);
  });

  it("ST-G12e 同一轮里后到的内容照常进内容数组（分隔线不占位）", () => {
    planDivider("s1");
    thinking("s1", "想想");
    emit("s1", {
      kind: "tool_use_start",
      call_id: "c1",
      tool: "read",
      input: { path: "a.txt" },
    });
    expect(streamStore.getState("s1")?.content.map((b) => b.type)).toEqual(["thinking", "tool_use"]);
    expect(streamStore.getState("s1")?.liveDivider?.title).toBe("正在出方案…");
    turnEnds("s1", "Complete");

    expect(lastCommitted().content.map((b) => b.type)).toEqual(["thinking", "tool_use"]);
  });

  it("ST-G12g 人看到「正在出方案」时补了一句话、之后才有思考：提交顺序是「人补的话 → 助手思考」", () => {
    planDivider("s1");
    emit("s1", { kind: "steer_injected", content: "顺便把注册页也改了" });
    thinking("s1", "想想");
    turnEnds("s1", "Complete");

    expect(committed().slice(base.length)).toEqual([
      { role: "user", content: [{ type: "text", text: "顺便把注册页也改了" }], timestamp: expect.any(Number) },
      { role: "assistant", content: [{ type: "thinking", thinking: "想想" }], timestamp: expect.any(Number) },
    ]);
  });

  it("ST-G12h 补话之后的一次工具调用不被拆开：工具和它的结果在同一条助手消息里，排在人补的话后面", () => {
    planDivider("s1");
    emit("s1", { kind: "steer_injected", content: "顺便把注册页也改了" });
    thinking("s1", "想想");
    emit("s1", { kind: "tool_use_start", call_id: "c1", tool: "read", input: { path: "a.txt" } });
    emit("s1", { kind: "tool_use_result", call_id: "c1", output: "ok", is_error: false });
    turnEnds("s1", "Complete");

    const after = committed().slice(base.length);
    expect(after.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect((after[1].content as Array<{ type: string }>).map((b) => b.type)).toEqual([
      "thinking",
      "tool_use",
      "tool_result",
    ]);
  });

  it("ST-G12f 别的分隔线（上下文压缩中）照旧提交进消息列表", () => {
    // 压缩的进行态分隔线起流；终态那几条本来就不起流（另一条规则，不在这里测）。
    emit("s1", { kind: "phase_divider", phase: "compaction", title: "上下文压缩中..." });
    expect(streamStore.getState("s1")?.content).toHaveLength(1);
    expect(streamStore.getState("s1")?.liveDivider).toBeNull();
    turnEnds("s1", "Complete");

    expect(lastCommitted().content).toEqual([
      { type: "phase_divider", phase: "compaction", title: "上下文压缩中..." },
    ]);
  });
});
