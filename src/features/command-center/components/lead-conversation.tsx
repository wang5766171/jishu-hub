/**
 * 指挥台右栏的「会话」页签：主智能体（分派者）的会话，用常规会话页看（v0.10.0 公司实测反馈轮第 6 条 →
 * 装包后第二轮反馈，用户原话：「直接用常规会话的对话页面就行，没有任何区别……包括各种插件都复用
 * 支持即可」「右侧栏本身在常规会话就是会话区域，只是替换下要显示的区域就行……需要实现的只是数据层面
 * 的区分」）。
 *
 * 做法就是换数据源：这里再挂一个常规会话页，把它的左栏藏起来（指挥台自己有左栏），让它看分派者那条
 * 会话。数据层面的区分有两处：
 * - 会话在哪个目录：分派者的会话跑在 hub 自己的目录下（`command_center_lead_session` 给出），不在任何
 *   项目里——常规会话列表里因此看不到它，只有任务界面显示它。
 * - 哪个智能体：跑分派者的是建任务时选的那个，可能和会话区当前选的不一样。这里给这一份会话页一份
 *   「当前智能体 = 分派者」的上下文，不改会话区的。
 *
 * 人在里面打的字走常规发送入口；引擎在数据层做剩下的事（附任务现状、回合结束按动作块做事、把引擎
 * 自己问分派者的轮次藏起来）——见 `rust:command_center/talk.rs`。
 *
 * 从会话发起任务的那句第一句话是引擎替人发的，直播里没有它的用户气泡（2026-12-10 反馈第 4 条）：
 * 发起时它被记成「待交接的第一句」（`lead-first-message.ts`），这一栏先把它画在最上面；页面自己读到的
 * 消息里出现了这句话（会话消息缓存是页面读盘的唯一入口）、或引擎照第一句的回复做了事（就地重读会把
 * 这句话从磁盘带回来），投影就摘掉——之后只出现页面读出来的那一份。第一句没发出去（`talk_failed`）
 * 也摘掉，不画一条没发出去的话。
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ContextType, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChatPage } from "@/pages/chat-page";
import { AgentContext } from "@/agents/AgentContext";
import { CapabilitySet } from "@/agents/types";
import { PLAN_CARD_LANGUAGE } from "@/features/session-kernel/plugins/builtin/command-center-plan-card";
import { useIsSessionStreaming, useSessionStream } from "@/hooks/use-stream-store";
import { invokeCommand } from "@/hooks/use-invoke";
import { startsWithInternalMarker } from "@/lib/internal-markers";
import { userFacingError } from "@/lib/user-facing-error";
import type { Message, Project } from "@/types";
import { getLeadSession, lastLeadWorkspaceValue } from "../api";
import { leadPlanTurnActiveOf } from "../executor-mode";
import { CommandCenterContext } from "../use-command-center";
import {
  clearPendingLeadFirstMessage,
  getPendingLeadFirstMessage,
  usePendingLeadFirstMessage,
  usePendingLeadLiveId,
} from "../lead-first-message";
import type { LeadSessionInfo } from "../types";
import { LeadActionStreamShield } from "../lead-action-stream";
import { InlineNotice } from "./inline-notice";
// 需求27（页面分步渲染骨架占位）：读取期骨架——不再画居中「加载中」文字，
// 和接下来挂上来的会话页（骨架 → 内容淡入）视觉连续。
import { SessionHeaderSkeleton, SessionMessagesSkeleton } from "@/components/sessions/session-skeleton";
import { LeadTaskContext, type LeadTaskContextValue } from "./plan-card";
import { LeadPlanFloating } from "./plan-capsule";
import { LeadFirstMessageEcho } from "./lead-first-message-echo";
import { TaskSettingsChip } from "./task-settings-chip";
import { LeadWorktreeBadge } from "./lead-worktree-badge";
import {
  deleteCachedSessionMessages,
  getCachedSessionMessages,
  onCachedSessionMessages,
} from "@/features/session-kernel/kernel/session-cache";


/** 把光标落到这一栏的输入框上（会话页刚挂出来时输入框可能还没渲染：隔几拍再试，最多 12 拍）。
 *  返回取消函数。 */
