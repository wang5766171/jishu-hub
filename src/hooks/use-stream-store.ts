import { useSyncExternalStore } from "react";
import type { ContentBlock, SessionNotice, StreamChunk } from "@/types";

type Listener = () => void;

export interface StreamToolUse {
  id: string;
  name: string;
  input: unknown;
  output?: unknown;
  isError?: boolean;
  /** v0.8.0 需求2 Phase 1：渲染意图（tool_use_start 携带，提交时随块持久化）。 */
  view?: import("@/types").ToolView;
  /** v0.9.4 需求8：tool_use_start 到达时刻（running 卡实时计时）。 */
  startedAt?: number;
  /** v0.9.4 需求8：tool_use_result 到达时刻（完成态定格总时长）。 */
  endedAt?: number;
  /** v0.9.4 需求8：最新中间输出快照（tool_execution_update，运行中展开
   * 可见——与「卡死」明确区分；完成后由 output 接替）。 */
  partialOutput?: string;
  /** v0.9.8 需求9-①：曾失败、经 pi auto_retry 成功的调用——重试成功结束时
   * 由 store 翻转（本轮已失败卡整体翻转：auto_retry 重做整个模型调用，失败
   * 尝试的卡全部被重试取代；渲染层 status 归 success + 「已重试」徽标，
   * 错误输出保留可展开）。 */
  retriedSuccess?: boolean;
  /** v0.9.8 评审修复轮 R1-3：翻绿来源 = auto_retry 整体重做（区别于「其后
   * 同名调用成功」的逐张重算）。带此标记的翻绿不参与重算撤回。 */
  retriedByAutoRetry?: boolean;
}

export interface InteractionSplit {
  requestId: string;
  index: number;
  text: string | null;
  /** Question prompt text (captured from interaction_request event). */
  prompt: string;
  /** Available options (captured from interaction_request event). */
  options: Array<{ option_id: string; label: string; description?: string | null }>;
  /** Origin label for display (e.g. "extension_ui", "acp_elicitation"). */
  origin?: string;
  /** Option ids selected by the user, captured when the response is submitted. */
  selectedOptions?: string[];
}

/**
 * Per-session streaming state.
 *
 * One entry exists per active or recently-active CLI stream. Entries are keyed
 * by the *canonical* session id (the id we used when we first started the
 * stream — usually `pending-<pid>` until a real id is known).
 *
 * `abortKey` is the id this turn was sent to the backend under (the id passed
 * to `start` for this turn), so callers can stop the stream regardless of how
 * the state is keyed. It is NOT always the canonical id: a session whose first
 * turn went out under `pending-…` sends its later turns under the real id, and
 * the backend registers each turn's process under the id that turn carried.
 */
export interface SessionStreamState {
  chunks: StreamChunk[];
  content: ContentBlock[];
  text: string;
  thinking: string;
  error: string;
  tools: StreamToolUse[];
  /** v0.9.4 需求10：首个 pi 内容事件是否已到达（区分「智能体连接中」与
   * 「等待模型响应」两阶段的状态文案）。start/drop 重置。 */
  hasReceivedEvent: boolean;
  /** v0.9.4 需求12 测试期：send_message 已受理（IPC 返回）——②「正在赶来」
   * 仅在 spawn 期间（send 未确认）显示；复用进程场景模型首响应慢（20-40s）
   * 应显示③「思考中」而非误导性的「正在赶来」（用户实测）。 */
  promptAccepted: boolean;
  /** v0.9.4 需求12 测试期修复（用户实测切模型卡②）：session_resolved 已到
   * （resume attach 完成 = 连接真正建立）——②→③ 的权威切换信号。切模型后
   * 回收重拉耗时 40s+，send_message IPC 返回过早（新进程尚在 spawn）。 */
  sessionResolved: boolean;
  pendingUserMessage: string | null;
  /** v0.9.0 需求3 方案 C：本条消息的工具插件 id 快照（compose 时前端已知，
   * 与 pendingUserMessage 并行；文本标记方案已废弃，不再从文本解析）。 */
  pendingToolIds: string[];
  /** Real session id if a `session_resolved` event was seen. */
  resolvedId: string | null;
  /** Id to pass to `abort_chat` (matches what the backend tracks). */
  abortKey: string;
  /** True while the stream is open; flips to false on turn_complete. */
  isStreaming: boolean;
  /**
   * Content-array indices at which a steer (user message) was injected
   * mid-turn. Each entry is `content.length` captured when the steer marker
   * arrived, i.e. the start index of the next assistant segment. Populated
   * only for tool-bearing turns where Pi folds the steer's reply into the
   * same turn; turn_complete splits `content` at these indices and
   * interleaves the queued steers between the segments to match the JSONL
   * order. Reset on start/drop.
   */
  steerSplits: number[];
  /**
   * Text of each steer (user message) injected mid-turn, parallel to
   * `steerSplits`. Populated from the steer marker's content so the live
   * streaming view can render the guide inline between assistant segments
   * (matching the final committed order) rather than pinned at the bottom.
   * Reset on start/drop.
   */
  steerTexts: string[];
  /**
   * Extension UI interaction answers inserted mid-turn. The index is captured
   * when Pi emits `extension_ui_request`; the text is filled when the user
   * responds via `extension_ui_response`.
   */
  interactionSplits: InteractionSplit[];
  /** v0.9.1 需求14：自动重试进行态（pi auto_retry_start）——「第 N/M 次
   * 重试中（原因）」；重试成功（end success）清除。
   * v0.10.1 需求1 C-6：多留一份 delayMs——引擎这次要等多久，横幅和状态点据此写「N 秒后重试」。 */
  autoRetry: {
    attempt: number;
    maxAttempts: number;
    errorMessage: string;
    delayMs: number;
  } | null;
  /** v0.9.1 需求14：重试耗尽的最终失败（end success=false + finalError）——
   * 保留至下一轮开始（emptyState 重置），页面显性展示最终失败原因。 */
  retryFailed: { attempt: number; finalError: string } | null;
  /** v0.9.8 需求7 补充轮：压缩开始时刻（毫秒时间戳）——「上下文压缩中…」分隔
   *  线到达时记下，终态标题（已压缩/已取消/失败）到达时清零；界面据此显示
   *  已用时间。不在压缩中为 null。 */
  compactionStartedAt: number | null;
  /** v0.10.0 需求2 装包后第七轮反馈第 2 条：只在直播期间存在的分隔线（出方案轮次开头的「正在出方案…」）。
   *  单独记、不进 `content`：`content` 的下标被 `steerSplits` / `interactionSplits` 引用着，多一块全偏一位
   *  （人在出方案时补一句话，提交顺序就反了）。直播区画它，流一撤就没；回合提交时自然不留。 */
  liveDivider: { phase: string; title: string } | null;
  /** 这条流里最近一条开始回答的助手消息用的渠道 / 模型（`reply_model` 事件到的时刻记下）。会话头右上角
   *  只读的模型名直播时读它；回合收口时写进提交的助手消息，和从会话文件读出来的一样带得上。 */
  replyModel: import("@/types").ReplyModel | null;
  /** v0.9.5 需求2 测试期修复（会话 01a0ed19 实证）：回合令牌——每次 start()
   *  铸造新值（模块级递增），push 逐字段重建时透传。停止幂等的判别依据：
   *  abortLocalCommitRef 记录「已本地提交的回合令牌」，同令牌（同回合）
   *  重复点停止永久跳过重复提交（替代旧 10s 墙钟时间窗——窗口过期后
   *  同一滞留流再次提交 = 「停止后消息重复渲染」根因）；新回合（新
   *  start）令牌不同，自动放行，无需任何清理配合。 */
  turnToken: number;
  /** v0.9.8 评审修复轮 R2（C1）：这条流是一条**扩展命令**起的——引擎立即
   *  执行它，不落用户消息、不起回合（与 pi 原生 TUI 一致）。流上的用户消息
   *  永不提交为气泡：回合以 `Handled` 结束时整条流丢弃，以中止收场时也只
   *  收口、不留用户消息。 */
  extensionCommand: boolean;
  /** v0.9.8 评审修复轮 R2：这条流上有一个在途的回合——它的用户消息已经另行提交进
   *  缓存（自动发送暂存消息、引导补发、编辑重发、引导回复的指示流），流本身只是在
   *  等回复。三处「纯压缩流」判据（压缩结束收口、压缩中停止、乐观分隔线回滚）原先
   *  拿「没有待发的用户消息」当判据，会把这种流误认成纯压缩流：回合开头的自动压缩
   *  一结束就把流丢掉、再发下一条。 */
  committedUserMessage: boolean;
  /** v0.10.3 需求2 批次07：这条流是「机枢代送的回合」（完成汇报 / 停下转告 / 排队话）——`hub-turn-started`
   *  事件到达时 `markHubTurn` 记下回合号。直播里的用户气泡据此写「机枢」角标、不给自己编辑入口；回合提交时
   *  用户消息带上 `origin: "hub"`（和读盘投影同口径）。普通回合没有。 */
  hubTurnNo?: number;
}

