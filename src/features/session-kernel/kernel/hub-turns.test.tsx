/**
 * 机枢代送的回合在开着的页面上看不见（v0.10.3 需求2 批次07；用例前缀 R2G-）。
 *
 * 2026-12-26 08:37：任务完成的汇报由 hub 替人送进主会话、主智能体 15 秒答完，会话文件里两行都在，用户在开着的
 * 页面上一条都没看到——那一轮跑的时候页面在别的会话上，`agent-event` 只有人挂着会话页、正好看这条会话时才有人收，
 * 整串落地即丢；回来时读的是 07:38 的旧缓存。做法：后端在代送回合开始 / 结束各发一条显式事件（不认页面、不认
 * 智能体），这里应用级监听：开始 → 给这条会话的流打回合号（没有就起一条）、缓存记旧；结束 → 没接着流的把旧缓存清掉、
 * 叫正看着的页面补读；接上了的只记一笔。直播里的简报气泡带「机枢」角标、提交时带 `origin = hub`。
 *
 * 组件用真的；流式状态仓库与事件管线用真的（与 event-pipeline.user-message.test.tsx 同款替身）。
 */
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MutableRefObject, Dispatch, SetStateAction } from "react";
import type { TFunction } from "i18next";
import i18next from "i18next";
import type { AgentEventPayload, Message, Session } from "@/types";
import { streamStore } from "@/hooks/use-stream-store";
import { StreamingMessage } from "@/components/sessions/streaming-message";
import { startAgentEventPipeline } from "./event-pipeline";
import {
  __resetHubTurnsForTest,
  activeHubTurn,
  isStaleAfterHubTurn,
  noteHubTurnCommitted,
  onHubTurnEnded,
  onHubTurnStarted,
  onRequestSessionReload,
  reconcileBeforeHubTurn,
  takeJustReconciled,
} from "./hub-turns";

const cacheMemory = vi.hoisted(() => new Map<string, Message[]>());

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_event: string, cb: (e: { payload: unknown }) => void) => {
    listenCallback = cb;
    return () => {};
  }),
}));
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: vi.fn(async () => null) }));
vi.mock("./session-cache", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./session-cache")>();
  return {
    ...orig,
    getCachedSessionMessages: vi.fn((key: string) => cacheMemory.get(key)),
    setCachedSessionMessages: vi.fn((key: string, messages: Message[]) => {
      cacheMemory.set(key, messages);
      // 缓存写入的监听（hub-turns 据此清「旧」）挂在真身上：写缓存时也让真身走一遍（它写自己的 Map，读仍走上面这份）。
      orig.setCachedSessionMessages(key, messages);
    }),
    deleteCachedSessionMessages: vi.fn((key: string) => {
      cacheMemory.delete(key);
    }),
  };
});
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => i18next.t(key) }) }));

let listenCallback: ((e: { payload: unknown }) => void) | null = null;

const SID = "01a29e6e-lead";
const BRIEF = "【任务简报】任务「示例」已完成：\n\n- 步骤 1「做 A」· 已完成\n共 1 批。";
const started = (turnNo = 7, kind = "completion_report") =>
  onHubTurnStarted({ turn_no: turnNo, task_id: "task-1", kind, session_id: SID, started_at: 1 });
const ended = (turnNo = 7, reason: "turn_complete" | "send_failed" = "turn_complete") =>
  onHubTurnEnded({ turn_no: turnNo, task_id: "task-1", kind: "completion_report", session_id: SID, started_at: 1, reason, at: 2 });

const emit = (data: Record<string, unknown>) => {
  if (!listenCallback) throw new Error("pipeline not started");
  listenCallback({
    payload: { event_type: "chunk", agent_id: "jishu-self", session_id: SID, data } as unknown as AgentEventPayload,
  });
};
const userMessage = (content: string) => emit({ kind: "user_message", content });
const textDelta = (delta: string) => emit({ kind: "text_delta", delta });
const turnComplete = () => emit({ kind: "turn_complete", reason: "Complete", usage: null });

const message = (role: "user" | "assistant", text: string): Message => ({ role, content: [{ type: "text", text }], timestamp: 1 });
const base = (): Message[] => [message("user", "上一轮的问题"), message("assistant", "上一轮的回答")];

