import { describe, expect, it } from "vitest";

import { streamStore } from "./use-stream-store";
import type { SessionNotice, StreamChunk } from "@/types";

function chunk(data: StreamChunk["data"]): StreamChunk {
  return {
    session_id: "session-interaction",
    event_type: data.kind,
    data,
  };
}

describe("streamStore live-only divider", () => {
  it("keeps the plan-turn divider off the content array so steer indexes stay true", () => {
    const sessionId = "session-live-divider";
    streamStore.drop(sessionId);

    const divider = {
      ...chunk({ kind: "phase_divider", phase: "task_plan", title: "正在出方案…" }),
      session_id: sessionId,
    } satisfies StreamChunk;
    expect(streamStore.pushTracked(sessionId, divider)).toBe(true);
    expect(streamStore.getState(sessionId)?.liveDivider).toEqual({ phase: "task_plan", title: "正在出方案…" });
    expect(streamStore.getState(sessionId)?.content).toEqual([]);
    // 同一条重复到达：只留最新，内容数组还是空的。
    streamStore.pushTracked(sessionId, {
      ...chunk({ kind: "phase_divider", phase: "task_plan", title: "正在调整方案…" }),
      session_id: sessionId,
    });
    expect(streamStore.getState(sessionId)?.liveDivider?.title).toBe("正在调整方案…");
    expect(streamStore.getState(sessionId)?.content).toEqual([]);

    // 人在这一刻补一句话：内容数组还是空的，引导记在位置 0（不是被分隔线顶出来的 1）。
    streamStore.pushTracked(sessionId, {
      ...chunk({ kind: "steer_injected", content: "顺便把注册页也改了" }),
      session_id: sessionId,
    });
    expect(streamStore.getState(sessionId)?.steerSplits).toEqual([0]);

    streamStore.drop(sessionId);
  });
});

describe("streamStore interaction requests", () => {
  it("records extension UI interaction responses at the request position", () => {
    streamStore.drop("session-interaction");
    streamStore.start("session-interaction", "plan a deployment");

    streamStore.push(
      "session-interaction",
      chunk({
      kind: "text_delta",
      delta: "What kind of workload is this?",
      }),
    );
    streamStore.push(
      "session-interaction",
      chunk({
      kind: "interaction_request",
      request_id: "req-1",
      prompt: "Choose workload type",
      options: [],
      allow_multiple: false,
      allow_custom_text: true,
      required: true,
      }),
    );

    expect(
      streamStore.recordInteractionResponse(
      "session-interaction",
      "req-1",
      "Stateful worker service",
      ),
    ).toBe(true);

    streamStore.push(
      "session-interaction",
      chunk({
      kind: "tool_use_result",
      call_id: "call-1",
      output: "Stateful worker service",
      is_error: false,
      }),
    );
    streamStore.push(
      "session-interaction",
      chunk({
      kind: "text_delta",
      delta: " Use a StatefulSet.",
      }),
    );

    expect(
      streamStore.getState("session-interaction")?.interactionSplits,
    ).toEqual([
      {
        requestId: "req-1",
        index: 1,
        text: "Stateful worker service",
        prompt: "Choose workload type",
        options: [],
        origin: undefined,
        selectedOptions: [],
      },
    ]);

    streamStore.drop("session-interaction");
  });

  it("starts continuations for phase dividers and interactions only", () => {
    const sessionId = "session-continuation";
    streamStore.drop(sessionId);

    const divider = {
      ...chunk({ kind: "phase_divider", phase: "plan", title: "流程规划" }),
      session_id: sessionId,
    } satisfies StreamChunk;
    expect(streamStore.pushTracked(sessionId, divider)).toBe(true);
    expect(streamStore.getState(sessionId)?.content).toEqual([
      { type: "phase_divider", phase: "plan", title: "流程规划" },
    ]);

    expect(streamStore.pushTracked(sessionId, divider)).toBe(true);
    expect(streamStore.getState(sessionId)?.content).toHaveLength(1);
    streamStore.drop(sessionId);

    const completionData = {
      kind: "turn_complete",
      reason: "Complete",
      usage: null,
    } satisfies StreamChunk["data"];
    const completion = {
      ...chunk(completionData),
      session_id: sessionId,
    } satisfies StreamChunk;
    expect(streamStore.pushTracked(sessionId, completion)).toBe(false);
    expect(streamStore.getState(sessionId)).toBeNull();

    const interaction = {
      ...chunk({
        kind: "interaction_request",
        request_id: "gate-1",
        prompt: "是否进入规划？",
        options: [],
        allow_multiple: false,
        allow_custom_text: true,
        required: true,
      }),
      session_id: sessionId,
    } satisfies StreamChunk;
    expect(streamStore.pushTracked(sessionId, interaction)).toBe(true);
    expect(
      streamStore.getState(sessionId)?.interactionSplits[0]?.requestId,
    ).toBe("gate-1");
    streamStore.drop(sessionId);
  });

  it("rolls back an optimistic interaction response", () => {
    const sessionId = "session-rollback";
    streamStore.drop(sessionId);
    streamStore.start(sessionId, null);
    streamStore.push(sessionId, {
      ...chunk({
        kind: "interaction_request",
        request_id: "req-rollback",
        prompt: "继续吗？",
        options: [],
        allow_multiple: false,
        allow_custom_text: true,
        required: true,
      }),
      session_id: sessionId,
    });

    const checkpoint = streamStore.recordInteractionResponseWithCheckpoint(
      sessionId,
      "req-rollback",
      "继续",
    );
    expect(streamStore.getState(sessionId)?.interactionSplits[0]?.text).toBe(
      "继续",
    );
    expect(streamStore.rollbackInteractionResponse(checkpoint)).toBe(true);
    expect(
      streamStore.getState(sessionId)?.interactionSplits[0]?.text,
    ).toBeNull();
    streamStore.drop(sessionId);
  });
});