export interface StartStreamOptions {
  extensionCommand?: boolean;
  committedUserMessage?: boolean;
}

function emptyState(
  abortKey: string,
  pendingUserMessage: string | null,
  pendingToolIds: string[] = [],
  options: StartStreamOptions = {},
): SessionStreamState {
  return {
    chunks: [],
    content: [],
    text: "",
    thinking: "",
    error: "",
    tools: [],
    pendingUserMessage,
    pendingToolIds,
    resolvedId: null,
    abortKey,
    isStreaming: true,
    steerSplits: [],
    steerTexts: [],
    hasReceivedEvent: false,
    promptAccepted: false,
    sessionResolved: false,
    interactionSplits: [],
    autoRetry: null,
    retryFailed: null,
    compactionStartedAt: null,
    liveDivider: null,
    replyModel: null,
    turnToken: nextTurnToken++,
    extensionCommand: options.extensionCommand === true,
    committedUserMessage: options.committedUserMessage === true,
  };
}

/** v0.9.5 需求2 测试期修复：回合令牌单调源（见 SessionStreamState.turnToken）。 */
let nextTurnToken = 1;

export interface InteractionResponseCheckpoint {
  key: string;
  interactionSplits: InteractionSplit[];
}

function canStartContinuationStream(chunk: StreamChunk): boolean {
  // v0.9.6 需求1：compaction 终态 divider（已压缩/已取消/失败——Rust
  // normalize.rs 硬编码文案，与终态判定集合同步维护）不自动起流——它只
  // 可能出现在流已被 compaction_status(active=false) 终结之后，起流即
  // 「复活出无人终结的流」（灰字「上下文压缩中...」永挂的根因）。
  if (
    chunk.data.kind === "phase_divider"
    && (chunk.data as { phase?: string }).phase === "compaction"
    && COMPACTION_TERMINAL_TITLES.has((chunk.data as { title?: string }).title ?? "")
  ) {
    return false;
  }
  return chunk.data.kind === "text_delta"
    || chunk.data.kind === "thinking"
    || chunk.data.kind === "tool_use_start"
    || chunk.data.kind === "tool_use_result"
    || chunk.data.kind === "message"
    || chunk.data.kind === "phase_divider"
    || chunk.data.kind === "interaction_request"
    // v0.10.0 流式消息消失修复（原「需求4」）：后端报「用户消息进了会话」——不是从输入框发出的回合（指挥台派发、
    // 返工、推进）以它开始，流要先起来，这条消息才有地方记。
    || chunk.data.kind === "user_message";
}

/** v0.9.6 需求1：compaction 分隔线终态文案集合（与 Rust normalize.rs
 * compaction_end 三态 title 同步维护——两侧同版本发布，无跨版本兼容问题）。 */
const COMPACTION_TERMINAL_TITLES = new Set([
  "上下文已压缩",
  "上下文压缩已取消",
  "上下文压缩失败",
]);