export function focusLeadComposer(sessionId: string, host: Pick<Window, "setTimeout" | "clearTimeout"> = window): () => void {
  let cancelled = false;
  let timer: number | null = null;
  let tries = 0;
  const attempt = () => {
    if (cancelled) return;
    const textarea = document.querySelector<HTMLTextAreaElement>(`[data-lead-conversation="${sessionId}"] textarea`);
    if (textarea) {
      textarea.focus();
      return;
    }
    if (++tries < 12) timer = host.setTimeout(attempt, 150);
  };
  attempt();
  return () => {
    cancelled = true;
    if (timer !== null) host.clearTimeout(timer);
  };
}

/** 这个任务的时间线里最后一笔方案记录的序号（没有 → 0）。不在指挥台里 / 详情不是这个任务 → 0。 */
export function lastPlanRecordSeq(detail: { task: { id: string }; events: Array<{ seq: number; kind: string }> } | null | undefined, taskId: string): number {
  if (!detail || detail.task.id !== taskId) return 0;
  let last = 0;
  for (const event of detail.events) if (event.kind === "plan_adopted" && event.seq > last) last = event.seq;
  return last;
}

/**
 * 会话页签的读取期骨架（头部条 + 消息行）：主区按会话页形状占位——读取中（LeadConversation 挂上、
 * 会话信息在读）与读取前（main 的 launchSkeleton 按 viewMode 给的那副）共用同一件，两段衔接是
 * 同一副骨架、无换壳（需求31 B3/R2）。`children` 画在骨架上方（读取期那句话——待交接的第一句）。
 */
export function LeadConversationSkeleton({ children }: { children?: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col" aria-busy="true" data-lead-session-skeleton="">
      {children}
      <SessionHeaderSkeleton />
      <div className="min-h-0 flex-1">
        <SessionMessagesSkeleton />
      </div>
    </div>
  );
}

/**
 * 引擎照着主智能体这一轮的回复做了事的时间线记录：验收标准记下、开始出方案 / 给某一步补了话或做了调度
 * 动作（`lead_action`——两者是同一种记法）/ 调整方案 / 安排下一批 / 想做没做成 / 这一轮没正常结束
 * （`rust:command_center/talk.rs` 的 `finish_lead_reply`）。这些记录多了一笔 = 这条会话要重读一次：
 * 主智能体经 jishu_action 工具交动作时，那次调用是**读出来**才画成「主智能体的决定」，直播里它是一张
 * 收在「已工作」里的工具卡——不重读，人要等重新进会话才看得到小条（新方案落地本来就会重读；
 * 补一句话这种不出新方案的动作，以前就一直看不到）。
 */
const HAND_IN_KINDS: ReadonlySet<string> = new Set([
  "dispatch_requested",
  "lead_action",
  "talk_replan_requested",
  "talk_batch_requested",
  "talk_action_failed",
  "talk_failed",
  // v0.10.3 需求2 前半：往来卡片读往来记录合成（读会话时插回消息流）——这些事件都是往来发生的
  // 时刻，多了一笔就重读一次，卡片在事情发生的那一刻就画出来（不用等重新进会话）：
  // 执行者的结果上报与复核结论（step_completed / step_rework / step_blocked）、处置族（step_auto_*）、
  // 执行者的请求（request_held / request_decided / request_answered / request_resolved）、补话。
  "executor_reported",
  "step_completed",
  "step_rework",
  "step_blocked",
  "step_auto_wait",
  "step_auto_instruct",
  "step_auto_continue",
  "step_auto_skip",
  "step_auto_hold",
  "step_auto_interrupt",
  "step_auto_replan",
  "step_auto_escalated",
  "step_auto_advice",
  "request_held",
  "request_decided",
  "request_answered",
  "request_resolved",
  "step_advanced",
]);

/** 这个任务的时间线里最后一笔「引擎照主智能体的回复做了事」的序号（没有 → 0）。 */
export function lastHandInSeq(detail: { task: { id: string }; events: Array<{ seq: number; kind: string }> } | null | undefined, taskId: string): number {
  if (!detail || detail.task.id !== taskId) return 0;
  let last = 0;
  for (const event of detail.events) if (HAND_IN_KINDS.has(event.kind) && event.seq > last) last = event.seq;
  return last;
}

/** 这个任务的时间线里最后一笔「引擎照主智能体的回复做了事」的种类（没有 → null）。 */
function lastHandInKind(detail: { task: { id: string }; events: Array<{ seq: number; kind: string }> } | null | undefined, taskId: string): string | null {
  if (!detail || detail.task.id !== taskId) return null;
  let last: { seq: number; kind: string } | null = null;
  for (const event of detail.events) {
    if (HAND_IN_KINDS.has(event.kind) && event.seq > (last?.seq ?? 0)) last = { seq: event.seq, kind: event.kind };
  }
  return last?.kind ?? null;
}