describe("getStreamingIds（v0.9.3 测试期修复：别名展开）", () => {
  it("流式状态的键与其别名（真实 session id）都在集合中——列表行整轮可匹配", () => {
    const pendingId = "pending-abc";
    const realId = "pi-real-session-id-1234";
    streamStore.start(pendingId, "hi");
    // session_resolved 路径：resolvedId 记录 + aliases 登记真实 id → 键。
    streamStore.push(pendingId, {
      agent_id: "jishu-self",
      session_id: pendingId,
      data: { kind: "session_resolved", session_id: realId },
    } as never);
    const ids = streamStore.getStreamingIds();
    expect(ids).toContain(pendingId);
    expect(ids).toContain(realId);
    // 结束后两者都不在。
    streamStore.end(pendingId);
    const after = streamStore.getStreamingIds();
    expect(after).not.toContain(pendingId);
    expect(after).not.toContain(realId);
    streamStore.drop(pendingId);
  });
});

describe("v0.9.5 需求2 测试期：复用连接回合的阶段升级（resolvedOnce 跨回合记忆）", () => {
  it("曾 session_resolved 的会话：后续回合 markPromptAccepted 直入③（思考中），不再永显②「正在赶来」", () => {
    const pendingId = "pending-reuse-001";
    const realId = "pi-reuse-real-session-id-01";
    // 第一回合：spawn → session_resolved（真实 id 经 push 登记别名与 resolvedOnce）→ 结束 drop。
    streamStore.start(pendingId, "第一条");
    streamStore.push(pendingId, {
      agent_id: "jishu-self",
      session_id: pendingId,
      data: { kind: "session_resolved", session_id: realId },
    } as never);
    expect(streamStore.getState(pendingId)?.sessionResolved).toBe(true);
    streamStore.drop(pendingId);

    // 第二回合（复用进程：连接只解析一次，不会再发 session_resolved）——
    // 模型流挂死/首响应慢时，受理确认即应升级③，而非停在②。
    streamStore.start(realId, "继续");
    expect(streamStore.getState(realId)?.sessionResolved).toBe(false); // start 重置
    streamStore.markPromptAccepted(realId);
    const state = streamStore.getState(realId);
    expect(state?.promptAccepted).toBe(true);
    expect(state?.sessionResolved).toBe(true);
    expect(state?.hasReceivedEvent).toBe(true);
    streamStore.drop(realId);
  });

  it("全新会话（从未解析过）：markPromptAccepted 保持②——spawn 期间 IPC 早返回，等权威 session_resolved", () => {
    const pendingId = "pending-fresh-never-resolved";
    streamStore.start(pendingId, "首条");
    streamStore.markPromptAccepted(pendingId);
    const state = streamStore.getState(pendingId);
    expect(state?.promptAccepted).toBe(true);
    expect(state?.sessionResolved).toBe(false);
    expect(state?.hasReceivedEvent).toBe(false);
    streamStore.drop(pendingId);
  });
});