let frameSeq = 0;
const queued = new Map<number, FrameRequestCallback>();
function runFrames() {
  const due = [...queued.values()];
  queued.clear();
  for (const frame of due) frame(0);
}
const flush = () =>
  act(() => {
    runFrames();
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
    selectedSessionRef: { current: SID } as MutableRefObject<string | null>,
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

beforeEach(async () => {
  vi.clearAllMocks();
  __resetHubTurnsForTest();
  cacheMemory.clear();
  cacheMemory.set(SID, base());
  streamStore.drop(SID);
  streamStore.flushNow();
  listenCallback = null;
  frameSeq = 0;
  queued.clear();
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    queued.set(++frameSeq, cb);
    return frameSeq;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    queued.delete(id);
  });
  await i18next.changeLanguage("zh");
});

afterEach(() => {
  streamStore.drop(SID);
  vi.unstubAllGlobals();
});

describe("R2G-5 开着页面 → 收到开始事件 → 接流并带角标", () => {
  it("开始事件：没有流就起一条、打上回合号；缓存记旧；简报气泡直播时写「机枢」不写「用户」", () => {
    expect(streamStore.getState(SID)).toBeNull();
    const stop = startAgentEventPipeline(makeDeps() as never);
    started(7);
    const state = streamStore.getState(SID);
    expect(state?.hubTurnNo).toBe(7);
    expect(state?.pendingUserMessage).toBeNull();
    expect(state?.isStreaming).toBe(true);
    expect(isStaleAfterHubTurn(SID)).toBe(true);
    expect(activeHubTurn(SID)?.turn_no).toBe(7);

    // 后端报用户消息进了会话：记成这一轮的用户气泡（不是「已另行提交」的那种空流）。
    userMessage(BRIEF);
    expect(streamStore.getState(SID)?.pendingUserMessage).toBe(BRIEF);
    textDelta("任务完成了，A 做好了。");
    const { container } = render(<StreamingMessage sessionId={SID} />);
    flush();
    const label = container.querySelector("[data-user-label='hub']");
    expect(label).not.toBeNull();
    expect(label).toHaveTextContent("机枢");
    expect(container.querySelector("[data-user-label='user']")).toBeNull();
    // 机枢落的话不给自己编辑入口
    expect(container.querySelector("[data-user-message-origin]")).toHaveAttribute("data-user-message-origin", "hub");
    stop();
  });

  it("页面已经有一条「用户消息已另行提交」的流（刚打开时接上的）：开始事件把它翻回能接简报的样子", () => {
    streamStore.attachRunning(SID);
    expect(streamStore.getState(SID)?.committedUserMessage).toBe(true);
    started(3);
    expect(streamStore.getState(SID)?.hubTurnNo).toBe(3);
    expect(streamStore.getState(SID)?.committedUserMessage).toBe(false);
    expect(streamStore.getState(SID)?.sessionResolved).toBe(true);
  });

  it("回合提交：这条用户消息带 origin = hub（和读盘投影同口径）；结束事件看到「接上了」就不补读", () => {
    const stop = startAgentEventPipeline(makeDeps() as never);
    const reload = vi.fn();
    onRequestSessionReload(reload);
    started(7);
    userMessage(BRIEF);
    textDelta("任务完成了，A 做好了。");
    turnComplete();
    const committed = cacheMemory.get(SID) ?? [];
    const hubMessage = committed.find((m) => m.role === "user" && m.content.some((b) => b.type === "text" && b.text === BRIEF));
    expect(hubMessage?.origin).toBe("hub");
    expect(committed.filter((m) => m.role === "user").map((m) => m.origin)).toEqual([undefined, "hub"]);
    // 结束事件（同批 agent-event 的 turn_complete 之后到）：直播提交过 → 不补读；回合结束、缓存是新的 → 不旧
    ended(7);
    expect(reload).not.toHaveBeenCalled();
    expect(activeHubTurn(SID)).toBeNull();
    expect(isStaleAfterHubTurn(SID)).toBe(false);
    stop();
  });

  it("结束事件先到、turn_complete 还没处理：流正被喂着也算接上了", () => {
    const stop = startAgentEventPipeline(makeDeps() as never);
    const reload = vi.fn();
    onRequestSessionReload(reload);
    started(7);
    userMessage(BRIEF);
    textDelta("任务完成了");
    ended(7);
    expect(reload).not.toHaveBeenCalled();
    expect(streamStore.getState(SID)).not.toBeNull();
    stop();
  });
});