class StreamStore {
  /** Canonical key -> state. */
  private sessions = new Map<string, SessionStreamState>();
  /** Any-id -> canonical key. */
  private aliases = new Map<string, string>();
  /** v0.9.5 需求2 测试期（会话 01a0d868 实证）：曾完成连接解析的会话 id
   *  （session_resolved 到达过；跨回合记忆，drop 不清）。复用进程的后续回合
   *  连接只解析一次、不会再发 session_resolved，
   *  markPromptAccepted 凭此记忆把已建立连接的回合直接升级③「思考中」，
   *  避免模型首响应慢/滞留时误导性显示②「正在赶来」（需求12 修过一次，
   *  后被「③权威信号=session_resolved」的测试期修复回归）。 */
  private resolvedOnce = new Set<string>();
  /** 三轮评审 C20：resolvedOnce 登记时的进程 id（连接世代）——进程死后
   *  重连（新 pid）时 markPromptAccepted 不再凭旧记忆直升③「思考中」
   *  （修前重连窗口误报阶段）；复用连接（同 pid）保持原优化。 */
  private resolvedPid = new Map<string, number>();
  /** 本回合 send 返回的进程 id（noteProcess 供给，session_resolved 到达
   *  时快照进 resolvedPid）。 */
  private currentPid = new Map<string, number>();
  /** 收口批评审 R-B P1-1：每个会话见过的「回合结束」次数（按身份键记；跨回合记忆，drop 不清）。
   *  打开会话时问后端「这一轮还在跑吗」，答案是一张快照——问和答之间这一轮可能已经结束（那时
   *  没有流，终结者进不了流）。问之前取这个号（`turnEndSerial`），答案回来时对不上就不再接。 */
  private turnEnds = new Map<string, number>();
  private listeners = new Set<Listener>();
  private flushScheduled = false;

  private canonical(sid: string): string {
    return this.aliases.get(sid) ?? sid;
  }

  /**
   * v0.9.8 需求21：一个对话的**全部身份键**（规范键、传入的 id 本身、指向它的所有别名）。
   * 同一个对话在生命周期里会换 id（临时键 → 真实 id），按会话键分区的状态可能落在其中
   * 任意一个键下——需要「这个对话的东西」时按身份取全集，不靠某个键碰巧一致。
   */
  identityKeys(sid: string | null | undefined): string[] {
    if (!sid) return [];
    const key = this.canonical(sid);
    const keys = [key, sid];
    for (const [other, target] of this.aliases) {
      if (target === key) keys.push(other);
    }
    return [...new Set(keys)];
  }

  /** 这条会话到现在为止见过几次「回合结束」（接流前取号用，见 `turnEnds`）。 */
  turnEndSerial(sid: string): number {
    let seen = 0;
    for (const key of this.identityKeys(sid)) seen = Math.max(seen, this.turnEnds.get(key) ?? 0);
    return seen;
  }

  private noteTurnEnd(sid: string): void {
    for (const key of this.identityKeys(sid)) this.turnEnds.set(key, (this.turnEnds.get(key) ?? 0) + 1);
  }

  /** Begin tracking a session that we just sent a message to. */
  start(
    canonicalId: string,
    pendingUserMessage: string | null,
    pendingToolIds: string[] = [],
    options?: StartStreamOptions,
  ): void {
    devLog("store", "start", { id: canonicalId, pending: pendingUserMessage?.slice(0, 40) ?? null });
    const key = this.canonical(canonicalId);
    // Reset the state for a new turn, even if the key already exists
    // (e.g. second message in the same session).
    // 状态归在规范键下，但停止时要报的号记**这一轮传进来的号**：它就是这一轮发给后端的 sessionId，
    // 后端按它登记这一轮的进程。命令行方式每轮单起一个进程、第二轮起请求里带的是真实会话号——
    // 记最初的临时号就对不上，后端答「这个会话号下没有活着的进程」（v0.10.0 需求12）。
    this.sessions.set(key, emptyState(canonicalId, pendingUserMessage, pendingToolIds, options));
    this.scheduleFlush();
  }

  /** Record that `otherId` refers to the same stream as `canonicalId`. */
  alias(canonicalId: string, otherId: string): void {
    devLog("store", "alias", { id: canonicalId, other: otherId });
    if (otherId === canonicalId) return;
    const key = this.canonical(canonicalId);
    this.aliases.set(otherId, key);
    this.aliases.set(canonicalId, key);
  }

  /** v0.9.4 需求12：send_message 受理确认（IPC 返回后调用）——
   *  已建立连接（本会话曾 session_resolved，复用进程路径）的回合直接
   *  升级③「思考中」；spawn 中的新连接保持②「正在赶来」等权威信号。
   *  C20：带 pid 时比对连接世代——新进程（重连）不直升，等 session_resolved。 */
  markPromptAccepted(sid: string, pid?: number): void {
    const key = this.canonical(sid);
    const prev = this.sessions.get(key);
    if (!prev || prev.promptAccepted) return;
    const rememberedPid = this.resolvedPid.get(key);
    const generationMatch =
      pid === undefined || rememberedPid === undefined || rememberedPid === pid;
    const established = !prev.sessionResolved && this.resolvedOnce.has(key) && generationMatch;
    this.sessions.set(key, {
      ...prev,
      promptAccepted: true,
      ...(established ? { sessionResolved: true, hasReceivedEvent: true } : {}),
    });
    devLog(
      "store",
      established
        ? "send 受理确认（复用连接：直入③思考中）"
        : pid !== undefined && !generationMatch
          ? "send 受理确认（新进程重连：保持②正在赶来，等 session_resolved）"
          : "send 受理确认（连接建立中，保持②正在赶来）",
      { id: sid, pid: pid ?? null, rememberedPid: rememberedPid ?? null },
    );
    this.scheduleFlush();
  }

  /** C20：登记本回合进程 id（send_message 返回的 process_id——连接世代
   *  信号；session_resolved 到达时快照进 resolvedPid）。 */
  noteProcess(sid: string, pid: number): void {
    this.currentPid.set(this.canonical(sid), pid);
  }