// v0.9.5 需求2 测试期修复（会话 01a0ed19 实证）：回合令牌（turnToken）——
// 停止幂等的判别依据。同回合（同 start）令牌稳定（push 透传不换），新回合
//（新 start）必换新令牌；替代旧 10s 墙钟时间窗（窗口过期后同一滞留流再次
// 本地提交 = spawn 期停止后用户消息重复渲染的根因）。
describe("streamStore turnToken（停止幂等的回合令牌）", () => {
  it("同回合：push 逐字段重建不换令牌；新回合（重新 start）必换新令牌", () => {
    const sid = "session-turn-token";
    streamStore.drop(sid);
    streamStore.start(sid, "首条");
    const token1 = streamStore.getState(sid)!.turnToken;

    streamStore.push(sid, chunk({
      kind: "text_delta",
      delta: "部分回复",
    }));
    expect(streamStore.getState(sid)!.turnToken).toBe(token1);

    streamStore.push(sid, chunk({
      kind: "tool_use_start",
      call_id: "call-1",
      tool: "read",
      input: {},
    }));
    expect(streamStore.getState(sid)!.turnToken).toBe(token1);

    // 停止后重发（新回合）：新令牌 → 幂等标记（旧令牌）自动失配放行。
    streamStore.start(sid, "第二条");
    const token2 = streamStore.getState(sid)!.turnToken;
    expect(token2).not.toBe(token1);
    streamStore.drop(sid);
  });

  it("别名解析后（pending → 真实 id）令牌同源：两键读到同一令牌", () => {
    const pendingId = "pending-turn-token";
    const realId = "real-turn-token";
    streamStore.drop(pendingId);
    streamStore.start(pendingId, "首条");
    streamStore.push(pendingId, {
      session_id: pendingId,
      event_type: "session_resolved",
      data: { kind: "session_resolved", session_id: realId },
    } as never);
    const viaPending = streamStore.getState(pendingId)!.turnToken;
    const viaReal = streamStore.getState(realId)!.turnToken;
    expect(viaPending).toBe(viaReal);
    streamStore.drop(pendingId);
  });
});

describe("v0.9.8 需求9-①：auto_retry 成功结束翻转失败卡（重试成功算作成功）", () => {
  const SID = "session-retry-flip";
  const retryEnd = (success: boolean, final_error?: string) =>
    chunk({
      kind: "auto_retry_status",
      active: false,
      attempt: 2,
      max_attempts: 5,
      delay_ms: 0,
      error_message: "",
      success,
      ...(final_error ? { final_error } : {}),
    });

  it("U1a: 成功结束——本轮 error 态工具标 retriedSuccess（渲染层归 success+已重试徽标）", () => {
    streamStore.drop(SID);
    streamStore.start(SID, "run");
    streamStore.push(SID, chunk({ kind: "tool_use_start", call_id: "call-f1", tool: "bash", input: { command: "a" } }));
    streamStore.push(SID, chunk({ kind: "tool_use_result", call_id: "call-f1", output: "boom", is_error: true }));
    streamStore.push(SID, retryEnd(true));

    const tools = streamStore.getState(SID)!.tools;
    expect(tools[0].isError).toBe(true);
    expect(tools[0].retriedSuccess).toBe(true);
  });

  it("重试耗尽（success=false）不翻转——真失败保持红框", () => {
    streamStore.drop(SID);
    streamStore.start(SID, "run");
    streamStore.push(SID, chunk({ kind: "tool_use_start", call_id: "call-f2", tool: "bash", input: { command: "b" } }));
    streamStore.push(SID, chunk({ kind: "tool_use_result", call_id: "call-f2", output: "boom", is_error: true }));
    streamStore.push(SID, retryEnd(false, "exhausted"));

    const tools = streamStore.getState(SID)!.tools;
    expect(tools[0].isError).toBe(true);
    expect(tools[0].retriedSuccess).toBeUndefined();
  });
});