describe("R2G-6 没接上 → 结束事件 → 补读", () => {
  it("页面不在（没有事件管线）：结束事件把开始事件起的空流撤掉、旧缓存清掉、叫正看着的页面补读；缓存写回后不再旧", async () => {
    expect(cacheMemory.get(SID)).toEqual(base());
    const reload = vi.fn();
    const off = onRequestSessionReload(reload);
    started(7);
    expect(streamStore.getState(SID)?.hubTurnNo).toBe(7);
    ended(7);
    expect(streamStore.getState(SID)).toBeNull();
    expect(cacheMemory.has(SID)).toBe(false);
    expect(reload).toHaveBeenCalledWith(SID);
    expect(activeHubTurn(SID)).toBeNull();
    // 补读读回来（写缓存）之前仍然算旧；经缓存总闸写回（补读走的就是它）之后就新了
    expect(isStaleAfterHubTurn(SID)).toBe(true);
    const { setCachedSessionMessages } = await import("./session-cache");
    setCachedSessionMessages(SID, [...base(), message("user", BRIEF)]);
    expect(isStaleAfterHubTurn(SID)).toBe(false);
    off();
  });

  it("话没发出去（send_failed）：没有这一轮——撤流、「旧」的记号退回、不叫页面补读", () => {
    const reload = vi.fn();
    onRequestSessionReload(reload);
    cacheMemory.set(SID, base());
    started(9, "queued_message");
    ended(9, "send_failed");
    expect(streamStore.getState(SID)).toBeNull();
    expect(cacheMemory.get(SID)).toEqual(base());
    expect(isStaleAfterHubTurn(SID)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it("事件管线挂着但智能体对不上（agent-event 被滤掉）：和页面不在一个样——结束事件补读", () => {
    const deps = makeDeps();
    deps.activeIdRef.current = "opencode";
    const stop = startAgentEventPipeline(deps as never);
    const reload = vi.fn();
    onRequestSessionReload(reload);
    started(7);
    // 后端照常发了用户消息 / 收场，管线按智能体滤掉
    userMessage(BRIEF);
    turnComplete();
    expect(streamStore.getState(SID)?.chunks.length ?? 0).toBe(0);
    ended(7);
    expect(reload).toHaveBeenCalledWith(SID);
    expect(cacheMemory.has(SID)).toBe(false);
    stop();
  });

  it("补读的办法可以登记多个；登记返回的取消函数管用", () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = onRequestSessionReload(a);
    onRequestSessionReload(b);
    started(1);
    ended(1);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    offA();
    started(2);
    ended(2);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
  });

  it("直播提交过的回合号记在账上：结束事件按回合号认「接上了」", () => {
    const reload = vi.fn();
    onRequestSessionReload(reload);
    noteHubTurnCommitted(SID, 42);
    ended(42);
    expect(reload).not.toHaveBeenCalled();
    expect(activeHubTurn(SID)).toBeNull();
  });
});

describe("R2G-7 发话前对账（输入框的每个出口与 Route 2 自动送都经这里）", () => {
  it("缓存不旧 → 不补读；旧了 → 先补读再发，并记一笔「刚补读」（发送那一刻的缓存快照取补读回来的那一份）", async () => {
    const reload = vi.fn(async () => {
      cacheMemory.set(SID, [...base(), message("user", BRIEF)]);
    });
    await reconcileBeforeHubTurn(SID, reload);
    expect(reload).not.toHaveBeenCalled();
    expect(takeJustReconciled(SID)).toBe(false);

    onHubTurnStarted({ turn_no: 8, task_id: "task-1", kind: "completion_report", session_id: SID, started_at: 1 });
    await reconcileBeforeHubTurn(SID, reload);
    expect(reload).toHaveBeenCalledWith(SID);
    expect(takeJustReconciled(SID)).toBe(true);
    expect(takeJustReconciled(SID)).toBe(false);
  });

  it("补读失败照发：不抛、不记「刚补读」", async () => {
    onHubTurnStarted({ turn_no: 8, task_id: "task-1", kind: "stop_report", session_id: SID, started_at: 1 });
    await expect(
      reconcileBeforeHubTurn(SID, async () => {
        throw new Error("disk boom");
      }),
    ).resolves.toBeUndefined();
    expect(takeJustReconciled(SID)).toBe(false);
  });

  it("新对话 / 没有会话号：不对账", async () => {
    const reload = vi.fn();
    await reconcileBeforeHubTurn("new", reload);
    await reconcileBeforeHubTurn(null, reload);
    await reconcileBeforeHubTurn(undefined, reload);
    expect(reload).not.toHaveBeenCalled();
  });
});