  /** v0.10.0 流式消息消失修复（原「需求4」）：后端报的用户消息已经在缓存里了（打开会话时从磁盘读到）——这条流
   * 的用户消息按「已另行提交」处理：不再记草稿，回合结束时不重复提交。 */
  markUserMessageCommitted(sid: string): void {
    const key = this.canonical(sid);
    const prev = this.sessions.get(key);
    if (!prev) {
      // 这条用户消息是这一轮的第一个事件、流还没起来：起一条「用户消息已提交」的流等回复。
      this.start(sid, null, [], { committedUserMessage: true });
      return;
    }
    if (prev.pendingUserMessage !== null || prev.committedUserMessage) return;
    this.sessions.set(key, { ...prev, committedUserMessage: true });
    this.scheduleFlush();
  }

  /** v0.9.4 需求12 测试期修复：session_resolved 到达（连接建立）——②→③
   * 权威切换（同时视为 hasReceivedEvent：连接后必有内容流）。
   * v0.9.5 需求2 测试期：登记 resolvedOnce（跨回合记忆，drop 不清）。 */
  markSessionResolved(sid: string): void {
    const key = this.canonical(sid);
    this.resolvedOnce.add(key);
    this.resolvedOnce.add(sid);
    const prev = this.sessions.get(key);
    if (!prev || prev.sessionResolved) return;
    this.sessions.set(key, { ...prev, sessionResolved: true, hasReceivedEvent: true });
      devLog("store", "session_resolved（②→③：连接建立）", { id: sid });
      this.scheduleFlush();
    }

  /**
   * v0.10.0（2026-12-01 公司实测「任务中的步骤会自己停……会话已经结束了」）：接上一个不是从这里
   * 发起、却还在跑的回合。任务步骤的会话是引擎在后台发起的，人后来才点进去——前端没有它的流式
   * 状态，页面只把磁盘上的消息摆出来：输入框给的是发送而不是停止，正在跑的命令折叠在工作记录里，
   * 看着像执行者自己停了（其实它发出的一条命令一直没返回，模型在等结果）。打开会话时问过后端
   * 「这一轮还在跑」，在跑就这样接上。
   *
   * 流一建立就是「已连上、在等下一个事件」：不显示「正在赶来」（那是这里刚发出一句话、等智能体
   * 连上时的说法）；用户消息早已落盘，回合结束时不重复提交（同自动发送暂存消息起的流）。
   *
   * `divider`：接上的是出方案轮次时那条「正在出方案」分隔线的标题。后端只在头一批事件里发一次这条
   * 分隔线，页面晚一步才挂上来就错过了；接流时问过后端（`getPlanTurnTitle`），是就补上——它和直播里
   * 收到的是同一个字段，回合一结束一样没了（见 live-only-dividers.ts）。
   */
  attachRunning(sid: string, divider?: { title: string }, replyModel: import("@/types").ReplyModel | null = null): void {
    this.start(sid, null, [], { committedUserMessage: true });
    const key = this.canonical(sid);
    const prev = this.sessions.get(key);
    if (!prev) return;
    this.sessions.set(key, {
      ...prev,
      promptAccepted: true,
      sessionResolved: true,
      hasReceivedEvent: true,
      liveDivider: divider ? { phase: PLAN_TURN_DIVIDER_PHASE, title: divider.title } : prev.liveDivider,
      // 这一轮正在用哪个模型回答（`chat_turn_model` 答的）：页面来晚了没赶上 `reply_model` 事件，补进流里。
      replyModel: replyModel ?? prev.replyModel,
    });
    devLog("store", "接上进行中的回合（打开会话时问过后端）", {
      id: sid,
      planTurn: divider !== undefined,
      replyModel,
    });
    this.scheduleFlush();
  }

  /** Push only events that belong to an existing stream or can start a
   *  continuation. Lifecycle-only events must not create empty streaming state. */
  pushTracked(sid: string, chunk: StreamChunk): boolean {
    if (!this.hasState(sid)) {
      if (!canStartContinuationStream(chunk)) {
        // 没有流，这次「回合结束」进不了任何一条流——仍要记下来：正等着「这一轮还在跑吗」
        // 答案的接流据此作废（见 turnEnds）。
        if (chunk.data.kind === "turn_complete") this.noteTurnEnd(sid);
        return false;
      }
      this.start(sid, null);
    }
    this.push(sid, chunk);
    return true;
  }

  /**
   * v0.10.3 需求2 批次07：机枢代送的回合开始了（`hub-turn-started`，带回合号）。应用级监听收到就调它——
   * 页面开不开着都记：
   * - 这个会话还没有流：起一条「已连上、等下一个事件」的流（同 `attachRunning`，但用户消息还没到——
   *   接下来 `user_message` 事件到了记成这一轮的用户气泡，气泡角标写「机枢」）；
   * - 已经有流（页面刚打开时 `attachRunningTurn` 接上过、或 `user_message` 先到一步起了流）：只打回合号；
   *   要是那条流是「用户消息已另行提交」的空流（接流时接的那种），翻回「还没用户消息」，好让简报落进来。
   */
  markHubTurn(sid: string, turnNo: number): void {
    const key = this.canonical(sid);
    const prev = this.sessions.get(key);
    if (!prev) {
      this.attachRunning(sid);
    }
    const state = this.sessions.get(key);
    if (!state) return;
    this.sessions.set(key, {
      ...state,
      hubTurnNo: turnNo,
      committedUserMessage: state.chunks.length === 0 ? false : state.committedUserMessage,
    });
    devLog("store", "机枢代送回合开始：记回合号，流已就位等用户消息", { id: key, turnNo, hadStream: prev !== undefined });
    this.scheduleFlush();
  }