describe("v0.10.1 需求1 C-6：重试要等多久留在流状态里（横幅和状态点靠它写秒数）", () => {
  const SID = "session-retry-delay";
  const start = (attempt: number, delay_ms: number) =>
    chunk({
      kind: "auto_retry_status",
      active: true,
      attempt,
      max_attempts: 10,
      delay_ms,
      error_message: '429: {"code":"1302","message":"并发数过高"}',
      success: false,
    });

  it("auto_retry_status 的 delay_ms 原样留在 autoRetry.delayMs；后一次覆盖前一次", () => {
    streamStore.drop(SID);
    streamStore.start(SID, "run");
    streamStore.push(SID, start(1, 2000));
    expect(streamStore.getState(SID)!.autoRetry?.delayMs).toBe(2000);
    streamStore.push(SID, start(2, 4000));
    expect(streamStore.getState(SID)!.autoRetry).toMatchObject({ attempt: 2, maxAttempts: 10, delayMs: 4000 });
  });

  it("重试结束（成功或耗尽）autoRetry 清空", () => {
    streamStore.drop(SID);
    streamStore.start(SID, "run");
    streamStore.push(SID, start(1, 2000));
    streamStore.push(
      SID,
      chunk({ kind: "auto_retry_status", active: false, attempt: 1, max_attempts: 10, delay_ms: 0, error_message: "", success: true }),
    );
    expect(streamStore.getState(SID)!.autoRetry).toBeNull();
    streamStore.push(SID, start(2, 4000));
    streamStore.push(
      SID,
      chunk({
        kind: "auto_retry_status",
        active: false,
        attempt: 10,
        max_attempts: 10,
        delay_ms: 0,
        error_message: "",
        success: false,
        final_error: "429: still limited",
      }),
    );
    expect(streamStore.getState(SID)!.autoRetry).toBeNull();
    expect(streamStore.getState(SID)!.retryFailed).toMatchObject({ attempt: 10, finalError: "429: still limited" });
  });
});

describe("v0.9.8 需求19-B：drop 保留 alias（pi 死亡终局事件必达）", () => {
  it("首次停止 drop 后 alias 保留——pi 死亡 turn_complete(Error) 按注册键（pending）可达重建流", () => {
    const pendingId = "pending-req19-abort";
    const realId = "01a20357-req19-7144-b7b0";
    streamStore.drop(pendingId);
    streamStore.drop(realId);

    // ① 首发挂 pending 键；连接建立登记 alias（pending↔真实 id）。
    streamStore.start(pendingId, "复测窗口期停止");
    streamStore.alias(pendingId, realId);
    // ② 首次停止收口 drop（经 canonical 解析删流条目）——alias 必须保留
    //    （修前此处连 alias 清掉，后续键失联）。
    streamStore.drop(realId);
    expect(streamStore.getState(realId)).toBeNull();
    // ③ 再发验证：流重建（canonical(realId) 经 alias 仍解析到 pending 键）。
    streamStore.start(realId, "再发验证");
    expect(streamStore.getState(pendingId)).not.toBeNull();
    // ④ pi 死亡：turn_complete(Error) 按连接注册键（pending）到达——必须被
    //    接收而非拒收（lifecycle-only 无流拒绝只对「真的无流」成立）。
    const terminal = {
      ...chunk({ kind: "turn_complete", reason: "Error", usage: null }),
      session_id: pendingId,
    } satisfies StreamChunk;
    expect(streamStore.pushTracked(pendingId, terminal)).toBe(true);
    streamStore.drop(realId);
  });

  it("getStreamingIds 别名展开在 alias 保留语义下仍只含流式中的会话", () => {
    const pendingId = "pending-req19-idle";
    const realId = "01a-idle-req19";
    streamStore.drop(pendingId);
    streamStore.drop(realId);
    streamStore.alias(pendingId, realId);
    // 无流条目 → 两键都不在流式集合（保留 alias 不产生幽灵「处理中」）。
    const ids = streamStore.getStreamingIds();
    expect(ids).not.toContain(pendingId);
    expect(ids).not.toContain(realId);
  });
});

