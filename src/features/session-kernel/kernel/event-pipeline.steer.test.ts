/**
 * v0.9.4 需求7：steer 停止链路管线行为（steer_queue_cleared 对账重发 /
 * Abort 兜底不预创建 follow-up thinking）。集成式驱动 startAgentEventPipeline
 * （mock listen 捕获事件回调），验证两个根因修复点：
 *  - 缺陷二主修：clear_queue 分组回传 → 前端队列对账 + steering 自动重发
 *    （send_message 真实调用），followUp 回填输入框。
 *  - 缺陷二兜底：TurnComplete(Aborted) + 队列残留 → 不预创建无超时
 *    thinking 态（streamStore 无 start），走真实重发。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MutableRefObject, Dispatch, SetStateAction } from "react";
import type { TFunction } from "i18next";
import type { AgentEventPayload, Session } from "@/types";
import { streamStore } from "@/hooks/use-stream-store";
import { steerCoordinator } from "./steer-coordinator";
import { invokeCommand } from "@/hooks/use-invoke";
import { startAgentEventPipeline } from "./event-pipeline";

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
    getCachedSessionMessages: vi.fn(() => null),
    setCachedSessionMessages: vi.fn(),
  };
});

const emit = (payload: Record<string, unknown> | Record<string, unknown>[]) => {
  if (!listenCallback) throw new Error("pipeline not started");
  // 测试便捷：缺省 event_type 字段（管线读取 data 分发，不依赖它）。
  const withDefaults = (Array.isArray(payload) ? payload : [payload]).map((p) => ({
    event_type: "chunk",
    ...p,
  })) as unknown as AgentEventPayload[];
  listenCallback({ payload: Array.isArray(payload) ? withDefaults : withDefaults[0] });
};

// v0.9.8 需求3：暂存条目自带的会话发送上下文（模拟入队时捕获的项目 A）。
const CTX = { projectPath: "D:/proj-A", agentId: "jishu-self" };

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
    refetchSessionsRef: { current: null },
    selectedSessionRef: { current: "s1" } as MutableRefObject<string | null>,
    sessionsRef: { current: null } as MutableRefObject<Session[] | null>,
    stagedApiRef: { current: null },
    supportsSteerRef: { current: true } as MutableRefObject<boolean>,
    // 能力位桩：原用例的事件智能体都是 jishu-self，按它声明了标题生成位返回 true（原断言语义不变）。
    canGenerateSessionTitle: vi.fn((agentId: string): boolean => agentId === "jishu-self"),
    syncSessionListMessagesRef: { current: null },
    // v0.9.8 评审修复轮 R2：排队压缩的执行器（本组用例不涉及，留空）
    runStagedCompactionRef: { current: null },
    takeCompactionRequest: () => true,
    visitedSessions: { current: new Set<string>() },
    setLiveThinkingLevel: vi.fn() as unknown as Dispatch<SetStateAction<string | null>>,
    setOptimisticSessions: vi.fn(),
    setPendingApprovals: vi.fn(),
    setPendingInteractions: vi.fn(),

    setSelectedSession: vi.fn(),
    setSessionMessages: vi.fn(),
    refreshSessionUsage: vi.fn(),
    t: ((k: string, d?: Record<string, unknown>) =>
      (d ? Object.entries(d).reduce<string>((acc, [kk, vv]) => acc.split(`{{${kk}}}`).join(String(vv)), k) : k)) as unknown as TFunction,
  };
}

describe("v0.9.4 需求7：steer 停止链路", () => {
  let deps: ReturnType<typeof makeDeps>;
  let stop: (() => void) | null = null;

  beforeEach(async () => {
    vi.clearAllMocks();
    steerCoordinator.clearAll();
    deps = makeDeps();
    stop = startAgentEventPipeline(deps as never);
    // 会话流态就绪（simulating an in-flight turn）
    streamStore.start("s1", "用户问题");
  });

  afterEach(() => {
    stop?.();
    streamStore.drop("s1");
  });

  it("steer_queue_cleared 分组：steering 暂存并延后到 Abort 终结重发，followUp 回填输入框", async () => {
    steerCoordinator.stage("s1", "引导A", undefined, CTX); steerCoordinator.stage("s1", "排队B", undefined, CTX);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_queue_cleared", texts: ["引导A", "排队B"], follow_up_texts: ["排队B"] },
    });
    // followUp（排队B）回填输入框（正查看的会话）
    expect(deps.chatInputRef.current?.restoreTexts).toHaveBeenCalledWith(["排队B"]);
    // 前端队列已对账清空（占位随队列投影消失）；pendingResend 保留待 Abort 终结重发
    expect(steerCoordinator.queueOf("s1")).toHaveLength(0);
    // 测试期修复二：重发延后——不立即 start（不重置原回合流）也不发送
    expect(streamStore.getState("s1")?.pendingUserMessage).toBe("用户问题");
    expect(invokeCommand).not.toHaveBeenCalledWith("send_message", expect.objectContaining({ message: "引导A" }));
    // Abort 回合终结后统一重发
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Aborted", usage: null },
    });
    await vi.waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("send_message", expect.objectContaining({
        sessionId: "s1",
        message: "引导A",
      }));
    });
    // A 的原回合内容（pendingUserMessage）在重发前已提交（顺序：A 在前 B 在后）
    const setCalls = (deps.setSessionMessages as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const flat = JSON.stringify(setCalls);
    expect(flat).toContain("用户问题");
  });

  it("旧形状事件（无 follow_up_texts）：全部视为 steering（对账语义不变，重发延后）", async () => {
    steerCoordinator.stage("s1", "旧引导", undefined, CTX);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_queue_cleared", texts: ["旧引导"] },
    });
    expect(steerCoordinator.queueOf("s1")).toHaveLength(0);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Aborted", usage: null },
    });
    await vi.waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("send_message", expect.objectContaining({
        sessionId: "s1",
        message: "旧引导",
      }));
    });
  });

  it("TurnComplete(Aborted) + 队列残留：走真实重发（thinking 态有 send_message 支撑），非裸等待", async () => {
    steerCoordinator.stage("s1", "引导C", undefined, CTX);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Aborted", usage: null },
    });
    await vi.waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("send_message", expect.objectContaining({
        sessionId: "s1",
        message: "引导C",
      }));
    });
    // 关键区分（vs 旧缺陷）：旧路径预创建**无来源**的无超时 thinking 态等
    // 一个永不会来的 follow-up；新路径的 thinking 态由真实 send_message 支撑，
    // 且带防伪守卫标记（保护新流不被旧回合迟到完成事件误杀）。
    expect(deps.pendingReplyStartedAtRef.current.has("s1")).toBe(true);
    expect(steerCoordinator.isEmpty("s1")).toBe(true);
  });



  it("测试期复现（用户实测双条）：引导+停止后占位必清零、消息恰一条", async () => {
    // 场景 A：steer 未注入（pi 队列被清）——steer_queue_cleared 对账+重发
    steerCoordinator.stage("s1", "引导A", undefined, CTX);

    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_queue_cleared", texts: ["引导A"], follow_up_texts: [] },
    });
    expect(steerCoordinator.queueOf("s1")).toHaveLength(0);
    expect(steerCoordinator.queueOf("s1")).toHaveLength(0);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Aborted", usage: null },
    });
    await vi.waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("send_message", expect.objectContaining({ message: "引导A" }));
    });

    // 场景 B：文本展开变形（对账匹配失败）——占位仍按事件数清，队列残留被
    // Abort 终结闸门清零，不产生第二条。
    streamStore.drop("s1");
    streamStore.start("s1", "继续");
    steerCoordinator.stage("s1", "原文", undefined, CTX);

    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_queue_cleared", texts: ["展开后的文本"], follow_up_texts: [] },
    });
    expect(steerCoordinator.queueOf("s1")).toHaveLength(0);
    // 对账匹配失败残留的队列 + 暂存重发由 Abort 终结统一收口：
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Aborted", usage: null },
    });
    await vi.waitFor(() => {
      expect(steerCoordinator.isEmpty("s1")).toBe(true);
      expect(invokeCommand).toHaveBeenCalledWith("send_message", expect.objectContaining({ message: "展开后的文本" }));
    });
  });


  it("测试期重构补丁：steer 注入即消费队列 + turn_complete 以 steerTexts 交错提交（多 turn 形态）", async () => {
    steerCoordinator.stage("s1", "监控方案怎么做", undefined, CTX);
    // A 回复流式
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "部署方式如下" } } as never);
    // steer 注入（pi turn 边界转新 turn，message_start user 回显归一化为 SteerInjected）
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_injected", content: "监控方案怎么做" },
    });
    // 注入即消费：占位（队列投影）立即消失
    expect(steerCoordinator.queueOf("s1")).toHaveLength(0);
    // B 回复流式（同一流，steerSplits 之后）
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "监控用 Prometheus" } } as never);
    // 缓冲合并后的唯一 TurnComplete
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Complete", usage: null },
    });
    await vi.waitFor(() => {
      expect(streamStore.getState("s1")).toBeNull();
    });
    // 提交消息含 [A 回复, B 引导, B 回复] 交错（B 以流内 steerTexts 为源）
    const setCalls = (deps.setSessionMessages as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const last = JSON.stringify(setCalls[setCalls.length - 1]);
    expect(last).toContain("部署方式如下");
    expect(last).toContain("监控方案怎么做");
    expect(last).toContain("监控用 Prometheus");
    expect(steerCoordinator.isEmpty("s1")).toBe(true);
  });

  it("正常完成不清残队列（多条引导第 2+ 条等 follow-up turn，闸门仅限 Abort）", async () => {
    streamStore.drop("s1");
    streamStore.start("s1", "问");
    steerCoordinator.stage("s1", "第一条", undefined, CTX); steerCoordinator.stage("s1", "第二条", undefined, CTX);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Complete", usage: null },
    });
    await vi.waitFor(() => {
      expect(streamStore.getState("s1")).not.toBeNull();
    });
    // 第一条被提交（followUpExpected），第二条留在队列等 pi follow-up turn
    expect(steerCoordinator.textsOf("s1")).toEqual(["第二条"]);
  });

  it("v0.9.4 需求8：tool_use_progress 200ms 节流（同 call_id 第二发被吞，异 call_id 放行）", async () => {
    streamStore.push("s1", {
      session_id: "s1",
      event_type: "tool_use_start",
      data: { kind: "tool_use_start", call_id: "c1", tool: "bash", input: {} },
    } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "tool_use_progress", call_id: "c1", partial_output: "first" },
    });
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "tool_use_progress", call_id: "c1", partial_output: "second-throttled" },
    });
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "tool_use_progress", call_id: "c2", partial_output: "other-call" },
    });
    await new Promise((r) => setTimeout(r, 10));
    const tools = streamStore.getState("s1")!.tools;
    const c1 = tools.find((t) => t.id === "c1");
    const c2 = tools.find((t) => t.id === "c2");
    expect(c1?.partialOutput).toBe("first");
    expect(c2?.partialOutput).toBeUndefined(); // c2 无 start，不建条目
  });


  it("测试期复现三（用户实测 B 消失）：onAbort 本地提交+标记 → TurnComplete 凭标记跳过重复但收口重发", async () => {
    steerCoordinator.stage("s1", "B引导", undefined, CTX);
    // 事件序：steer_queue_cleared（对账+暂存）→ onAbort（本地标记）→ TurnComplete。
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_queue_cleared", texts: ["B引导"], follow_up_texts: [] },
    });
    // onAbort 本地乐观提交后设标记（chat-page handleAbort 行为）——
    // v0.9.5 需求2：标记值 = 已提交回合的 turnToken（令牌比对，非时刻）。
    deps.abortLocalCommitRef.current.set("s1", streamStore.getState("s1")!.turnToken);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Aborted", usage: null },
    });
    // 收口必须执行：B 被重发（旧代码因本地 drop 流导致收口被拒，B 消失）。
    await vi.waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("send_message", expect.objectContaining({
        sessionId: "s1",
        message: "B引导",
      }));
    });
    expect(steerCoordinator.isEmpty("s1")).toBe(true);
    // 标记已被终结者清理。
    expect(deps.abortLocalCommitRef.current.has("s1")).toBe(false);
  });

  it("TurnComplete(Complete) + 队列残留：维持 follow-up 预创建（正常路径不回归）", async () => {
    steerCoordinator.stage("s1", "引导D", undefined, CTX);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Complete", usage: null },
    });
    await vi.waitFor(() => {
      // followUpExpected 预创建空流式态（thinking 指示）
      expect(streamStore.getState("s1")).not.toBeNull();
    });
    // 正常完成不触发 send_message（pi 自己消化 follow-up）
    expect(invokeCommand).not.toHaveBeenCalledWith("send_message", expect.objectContaining({ message: "引导D" }));
    expect(steerCoordinator.isEmpty("s1")).toBe(true);
  });

  it("需求3：Abort 重发按暂存条目自带上下文投递（跟会话走，非界面项目）", async () => {
    steerCoordinator.stage("s1", "串台检验", undefined, CTX);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_queue_cleared", texts: ["串台检验"], follow_up_texts: [] },
    });
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Aborted", usage: null },
    });
    await vi.waitFor(() => {
      // 上下文 = 条目携带的 proj-A，而非 projectPathRef 的 D:/x（界面停留项目）
      expect(invokeCommand).toHaveBeenCalledWith("send_message", expect.objectContaining({
        sessionId: "s1",
        message: "串台检验",
        projectPath: "D:/proj-A",
        agentId: "jishu-self",
      }));
    });
  });

  it("需求3：Route 2 暂存自动发送按条目上下文投递（claimAll 面单地址）", async () => {
    deps.stagedApiRef.current = {
      claimAll: () => [{ id: "st-1", content: "A项目的暂存消息", context: CTX }],
      restore: vi.fn(),
    } as never;
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Complete", usage: null },
    });
    await vi.waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("send_message", expect.objectContaining({
        sessionId: "s1",
        message: "A项目的暂存消息",
        projectPath: "D:/proj-A",
        agentId: "jishu-self",
      }));
    });
  });
});

// v0.10.1 需求9（引导消息丢失或不显示）：连发多条 / 注入落在内容末尾 / 停止收口。
// 机制钉子，每条对应一个改前复现（p2/p4 devLog）确认过的丢失路径：
//  - 提交路径的「双消费」（注入时已按条消费，turn_complete 提交又按注入数消费一次）
//    把未注入的中段条目吃掉（p2 223.88s：引导乙既没落会话也没留在占位）；
//  - 队首闸门按「本回合有无注入」粗判，第一条被注入后第二条永远轮不到投递；
//  - 注入点在内容末尾（思考流式期间注入、回复未开始）被合法性过滤丢弃，
//    停止时本地提交与终结提交都丢（#6 消失 / #8 思考时不显示的同源根子）；
//  - clear_queue 丢失/回传为空时，Abort 收口只重发队首一条，其余被清零。
describe("v0.10.1 需求9：引导消息丢失", () => {
  let deps: ReturnType<typeof makeDeps>;
  let stop: (() => void) | null = null;

  const committedFlat = (): string => {
    const setCalls = (deps.setSessionMessages as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    return JSON.stringify(setCalls[setCalls.length - 1]);
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    steerCoordinator.clearAll();
    deps = makeDeps();
    stop = startAgentEventPipeline(deps as never);
    streamStore.start("s1", "用户问题");
  });

  afterEach(() => {
    stop?.();
    streamStore.drop("s1");
    streamStore.drop("pending-1795000000000");
    streamStore.drop("real-99990000");
  });

  it("连发两条（第一条已注入、第二条未投引擎）：第二条仍被投给引擎、提交后两条都在", async () => {
    steerCoordinator.stage("s1", "引导A", undefined, CTX, true);
    steerCoordinator.stage("s1", "引导B", undefined, CTX, false);
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "回复1" } } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_injected", content: "引导A" },
    });
    expect(steerCoordinator.textsOf("s1")).toEqual(["引导B"]);
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "回复2" } } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Complete", usage: null },
    });
    // 第二条被补投给引擎（此前 steerTexts 非空把闸门拦死，第二条永远轮不到）
    await vi.waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("steer_chat", expect.objectContaining({
        sessionId: "s1",
        message: "引导B",
      }));
    });
    // 提交顺序：回复1 → 引导A → 回复2 → 引导B（修前引导B 被双消费吃掉，不进提交）
    const flat = committedFlat();
    const iReply1 = flat.indexOf("回复1");
    const iA = flat.indexOf("引导A");
    const iReply2 = flat.indexOf("回复2");
    const iB = flat.indexOf("引导B");
    expect(iA).toBeGreaterThan(iReply1);
    expect(iReply2).toBeGreaterThan(iA);
    expect(iB).toBeGreaterThan(iReply2);
    expect(steerCoordinator.isEmpty("s1")).toBe(true);
    // 引导B 以 follow-up 形态等回复（预创建 thinking 态）
    await vi.waitFor(() => {
      expect(streamStore.getState("s1")).not.toBeNull();
    });
  });

  it("连发三条（复刻改前复现 p2：中段未注入）：中段不消失，逐条提交", async () => {
    steerCoordinator.stage("s1", "引导甲", undefined, CTX, true);
    steerCoordinator.stage("s1", "引导乙", undefined, CTX, false);
    steerCoordinator.stage("s1", "引导丙", undefined, CTX, false);
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "回复1段" } } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_injected", content: "引导甲" },
    });
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "回复2段" } } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Complete", usage: null },
    });
    await vi.waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("steer_chat", expect.objectContaining({ message: "引导乙" }));
    });
    const flat = committedFlat();
    // 引导乙（中段）不消失：提交里甲、乙都在（丙留队列等下一条投递）
    expect(flat.indexOf("引导甲")).toBeGreaterThan(0);
    expect(flat.indexOf("引导乙")).toBeGreaterThan(flat.indexOf("引导甲"));
    expect(steerCoordinator.textsOf("s1")).toEqual(["引导丙"]);
  });

  it("注入落在思考流末尾（回复未开始）时点停止：引导仍被提交，不凭空消失，也不重发（已在引擎转写）", async () => {
    streamStore.start("s1", "用户问题");
    streamStore.push("s1", { session_id: "s1", event_type: "thinking", data: { kind: "thinking", delta: "一段思考内容" } } as never);
    // 注入：此刻 content=[思考块]，split=content.length（回复要等下一次模型请求才开始）
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_injected", content: "思考期引导" },
    });
    expect(steerCoordinator.textsOf("s1")).toEqual([]);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Aborted", usage: null },
    });
    await vi.waitFor(() => {
      expect(streamStore.getState("s1")).toBeNull();
    });
    const flat = committedFlat();
    expect(flat.indexOf("一段思考内容")).toBeGreaterThan(0);
    expect(flat.indexOf("思考期引导")).toBeGreaterThan(flat.indexOf("一段思考内容"));
    // 已注入的引导 pi 已落盘（message_end 落盘、clear_queue 不含它）——重发会转写重复，不重发
    expect(invokeCommand).not.toHaveBeenCalledWith("send_message", expect.objectContaining({ message: "思考期引导" }));
    expect(steerCoordinator.isEmpty("s1")).toBe(true);
  });

  it("连发两条同文（复刻用户原话两条同文）：注入一条只消费一条，另一条仍投递并提交", async () => {
    steerCoordinator.stage("s1", "引导同文", undefined, CTX, true);
    steerCoordinator.stage("s1", "引导同文", undefined, CTX, false);
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "回复1" } } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_injected", content: "引导同文" },
    });
    // 注入只消化第一条（精确匹配队首），第二条保留
    expect(steerCoordinator.textsOf("s1")).toEqual(["引导同文"]);
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "回复2" } } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Complete", usage: null },
    });
    await vi.waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("steer_chat", expect.objectContaining({ message: "引导同文" }));
    });
    // 两条同文不合并不丢条：提交里出现两次
    const flat = committedFlat();
    expect(flat.split("引导同文").length - 1).toBe(2);
  });

  it("注入文本被引擎展开变形：按最旧条目消化、按事件文本提交，其余不丢", async () => {
    steerCoordinator.stage("s1", "原文", undefined, CTX, true);
    steerCoordinator.stage("s1", "第二条", undefined, CTX, false);
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "回复1" } } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_injected", content: "展开后的全文" },
    });
    // 文本对不上 → 兜底删最旧条目（原文），第二条保留
    expect(steerCoordinator.textsOf("s1")).toEqual(["第二条"]);
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "回复2" } } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Complete", usage: null },
    });
    await vi.waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("steer_chat", expect.objectContaining({ message: "第二条" }));
    });
    const flat = committedFlat();
    // 提交按注入事实（事件带回的展开文本），不是队列里的原文
    expect(flat).toContain("展开后的全文");
    expect(flat.indexOf("第二条")).toBeGreaterThan(flat.indexOf("展开后的全文"));
  });

  it("clear_queue 丢失/回传为空的停止：Abort 收口把队列残留每一条都重发，不清零", async () => {
    steerCoordinator.stage("s1", "引导A", undefined, CTX, true);
    steerCoordinator.stage("s1", "引导B", undefined, CTX, false);
    steerCoordinator.stage("s1", "引导C", undefined, CTX, false);
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "回复1" } } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_injected", content: "引导A" },
    });
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "回复2" } } as never);
    // 无 steer_queue_cleared（pi 回传为空时 hub 不发该事件）——直接终结
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Aborted", usage: null },
    });
    await vi.waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("send_message", expect.objectContaining({ sessionId: "s1" }));
    });
    const sendCalls = (invokeCommand as unknown as { mock: { calls: Array<[string, { message?: string }]> } }).mock.calls;
    const resendTexts = sendCalls.filter(([cmd]) => cmd === "send_message").map(([, args]) => args.message ?? "");
    const resent = resendTexts.join("\n");
    expect(resent).toContain("引导B");
    expect(resent).toContain("引导C");
    expect(steerCoordinator.isEmpty("s1")).toBe(true);
  });

  it("临时号换真实号（刚建的会话第一条就发引导）：队列随解析迁移，注入与提交都在真实号下", async () => {
    const tempKey = "pending-1795000000000";
    deps.selectedSessionRef.current = tempKey;
    streamStore.drop("s1");
    streamStore.start(tempKey, "用户问题");
    steerCoordinator.stage(tempKey, "引导A", undefined, CTX, true);
    steerCoordinator.stage(tempKey, "引导B", undefined, CTX, false);
    emit({
      agent_id: "jishu-self",
      session_id: tempKey,
      data: { kind: "session_resolved", session_id: "real-99990000" },
    });
    // 队列已搬真实号（占位投影随键选取照常可见）
    expect(steerCoordinator.textsOf("real-99990000")).toEqual(["引导A", "引导B"]);
    streamStore.push("real-99990000", { session_id: "real-99990000", event_type: "text_delta", data: { kind: "text_delta", delta: "回复1" } } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "real-99990000",
      data: { kind: "steer_injected", content: "引导A" },
    });
    expect(steerCoordinator.textsOf("real-99990000")).toEqual(["引导B"]);
    streamStore.push("real-99990000", { session_id: "real-99990000", event_type: "text_delta", data: { kind: "text_delta", delta: "回复2" } } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "real-99990000",
      data: { kind: "turn_complete", reason: "Complete", usage: null },
    });
    await vi.waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("steer_chat", expect.objectContaining({
        sessionId: "real-99990000",
        message: "引导B",
      }));
    });
    const flat = committedFlat();
    expect(flat.indexOf("引导A")).toBeGreaterThan(0);
    expect(flat.indexOf("引导B")).toBeGreaterThan(flat.indexOf("引导A"));
    expect(steerCoordinator.isEmpty("real-99990000")).toBe(true);
  });

  // 主控审核后补：第一条提交路径（interactionInsertions 非空的分支，
  // newMessages.push(...committed.messages) 之后）的「不再二次消费」此前
  // 没有用例盯着——把 consumeSteerFromQueue(midSteerCount) 加回这一处时，
  // 这条必须红：committedUserMessage 流 + 已回答的问答卡 + 中途注入一条 +
  // 队尾还有一条未注入 → 未注入的那条既被补投给引擎、也进了提交。
  it("交互回合（committedUserMessage 流）中途注入一条、队尾还有一条：未注入的被补投并提交", async () => {
    streamStore.drop("s1");
    streamStore.start("s1", null, [], { committedUserMessage: true });
    // 回合中途的问答卡（已回答 → interactionInsertions 非空 → 走第一条提交路径）
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "先答复一段" } } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "interaction_request", request_id: "ask_tool:1", prompt: "要继续吗？", options: [] },
    });
    expect(streamStore.recordInteractionResponse("s1", "ask_tool:1", "继续")).toBe(true);
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "继续执行" } } as never);
    // 中途注入一条（队首已直发引擎；注入此刻 content=[先答复一段,继续执行] → split=2）
    steerCoordinator.stage("s1", "引导甲", undefined, CTX, true);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_injected", content: "引导甲" },
    });
    // 队尾一条未注入（仅登记）
    steerCoordinator.stage("s1", "引导乙", undefined, CTX, false);
    expect(steerCoordinator.textsOf("s1")).toEqual(["引导乙"]);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Complete", usage: null },
    });
    // 未注入的被补投给引擎
    await vi.waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("steer_chat", expect.objectContaining({
        sessionId: "s1",
        message: "引导乙",
      }));
    });
    const flat = committedFlat();
    // 走的是第一条提交路径的标志：已回答的问答卡在提交里
    expect(flat).toContain("要继续吗？");
    // 注入的引导被交错提交；未注入的（引导乙）也在提交里——二次消费会把它吃掉
    expect(flat.indexOf("引导甲")).toBeGreaterThan(0);
    expect(flat.indexOf("引导乙")).toBeGreaterThan(flat.indexOf("引导甲"));
    // 队列收口正确：乙被 leftover 分支消费恰一次
    expect(steerCoordinator.isEmpty("s1")).toBe(true);
    // 引导乙以 follow-up 形态等回复（预创建 thinking 态）
    await vi.waitFor(() => {
      expect(streamStore.getState("s1")).not.toBeNull();
    });
  });
});

// v0.10.1 需求9 收口（回合刚结束那一下发的引导）：两边对「引导是怎么送到的」
// 说同一种话。运行时把空闲/收口时到达的引导改作一条新消息、起一轮回答它，
// 引擎对这条消息的回显仍按 steer_injected 交代（不再是普通 user_message）；
// 前端 turn_complete 自己提交气泡、预建等回复的流，改发起来的那一轮的
// turn_complete 就是这条流的指定收尾人。改前对不上：回显是一条来历不明的
// 用户消息（防重的文本比对守不住每一种交错），预建的流等的是「注入」语义
// ——真机 NF-L2 复现：同文双气泡 + 「正在赶来」永挂。
describe("v0.10.1 需求9 收口：改作新消息的引导", () => {
  let deps: ReturnType<typeof makeDeps>;
  let stop: (() => void) | null = null;

  // 本文件的 session-cache mock 恒返回 null（每次 turn_complete 都从空基座提交
  // 自己这一段）——跨回合的先后/恰一次断言要看「每一次提交」的列表，不是最后
  // 一次。
  const commitFlats = (): string[] => {
    const setCalls = (deps.setSessionMessages as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    return setCalls.map((call) => JSON.stringify(call[call.length - 1]));
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    steerCoordinator.clearAll();
    deps = makeDeps();
    stop = startAgentEventPipeline(deps as never);
    streamStore.start("s1", "用户问题");
  });

  afterEach(() => {
    stop?.();
    streamStore.drop("s1");
  });

  it("NF-L2 形状：第三条引导恰在回合收尾那一下到达——回显按 steer_injected 认领，气泡恰一条，预建流被那轮 turn_complete 收走", async () => {
    // 主回合内容就位（甲乙两条已在中途注入并消费，不在本用例范围）
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "主回合答复" } } as never);
    steerCoordinator.stage("s1", "引导丙", undefined, CTX, false);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Complete", usage: null },
    });
    // 队首闸门把这条投给引擎（运行时此刻 Idle → 改作一条新消息、起一轮回答）
    await vi.waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("steer_chat", expect.objectContaining({
        sessionId: "s1",
        message: "引导丙",
      }));
    });
    // leftover：引导作为用户消息恰一次地提交，预建等回复的流
    expect(steerCoordinator.isEmpty("s1")).toBe(true);
    expect(streamStore.getState("s1")).not.toBeNull();

    // 运行时约定：改作新消息的回显按 steer_injected 交代（不再多一条 user_message）
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_injected", content: "引导丙" },
    });
    expect(steerCoordinator.isEmpty("s1")).toBe(true);

    // 那一轮答复流式 + 收口：预建流被收走，丙只出现一次、答复在其后
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "丙的答复" } } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Complete", usage: null },
    });
    await vi.waitFor(() => {
      expect(streamStore.getState("s1")).toBeNull();
    });
    const flats = commitFlats();
    const guideCommit = flats.find((f) => f.includes("引导丙"));
    expect(guideCommit).toBeDefined();
    // 恰一次：引导丙只在回合收尾那一次提交里出现（改发轮的提交只有答复）
    expect(flats.filter((f) => f.includes("引导丙"))).toHaveLength(1);
    expect(guideCommit!.indexOf("主回合答复")).toBeGreaterThan(0);
    expect(guideCommit!.indexOf("引导丙")).toBeGreaterThan(guideCommit!.indexOf("主回合答复"));
    const answerCommit = flats[flats.length - 1];
    expect(answerCommit).toContain("丙的答复");
    expect(answerCommit).not.toContain("引导丙");
  });

  it("收口改发（残留已投引擎）的回显：认领不了也不吃掉队首——下一条引导照常投递、提交", async () => {
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "回复1段" } } as never);
    // 引导乙已交给引擎（停在 pi 队列，收口时被运行时改作新消息）；引导丙还没投
    steerCoordinator.stage("s1", "引导乙", undefined, CTX, true);
    steerCoordinator.stage("s1", "引导丙", undefined, CTX, false);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Complete", usage: null },
    });
    // 队首（乙，已投）不重复投；leftover 提交乙并消费，丙留在队列等下一轮闸门
    expect(steerCoordinator.textsOf("s1")).toEqual(["引导丙"]);

    // 乙改作新消息的回显到达：乙的条目早已消费——不得吃掉丙（改前：无匹配
    // 兜底删队首，丙凭空消失、永远没人投）
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_injected", content: "引导乙" },
    });
    expect(steerCoordinator.textsOf("s1")).toEqual(["引导丙"]);

    // 乙那轮答复收口：闸门投丙、leftover 提交丙（先乙后丙，按先后）
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "乙的答复" } } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Complete", usage: null },
    });
    await vi.waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("steer_chat", expect.objectContaining({
        sessionId: "s1",
        message: "引导丙",
      }));
    });
    const flats = commitFlats();
    expect(flats[0]).toContain("引导乙");
    expect(flats[0]).not.toContain("引导丙");
    const followUpCommit = flats[flats.length - 1];
    expect(followUpCommit).toContain("乙的答复");
    expect(followUpCommit.indexOf("引导丙")).toBeGreaterThan(followUpCommit.indexOf("乙的答复"));
    expect(steerCoordinator.isEmpty("s1")).toBe(true);
  });

  it("后端自己交给引擎的话被改作新消息（本页待发送区里没有它、也没有流）：回显到达时先把它画成本轮的用户消息，回复接在后面", async () => {
    // 人在看板上给执行中的步骤「推进」、主智能体让引擎给某一步补话——话是后端直接交给引擎的，
    // 本页面的待发送区里没有它。上一轮收口：流被收走。
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "上一轮答复" } } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Complete", usage: null },
    });
    await vi.waitFor(() => {
      expect(streamStore.getState("s1")).toBeNull();
    });
    expect(steerCoordinator.isEmpty("s1")).toBe(true);

    // 运行时把它改作一条新消息发出，回显按 steer_injected 到达：页面上先有这句话的用户气泡
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "steer_injected", content: "补的话" },
    });
    expect(steerCoordinator.isEmpty("s1")).toBe(true);
    expect(streamStore.getState("s1")?.pendingUserMessage).toBe("补的话");

    // 这一轮答复、收口：提交里有这句话和它的答复，先后对
    streamStore.push("s1", { session_id: "s1", event_type: "text_delta", data: { kind: "text_delta", delta: "对补的话的答复" } } as never);
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "turn_complete", reason: "Complete", usage: null },
    });
    await vi.waitFor(() => {
      expect(streamStore.getState("s1")).toBeNull();
    });
    const flats = commitFlats();
    const last = flats[flats.length - 1];
    expect(last).toContain("补的话");
    expect(last.indexOf("对补的话的答复")).toBeGreaterThan(last.indexOf("补的话"));
  });
});

// v0.10.0 需求6-A：思考档位按会话记——事件管线这一半（显示值那一半见 chat-core/use-thinking-level.test.tsx）。
describe("v0.10.0 需求6-A：思考档位事件只认正在查看的会话", () => {
  let deps: ReturnType<typeof makeDeps>;
  let stop: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    steerCoordinator.clearAll();
    deps = makeDeps();
    stop = startAgentEventPipeline(deps as never);
    streamStore.start("s1", "用户问题");
  });

  afterEach(() => {
    stop?.();
    streamStore.drop("s1");
    streamStore.drop("s2");
  });

  it("CU-10h 后台会话（s2）起进程时报的档位不改当前会话（s1）的显示值；s1 自己的才改", () => {
    emit({
      agent_id: "jishu-self",
      session_id: "s2",
      data: { kind: "thinking_level_changed", level: "max" },
    });
    expect(deps.setLiveThinkingLevel).not.toHaveBeenCalled();
    emit({
      agent_id: "jishu-self",
      session_id: "s1",
      data: { kind: "thinking_level_changed", level: "high" },
    });
    expect(deps.setLiveThinkingLevel).toHaveBeenCalledTimes(1);
    expect(deps.setLiveThinkingLevel).toHaveBeenCalledWith("high");
  });
});