  /** Push a chunk into the appropriate per-session buffer. */
  push(sid: string, chunk: StreamChunk): void {
    if (chunk.data.kind === "turn_complete") this.noteTurnEnd(sid);
    const key = this.canonical(sid);
    const prev = this.sessions.get(key) ?? emptyState(key, null);

    let { content, text, thinking, error, tools, resolvedId, steerSplits, steerTexts, interactionSplits, autoRetry, retryFailed, compactionStartedAt, liveDivider, replyModel } = prev;
    let { hasReceivedEvent: hasEvent, sessionResolved } = prev;
    const pendingToolIds = prev.pendingToolIds;
    const { abortKey, isStreaming, turnToken } = prev;
    let { pendingUserMessage } = prev;
    const chunks = [...prev.chunks, chunk];

    const data = chunk.data;
    const isContentEvent = data.kind === "text_delta"
      || data.kind === "thinking"
      || data.kind === "tool_use_start"
      || data.kind === "message"
      || data.kind === "phase_divider";
    if (!hasEvent && isContentEvent) {
      devLog("store", "首个内容事件到达（连接建立，②→③）", { id: key, kind: data.kind });
    }
    hasEvent = hasEvent || isContentEvent;
    if (data.kind === "text_delta") {
      // Snapshot-echo guard: claude-agent-acp streams the reply as many small
      // text_delta chunks, then re-sends the WHOLE reply as one final text_delta
      // (an assembled-message fallback whose messageId dedup misses on
      // non-Anthropic gateways like the user's glm endpoint). That echo's delta
      // exactly equals the text already accumulated from the live deltas, so
      // dropping an exact match is lossless and zero-false-positive — a real
      // incremental delta can never equal the ENTIRE prior accumulation.
      if (text.length > 0 && text === data.delta) {
        // snapshot echo of already-streamed text — skip
      } else {
        text = text + data.delta;
        content = appendTextBlock(content, data.delta);
      }
    } else if (data.kind === "thinking") {
      if (thinking.length > 0 && thinking === data.delta) {
        // snapshot echo of already-streamed thinking — skip
      } else {
        thinking = thinking + data.delta;
        content = appendThinkingBlock(content, data.delta);
      }
    } else if (data.kind === "error") {
      error = data.message;
    } else if (data.kind === "auto_retry_status") {
      // v0.9.1 需求14：start → 进行态横幅（多次 start 后者覆盖）；end 成功
      // 清除；end 失败保留最终失败原因至下轮。
      // wire 字段为 snake_case（NormalizedEvent 仅 variant 名 snake 化，
      // 字段原样序列化——对齐 approval_request 等既有约定）。
      if (data.active) {
        // v0.10.1 需求1 C-6：delay_ms 一起留下（引擎这次要等多久；没有就当 0，界面退回原来的说法）
        autoRetry = {
          attempt: data.attempt,
          maxAttempts: data.max_attempts,
          errorMessage: data.error_message,
          delayMs: typeof data.delay_ms === "number" ? data.delay_ms : 0,
        };
        retryFailed = null;
      } else {
        autoRetry = null;
        if (!data.success && data.final_error) {
          retryFailed = { attempt: data.attempt, finalError: data.final_error };
        }
        if (data.success) {
          // v0.9.8 需求9-①：重试成功——本轮已失败卡翻转「已重试成功」视觉
          // 态（用户裁决「重试成功后算作成功」）：AutoRetryStatus 无 tool_call
          // 关联字段，auto_retry 重做的是整个模型调用，失败尝试的卡整体被
          // 取代——翻转全部当前 error 态工具（错误输出保留在卡内，历史不删）。
          tools = tools.map((tool) =>
            tool.isError && !tool.retriedByAutoRetry
              ? { ...tool, retriedSuccess: true, retriedByAutoRetry: true }
              : tool,
          );
        }
      }
    } else if (data.kind === "tool_use_start") {
      if (!tools.some((tool) => tool.id === data.call_id)) {
        // v0.8.0 需求2 Phase 1：view 随事件透传（tools 与 content 同源），
        // turn 提交时 content 中的 tool_use 块即带 view 持久化。
        // v0.9.4 需求8：登记起始时刻（running 卡实时计时）。
        tools = [...tools, { id: data.call_id, name: data.tool, input: data.input, view: data.view, startedAt: Date.now() }];
        content = [...content, { type: "tool_use", id: data.call_id, name: data.tool, input: data.input, view: data.view }];
      }
    } else if (data.kind === "tool_use_progress") {
      // v0.9.4 需求8：中间输出快照（高频，上游 event-pipeline 已 per
      // call_id 节流 200ms；文本已在归一化层提取为纯字符串——pi 形状
      // content[].text）。只更新已登记工具；不建新条目（无 start 的
      // 迟到进度无渲染意义）。
      if (data.partial_output) {
        tools = tools.map((tool) => (
          tool.id === data.call_id ? { ...tool, partialOutput: data.partial_output } : tool
        ));
      }
    } else if (data.kind === "tool_use_result") {
      // v0.9.4 需求8：结束时刻（完成态 duration 展示；startedAt 同源配对）。
      const endedAt = Date.now();
      tools = tools.map((tool) => (
        tool.id === data.call_id ? {
          ...tool,
          output: data.output,
          isError: data.is_error,
          endedAt,
          // 需求4 F3：details 透传至工具卡（tool-output 挂载渲染器 payload 消费）。
          ...(data.details && typeof data.details === "object"
            ? { details: data.details as Record<string, unknown> }
            : {}),
        } : tool
      ));
      // v0.9.8 需求9 D9-3（直播翻转）：模型自行重跑同名命令成功时旧失败卡
      // 当场翻「已重试成功」——不再等回合结束回放重算（用户原始抱怨「流式
      // 阶段很多红框」）。紧档规则与回放共用 computeRetriedSuccessFlags
      //（两侧口径单一实现，防双标）。auto_retry success 全翻机制并存
      //（pi 机制级重试重做整次调用，语义不同层）。
      // v0.9.8 评审修复轮 R1-3：「已重试成功」是调用序列的**派生结果**，
      // 每次从当前序列完整重算——可翻可撤（重跑最终失败时旧失败卡回到
      // 失败态，与回放一致）。此前只写不撤，且把「还在运行」折算成成功
      // 喂给判定函数：重跑尚未出结果失败卡就提前翻绿，之后也不翻回。
      {
        const flags = computeRetriedSuccessFlags(
          tools.map((tool) => ({ id: tool.id, name: tool.name, isError: tool.isError })),
        );
        tools = tools.map((tool) => {
          if (tool.isError !== true || tool.retriedByAutoRetry) return tool;
          const retriedSuccess = flags.has(tool.id);
          return retriedSuccess === !!tool.retriedSuccess ? tool : { ...tool, retriedSuccess };
        });
      }
      if (!content.some((block) => block.type === "tool_result" && block.tool_use_id === data.call_id)) {
        // 需求12 二轮：details 随块透传（待办面板等消费方实时取快照）。
        content = [
          ...content,
          {
            type: "tool_result",
            tool_use_id: data.call_id,
            content: data.output,
            ...(data.details && typeof data.details === "object"
              ? { details: data.details as Record<string, unknown> }
              : {}),
          },
        ];
      }
    } else if (data.kind === "message") {
      const newTools = [...tools];
      let newContent = content;
      for (const block of data.content) {
        if (block.type === "tool_use") {
          if (!newTools.some((tool) => tool.id === block.id)) {
            newTools.push({ id: block.id, name: block.name, input: block.input });
            newContent = [...newContent, block];
          }
        } else if (block.type === "tool_result") {
          if (!newContent.some((item) => item.type === "tool_result" && item.tool_use_id === block.tool_use_id)) {
            newContent = [...newContent, block];
          }
        }
        // Skip text/thinking blocks — they arrive via text_delta/thinking
        // incremental events. Accepting them here causes duplicates when
        // multiple text blocks are separated by tool calls.
      }
      tools = newTools;
      content = newContent;
    } else if (data.kind === "session_resolved") {
      const realId = data.session_id;
      if (typeof realId === "string" && realId.length >= 8) {
        resolvedId = realId;
        // v0.9.5 需求2 测试期：与 markSessionResolved 同源登记（真实 id +
        // 规范键都记，markPromptAccepted 升级③时可靠命中）。C20：同刻
        // 快照连接世代 pid（currentPid 由 noteProcess 供给）。
        this.resolvedOnce.add(realId);
        this.resolvedOnce.add(key);
        {
          const pid = this.currentPid.get(key);
          if (pid !== undefined) {
            this.resolvedPid.set(realId, pid);
            this.resolvedPid.set(key, pid);
          }
        }
        if (realId !== key) {
          this.aliases.set(realId, key);
        }
      }
    } else if (data.kind === "user_message") {
      // v0.10.0 流式消息消失修复（原「需求4」）（公司实测反馈：流式输出阶段用户消息消失）：后端报「这条用户消息
      // 进了会话历史」。直播区的用户气泡以它为准——
      // - 流上还没有用户消息（不是从输入框发的：指挥台派发、返工、推进）：记成这一轮的
      //   用户消息，气泡照常显示，回合结束时提交进列表。此前这种回合根本没有用户气泡，
      //   要刷新重读磁盘才出现；
      // - 流上已有输入框发消息时记的草稿：草稿就是它到达前的临时显示，原文以草稿为准；
      // - 这条流的用户消息已另行提交进缓存（编辑重发、压缩后自动发出、引导补发）：不动。
      if (pendingUserMessage === null && !prev.committedUserMessage) {
        pendingUserMessage = data.content;
      }
    } else if (data.kind === "steer_injected") {
      // Record the index at which Pi injected the steer (the start of the
      // next assistant segment), plus the steer's text so the live view can
      // render the guide inline at that split. Only record when assistant
      // content already exists: a no-tool follow-up steer arrives right after
      // the streaming state is reset to empty, and a spurious split there
      // would mis-split the follow-up turn's reply (and render the follow-up
      // guide at the bottom instead of as a committed user message).
      if (content.length > 0) {
        steerSplits = [...steerSplits, content.length];
        steerTexts = [...steerTexts, data.content];
        content = freezeLastBlock(content);
      } else if (!prev.committedUserMessage) {
        // v0.10.0 流式消息消失修复（原「需求4」）：上面那条规则的例外——引导在本轮**还没有任何输出**时就送达
        // （发出消息后紧接着点引导）。这时它的用户消息还在流上（草稿或后端报的那条），
        // 引导是排在后面的第二条用户消息：记在位置 0，直播时显示在用户气泡之后、正文之前，
        // 回合结束时照常提交。此前它被直接丢掉，刷新重读磁盘才出现。
        // 用户消息已另行提交进缓存的流（上面的 no-tool follow-up）不适用：那种引导已经
        // 作为用户消息提交过了，再记一次会重复。
        steerSplits = [...steerSplits, 0];
        steerTexts = [...steerTexts, data.content];
      }
    } else if (data.kind === "reply_model") {
      // 这一刻开始回答的模型：记在流上（会话头右上角读它；收口时写进提交的助手消息）。一轮里换过模型的
      //（引擎退到备用模型）以最新一条为准。
      replyModel = { provider: data.provider, model: data.model };
    } else if (data.kind === "phase_divider" && isLiveOnlyDividerPhase(data.phase)) {
      // 只在直播期间存在的分隔线（「正在出方案…」）：记在直播提示上，不进 content（见
      // live-only-dividers.ts——content 的下标被引导 / 交互插入点引用着）。同一条重复到达只留最新。
      liveDivider = { phase: data.phase, title: data.title };
    } else if (data.kind === "phase_divider") {
      // Phase transition divider — push as a content block so it renders
      // inline in the message stream at the position it occurred. setStatus
      // and explicit phase-enter can report the same boundary consecutively.
      content = freezeLastBlock(content);
      let handled = false;
      // v0.8.0 需求10 修复：压缩分隔线两态——结束分隔线（上下文已压缩）
      // 全内容查找既有压缩分隔线（上下文压缩中…）并**原位替换其标题**，
      // 而非追加。压缩中间可能插入摘要生成等内容块，不能只看末位；由此
      // 保证任意时刻内容流中至多一条压缩分隔线。
      if (data.phase === "compaction") {
        let compactionIdx = -1;
        for (let k = content.length - 1; k >= 0; k--) {
          const block = content[k];
          if (block.type === "phase_divider" && block.phase === "compaction") {
            compactionIdx = k;
            break;
          }
        }
        // v0.9.8 需求7 补充轮：压缩用时——进行态标题到达时起算（同一次压缩的
        // 后续进行态标题沿用首次时刻；终态之后再来进行态 = 新的一次压缩，重新
        // 起算），终态标题到达时清零。
        const terminal = COMPACTION_TERMINAL_TITLES.has(data.title ?? "");
        if (terminal) {
          compactionStartedAt = null;
        } else {
          const prevBlock = compactionIdx >= 0 ? content[compactionIdx] : null;
          const continuesRunning =
            prevBlock?.type === "phase_divider" && prevBlock.title !== undefined
            && !COMPACTION_TERMINAL_TITLES.has(prevBlock.title);
          if (!continuesRunning || compactionStartedAt === null) {
            compactionStartedAt = Date.now();
          }
        }
        if (compactionIdx >= 0) {
          const next = [...content];
          next[compactionIdx] = { type: "phase_divider" as const, phase: data.phase, title: data.title };
          content = next;
          handled = true;
        }
      }
      if (!handled) {
        const last = content[content.length - 1];
        if (
          last?.type !== "phase_divider"
          || last.phase !== data.phase
          || last.title !== data.title
        ) {
          content = [...content, { type: "phase_divider" as const, phase: data.phase, title: data.title }];
        }
      }
    } else if (data.kind === "interaction_request") {
      if (!interactionSplits.some((item) => item.requestId === data.request_id)) {
        interactionSplits = [
          ...interactionSplits,
          {
            requestId: data.request_id,
            index: content.length,
            text: null,
            prompt: data.prompt ?? "",
            options: data.options ?? [],
            origin: data.origin,
          },
        ];
        content = freezeLastBlock(content);
      }
    } else if (data.kind === "sub_agent_event") {
      // Recursively surface inner event content (text/thinking) from sub-agents
      const inner = data.sub_event;
      if (inner) {
        if (inner.kind === "text_delta" && inner.delta) {
          text = text + inner.delta;
          content = appendTextBlock(content, inner.delta);
        } else if (inner.kind === "thinking" && inner.delta) {
          thinking = thinking + inner.delta;
          content = appendThinkingBlock(content, inner.delta);
        } else if (inner.kind === "error" && inner.message) {
          error = inner.message;
        }
      }
    } else if (data.kind === "notice") {
      // v0.10.1 需求1 D11 甲：一行「花费 / 损失」提示接在流的内容后面；连着的两次保温合成一条。
      // 它自己不起流（见 canStartContinuationStream）：空闲时的保温提示到不了这里，重开会话时读会话文件才有。
      content = appendNotice(content, data.notice);
    }
    // sub_agent_dispatch — stored in chunks only

    this.sessions.set(key, {
      chunks,
      content,
      text,
      thinking,
      error,
      tools,
      hasReceivedEvent: hasEvent,
      sessionResolved: sessionResolved || (resolvedId !== undefined && resolvedId !== null && resolvedId !== ""),
      promptAccepted: prev.promptAccepted,
      pendingUserMessage,
      pendingToolIds,
      resolvedId,
      abortKey,
      isStreaming,
      steerSplits,
      steerTexts,
      interactionSplits,
      autoRetry,
      retryFailed,
      compactionStartedAt,
      liveDivider,
      replyModel,
      turnToken,
      extensionCommand: prev.extensionCommand,
      committedUserMessage: prev.committedUserMessage,
      hubTurnNo: prev.hubTurnNo,
    });
    this.scheduleFlush();
  }