// 给常规会话页的几个回调必须是稳定的：页面里有按它们做依赖的 effect（换项目 / 换智能体时清选中态），
// 每次渲染给个新的箭头函数，那条 effect 就每次渲染都跑，刚选中的会话立刻被清掉。
const NO_REFRESH = async () => 0;
const NO_NAMES = async () => ({}) as Record<string, string>;
const NO_SWITCH = () => {};

export function LeadConversation({
  taskId,
  taskTitle,
  hasPlan,
  focusNonce = 0,
}: {
  taskId: string;
  taskTitle: string;
  hasPlan: boolean;
  /** 变一次就把光标落到输入框（看板「调整方案」切过来时给）。 */
  focusNonce?: number;
}) {
  const { t } = useTranslation();
  const agentsApi = useContext(AgentContext);
  const cc = useContext(CommandCenterContext);
  const taskStatus = cc?.detail?.task.id === taskId ? cc.detail.task.status : null;
  // 主智能体交了动作、引擎照着做了（见 lastHandInSeq）：这条会话就地重读一次——不重挂（不闪、不跳位置），
  // 办法是会话页挂上来时登记的。这个任务的第一份详情只用来对齐起点：打开旧任务时不重读。
  const reloadRef = useRef<((sessionId: string | null) => void) | null>(null);
  const registerReload = useCallback((reload: (sessionId: string | null) => void) => {
    reloadRef.current = reload;
  }, []);
  // 新方案落地（时间线里多了一笔方案记录 `plan_adopted`）：清掉这条会话的消息缓存、就地重读一次——卡片
  // 落地那一刻就画出来，和一条消息落进来一样，不重挂（重挂是整页刷新的样子；2026-12-10 反馈第 3 条，
  // 用户：「方案卡片不是自然输出出来的，而是会出现页面的刷新」）。引擎出方案那一轮的事件不发给界面，
  // 会话页自己不知道消息变了，缓存里还是旧消息——重读把落地的方案换成卡片（数据层读会话时合成）。
  // 记最后一笔的序号而不是笔数：详情里的事件列表是有窗口的，旧的滚出去笔数会变。
  // 「出方案改成一段」（v0.10.1）之后方案可能在主智能体这一轮**还没结束时**就落地了：此刻重读，磁盘上
  // 这一轮的消息正整段截掉交给直播区，读不出卡片。所以落地那一刻这条会话还在输出（见下面
  // `leadStreaming`）就不重读，等这一轮结束再重读一次（`planWaitRef` 记着有一笔方案在等）。
  const planSeq = lastPlanRecordSeq(cc?.detail, taskId);
  const [seenPlanSeq, setSeenPlanSeq] = useState(planSeq);
  // 会话号在下面读出来（早退之前拿不到）：经 ref 交给上面这些 effect。
  const sessionIdRef = useRef<string | null>(null);
  // 等着重读的那笔方案（null = 没有；非 null = 那个会话号有一笔已落地、还没重读的方案）。用 ref 不用
  // state：变化本身不用画界面，「这一轮结束」那一下由 `leadStreaming` 翻转驱动。记会话号不记布尔：
  // 等待期间换了任务就不再替旧任务重读（等到重读时对不上当前会话就丢弃）。
  const planWaitRef = useRef<string | null>(null);
  const handInSeq = lastHandInSeq(cc?.detail, taskId);
  const [seenHandInSeq, setSeenHandInSeq] = useState(0);
  const handInArmedRef = useRef(false);
  /** 「发起任务的第一句话」在交动作那次重读之后交接：重读的结果一写进缓存就摘（哪怕里面没有这句话，
   * 见下面交动作那段；平时的交接是「缓存里读到这句话就摘」）。 */
  const leadHandoffArmedRef = useRef(false);
  useEffect(() => {
    handInArmedRef.current = false;
    leadHandoffArmedRef.current = false;
    // 换任务：上一个任务等着的那笔方案不再重读（等来的也是上一个任务的会话）。
    planWaitRef.current = null;
  }, [taskId]);
  useEffect(() => {
    if (cc?.detail?.task.id !== taskId) return;
    if (!handInArmedRef.current) {
      handInArmedRef.current = true;
      setSeenHandInSeq(handInSeq);
      // 第一句没发出去（talk_failed）：投影摘掉——没有「重读」可言，不画一条没发出去的话。
      if (lastHandInKind(cc.detail, taskId) === "talk_failed") clearPendingLeadFirstMessage(taskId);
      return;
    }
    if (handInSeq === seenHandInSeq) return;
    setSeenHandInSeq(handInSeq);
    if (reloadRef.current) {
      reloadRef.current(sessionIdRef.current);
      // 这一轮结束后重读：第一句已经在磁盘上，随这次重读回到页面。先画的那一份等重读的结果落地
      //（写进缓存）再摘——落地之前就摘，这句话会空一下。重读回来的消息里要是没有这句话，也摘
      //（页面此刻显示的就是磁盘上的全部，先画的那份不能比这一轮活得久）。
      leadHandoffArmedRef.current = true;
    } else {
      // 会话页还没挂上，谈不上「重读带回来」：照旧摘掉。
      clearPendingLeadFirstMessage(taskId);
    }
  }, [taskId, handInSeq, seenHandInSeq]);
  const [ownInfo, setOwnInfo] = useState<LeadSessionInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 需求31 B4（R3 同一份数据只等一次）：指挥台在选中任务那一拍已把会话信息与详情**同帧并行**读过
  //（use-command-center 的选中 effect）。挂上时直接用那份；上下文没接（旧挂法 / 直接挂的测试）、
  // 没给这份或读失败时才自己读；给到了但会话号还没解析出来（刚建的任务）按既有的 1.5s 节奏接着轮询
  //——轮询是有意的等待（会话号要等引擎起来才解析），不算重复读。
  const ctxLead = cc?.leadSession != null ? cc.leadSession : null;
  const ctxLoading = cc?.leadSessionLoading === true;
  // 自己读过（含 1.5s 轮询补读）优先：刚建的任务上下文那份还是「会话号没解析出来」，轮询拿到号后要
  // 用新的一份（上下文不会自己重读）；没读过时上下文那份直接顶上（R3：不再重发同一条读）。
  const info = ownInfo ?? ctxLead;

  useEffect(() => {
    // 上下文正读着（选中那一拍同帧发的那一次）：等它，不自己发。
    if (ctxLoading) return;
    // 上下文给到了这份任务且会话号已解析：不自己发。
    if (ctxLead !== null && ctxLead.task_id === taskId && ctxLead.session_id) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    setOwnInfo(null);
    setError(null);
    const load = () => {
      getLeadSession(taskId)
        .then((next) => {
          if (cancelled) return;
          setOwnInfo(next);
          // 刚建的任务：分派者的会话号可能还没解析出来，这一次读到的是空。过一会儿再读，读到为止——
          // 不然会话页签一直写着「找不到会话（可能是升级前建的任务）」，直到换任务或重进才变
          // （2026-12-01 实测抓到：建完任务立刻切到会话页签就是这句话）。
          if (!next.session_id) timer = setTimeout(load, 1500);
        })
        .catch((e) => {
          if (!cancelled) setError(userFacingError(e));
        });
    };
    if (ctxLead !== null && ctxLead.task_id === taskId) {
      // 上下文读过这一份但会话号还没出来：不再立即重复同一条读——按 1.5s 节奏接着问。
      timer = setTimeout(load, 1500);
    } else {
      load();
    }
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [taskId, ctxLead, ctxLoading]);

  // 钩子都在前面、早退之前（条件渲染里 hook 数量变了 React 会报错）。
  const { project_path, project_encoded, agent_id, session_id } = info ?? { project_path: "", project_encoded: "", agent_id: "", session_id: null };
  // 会话信息还没读回来那一拍，目录和智能体先拿现成的顶着：目录发起页读到过（同一条目录），智能体任务详情里有。
  // 只为发起中的那一屏（下面 `launching`）——画面不先换成「读取中」。会话信息到了值一样，挂着的会话页不动。
  const knownWorkspace = lastLeadWorkspaceValue();
  const knownPath = project_path || knownWorkspace?.project_path || "";
  const knownEncoded = project_encoded || knownWorkspace?.project_encoded || "";
  const knownAgentId = agent_id || (cc?.detail?.task.id === taskId ? cc.detail.task.dispatcher_agent_id : "");
  // 「调整方案」跳过来：光标落到输入框（会话号读到之后才聚焦）。
  useEffect(() => {
    if (!focusNonce || !session_id) return;
    return focusLeadComposer(session_id);
  }, [focusNonce, session_id]);
  sessionIdRef.current = session_id;
  // 这条会话此刻在不在输出（流状态在 streamStore，真实会话号与它的别名都认）：
  // 直播中途方案落地时它在——方案要等这一轮结束才能重读出来（见下面两条 effect）。
  const leadStreaming = useIsSessionStreaming(session_id);
  // 新方案落地：不在输出 → 照旧立刻清缓存、就地重读；在输出 → 记下「有一笔在等」，这一轮结束再读
  //（下面的 effect）。流自己收口时先把整轮消息写进缓存（turn_complete 的提交在 drop 之前），
  // 「结束」要等流状态翻转的那一拍才观察得到——那时缓存已写完，这里的重读排在它后面，不会盖回去。
  useEffect(() => {
    if (planSeq === seenPlanSeq) return;
    const sid = sessionIdRef.current;
    if (sid && leadStreaming) {
      planWaitRef.current = sid;
      setSeenPlanSeq(planSeq);
      return;
    }
    if (sid) {
      deleteCachedSessionMessages(sid);
      reloadRef.current?.(sid);
    }
    planWaitRef.current = null;
    setSeenPlanSeq(planSeq);
  }, [planSeq, seenPlanSeq, leadStreaming]);
  // 等着的那笔方案：这一轮一结束就清缓存、就地重读一次（组件卸载 / 换任务后已清，不再读；等来的
  // 时刻当前会话已经不是等着的那个了——换过任务——同样丢弃）。
  useEffect(() => {
    const waiting = planWaitRef.current;
    if (!waiting || leadStreaming) return;
    planWaitRef.current = null;
    const sid = sessionIdRef.current;
    if (!sid || sid !== waiting) return;
    deleteCachedSessionMessages(sid);
    reloadRef.current?.(sid);
  }, [leadStreaming]);
  // 人切走再回来（2026-12-10 反馈第 3 条，用户：「方案输出期间如果切到其他页面，方案输出结束回来，
  // 方案卡片不会出现」）：指挥台整页重挂时详情直接带着已落地的方案（上面的 effect 对不上「变化」），
  // 而消息缓存还是切走前读的旧一份——里面没有卡片。缓存里有内容、任务已有落地方案、缓存里却没有
  // 卡片 ⇒ 这份缓存是方案落地前读的：清掉、就地重读，卡片已经在。缓存里已经有卡片（或还没有方案）
  // 就不动。这条会话还在输出时不动手：此刻重读读出的还是没有卡片的一份（这一轮的消息截给直播区了）——
  // 记下「有一笔在等」，等这一轮结束由上面的 effect 重读。放在方案落地那两条 effect 之后：
  // 它们先清缓存，这里看到空缓存就不再重复重读。
  useEffect(() => {
    if (!session_id || planSeq === 0) return;
    if (planWaitRef.current) return;
    const cached = getCachedSessionMessages(session_id);
    const hasCard =
      cached !== undefined &&
      cached.some((message) =>
        message.content.some(
          (block) => block.type === "text" && block.text.startsWith("```" + PLAN_CARD_LANGUAGE),
        ),
      );
    if (cached !== undefined && cached.length > 0 && !hasCard) {
      if (leadStreaming) {
        planWaitRef.current = session_id;
        return;
      }
      deleteCachedSessionMessages(session_id);
      reloadRef.current?.(session_id);
    }
  }, [session_id, planSeq, leadStreaming]);
  // 「待交接的第一句」的交接：页面自己读到的消息里出现了这句话就摘（会话消息缓存是页面读盘的唯一入口，
  // 页面每次读盘都写它）——之后只出现页面读出来的那一份。缓存写入的那一刻同步摘（onCachedSessionMessages）：
  // 摘掉和「画出读到的那一份」落在同一次渲染里，两份不会同时出现，中间也不会空一下。
  const echo = usePendingLeadFirstMessage(taskId);
  // 这条投影带的直播编号（v0.10.2 需求2 第 3 件）：在会话里发起的那条路，前端按普通发送起了直播——
  // 会话栏挂上来时当前会话按它接上（下面 launching 那一支），让位也按它查（真实会话号还没解析出来的过渡期）。
  const echoLiveId = usePendingLeadLiveId(taskId);
  useEffect(() => {
    if (echo === null || !session_id) return;
    const text = echo.trim();
    const handOver = (messages: Message[]) => {
      const found = messages.some(
        (message) =>
          message.role === "user" &&
          message.content.some((block) => {
            if (block.type !== "text") return false;
            const read = block.text.trim();
            if (read === text) return true;
            // 读回来的那一句后面可能还跟着引擎附上的内部块（任务现状块等，画的时候才剥）：开头是这句话、
            // 后面只剩内部块，也算读到了。不然先画的那份要等下一次重读才摘，这一轮里同一句话有两个气泡
            // （2026-12-15 开发实例上抓到）。
            return read.startsWith(text) && startsWithInternalMarker(read.slice(text.length));
          }),
      );
      if (found || leadHandoffArmedRef.current) {
        leadHandoffArmedRef.current = false;
        clearPendingLeadFirstMessage(taskId);
      }
    };
    handOver(getCachedSessionMessages(session_id) ?? []);
    if (getPendingLeadFirstMessage(taskId) === null) return;
    return onCachedSessionMessages((key, messages) => {
      if (key === session_id) handOver(messages);
    });
  }, [echo, session_id, taskId]);
  // 让位：直播里已经把这句话画成了本轮的用户气泡，先画的那份就摘。主智能体的会话刚建起来那一刻，页面从
  // 磁盘读还是空的（引擎还没把这句话落盘），上面磁盘读取那条路这时等不到——不等它让位，同一句话两个气泡
  // （2026-12-15 开发实例上抓到）。过渡期直播按直播编号画（真实会话号还没解析出来、对应关系还没建立）：
  // 两个键都查（v0.10.2 需求2 第 3 件）。
  // 两个键各查一次（都是无条件调用的 hook，不能用 `??` 串在一起——短路会让第二个 hook 时有时无）。
  const sessionPending = useSessionStream(session_id)?.pendingUserMessage ?? null;
  const echoPending = useSessionStream(echoLiveId)?.pendingUserMessage ?? null;
  const liveUserMessage = sessionPending ?? echoPending;
  useEffect(() => {
    if (echo === null || liveUserMessage === null) return;
    if (liveUserMessage.trim() !== echo.trim()) return;
    leadHandoffArmedRef.current = false;
    clearPendingLeadFirstMessage(taskId);
  }, [echo, liveUserMessage, taskId]);
  // 发起中、主智能体的会话还没建出来（「待交接的第一句」还在、会话号还没有）：这一栏挂的就是常规会话页，
  // 当前会话给直播编号（在会话里发起的那条路——前端按普通发送起的直播接着画；v0.10.2 需求2 第 3 件）；
  // 看板表单发起的那条路没有前端直播，不给编号，会话号到了再挂真的会话页。
  // 这一屏等到什么时候：等到主智能体的真实会话号出来。不能按「待交接的第一句」还在不在判——直播把这句话
  // 画成本轮用户气泡的那一刻它就摘了（上面的「让位」），可真实会话号要到引擎起来才解析出来（开发实例上实测
  // 5 秒上下）。按它判，摘掉的那一拍这一栏就换成了「主智能体还没有自己的会话」，这句话跟着消失到会话号出来
  // 为止。所以头一回见到这份投影时把「哪个任务、哪条直播发起的」记下来，记下的那一刻起、会话号出来之前，
  // 这一栏一直是按直播编号画着的那一页。
  const [launch, setLaunch] = useState<{ taskId: string; liveId: string | null } | null>(null);
  if (echo !== null && launch?.taskId !== taskId) setLaunch({ taskId, liveId: echoLiveId });
  const launching =
    (echo !== null || launch?.taskId === taskId) && session_id === null && knownPath !== "" && knownAgentId !== "";
  const projectName = t("commandCenter.lead.projectName");
  const project = useMemo<Project>(
    () => ({
      name: projectName,
      path: knownPath,
      encoded_name: knownEncoded,
      session_count: 0,
      last_active: null,
      has_claude_md: false,
      agent_ids: [knownAgentId],
      initialized: true,
    }),
    [projectName, knownPath, knownEncoded, knownAgentId],
  );
  const scoped = useMemo<ContextType<typeof AgentContext>>(() => {
    // 没有提供者（只有测试会这样）：按「什么都没有」处理，不让它炸。
    const agent = agentsApi?.agents.find((candidate) => candidate.id === knownAgentId) ?? null;
    return {
      ...agentsApi,
      chatAgentId: knownAgentId,
      chatAgent: agent,
      chatCapabilities: agent ? new CapabilitySet(agent.capabilities) : null,
      setChatAgent: NO_SWITCH,
    };
  }, [agentsApi, knownAgentId]);
  // 会话页标题栏写任务名（这条会话的默认标题取自引擎的第一句提示词「你是任务分派者」，不好看）。
  const sessionNames = useMemo<Record<string, string>>(() => (session_id ? { [session_id]: taskTitle } : {}), [session_id, taskTitle]);
  const providerValue = scoped as ContextType<typeof AgentContext>;
  // 方案卡片要知道自己属于哪个任务、任务现在什么状态（plan-card.tsx）。`detailReady`：任务详情取得到时
  // 方案在输入框上方的胶囊里（v0.10.2 需求15 批次03），消息里 `jishu-plan` 代码块渲染的那张不再重复出现。
  const detailReady = cc?.detail?.task.id === taskId;
  const leadContext = useMemo<LeadTaskContextValue>(() => ({ taskId, taskStatus, detailReady }), [taskId, taskStatus, detailReady]);
  // 输入框上方的方案胶囊（v0.10.2 需求15 批次03 F3）：默认折叠一行摘要，点开居中展开方案卡；和任务有关的
  // 那条小条（上次的调整没成功）浮在它上面。数据取任务当前的步骤，详情取不到它自己不画。
  const composerAbove = useMemo(() => <LeadPlanFloating taskId={taskId} />, [taskId]);
  // 输入框那一排的只读「执行设置」胶囊（v0.10.2 需求15 第 9 条）：任务建好以后一直在；详情还没到
  // （或任务已删）那一拍先不画。任务开了 Worktree 模式时，同一排再挂一枚「Worktree」徽标
  // （v0.10.2 需求16 1.8：点开说明集成分支和每一步的树）。
  const composerAfterChip = useMemo(
    () =>
      detailReady && cc?.detail ? (
        <>
          <LeadWorktreeBadge detail={cc.detail} />
          <TaskSettingsChip task={cc.detail.task} />
        </>
      ) : undefined,
    [detailReady, cc?.detail],
  );
  // 引擎正让主智能体出方案 / 调整方案的那一轮（v0.10.2 需求15 批次02 17.4，E48）：人在主会话里发的
  // 话排在后面——输入框上方一句提示，发送进待发送区、标「已排队」，那一轮结束由 Route 2 自动送出。
  // 判定和方案卡「正在调整方案」同一个来源（`leadPlanTurnActiveOf`），再剔掉「主智能体在等用户接话」
  // 的那一种（那时人说话不受阻）。状态只说明「任务在等方案」，不说明「这一轮还在跑」：出方案那一轮
  // 被人点停以后时间线上什么都不记（v0.10.1 需求4 批次08）、任务也停在「待分派」，只看状态会一直以为
  // 这一轮还在跑，人的话排在一个早已结束的回合后面永远等不到它结束（OT-4，2026-12-19 晚真机）。
  // 「在不在跑」取事实，两条互相印证：这条会话在前端看得见的流（`leadStreaming`）；看不见时问一次
  // 后端的回合表（`chat_turn_active`——出方案那一轮事件发界面、答得上来，点停 / 出错 / 正常结束都答
  // 「不在跑」；引擎私下问它的复核 / 处置那一轮答「不在跑」，那本来也不该拦）。问的结果只用来**推翻**
  // 排队（答「不在跑」才放行直发）：答「在跑」、还没答上来、问失败，都照旧排队——不知道的时候保持
  // 现状，不把 IPC 毛刺当回合结束。
  const statusSaysPlanTurn = detailReady && leadPlanTurnActiveOf(cc?.detail);
  const [askedTurnRunning, setAskedTurnRunning] = useState<boolean | null>(null);
  useEffect(() => {
    setAskedTurnRunning(null);
    if (!statusSaysPlanTurn || leadStreaming || !session_id) return;
    let cancelled = false;
    invokeCommand<boolean>("chat_turn_active", { sessionId: session_id })
      .then((active) => {
        if (!cancelled && typeof active === "boolean") setAskedTurnRunning(active);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [statusSaysPlanTurn, leadStreaming, session_id]);
  const planTurnQueuing = statusSaysPlanTurn && (leadStreaming || askedTurnRunning !== false);
  const queueBehindPlanTurn = useMemo(
    () =>
      planTurnQueuing
        ? { hint: t("commandCenter.lead.planQueueHint"), note: t("commandCenter.lead.planQueuedNote") }
        : null,
    [planTurnQueuing, t],
  );

  // 还没有会话页可挂的几种情形（读取中 / 读不到 / 没有会话）：在这一栏正中给一句说明。
  const centered = "flex flex-1 min-h-0 items-center justify-center p-6";
  if (error !== null) {
    return (
      <div className={centered}>
        <InlineNotice tone="error">{error}</InlineNotice>
      </div>
    );
  }
  if (!info && !launching) {
    // 会话信息还在读：那句话（待交接的第一句）照画——主区在详情到达那一刻就把发起中的那一份交过来了，
    // 这里不画会空一下。需求27：读取期画骨架（头部条 + 消息行，和挂上来的会话页形状衔接），
    // 不再画居中「加载中」文字——「先有大概位置，再平滑渲染出内容」。需求31 B3 起骨架件与读取前
    //（main 的 launchSkeleton）共用同一件 LeadConversationSkeleton，前后是同一副。
    return (
      <LeadConversationSkeleton>
        {echo !== null && <LeadFirstMessageEcho text={echo} />}
      </LeadConversationSkeleton>
    );
  }
  if (launching) {
    // 和发起页按下回车以后是同一个样子（start-from-conversation 也给 ChatPage `launchPending`）：任务建出来、
    // 这一栏挂上来的那一拍不跳回「发起页 + 气泡挂在输入框上方」，也不写「方案还没出来，主智能体还没有自己的会话」。
    // 会话页按任务加 key（与下面真会话页同一把）：会话号到了原位换过去、整页不重挂，换任务才重挂。
    return (
      <LeadActionStreamShield>
        <LeadTaskContext.Provider value={leadContext}>
          <AgentContext.Provider value={providerValue}>
            <div className="min-h-0 flex-1" data-lead-conversation="pending" data-lead-agent={knownAgentId}>
              <ChatPage
                key={taskId}
                currentProject={project}
                hideSidebar
                navigateToSession={launch?.taskId === taskId ? launch.liveId : echoLiveId}
                launchPending={{ title: taskTitle }}
                composerAbove={composerAbove}
                composerAfterChip={composerAfterChip}
                onRefresh={NO_REFRESH}
                sessionNames={null}
                refetchNames={NO_NAMES}
                onSwitchProject={NO_SWITCH}
              />
            </div>
          </AgentContext.Provider>
        </LeadTaskContext.Provider>
      </LeadActionStreamShield>
    );
  }
  if (!session_id) {
    // 已有方案却找不到会话：多半是升级前建的任务（那时分派者的会话号没记进档案）。
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {echo !== null && <LeadFirstMessageEcho text={echo} />}
        <div className={centered}>
          <p className="text-sm leading-relaxed text-muted-foreground" data-lead-no-session>
            {t(hasPlan ? "commandCenter.lead.sessionMissing" : "commandCenter.lead.noSession")}
          </p>
        </div>
      </div>
    );
  }
  return (
    // 这一条会话还在输出时，没写完的动作块写「正在读取…」；这一轮结束了写「没有写完」（lead-action-stream.tsx）。
    <LeadActionStreamShield live={leadStreaming}>
      <LeadTaskContext.Provider value={leadContext}>
        <AgentContext.Provider value={providerValue}>
          <div className="min-h-0 flex-1" data-lead-conversation={session_id} data-lead-agent={agent_id}>
            <ChatPage
              key={taskId}
              currentProject={project}
              hideSidebar
              navigateToSession={session_id}
              // 主智能体的会话在档案库里打着标，常规会话区不列它；这一页看的就是它，点名要。
              includeLeadSessions
              onRegisterReload={registerReload}
              onRefresh={NO_REFRESH}
              sessionNames={sessionNames}
              refetchNames={NO_NAMES}
              onSwitchProject={NO_SWITCH}
              // 先画的那份画在消息列表第一行的位置，读到的那一拍原位替换（不叠在会话头上面：那样交接时这句话会跳）。
              listLeading={echo !== null ? <LeadFirstMessageEcho text={echo} inList /> : undefined}
              // 输入框上方的方案胶囊（v0.10.2 需求15 批次03 F3）：状态是活的，任务每变它就跟着变。
              composerAbove={composerAbove}
              // 输入框那一排的只读「执行设置」胶囊（v0.10.2 需求15 第 9 条）。
              composerAfterChip={composerAfterChip}
              // 主会话出方案那一轮：人的话进待发送区（v0.10.2 需求15 批次02 17.4）。
              queueBehindPlanTurn={queueBehindPlanTurn}
            />
          </div>
        </AgentContext.Provider>
      </LeadTaskContext.Provider>
    </LeadActionStreamShield>
  );
}