describe("v0.9.8 评审修复轮 R1-3：直播重试翻绿是派生态（每次重算）", () => {
  const SID = "session-retry-live";
  const start = (callId: string) =>
    chunk({ kind: "tool_use_start", call_id: callId, tool: "bash", input: {} });
  const result = (callId: string, isError: boolean) =>
    chunk({ kind: "tool_use_result", call_id: callId, output: isError ? "boom" : "ok", is_error: isError });

  it("重跑还在运行时旧失败卡不翻绿；重跑失败仍不翻", () => {
    streamStore.drop(SID);
    streamStore.start(SID, "run");
    streamStore.push(SID, start("c1"));
    streamStore.push(SID, result("c1", true));
    streamStore.push(SID, start("c2")); // 同名重跑，尚无结果
    // 别的工具出结果触发重算（修前：运行中的 c2 被折算成成功 → c1 提前翻绿）。
    streamStore.push(SID, chunk({ kind: "tool_use_start", call_id: "r1", tool: "Read", input: {} }));
    streamStore.push(SID, result("r1", false));
    expect(streamStore.getState(SID)!.tools.find((t) => t.id === "c1")!.retriedSuccess).toBeFalsy();
    // 重跑最终失败——c1 依旧不翻（修前此刻已是翻绿且不回红）。
    streamStore.push(SID, result("c2", true));
    expect(streamStore.getState(SID)!.tools.find((t) => t.id === "c1")!.retriedSuccess).toBeFalsy();
    streamStore.drop(SID);
  });

  it("重跑成功才翻绿", () => {
    streamStore.drop(SID);
    streamStore.start(SID, "run");
    streamStore.push(SID, start("c1"));
    streamStore.push(SID, result("c1", true));
    streamStore.push(SID, start("c2"));
    streamStore.push(SID, result("c2", false));
    expect(streamStore.getState(SID)!.tools.find((t) => t.id === "c1")!.retriedSuccess).toBe(true);
    streamStore.drop(SID);
  });

  it("auto_retry 来源的翻绿不参与逐张重算（后续工具结果不会把它撤回）", () => {
    streamStore.drop(SID);
    streamStore.start(SID, "run");
    streamStore.push(SID, start("c1"));
    streamStore.push(SID, result("c1", true));
    streamStore.push(SID, chunk({
      kind: "auto_retry_status", active: false, attempt: 2, max_attempts: 5, delay_ms: 0,
      error_message: "", success: true,
    }));
    streamStore.push(SID, chunk({ kind: "tool_use_start", call_id: "r1", tool: "Read", input: {} }));
    streamStore.push(SID, result("r1", false));
    const tool = streamStore.getState(SID)!.tools.find((t) => t.id === "c1")!;
    expect(tool.retriedSuccess).toBe(true);
    expect(tool.retriedByAutoRetry).toBe(true);
    streamStore.drop(SID);
  });
});

// ── v0.9.8 评审修复轮 R2（S 域）────────────────────────────────────────────

describe("评审修复轮 R2：流的扩展命令标记（C1）", () => {
  it("S1-U6 扩展命令起的流带标记，推入事件后保留；普通流不带", () => {
    const sid = "session-extension-command";
    streamStore.start(sid, "/todos", [], { extensionCommand: true });
    expect(streamStore.getState(sid)?.extensionCommand).toBe(true);
    streamStore.push(sid, chunk({ kind: "phase_divider", phase: "review", title: "评审确认" }));
    expect(streamStore.getState(sid)?.extensionCommand).toBe(true);
    streamStore.drop(sid);

    streamStore.start(sid, "普通消息");
    expect(streamStore.getState(sid)?.extensionCommand).toBe(false);
    streamStore.drop(sid);
  });
});

describe("评审修复轮 R2：会话删除后流存储不再记得它", () => {
  it("S14-U1 forgetSession 清掉该对话全部身份键上的别名、连接记忆与进程世代", () => {
    const pendingId = "pending-forget-001";
    const realId = "pi-forget-real-session-id-01";
    streamStore.start(pendingId, "第一条");
    streamStore.push(pendingId, {
      agent_id: "jishu-self",
      session_id: pendingId,
      data: { kind: "session_resolved", session_id: realId },
    } as never);
    streamStore.noteProcess(pendingId, 4242);
    streamStore.push(pendingId, chunk({ kind: "phase_divider", phase: "review", title: "评审确认" }));
    // 回合结束的计数（接流前对号用）记在这个对话的全部身份键上
    streamStore.push(pendingId, chunk({ kind: "turn_complete", reason: "Stop", usage: null }));
    expect(streamStore.turnEndSerial(realId)).toBe(1);
    streamStore.drop(pendingId);
    // 删除前：别名与连接记忆都在（需求19-B：drop 不清）
    expect(new Set(streamStore.identityKeys(pendingId))).toEqual(new Set([pendingId, realId]));

    streamStore.forgetSession(realId);

    // 回合结束的计数也一并清掉（收口批二轮评审：漏清的话同号重建的会话会带着旧计数）
    expect(streamStore.turnEndSerial(realId)).toBe(0);
    expect(streamStore.turnEndSerial(pendingId)).toBe(0);

    // 两个身份键互不再关联
    expect(streamStore.identityKeys(pendingId)).toEqual([pendingId]);
    expect(streamStore.identityKeys(realId)).toEqual([realId]);
    // 连接记忆已清：重新起流后受理确认不再凭旧记忆直升「思考中」
    streamStore.start(realId, "删除后同名的新会话");
    streamStore.markPromptAccepted(realId);
    expect(streamStore.getState(realId)?.sessionResolved).toBe(false);
    streamStore.drop(realId);
  });
});