  recordInteractionResponseWithCheckpoint(
    sid: string,
    requestId: string,
    text: string,
    selectedOptions: string[] = [],
  ): InteractionResponseCheckpoint | null {
    const key = this.canonical(sid);
    const prev = this.sessions.get(key);
    if (!prev) return null;

    let found = false;
    const interactionSplits = prev.interactionSplits.map((item) => {
      if (item.requestId !== requestId) return item;
      found = true;
      return { ...item, text, selectedOptions };
    });
    if (!found) return null;

    const checkpoint = { key, interactionSplits: prev.interactionSplits };
    this.sessions.set(key, { ...prev, interactionSplits });
    this.scheduleFlush();
    return checkpoint;
  }

  recordInteractionResponse(
    sid: string,
    requestId: string,
    text: string,
    selectedOptions: string[] = [],
  ): boolean {
    return this.recordInteractionResponseWithCheckpoint(
      sid,
      requestId,
      text,
      selectedOptions,
    ) !== null;
  }

  rollbackInteractionResponse(checkpoint: InteractionResponseCheckpoint | null): boolean {
    if (!checkpoint) return false;
    const prev = this.sessions.get(checkpoint.key);
    if (!prev) return false;
    this.sessions.set(checkpoint.key, {
      ...prev,
      interactionSplits: checkpoint.interactionSplits,
    });
    this.scheduleFlush();
    return true;
  }

  /** Remove the interaction-split placeholder for `requestId`. Used when an
   *  interaction is answered as a follow-up message (design R6: follow-up
   *  answers are NOT interleaved inline) so no phantom gap is left in the
   *  accumulated assistant content. */
  removeInteractionSplit(sid: string, requestId: string): boolean {
    const key = this.canonical(sid);
    const prev = this.sessions.get(key);
    if (!prev) return false;
    if (!prev.interactionSplits.some((item) => item.requestId === requestId)) {
      return false;
    }
    const interactionSplits = prev.interactionSplits.filter(
      (item) => item.requestId !== requestId,
    );
    this.sessions.set(key, { ...prev, interactionSplits });
    this.scheduleFlush();
    return true;
  }

  /** Mark a session as no longer streaming. State is retained until `drop`. */
  end(sid: string): void {
    const key = this.canonical(sid);
    const prev = this.sessions.get(key);
    if (!prev || !prev.isStreaming) return;
    this.sessions.set(key, { ...prev, isStreaming: false });
    this.scheduleFlush();
  }

  /** Remove all state for a session. */
  drop(sid: string): void {
    devLog("store", "drop", { id: sid });
    const key = this.canonical(sid);
    this.sessions.delete(key);
    // v0.9.8 需求19-B：alias（pending↔真实 id 等价关系）**保留**——它是
    // 事实而非流状态，不随流结束失效。此前 drop 连 alias 一起清：首次
    // 停止收口后再发消息，流重建挂真实 id 键；pi 进程死亡时连接循环按
    // 注册键（pending）发 turn_complete(Error)，alias 已清 → 键失联 →
    // lifecycle-only 事件被 pushTracked 拒收 → 流永等不到终结者（会话
    // 「处理中」永挂、停止无效，仅重启恢复）。pending 键带时间戳不复用，
    // 保留 alias 无错误路由风险；量级=会话数×2。
    this.scheduleFlush();
  }