describe("v0.10.0（2026-12-01 公司实测）：接上进行中的回合——打开一个后台发起、还在跑的会话", () => {
  const SID = "session-attach-running";

  it("流一建立就是「进行中、已连上」：列表行显示在跑、页面不显示「正在赶来」；用户消息不重复提交", () => {
    streamStore.drop(SID);
    expect(streamStore.hasState(SID)).toBe(false);

    streamStore.attachRunning(SID);

    const state = streamStore.getState(SID);
    expect(state?.isStreaming).toBe(true);
    expect(state?.pendingUserMessage).toBeNull();
    expect(state?.committedUserMessage).toBe(true);
    // 已受理 + 已连上 + 已有事件：阶段判定走「思考中」，不走「智能体正在赶来」
    expect(state?.promptAccepted).toBe(true);
    expect(state?.sessionResolved).toBe(true);
    expect(state?.hasReceivedEvent).toBe(true);
    expect(streamStore.getStreamingIds()).toContain(SID);
    streamStore.drop(SID);
  });

  it("接上之后它的事件进这条流；回合结束就停", () => {
    streamStore.drop(SID);
    streamStore.attachRunning(SID);
    // 命令回来了：工具事件进这条流（直播卡片接着更新）
    expect(streamStore.pushTracked(SID, chunk({ kind: "tool_use_start", call_id: "call-1", tool: "bash", input: { command: "mvn test" } }))).toBe(true);
    streamStore.pushTracked(SID, chunk({ kind: "text_delta", delta: "两条命令都跑完了" }));
    expect(streamStore.getState(SID)?.tools[0]?.id).toBe("call-1");
    expect(streamStore.getState(SID)?.text).toBe("两条命令都跑完了");
    streamStore.end(SID);
    expect(streamStore.isStreaming(SID)).toBe(false);
    streamStore.drop(SID);
  });
});

// v0.10.0 需求12：命令行方式第二轮起按停止停不了——停止时报的是第一轮的临时号。
describe("streamStore 停止时要报的号（abortKey）", () => {
  const PENDING = "pending-1796490261056";
  const REAL = "14ac27de-8503-454d-ad98-f87467ee8d32";

  it("第一轮：报的就是这一轮发出去的临时号", () => {
    streamStore.drop(PENDING);
    streamStore.drop(REAL);
    streamStore.start(PENDING, "第一句");
    expect(streamStore.getState(PENDING)?.abortKey).toBe(PENDING);
    streamStore.drop(PENDING);
  });

  it("第二轮起：会话解析成真实号之后，报的是这一轮传进来的真实号；状态仍归在同一个规范键下", () => {
    streamStore.drop(PENDING);
    streamStore.drop(REAL);
    // 第一轮以临时号发出，后端解析出真实号：管线把真实号挂成别名
    streamStore.start(PENDING, "第一句");
    streamStore.alias(PENDING, REAL);
    streamStore.push(PENDING, { ...chunk({ kind: "text_delta", delta: "收到" }), session_id: REAL });
    streamStore.end(PENDING);
    // 第二轮：输入框传进来的是真实号（这一轮也以真实号发给后端）
    streamStore.start(REAL, "第二句");
    expect(streamStore.getState(REAL)?.abortKey).toBe(REAL);
    // 状态还是同一条：按临时号读和按真实号读到的是同一个对象，真实号上发来的事件进这条流
    expect(streamStore.getState(PENDING)).toBe(streamStore.getState(REAL));
    streamStore.push(REAL, { ...chunk({ kind: "text_delta", delta: "收到啦" }), session_id: REAL });
    expect(streamStore.getState(PENDING)?.text).toBe("收到啦");
    // 回合结束再来一轮：还是这一轮传进来的号
    streamStore.end(REAL);
    streamStore.start(REAL, "第三句");
    expect(streamStore.getState(REAL)?.abortKey).toBe(REAL);
    streamStore.drop(PENDING);
  });

  it("重来一遍：第一轮仍在进行时按临时号读到的还是临时号（别名不改写进行中那一轮的号）", () => {
    streamStore.drop(PENDING);
    streamStore.drop(REAL);
    streamStore.start(PENDING, "第一句");
    streamStore.alias(PENDING, REAL);
    expect(streamStore.getState(REAL)?.abortKey).toBe(PENDING);
    streamStore.drop(PENDING);
  });
});

/** v0.10.1 需求1 D11 甲：四类提示（缓存未命中 / 保温花费 / 压缩花费 / 推理丢失）在直播流里怎么落。
 *  数字是真引擎录下来的那几次（探针 notices 场景）。 */
describe("streamStore session notices（v0.10.1 需求1 D11 甲）", () => {
  const SID = "session-notices";
  const notice = (notice: SessionNotice): StreamChunk => ({ ...chunk({ kind: "notice", notice }), session_id: SID });
  const divider = (title: string): StreamChunk => ({
    ...chunk({ kind: "phase_divider", phase: "compaction", title }),
    session_id: SID,
  });

  it("提示接在流的内容后面；连着的两次保温合成一条（钱累加）、注解不一样的不合、别的类不合；各类各占一行", () => {
    streamStore.drop(SID);
    streamStore.start(SID, "你好");
    streamStore.push(SID, chunk({ kind: "text_delta", delta: "回复" }));
    streamStore.push(SID, notice({ kind: "cache_warming", cost: 0.05 }));
    streamStore.push(SID, notice({ kind: "cache_warming", cost: 0.05 }));
    // 保温之后紧跟另一类（注解一样都是「没有」）：不往保温上合
    streamStore.push(
      SID,
      notice({ kind: "cache_miss", tokens: 50_000, cost: 4.95, idle_ms: 1_215, model_changed: false }),
    );
    streamStore.push(SID, notice({ kind: "cache_warming", cost: 1, note: "other" }));
    streamStore.push(SID, notice({ kind: "cache_warming", cost: 0.05 }));
    expect(streamStore.getState(SID)?.content).toEqual([
      { type: "text", text: "回复" },
      { type: "notice", notice: { kind: "cache_warming", cost: 0.1 } },
      {
        type: "notice",
        notice: { kind: "cache_miss", tokens: 50_000, cost: 4.95, idle_ms: 1_215, model_changed: false },
      },
      { type: "notice", notice: { kind: "cache_warming", cost: 1, note: "other" } },
      { type: "notice", notice: { kind: "cache_warming", cost: 0.05 } },
    ]);
    // 提示之后再来正文：另起一块，不往提示上接
    streamStore.push(SID, chunk({ kind: "text_delta", delta: "继续" }));
    const after = streamStore.getState(SID)?.content ?? [];
    expect(after[after.length - 1]).toEqual({ type: "text", text: "继续" });
    streamStore.drop(SID);
  });

  it("压缩：分隔线换成「已压缩」之后，花费跟在分隔线后面", () => {
    streamStore.drop(SID);
    streamStore.pushTracked(SID, divider("上下文压缩中…"));
    streamStore.push(SID, divider("上下文已压缩"));
    streamStore.push(SID, notice({ kind: "compaction_cost", tokens: 40_024, cost: 4.0024 }));
    expect(streamStore.getState(SID)?.content).toEqual([
      { type: "phase_divider", phase: "compaction", title: "上下文已压缩" },
      { type: "notice", notice: { kind: "compaction_cost", tokens: 40_024, cost: 4.0024 } },
    ]);
    streamStore.drop(SID);
  });

  it("没有正在进行的流时提示不起流（空闲时的保温提示留给重开会话时读会话文件）", () => {
    streamStore.drop(SID);
    expect(streamStore.pushTracked(SID, notice({ kind: "cache_warming", cost: 0.0501 }))).toBe(false);
    expect(streamStore.getState(SID)).toBeNull();
  });
});