  /**
   * v0.9.8 评审修复轮 R2：会话被删除后不再记得它——这个对话的全部身份键
   * （规范键、自身、指向它的别名）上的流、别名、连接记忆、进程世代、阶段
   * 一并清除。流 drop 时别名与连接记忆**保留**（需求19-B：进程死亡后迟到
   * 的终结者还要靠别名找回键）；会话删除才是它们的终点。
   */
  forgetSession(sid: string): void {
    devLog("store", "forgetSession", { id: sid });
    for (const key of this.identityKeys(sid)) {
      this.sessions.delete(key);
      this.aliases.delete(key);
      this.resolvedOnce.delete(key);
      this.resolvedPid.delete(key);
      this.currentPid.delete(key);
      this.turnEnds.delete(key);
    }
    this.scheduleFlush();
  }

  getState(sid: string | null | undefined): SessionStreamState | null {
    if (!sid) return null;
    const key = this.canonical(sid);
    return this.sessions.get(key) ?? null;
  }

  isStreaming(sid: string | null | undefined): boolean {
    return this.getState(sid)?.isStreaming ?? false;
  }

  /**
   * 所有正在 streaming 的 session id（会话列表行加载图标消费）。
   * v0.9.3 测试期修复：**键 + 别名一并展开**——流式状态以乐观 pending id
   * 为键，session_resolved 后列表行换成真实 id（别名），原先只返回键导致
   * 真实 id 行整轮匹配不上（加载图标只在 resolve 前的乐观行上短暂出现，
   * 开始思考/输出即消失——用户实测）。
   */
  getStreamingIds(): string[] {
    const streamingKeys = new Set<string>();
    for (const [key, value] of this.sessions) {
      if (value.isStreaming) streamingKeys.add(key);
    }
    const ids = new Set(streamingKeys);
    for (const [aliasId, key] of this.aliases) {
      if (streamingKeys.has(key)) ids.add(aliasId);
    }
    return [...ids];
  }

  hasState(sid: string | null | undefined): boolean {
    return this.getState(sid) !== null;
  }

  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  };

  flushNow(): void {
    this.flushScheduled = false;
    this.notify();
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    requestAnimationFrame(() => {
      this.flushScheduled = false;
      this.notify();
    });
  }

  private notify(): void {
    this.listeners.forEach((l) => l());
  }
}

import { devLog } from "@/lib/dev-log";
import { isLiveOnlyDividerPhase, PLAN_TURN_DIVIDER_PHASE } from "@/features/chat-core/live-only-dividers";
import { computeRetriedSuccessFlags } from "@/lib/retry-flag";

export const streamStore = new StreamStore();

function appendTextBlock(content: ContentBlock[], delta: string): ContentBlock[] {
  if (!delta) return content;
  const next = [...content];
  const last = next[next.length - 1];
  if (last?.type === "text" && !last.frozen) {
    next[next.length - 1] = { ...last, text: last.text + delta };
    return next;
  }
  next.push({ type: "text", text: delta });
  return next;
}

function appendThinkingBlock(content: ContentBlock[], delta: string): ContentBlock[] {
  if (!delta) return content;
  const next = [...content];
  const last = next[next.length - 1];
  if (last?.type === "thinking" && !last.frozen) {
    next[next.length - 1] = { ...last, thinking: last.thinking + delta };
    return next;
  }
  next.push({ type: "thinking", thinking: delta });
  return next;
}

function freezeLastBlock(content: ContentBlock[]): ContentBlock[] {
  if (content.length === 0) return content;
  const next = [...content];
  const last = next[next.length - 1];
  if (last && (last.type === "text" || last.type === "thinking")) {
    next[next.length - 1] = { ...last, frozen: true };
  }
  return next;
}

/** v0.10.1 需求1 D11 甲：一行提示接到内容末尾。上一块就是保温提示、注解也一样时合成一条（钱累加）——
 *  和重开会话时读会话文件是同一条规矩（引擎的终端界面也这么排）。 */
function appendNotice(content: ContentBlock[], notice: SessionNotice): ContentBlock[] {
  const last = content[content.length - 1];
  if (
    last?.type === "notice"
    && last.notice.kind === "cache_warming"
    && notice.kind === "cache_warming"
    && last.notice.note === notice.note
  ) {
    const next = [...content];
    next[next.length - 1] = {
      ...last,
      notice: { ...last.notice, cost: (last.notice.cost ?? 0) + (notice.cost ?? 0) },
    };
    return next;
  }
  return [...content, { type: "notice", notice }];
}

export function useSessionStream(sid: string | null | undefined): SessionStreamState | null {
  return useSyncExternalStore(
    streamStore.subscribe,
    () => streamStore.getState(sid),
  );
}

export function useIsSessionStreaming(sid: string | null | undefined): boolean {
  return useSyncExternalStore(
    streamStore.subscribe,
    () => streamStore.isStreaming(sid),
  );
}

let lastStreamingIdsSnapshot: { value: readonly string[]; key: string } = {
  value: Object.freeze([] as string[]),
  key: "",
};
function streamingIdsSnapshot(): readonly string[] {
  const ids = streamStore.getStreamingIds();
  const key = ids.join("|");
  if (lastStreamingIdsSnapshot.key === key) return lastStreamingIdsSnapshot.value;
  lastStreamingIdsSnapshot = { value: Object.freeze(ids), key };
  return lastStreamingIdsSnapshot.value;
}

export function useStreamingSessionIds(): readonly string[] {
  return useSyncExternalStore(streamStore.subscribe, streamingIdsSnapshot);
}
