/**
 * agent-event 管线（v0.9.3 需求10 / M1①，自 chat-page.tsx mount-only 监听
 * 整体迁出，逐字搬迁零行为变化）。
 *
 * 职责：agent-event 流式块 → 会话路由（当前 agent 或正在查看的会话）→
 * streamStore 推送 / 会话缓存维护（别名/截断/回写）/ 乐观会话列表刷新 /
 * 审批与交互请求排队 / steer 占位与回合收尾（引导重发/暂存领取）。并行流式的基础：
 * 块按 session 路由进各自 store 条目，与当前选中会话无关。
 *
 * 依赖注入：监听体只引用 refs 与稳定 setter（原 useEffect 即 mount-only +
 * refs 设计），deps 对象由壳层组装；返回清理函数（语义同原 effect cleanup）。
 *
 * 分层注：chat-page-utils 的纯函数/类型暂经页面模块导入（历史错位，后续
 * 随 M 线推进上移到 components/sessions——见需求10 方案）。
 */
import { listen } from "@tauri-apps/api/event";
import type { MutableRefObject, Dispatch, SetStateAction } from "react";
import type { TFunction } from "i18next";
import type { AgentEventPayload } from "@/types";
import { streamStore } from "@/hooks/use-stream-store";
import { invokeCommand } from "@/hooks/use-invoke";
import type { Message, Session } from "@/types";
import { isAppWindowActive } from "../window-activity";
import { interactionRequestFromEvent } from "@/lib/conversation-interaction";
import {
  buildInteractionInsertions,
  commitAssistantWithInteractions,
} from "@/lib/deferred-user-message";
import {
  buildAssistantContentFromStreamState,
  extractRealSessionId,
  uniqueSessionsById,
  type PendingChatApproval,
  type PendingChatInteraction,
} from "@/pages/chat-page-utils";
import type {
  ChatInputHandle,
  StagedCompactionRunner,
  StagedGuideApi,
} from "@/components/sessions/chat-input";
import type { StagedMessage } from "@/components/sessions/message-staging";
import { stagedCompactionArgs } from "@/lib/slash-command-parse";
import {
  getCachedSessionMessages,
  setCachedSessionMessages,
} from "./session-cache";
import { emitSessionSignal } from "../signals";
import { steerCoordinator, type SteerQueueItem } from "./steer-coordinator";
import { sanitizeSteerSplits } from "./steer-projection";
import { isSupersededAbort } from "./turn-ownership";
import { isStaleAfterHubTurn, noteHubTurnCommitted } from "./hub-turns";
import { devLog } from "@/lib/dev-log";

/** v0.9.4 需求6 v2：AI 标题生成前端触发一次守卫（会话 id 维度，进程内）。 */
const titledOnce = new Set<string>();


export interface AgentEventPipelineDeps {
  // —— refs（监听体只读 .current）——
  activeIdRef: MutableRefObject<string | null>;
  chatInputRef: MutableRefObject<ChatInputHandle | null>;
  isAwayFromBottomRef: MutableRefObject<boolean>;
  lastRealSessionIdRef: MutableRefObject<string | null>;
  messageAreaRef: MutableRefObject<HTMLDivElement | null>;
  newSessionStreamIdsRef: MutableRefObject<Set<string>>;
  pendingReplyStartedAtRef: MutableRefObject<Map<string, number>>;
  /** v0.9.4 需求7 测试期重构：停止时本地乐观提交标记（会话 key → 时刻）。
   * turn_complete(Aborted) 凭此跳过重复提交，但收口（重发/drop）照常。 */
  abortLocalCommitRef: MutableRefObject<Map<string, number>>;
  projectIdRef: MutableRefObject<string | null>;
  projectPathRef: MutableRefObject<string | null>;
  refetchSessionsRef: MutableRefObject<((silent?: boolean) => Promise<Session[]>) | null>;
  selectedSessionRef: MutableRefObject<string | null>;
  sessionsRef: MutableRefObject<Session[] | null>;
  stagedApiRef: MutableRefObject<StagedGuideApi | null>;
  /** 「领一条待发送区的话发出去」的入口，由这条管线填、壳层调：回合在别的页面上跑完的时候没有回合结束事件
   *  经过这里，输入框发现这个会话其实空闲了、待发送区里还有话，要从这个入口领（和回合结束同一个出口）。 */
  deliverStagedRef?: MutableRefObject<((sessionKey: string) => void) | null>;
  supportsSteerRef: MutableRefObject<boolean>;
  /**
   * v0.9.8 需求23：把这个会话在会话列表里的消息换成给定的一份。侧栏搜索与摘要读的是列表，
   * 而列表只在读取时从磁盘读一次——回合结束时同步，列表里这一项才跟正文是同一份消息。
   */
  syncSessionListMessagesRef: MutableRefObject<((
    sessionId: string,
    messages: Message[],
    options?: { touchLastActive?: boolean },
  ) => void) | null>;
  /**
   * v0.9.8 评审修复轮 R2（裁决 4）：执行一条轮到了的排队压缩（引擎此刻空闲）。
   * 排队的压缩在待发送区里与普通消息同队——领到它时走这里，不是 send_message。
   */
  runStagedCompactionRef: MutableRefObject<StagedCompactionRunner | null>;
  /** 取走「这个会话当前这次压缩是用户发起的」标记（见 use-compaction）。压缩结束时据此决定
   *  要不要领取待发送区：引擎在自己起的回合开头做的自动压缩不是队列里的一员。 */
  takeCompactionRequest: (sessionId: string) => boolean;
  /**
   * v0.10.3 需求2 批次07（c）：自动送暂存消息（Route 2）前，这条会话的缓存要是旧了（上次读盘之后有过机枢代送的
   * 回合、页面没接着流）先补读再发。壳层给：页面按自己的项目读盘。给不了 / 不旧 → 照旧立刻发。
   */
  reconcileBeforeSendRef?: MutableRefObject<((sessionId: string) => Promise<void>) | null>;
  visitedSessions: MutableRefObject<Set<string>>;
  // —— 稳定 setter ——
  // v0.10.0 需求6-A：思考档位按会话记后由 use-session-thinking-level 提供（不再是页面上的 useState）。
  setLiveThinkingLevel: (level: string) => void;
  setOptimisticSessions: Dispatch<SetStateAction<Session[]>>;
  setPendingApprovals: Dispatch<SetStateAction<PendingChatApproval[]>>;
  setPendingInteractions: Dispatch<SetStateAction<PendingChatInteraction[]>>;
  setSelectedSession: Dispatch<SetStateAction<string | null>>;
  setSessionMessages: Dispatch<SetStateAction<Message[]>>;
  // —— 壳层回调（useCallback 稳定引用）——
  /** 该智能体是否声明了会话标题生成（能力位，不按身份）。 */
  canGenerateSessionTitle: (agentId: string) => boolean;
  refreshSessionUsage: (sessionId: string) => void;
  t: TFunction;
}

export function startAgentEventPipeline(deps: AgentEventPipelineDeps): () => void {
  let unlistenFn: (() => void) | null = null;
  let cancelled = false;
  // v0.9.4 需求8：工具进度节流表（`${cid}\x1f${call_id}` → 上次放行时刻）。
  const toolProgressThrottle = new Map<string, number>();
  // v0.9.4 需求12：thinking 聚合观测表（think-<cid> → start/last）
  const thinkingAggRef = new Map<string, { start: number; last: number }>();
  // v0.9.8 需求7 补充轮：引擎空闲的统一出口——回合结束（turn_complete）与
  // 上下文压缩结束（纯压缩流终结）都走到这里：把这个对话暂存区里的下一条
  // 消息发出去。此前只有回合结束会发；压缩不发 turn_complete，压缩期间
  // 暂存的消息就一直留在待发送区。
  //
  // Route 2 (orthogonal to manual guide): when the turn ends, auto-send
  // any messages the user staged but did NOT manually guide. claimAll
  // (finalKey) synchronously marks them sent for THIS session, so a
  // manual click racing this moment (or a re-click) is blocked by the
  // shared claimed-id set — each staged guide is delivered exactly once.
  // Gated on !followUpExpected so it never competes with a manual
  // steer's follow-up turn (that turn fires its own turn_complete,
  // which re-evaluates).
  // （这个 gating 在回合结束的调用点；压缩结束没有手动引导的后续回合，直接调。）
  //
  // 需求11 #2（2026-11-11 用户实测回归）：**逐条发送**——回合完成只发
  // 队首一条，剩余原序放回待发送区（restore un-claim），下一回合的
  // turn_complete 再发下一条；多条不再 join("\n") 合并一口气发出。
  // 顺序即待发送区顺序（含 #3 拖拽调序）。
  //
  // Targets the session whose turn just completed (finalKey), NOT the
  // currently-viewed session. Staging state is partitioned by session
  // (stagedMessagesBySession), so a background session's turn_complete
  // claims only its own staged guides — never another conversation's.
  // This fixes the case where the user staged a guide in session A,
  // switched to B, and A's completion (while viewing B) must still send
  // A's staged guide. Claiming is gated only on deps.stagedApiRef existing
  // (the ChatInput must be mounted) and !followUpExpected; the viewed
  // session is irrelevant.
  //
  // v0.9.8 需求21：按**对话身份**领取，不靠键碰巧一致。暂存区按「界面当时的会话键」
  // 分区，同一个对话的身份会从临时键换成真实 id——此前只按 finalKey 领：新对话一建立
  // 就点停止再重发时，消息暂存在临时键下，而回合结束事件已带着真实 id 到达，两个键
  // 对不上，领取落空，这条消息就永远留在待发送区不被投递。现在把这个对话的全部
  // 身份键（解析后的键、事件携带的键、临时键）下的一次性都取出来，仍按入队顺序
  // 逐条发送。
  const deliverNextStagedGuide = (cid: string, finalKey: string, trigger: "turn_complete" | "compaction_end" | "handled" | "observed_idle"): void => {
    if (!deps.stagedApiRef.current) return;
    const identityKeys = streamStore.identityKeys(finalKey);
    if (cid && !identityKeys.includes(cid)) identityKeys.push(cid);
    let claimed: StagedMessage[] = [];
    for (const key of identityKeys) {
      claimed = claimed.concat(deps.stagedApiRef.current.claimAll(key));
    }
    if (claimed.length === 0) return;
    devLog("pipeline", "自动发送暂存消息（引擎空闲）", {
      session: finalKey,
      trigger,
      claimed: claimed.length,
    });
    const first = claimed[0];
    const rest = claimed.slice(1);
    // 需求11 #2 逐条发送：只发队首一条，其余原序放回待发送区（放回 = 插回
    // 队首，失败回滚与「发一条放回剩余」都不被打乱；期间新暂存的排其后）。
    if (rest.length > 0) {
      deps.stagedApiRef.current.restore(finalKey, rest);
    }
    // v0.9.8 评审修复轮 R2（裁决 4）：排队的上下文压缩与普通消息等价处理——
    // 轮到它且引擎空闲时执行压缩，不是发消息。压缩结束后（compaction_end）
    // 再领下一条。条目可以编辑，以当前内容为准：内容已不是 /compact 的，
    // 按普通消息发出去。
    const compactionArgs = stagedCompactionArgs(first);
    if (compactionArgs !== null) {
      const runner = deps.runStagedCompactionRef.current;
      if (!runner) {
        deps.stagedApiRef.current?.restore(finalKey, [first]);
        return;
      }
      // 没启动（这个会话已有压缩在途）：这一条还没轮到——放回队首，用户看得见、可删可改；
      // 已经在压缩的那一次结束时会再领到它。修前条目被领走就没了，排在后面的消息没人投递。
      const putBack = () => deps.stagedApiRef.current?.restore(finalKey, [first]);
      // 执行失败：执行器已经弹窗告诉过用户，这一条到此为止，不放回（收口轮界面实跑：
      // 压缩条目没有手动重试的入口，放回去只会在之后每个回合结束时被再领一次、再失败一次、
      // 再弹一次「压缩失败」窗，会话里一次多一条失败分隔线，用户只能手动删掉它才停得下来）。
      // 它已经出队，排在后面的消息照常轮到——与压缩正常做完之后一样。压缩结束事件先到时
      // 那边已经领过了，这里再领一次什么都领不到，不会重复发。
      const failed = () => deliverNextStagedGuide(cid, finalKey, "compaction_end");
      try {
        void Promise.resolve(runner(finalKey, compactionArgs || null, first.context)).then(
          (outcome) => {
            if (outcome === "skipped") putBack();
          },
          failed,
        );
      } catch {
        failed();
      }
      return;
    }
    // v0.9.4 需求8 补充：暂存附件标记行随自动发送附加（与手动引导
    // 同通道——文件落盘 + Read 引用）。逐条化后只带本条自己的附件。
    let fileBlock = "";
    if (first.fileLines && first.fileLines.length > 0) {
      fileBlock = "\n" + "\n" + "<!--JISHU_HUB_IMAGES_BEGIN-->" + "\n" + "[用户在本次对话中上传了以下文件，请使用 Read 工具查看对应的文件路径：]" + "\n" + first.fileLines.join("\n") + "\n" + "<!--JISHU_HUB_IMAGES_END-->";
    }
    const merged = first.content + fileBlock;
    // v0.10.3 需求2 批次07（c）：发话前对账——上次读盘之后这条会话上有过机枢代送的回合、页面没接着流，
    // 缓存里的那一份是旧的：先补读再发，别把这句排到旧消息后面（补读由壳层给：页面按自己的项目读盘）。
    // 不旧 / 给不了补读办法 → 照旧立刻发（同一条微任务链上，时序不变）。
    const proceed = (): void => {
    // Start WITHOUT pendingUserMessage: send_message delivers the
    // message to the backend (JSONL), so the reply's turn_complete
    // must NOT re-commit it (would duplicate). Commit it into the
    // cache ourselves here, exactly once.
    streamStore.start(finalKey, null, [], { committedUserMessage: true });
    if (cid !== finalKey) streamStore.alias(finalKey, cid);
    deps.pendingReplyStartedAtRef.current.set(finalKey, Date.now());
    const autoBase =
      getCachedSessionMessages(finalKey)
      ?? getCachedSessionMessages(cid)
      ?? [];
    const autoUpdated = [...autoBase, {
      role: "user" as const,
      content: [{ type: "text" as const, text: merged }],
      timestamp: Date.now(),
    }];
    setCachedSessionMessages(finalKey, autoUpdated);
    if (cid !== finalKey) setCachedSessionMessages(cid, autoUpdated);
    if (deps.selectedSessionRef.current === cid || deps.selectedSessionRef.current === finalKey) {
      deps.setSessionMessages(autoUpdated);
    }
    // v0.9.8 需求3：按暂存条目自带的会话发送上下文投递（入队时
    // 捕获——面单写地址；跟会话走，与界面停留项目无关）。
    void (async () => {
      try {
        await invokeCommand("send_message", {
          agentId: first.context.agentId,
          projectPath: first.context.projectPath,
          sessionId: finalKey,
          message: merged,
        });
      } catch (err) {
        devLog("pipeline", "Auto-send of staged guides failed:", err);
        streamStore.drop(finalKey);
        // v0.9.8 评审修复轮 R2：只放回发失败的这一条。其余的在领取时已经
        // 放回待发送区了——此前连它们一起再放一遍，同一条出现两份、各发一次。
        deps.stagedApiRef.current?.restore(finalKey, [first]);
      }
    })();
    };
    const reconcile = deps.reconcileBeforeSendRef?.current;
    if (reconcile && isStaleAfterHubTurn(finalKey)) {
      devLog("pipeline", "自动送暂存消息前先补读：这条会话上有过机枢代送的回合、缓存旧了", { session: finalKey });
      void reconcile(finalKey).then(proceed, proceed);
    } else {
      proceed();
    }
  };
  if (deps.deliverStagedRef) {
    deps.deliverStagedRef.current = (sessionKey) => deliverNextStagedGuide(sessionKey, sessionKey, "observed_idle");
  }

  listen<AgentEventPayload>("agent-event", (event) => {
      const payload = event.payload;
      const chunks = Array.isArray(payload) ? payload : [payload];

      for (const chunk of chunks) {
        // Ignore chunks for agents we're not currently using.
        if (chunk.agent_id !== deps.activeIdRef.current) {
          continue;
        }

        const cid = chunk.session_id;

        // v0.9.4 需求12：dev 日志（关键 chunk；高频 delta 不逐条）。
        if (chunk.data.kind !== "text_delta" && chunk.data.kind !== "thinking") {
          devLog("pipeline", `chunk ${chunk.data.kind}`, {
            session: cid,
            agent: chunk.agent_id,
            detail: "reason" in chunk.data ? String((chunk.data as { reason?: string }).reason ?? "")
              : "call_id" in chunk.data ? String((chunk.data as { call_id?: string }).call_id ?? "")
              : undefined,
          });
        }
        // thinking 聚合观测（用户实测：模型思考 50s+ 无感知）——首条记开始、
        // 每 15s 记持续、结束（tool_use_start/text）记总时长。
        if (chunk.data.kind === "thinking") {
          const tk = `think-${cid}`;
          const now = Date.now();
          const st = thinkingAggRef.get(tk);
          if (!st) {
            thinkingAggRef.set(tk, { start: now, last: now });
            devLog("pipeline", "模型开始思考", { session: cid });
          } else if (now - st.last > 15_000) {
            st.last = now;
            devLog("pipeline", `模型思考中…已持续 ${Math.round((now - st.start) / 1000)}s`, { session: cid });
          }
        } else if (chunk.data.kind === "tool_use_start" || chunk.data.kind === "text_delta") {
          const tk = `think-${cid}`;
          const st = thinkingAggRef.get(tk);
          if (st) {
            devLog("pipeline", `模型思考结束（持续 ${Math.round((Date.now() - st.start) / 1000)}s）`, { session: cid });
            thinkingAggRef.delete(tk);
          }
        }

        // v0.9.4 需求8：工具进度节流（per call_id 200ms）——bash 类长时工具
        // 的行级输出事件高频，逐事件打 store 会冲击渲染；进度语义允许
        // 200ms 粒度。表随管线生命周期（stop 时清）。

        if (chunk.data.kind === "tool_use_progress") {
          const key = `${cid}\x1f${chunk.data.call_id}`;
          const now = Date.now();
          const last = toolProgressThrottle.get(key);
          if (last !== undefined && now - last < 200) {
            continue;
          }
          toolProgressThrottle.set(key, now);
        }

        if (chunk.data.kind === "approval_request") {
          // v0.9.2 需求1 M4：审批信号（桌面通知等 event-hook 插件消费）。
          emitSessionSignal({
            type: "approval-request",
            sessionId: cid,
            agentId: chunk.agent_id,
          });
          const approval: PendingChatApproval = {
            sessionId: cid,
            requestId: chunk.data.request_id,
            approvalKind: chunk.data.approval_kind,
            payload: chunk.data.payload,
          };
          deps.setPendingApprovals((current) => {
            const exists = current.some(
              (item) =>
                item.sessionId === approval.sessionId
                && item.requestId === approval.requestId,
            );
            return exists ? current : [...current, approval];
          });
        }

        if (chunk.data.kind === "interaction_request") {
          const request = interactionRequestFromEvent(chunk.data);
          deps.setPendingInteractions((current) => {
            const next: PendingChatInteraction = {
              agentId: chunk.agent_id,
              sessionId: cid,
              request,
            };
            const exists = current.some(
              (item) =>
                item.agentId === next.agentId
                && item.sessionId === next.sessionId
                && item.request.requestId === next.request.requestId,
            );
            return exists ? current : [...current, next];
          });
        }

        // v0.9.4 需求7 测试期重构：会话键解析（cid → resolvedId 优先）。
  const finalKeyRef = (cid: string): string => streamStore.getState(cid)?.resolvedId ?? cid;
  // v0.9.4 需求7 测试期重构：clear_queue 对账全量入 SteerCoordinator。
        // steering（用户引导）进 pendingResend（Abort 终结时重发——用户期望
        // 「引导被回复」而非作废）；followUp 回填输入框（v0.9.1 语义）。
        // 占位即队列投影，reconcileCleared 内部同步消化（含展开变形兑底）。
        if (chunk.data.kind === "steer_queue_cleared") {
          const finalKey = streamStore.getState(cid)?.resolvedId ?? cid;
          const queueKey = steerCoordinator.isEmpty(finalKey) ? cid : finalKey;
          const { followUps, undeliverable } = steerCoordinator.reconcileCleared(
            queueKey,
            chunk.data.texts,
            chunk.data.follow_up_texts ?? [],
          );
          // followUp 部分维持 v0.9.1 回填语义（仅正查看的会话，切走不越权改草稿）。
          // v0.9.8 评审修复轮 R2：这个会话没有入队记录、无从投递的 steering
          // 同样回填——不丢用户输入，也不拿空地址去发。
          const toComposer = undeliverable.length > 0 ? [...undeliverable, ...followUps] : followUps;
          if (
            toComposer.length > 0
            && (cid === deps.selectedSessionRef.current || cid === streamStore.getState(cid)?.resolvedId)
          ) {
            deps.chatInputRef.current?.restoreTexts(toComposer);
          }
          continue;
        }

        // v0.9.4 需求7 测试期重构补丁：steer 注入事实落地时消费队列——pi 的
        // steering 是「turn 边界转新 turn」形态（A 无工具 gap 时 B 不 fold 进
        // 当前 turn），且 hub 将多 turn 的 TurnComplete 缓冲合并为最后一个，
        // 旧的「turn_complete 时按队列消费」永远不触发 → 队列残留 → 占位
        // 永挂底部 + steer user 消息不提交（用户实测 B 一直在最下面）。
        // 注入事实以 steer_injected 到达为准（流内 steerTexts 同步记录），
        // 消费精确匹配队首文本；提交路径（turn_complete 交错）同步改为以
        // 流内 steerTexts 为源。
        if (chunk.data.kind === "steer_injected") {
          const finalKey0 = finalKeyRef(cid);
          const queueKey0 = steerCoordinator.isEmpty(finalKey0) ? cid : finalKey0;
          // 不在本页待发送区里、此刻也没有流的引导：是后端自己交给引擎的（人在看板上给执行中的步骤
          // 推进、主智能体让引擎给某一步补话），回合之外到达、被运行时改作一条新消息发出——接下来
          // 的一轮就是回答它。先把它画成本轮的用户消息（和人在这里发了一句一样）；不画的话，这一轮的
          // 回复下面就没有这句话，要等重新读会话才出现。
          const fromElsewhere =
            steerCoordinator.isEmpty(queueKey0) && streamStore.getState(cid) === null;
          steerCoordinator.consumeInjected(queueKey0, chunk.data.content);
          if (fromElsewhere && chunk.data.content) {
            streamStore.start(finalKey0, chunk.data.content);
            if (cid !== finalKey0) streamStore.alias(finalKey0, cid);
            deps.pendingReplyStartedAtRef.current.set(finalKey0, Date.now());
            continue;
          }
        }

        // 需求1 A7：会话内 thinking 生效值（Pi clamp 后）回传。
        // v0.10.0 需求6-A：只认正在查看的会话——后台会话起进程时也会报自己的档位，
        // 不能盖掉当前会话选择器上显示的值（判定与上面草稿回填同一条）。
        if (
          chunk.data.kind === "thinking_level_changed"
          && (cid === deps.selectedSessionRef.current || cid === streamStore.getState(cid)?.resolvedId)
        ) {
          deps.setLiveThinkingLevel(chunk.data.level);
        }

        // v0.8.0 需求10：上下文压缩状态——压缩进度由内容流中的两态分隔线
        // （压缩中… → 已压缩）呈现；此处在压缩结束沿即时刷新圆环用量
        // （record_compaction 已把水位更新为 窗口-压缩后规模），会话完成
        // 后 turn_complete 沿再刷新一次。
        if (chunk.data.kind === "compaction_status") {
          if (!chunk.data.active) {
            const st0 = streamStore.getState(cid);
            const usageSid = st0?.resolvedId ?? cid;
            void deps.refreshSessionUsage(usageSid);
            // v0.9.4 需求13：压缩流程不发 turn_complete（它是 operation 不是
            // turn）——压缩引发的纯压缩流（divider 到达时 pushTracked 自动
            // start，pending=null）在 active=false（权威结束信号）到达时终结：
            // divider 按回放形态（JSONL compaction entry → assistant 消息单
            // divider）提交进缓存，再 drop。否则"处理中"永挂 + 压缩结束后
            // 停止打空（pi 已空闲，无 turn_complete(Aborted) 收尾）。
            if (
              st0 && st0.pendingUserMessage === null && !st0.committedUserMessage
              && st0.text === ""
              && st0.thinking === "" && st0.tools.length === 0
              && st0.steerTexts.length === 0 && !st0.error
            ) {
              const finalKey = st0.resolvedId ?? cid;
              let dividerAt = -1;
              for (let i = st0.content.length - 1; i >= 0; i--) {
                const block = st0.content[i];
                if (block.type === "phase_divider" && block.phase === "compaction") {
                  dividerAt = i;
                  break;
                }
              }
              const divider = dividerAt >= 0 ? st0.content[dividerAt] : undefined;
              if (divider) {
                const base = getCachedSessionMessages(finalKey)
                  ?? getCachedSessionMessages(cid) ?? [];
                // v0.10.1 需求1 D11 甲：分隔线后面的提示行（压缩花费）跟着分隔线一起提交——回放读会话
                // 文件时也是这一条消息（分隔线在前、提示在后）。只提交分隔线的话，压缩花费当次看不到、
                // 重开会话才出来（2026-12-09 真机上看到的）。
                const notices = st0.content.slice(dividerAt + 1).filter((b) => b.type === "notice");
                const updated = [...base, {
                  role: "assistant" as const,
                  content: [divider, ...notices],
                  timestamp: Date.now(),
                }];
                setCachedSessionMessages(finalKey, updated);
                // v0.9.6 需求1 完善修复②：当前查看的会话即时反映完成分隔线
                //（此前只写缓存不更新视图 state——流 drop 后界面回到旧消息
                // 列表，用户观感「压缩完成分隔线消失了」；JSONL 回放本就含
                // divider，重载会话可见，此处补齐当次会话的即时呈现）。
                const viewed = deps.selectedSessionRef.current;
                if (viewed === cid || viewed === finalKey) {
                  deps.setSessionMessages(updated);
                  // v0.10.1 需求1 D11 甲：带提示行的这一条比流里高出一行，贴着底看的人要跟着到底，
                  // 不然压缩花费那一行只露出半截（和回合收尾那一段同一个做法；上翻的人不动）。
                  if (notices.length > 0 && !deps.isAwayFromBottomRef.current) {
                    requestAnimationFrame(() => {
                      requestAnimationFrame(() => {
                        const currentViewed = deps.selectedSessionRef.current;
                        if (currentViewed !== cid && currentViewed !== finalKey) return;
                        const scrollEl = deps.messageAreaRef.current;
                        if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
                      });
                    });
                  }
                }
              }
              streamStore.drop(finalKey);
              // v0.9.8 评审修复轮 R2：「点过停止」在这条流上留下的本地提交标记
              // 随流终结一并结算——标记只属于这个令牌的流；流没了它就是一张
              // 过期便签，之后新回合以中止收场时会被当成旧回执而不收口。
              // 别的回合留下的标记（等它自己的终结者）不动。
              for (const key of new Set([finalKey, cid])) {
                if (deps.abortLocalCommitRef.current.get(key) === st0.turnToken) {
                  deps.abortLocalCommitRef.current.delete(key);
                }
              }
              devLog("pipeline", "压缩结束：终结纯压缩流（divider 已提交缓存）", { session: finalKey });
              // v0.9.8 需求7 补充轮：用户发起的压缩结束 = 引擎空闲 → 发出压缩期间暂存的消息。
              // 二轮评审 R3（P2-8）：只有用户发起的压缩才这样。引擎在自己起的回合开头做的
              // 自动压缩（流是分隔线到达时自动起的）结束时
              // 回合还在跑——排队的消息不发给正在跑的引擎，留给回合结束。
              if (deps.takeCompactionRequest(finalKey) || deps.takeCompactionRequest(cid)) {
                deliverNextStagedGuide(cid, finalKey, "compaction_end");
              }
            }
          }
          continue;
        }

        // Detect resolved session id and register it as an alias before pushing
        // (so subsequent chunks under the real id route to the same entry).
        const realId = extractRealSessionId(chunk.data);
        if (realId) {
          deps.lastRealSessionIdRef.current = realId;
          // 同 id 解析（无别名切换）同样标记连接建立。
          streamStore.markSessionResolved(realId);
        }
        if (realId && realId !== cid) {
          streamStore.alias(cid, realId);
          // v0.9.4 需求12 测试期修复：连接建立（②→③ 权威切换信号）。
          streamStore.markSessionResolved(cid);

          // Promote the optimistic session id to the real one in the UI.
          deps.setOptimisticSessions(prev => uniqueSessionsById(prev.map(s => s.id === cid ? { ...s, id: realId } : s)));
          if (deps.newSessionStreamIdsRef.current.has(cid)) {
            deps.newSessionStreamIdsRef.current.add(realId);
          }
          // Move messages cache entry from pending id to real id (and keep
          // both keys pointing at the same array for safety).
          const cached = getCachedSessionMessages(cid);
          if (cached) setCachedSessionMessages(realId, cached);
          // Migrate queued steer messages too. A user can guide (steer) while
          // a tool-bearing turn is running — often BEFORE the session id
          // resolves — so the steer is queued under the pending id. Without
          // this migration, turn_complete (which looks up by the resolved id
          // once known) would miss the queue, leaving the live "已引导"
          // placeholder stuck even though Pi already processed the steer
          // (visible only after a JSONL refresh).
          const queuedSteers = steerCoordinator.queueOf(cid);
          if (queuedSteers.length > 0) {
            steerCoordinator.moveKey(cid, realId);
          }
          // v0.9.8 需求21：待发送区随会话 id 解析搬家——与引导队列同点、
          // 同判定（只有「同一对话换 id」才搬，切换会话天然不受影响）。
          // 不搬：暂存在临时键下的消息在界面切到真实 id 时读成空列表而
          // 消失，回合结束的自动投递也领不到——消息无声丢失。
          deps.stagedApiRef.current?.moveKey(cid, realId);
          // 占位从队列派生（SteerCoordinator），moveKey 已同步——无需换键。
          deps.setPendingInteractions((current) =>
            current.map((item) =>
              item.agentId === chunk.agent_id && item.sessionId === cid
                ? { ...item, sessionId: realId }
                : item,
            ),
          );
          if (deps.selectedSessionRef.current === cid) {
            deps.setSelectedSession(realId);
            deps.selectedSessionRef.current = realId;
            deps.visitedSessions.current.add(realId);
          }
        }

        // v0.10.0 流式消息消失修复（原「需求4」）：后端报的用户消息已经在缓存末尾（打开会话时从磁盘读到了它，这个
        // 事件随后才被处理）——不再记草稿，按「已另行提交」处理；否则直播区会出现第二个
        // 气泡、回合结束再提交一遍。只认「末尾那一条就是它」：缓存是旧的（后面的轮次还没
        // 读进来）时末尾是更早的一条用户消息，哪怕文字相同也不算。
        if (chunk.data.kind === "user_message") {
          const cachedKey = streamStore.getState(cid)?.resolvedId ?? cid;
          const cached = getCachedSessionMessages(cachedKey) ?? getCachedSessionMessages(cid);
          const last = cached?.[cached.length - 1];
          const lastText = last?.role === "user"
            ? last.content.find((block) => block.type === "text")?.text
            : undefined;
          if (lastText !== undefined && lastText === chunk.data.content) {
            streamStore.markUserMessageCommitted(cid);
            continue;
          }
        }

        // Phase dividers and interaction requests may legitimately arrive after
        // a prior run's stream state was dropped; lifecycle-only events may not
        // create an empty continuation stream.
        if (!streamStore.pushTracked(cid, chunk)) {
          continue;
        }

        // v0.9.6 需求8 F2：回合终结撤卡——turn_complete（完成/中止/错误）意味着
        // mid-turn 交互（问答/确认卡）在 pi 侧必然已收口或作废；此前不清队列，
        // 陈旧卡占据队头会让后续新问答提交到已作废的 request_id（pi 静默丢，
        // 用户观感「提交了没反应」）。FollowUp 交付的卡不受影响——它们的
        // 设计语义就是回合结束后等用户补答转新消息；hint 省略（undefined）
        // 按 follow_up 回落（conversation-interaction.ts 映射约定，后端同
        // 款回落）同样保留（2026-11-07 评审补测试时修正：原 `hint !==
        // undefined &&` 会把这类卡连带误撤）。
        if (chunk.data.kind === "turn_complete") {
          deps.setPendingInteractions(current => {
            const resolvedKey = streamStore.getState(cid)?.resolvedId ?? cid;
            const kept = current.filter((item) => {
              if (item.sessionId !== cid && item.sessionId !== resolvedKey) return true;
              return item.request.deliveryHint !== "mid_turn";
            });
            return kept.length === current.length ? current : kept;
          });
        }
        // v0.9.8 评审修复轮 R2（裁决 2 / 契约 C1）：回合以 `Handled` 结束 =
        // 这条流是一条扩展命令，引擎已经执行完它。扩展命令不落用户消息、
        // 不起回合（与 pi 原生 TUI 一致：界面不留这条命令的用户气泡）——这条
        // 流是为它乐观起的，整条丢弃：不提交消息、不发完成通知、不生成标题。
        // 引擎此刻空闲，待发送区的下一条照常投递。
        if (chunk.data.kind === "turn_complete" && chunk.data.reason === "Handled") {
          const handledState = streamStore.getState(cid);
          const handledKey = handledState?.resolvedId ?? cid;
          streamStore.drop(cid);
          // 「点过停止」在这条流上留下的本地提交标记随流终结结算（只结算属于
          // 这个令牌的；别的回合等它自己的终结者）。
          for (const key of new Set([handledKey, cid])) {
            if (deps.abortLocalCommitRef.current.get(key) === handledState?.turnToken) {
              deps.abortLocalCommitRef.current.delete(key);
            }
            deps.pendingReplyStartedAtRef.current.delete(key);
          }
          if (
            deps.newSessionStreamIdsRef.current.has(cid)
            || deps.newSessionStreamIdsRef.current.has(handledKey)
          ) {
            // 新会话的第一条就是扩展命令：列表里还没有这一项，重读把它加进来。
            deps.newSessionStreamIdsRef.current.delete(cid);
            deps.newSessionStreamIdsRef.current.delete(handledKey);
            deps.refetchSessionsRef.current?.(true).catch((e) => devLog("session", "refetch sessions failed:", e));
          }
          // 用量照常刷新：扩展命令若在引擎内部用了模型，圆环不该落后一拍（二轮评审 R3 P2-4）
          void deps.refreshSessionUsage(handledKey);
          devLog("pipeline", "扩展命令已执行：丢弃这条流（不留用户消息）", { session: handledKey });
          deliverNextStagedGuide(cid, handledKey, "handled");
          continue;
        }
        if (chunk.data.kind === "turn_complete") {
          // 二轮评审 R3（P2-4）：扩展命令的流以中止 / 错误收场时（执行期间点了停止、命令失败），
          // 输出照常收口，但它不是一次「对话回合」——不生成标题、不发完成通知 / 未读
          //（与 Handled 分支同一口径；与 TUI 一致——TUI 里命令执行完就回到输入提示）。
          const extensionCommandStream = streamStore.getState(cid)?.extensionCommand === true;
          // v0.9.4 需求6 v2：回合完成后触发 AI 标题生成（一次/会话；后端幂等
          // ——已有 session_info 即跳过，用户重命名不覆盖；失败静默回落规则
          // 截断标题）。仅声明 SESSION_TITLE_GENERATION 能力位的通道（不按
          // 身份——今天只有 jishu-self 的 pi 原生 JSONL 通道声明这一位）。
          if (deps.canGenerateSessionTitle(chunk.agent_id) && !extensionCommandStream) {
            const titledKey = streamStore.getState(cid)?.resolvedId ?? cid;
            if (!titledOnce.has(titledKey)) {
              titledOnce.add(titledKey);
              void invokeCommand<string | null>("session_generate_title", { sessionId: titledKey })
                .then((title) => {
                  if (title) emitSessionSignal({ type: "session-titled", sessionId: titledKey, title });
                })
                .catch((e) => devLog("session", '[session-title] generate failed:', e));
            }
          }
          // v0.9.2 需求1 M4：后台会话回合完成信号（正在查看的会话不打扰）。
          // v0.9.5 测试期修复（用户实测「系统通知没有效果了」）：「正在查看」
          // 修正为「窗口激活在看」——最小化/失焦时当前会话也通知（v0.9.5 起
          // subagent 集成主会话工具卡、不再产生后台会话，旧门控下通知实际
          // 触发面归零）；窗口激活时维持原语义（正在看的会话不打扰）。
          // 收版反馈（2026-11-12 用户实测「点开清掉的绿点切走又出现」）：
          // 信号发放移到 spurious-completion guard **之后**——被守卫丢弃的
          // 空转 turn_complete（Route 2 自动发送后旧进程的 early complete）
          // 不再写未读（原实现信号在守卫前，迟到空转事件反复重写未读）。
          const emitTurnCompleteSignal = () => {
            // 闭包捕获循环变量——TS 控制流收窄在函数体内失效，显式恢复。
            if (chunk.data.kind !== "turn_complete") return;
            if (extensionCommandStream) return;
            const turnCompleteBackground = cid !== deps.selectedSessionRef.current;
            if (turnCompleteBackground || !isAppWindowActive()) {
              emitSessionSignal({
                type: "turn-complete",
                sessionId: cid,
                agentId: chunk.agent_id,
                error: chunk.data.reason === "Error",
              });
              devLog("session", "turn-complete 通知信号已发", {
                session: cid,
                background: turnCompleteBackground,
                windowActive: isAppWindowActive(),
              });
            }
          };
          // Build final assistant/user messages from the accumulated state.
          const state = streamStore.getState(cid);
          const finalKey = state?.resolvedId ?? cid;
          // v0.8.0 需求10：用量以 Hub SQLite 为权威（Rust turn_end 记账，
          // 与页面在场无关）；回合结束后拉取最新前端缓存（圆环数据源）。
          void deps.refreshSessionUsage(finalKey);
          // Spurious-completion guard: when a follow-up streaming state was just
          // created at the end of a turn (a manually-guided steer committed as a
          // follow-up, or Route 2 auto-sending staged guides), the (re)launched
          // ACP/agent process can emit early turn_complete events (Complete,
          // Error, …) before its real reply has begun — carrying no assistant
          // text. Processing them would drop the freshly-created "thinking"
          // state, leaving a blank gap until the real reply's first token.
          // Detect them (follow-up started recently + no text produced) and skip:
          // keep the state so the pending reply fills it naturally. The marker
          // is retained across skips so consecutive spurious completions are all
          // ignored; it is cleared only when a genuine completion (with text) is
          // processed below, or expires after the window.
          const pendingReplyStartedAt = deps.pendingReplyStartedAtRef.current.get(finalKey)
            ?? deps.pendingReplyStartedAtRef.current.get(cid);
          // state must exist (an aborted turn whose state was already dropped by
          // handleAbort is null here and must NOT be skipped — its queued steers
          // still need committing). content/tools may hold ACP startup noise so
          // only text/thinking gate this.
          const hasNoReplyText = Boolean(state)
            && !(state!.text.length || state!.thinking.length);
          // 需求15：显式失败（Error/MaxTokens 结束或已记录错误文本）不是伪完成
          // ——快速失败（如 codex 模型 400 秒拒）曾被 2s 防伪守卫吞掉：不提交
          // 任何消息，流式态结束后用户消息与错误一起"消失"。失败必提交。
          const explicitFailure =
            chunk.data.reason === "Error"
            || chunk.data.reason === "MaxTokens"
            // v0.9.4 需求7 测试期修复二：Aborted 是用户主动动作的结果，必然
            // 真实（重发后 2s 内再引导+停止的二次 Abort 曾被守卫吞掉——引导
            // 丢失且重发 thinking 流无人 drop）——不受伪完成守卫约束。
            || chunk.data.reason === "Aborted"
            || Boolean(state?.error);
          if (
            pendingReplyStartedAt !== undefined
            && Date.now() - pendingReplyStartedAt < 2000
            && hasNoReplyText
            && !explicitFailure
          ) {
            // v0.9.6 需求6 F6 兜底定时器已于 2026-11-07 用户裁决拆除（需求9
            // 哲学「坚决信任 pi」的漏网之鱼）：跳过后若真回复永远不来，
            // 本会永卡「思考中」——由已修好的停止通道（F1）+ 消息即落盘
            // （F3）兜底，用户点停止即可；旧实现不认回合，5s 内重发的新
            // 回合会被误收口（评审 P1），故整体移除。
            continue; // 空转完成：不发 turn-complete 信号（见上方信号块注释）
          }
          // v0.9.8 评审修复轮 R1-4：这个中止回执属于**已被取代的旧回合**
          // （用户点停止后立刻重发：旧回合已本地提交、终结者迟到；新回合的
          // 流挂在同一个键上）。当前流不是它的收口对象——不提交、不移除、
          // 不清新回合的引导、不发完成通知；只结算旧回合遗留。判定见
          // turn-ownership（纯函数，单测锁行为）。
          if (
            isSupersededAbort(
              chunk.data.reason,
              state?.turnToken ?? null,
              [
                deps.abortLocalCommitRef.current.get(finalKey),
                deps.abortLocalCommitRef.current.get(cid),
              ],
              state,
            )
          ) {
            const currentTurnToken = state?.turnToken ?? null;
            for (const key of [finalKey, cid]) {
              if (deps.abortLocalCommitRef.current.get(key) !== currentTurnToken) {
                deps.abortLocalCommitRef.current.delete(key);
              }
            }
            // 旧回合的引导残留：引擎已作废其队列，本该重发；但新回合已在途
            //（消息已发出/缓冲中），此刻另发一条会把它取消。退回待发送区，
            // 新回合结束后按序自动发送——不丢、不取消新回合。
            const leftover = [
              ...steerCoordinator.takeResend(finalKey),
              ...steerCoordinator.takeResend(cid),
            ];
            for (const key of new Set([finalKey, cid])) {
              leftover.push(...steerCoordinator.queueOf(key));
            }
            for (const key of new Set([finalKey, cid])) {
              steerCoordinator.resetAborted(key);
            }
            if (leftover.length > 0 && deps.stagedApiRef.current) {
              deps.stagedApiRef.current.restore(
                finalKey,
                leftover.map((item) => ({
                  id: crypto.randomUUID(),
                  content: item.text,
                  files: [],
                  context: item.context,
                })),
              );
            }
            devLog("pipeline", "迟到的中止回执：属于已被取代的旧回合，不动当前流", {
              session: cid, finalKey, guidesBackToStaging: leftover.length,
            });
            continue;
          }
          emitTurnCompleteSignal();
          const isNewSessionStream =
            deps.newSessionStreamIdsRef.current.has(cid)
            || deps.newSessionStreamIdsRef.current.has(finalKey);
          // For transports without mid-turn steer (ACP), a queued guide that
          // couldn't be injected is sent as a real new message. Set in the
          // no-tool branch below; the actual streamStore.start + send_message
          // runs after this turn's drop(cid), so the new stream isn't cleared.
          let guideToSendAfterDrop: SteerQueueItem | null = null;
          const newMessages: Message[] = [];
          // 这一条回复用的渠道 / 模型：流里记着的（`reply_model` 事件）写进提交的助手消息，和从会话文件
          // 读出来的助手消息一样带着——会话头右上角只读的模型名读最后一条带它的助手消息。没记到就是空的
          //（别家智能体的传输没有这个事件）。
          const replyFields: Pick<Message, "provider" | "model"> = state?.replyModel
            ? { provider: state.replyModel.provider, model: state.replyModel.model }
            : {};
          // v0.9.8 评审修复轮 R2（C1）：扩展命令起的流不留用户消息——即使它
          // 以中止收场（用户在命令执行期间点了停止），也只收口、不提交气泡。
          if (state?.pendingUserMessage && !state.extensionCommand) {
            newMessages.push({
              role: "user",
              content: [{
                type: "text",
                text: state.pendingUserMessage,
                // 收版反馈（2026-11-13）：本地提交保留工具插件 pill 元数据——
                // 此前只写 text，流式一结束 pill 即消失（重进会话才恢复）。
                tool_ids: state.pendingToolIds?.length ? state.pendingToolIds : undefined,
              }],
              timestamp: Date.now(),
              // v0.10.3 需求2 批次07：机枢代送的回合（完成汇报 / 停下转告 / 排队话）——这条用户消息是 hub 替人落的，
              // 提交时带上 origin = hub，和读盘投影同口径（气泡角标「机枢」）。
              ...(state.hubTurnNo !== undefined ? { origin: "hub" as const } : {}),
            });
          }
          // Build the assistant content blocks for this turn. When Pi
          // delivers a steer mid-turn (at a tool-call gap) it folds the
          // steer's reply into the SAME turn — so a single turn_complete can
          // hold [reply1a, steer, reply1b] worth of content, accumulated in
          // arrival order. `steerSplits` records the content-array index at
          // each injection point; we split there and interleave the queued
          // steers so the live order matches the JSONL Pi persists.
          const steerQueueKey = steerCoordinator.isEmpty(finalKey) ? cid : finalKey;
          // v0.9.5 需求2 测试期修正：防重判定改「回合令牌」比对（与 chat-page
          // onAbort 同源）：标记值 === 当前流 turnToken 才算同回合已本地提交。
          // 旧 has(key) 存在跨回合误判：上一回合的终结者丢失时标记残留，新回
          // 合的 turn_complete(Aborted) 会被错误跳过提交（内容丢失）。令牌不
          // 等则视为陈旧标记，照常提交。
          const currentTurnToken = state?.turnToken ?? -1;
          const localCommittedAbort = (key: string): boolean =>
            currentTurnToken >= 0
            && deps.abortLocalCommitRef.current.get(key) === currentTurnToken;
          devLog("pipeline", "turn_complete 处理", {
            session: cid, finalKey, reason: chunk.data.reason,
            steerSplits: (state?.steerSplits ?? []).length,
            steerTexts: (state?.steerTexts ?? []).length,
            queue: steerCoordinator.textsOf(steerQueueKey).length,
            localCommitted: localCommittedAbort(finalKey) || localCommittedAbort(cid),
          });
          // v0.9.4 需求7 测试期重构补丁：提交源改为流内 steerTexts（注入事实）。
          // pi 的 steering 是「turn 边界转新 turn」形态 + hub 缓冲合并多 turn 的
          // TurnComplete——前端只见一次终结，注入的兑现以 steer_injected 到达为
          // 准（store.steerTexts，coordinator 队列同刻消费）；队列此刻只承载
          // 未注入的残留（防御路径）。
          const steerTexts = state?.steerTexts ?? [];
          const queuedSteers = steerCoordinator.queueOf(steerQueueKey);
          // 需求11-2（逐条投递）：回合完成且引导队列仍有未投递条目 → 投下
          // 一条。此刻 pi 已 Idle：运行时把它改作一条新消息、起一轮来回答
          //（见 pi_rpc_runtime resend_parked_steer），引擎对这条消息的回显
          // 仍按 steer_injected 交代——与回合中途注入同一句话。多数时候该条
          // 已被下方 leftover 分支提交并消费，回显只是送达确认（认领不了也不
          // 动队列，见 consumeInjected）。队首之外的条目在本轮发送时已被闸门
          // 拦下（chat-page onGuideStaged），队列里的就是待投递集。
          // v0.9.8 评审修复轮 R2：中止的回合不在这里投——引擎的引导队列已被
          // 清空，残留的引导由下方的中止收口作为新消息重发。此前闸门写的是
          // 小写 "aborted"，与回执的实际取值（"Aborted"）永不相等，中止时也会
          // 往引擎投一条（与随后的重发形成双发）。
          // v0.10.1 需求9：「有没有投过引擎」改按条目记（sentToEngine，入队
          // 时刻登记）。旧判据「本回合有无注入（steerTexts 为空）」在第一条
          // 被注入后把闸门拦死——第二条只是登记在前端队列里、从没到过引擎，
          // 却再也没人投（改前复现：引导乙凭空消失、引导丙同文双条无人重发）。
          // 已投过的条目不重复投（它已在 pi 队列等注入）；补投时同步登记，
          // 防同一 turn_complete 重投/下回合再投（exactly-once，与暂存领取同手法）。
          if (
            chunk.data.reason !== "Aborted" &&
            queuedSteers.length > 0 &&
            !queuedSteers[0].sentToEngine
          ) {
            steerCoordinator.markQueuedHeadSent(steerQueueKey);
            const next = queuedSteers[0];
            void invokeCommand("steer_chat", {
              sessionId: finalKey,
              message: next.text,
            }).catch((e) => devLog("pipeline", "[steer] next-guide delivery failed:", e));
          }
          // ── Build interactionInsertions with REAL indices ───────────────────
          // The snapshot `item.index` (content.length at interaction_request time)
          // goes stale once the agent emits more content after the request.
          // Instead, after we've built the final assistantContent, re-scan it to
          // find each answered interaction's tool_use block and use its REAL index.
          // Sanitize + sort: each split marks the start of a new segment.
          // v0.10.0 流式消息消失修复（原「需求4」）：位置 0 也算——引导在本轮还没有任何输出时就送达，记在 0
          // （用户气泡之后、正文之前）；空的首段提交时自然跳过。
          // 需求9：合法性过滤收口 steer-projection（与直播渲染/停止本地提交同一份，防双标）。
          const steerSplits = sanitizeSteerSplits(state?.steerSplits ?? [], state?.content.length ?? 0);

          // True when a committed steer will be answered in a FOLLOW-UP turn
          // (a leftover not delivered mid-turn, or the appended steer in a
          // no-tool turn). Drives the pre-created "thinking" state below.
          let followUpExpected = false;

          const assistantContent = buildAssistantContentFromStreamState(state);
          // An aborted turn (e.g. the user hit Stop on Claude Code's ACP
          // transport, which emits TurnComplete(Aborted)) must still embed any
          // pending, UNANSWERED interaction — otherwise the question vanishes
          // the moment the stream state is dropped. On normal completion there
          // are no pending interactions, so includePending only affects aborts.
          const isAbortedTurn = chunk.data.reason === "Aborted";
          const interactionInsertions = buildInteractionInsertions({
            assistantContent,
            interactionSplits: state?.interactionSplits ?? [],
            includePending: isAbortedTurn,
          });

          // v0.9.4 需求7 测试期重构：队列消费/占位清理统一收敛 SteerCoordinator
          //（占位即队列投影，单一真源，不再手工配对）。
          const consumeSteerFromQueue = (count: number) => {
            steerCoordinator.consume(steerQueueKey, count);
          };
          const dropLivePlaceholders = (_count: number) => {
            /* 占位从队列派生，consume 已同步消化 */
          };
          if (interactionInsertions.length > 0) {
            const midSteerCount = Math.min(steerSplits.length, steerTexts.length);
            const committed = commitAssistantWithInteractions({
              assistantContent,
              interactionInsertions,
              steerInsertions: steerSplits.slice(0, midSteerCount).map((index, i) => ({
                index,
                text: steerTexts[i],
              })),
              error: state?.error,
              reply: replyFields,
            });
            newMessages.push(...committed.messages);
            // v0.10.1 需求9：已注入条目在 steer_injected 到达时已被
            // consumeInjected 逐条消费——这里不再按注入数二次消费（旧代码
            // 会把队首未注入条目一并删掉：p2 实测引导乙既没进提交也没留在
            // 占位）。未注入条目留给下方 leftover 分支与队首闸门。
            const leftover = steerCoordinator.queueOf(steerQueueKey);
            if (leftover.length > 0) {
              if (isAbortedTurn) {
                // v0.9.4 需求7 缺陷二兕底：abort 后 pi 队列已被 clear_queue
                // 作废，follow-up 回复不会来临——不提交、不预创建无超时
                // thinking 态，改走真实重发（guideToSendAfterDrop 下游自己
                // 提交 guide 消息 + send_message）。
                guideToSendAfterDrop = leftover[0];
              } else {
                newMessages.push({
                  role: "user",
                  content: [{ type: "text", text: leftover[0].text }],
                  timestamp: Date.now(),
                });
                followUpExpected = true;
              }
              consumeSteerFromQueue(1);
              dropLivePlaceholders(1);
            }
          } else if (steerSplits.length > 0 && steerTexts.length > 0) {
            // TOOL-BEARING turn with mid-turn steers: split the accumulated
            // content at each injection point and interleave the steers
            // between segments — yielding [reply1a, steer, reply1b] instead of
            // [reply1a+reply1b, steer], matching the JSONL order.
            const midCount = Math.min(steerSplits.length, steerTexts.length);
            let prevIdx = 0;
            for (let i = 0; i < midCount; i++) {
              const seg = assistantContent.slice(prevIdx, steerSplits[i]);
              if (seg.length > 0) {
                newMessages.push({ role: "assistant", content: seg, timestamp: Date.now(), ...replyFields });
              }
              newMessages.push({
                role: "user",
                content: [{ type: "text", text: steerTexts[i] }],
                timestamp: Date.now(),
              });
              prevIdx = steerSplits[i];
            }
            // Tail segment (after the final mid-turn steer); errors attach here.
            const tail = assistantContent.slice(prevIdx);
            // v0.9.1 需求14 测试期：失败持久化——重试耗尽提交 error 分隔线
            // （与 pi_session 的 JSONL 投影同形，重载后视图一致）。
            if (state?.retryFailed) {
              tail.push({ type: "phase_divider", phase: "error", title: `请求失败：${state.retryFailed.finalError}` });
            } else if (state?.error) tail.push({ type: "text", text: state.error });
            if (tail.length > 0) {
              newMessages.push({ role: "assistant", content: tail, timestamp: Date.now(), ...replyFields });
            }
            // v0.10.1 需求9：同上——已注入条目不再二次消费（消费事实归
            // steer_injected 到达时刻），未注入条目交下方 leftover 处理。
            const leftover = steerCoordinator.queueOf(steerQueueKey);
            if (leftover.length > 0) {
              if (isAbortedTurn) {
                // v0.9.4 需求7 缺陷二兕底：同 interaction 分支——abort 后
                // follow-up 不会来临，改真实重发，不预创建 thinking。
                guideToSendAfterDrop = leftover[0];
              } else {
                newMessages.push({
                  role: "user",
                  content: [{ type: "text", text: leftover[0].text }],
                  timestamp: Date.now(),
                });
                followUpExpected = true;
              }
              consumeSteerFromQueue(1);
              dropLivePlaceholders(1);
            }
          } else {
            // No mid-turn steer injection: commit the turn as a single
            // assistant message, then append one queued steer FIFO. With Pi's
            // default one-at-a-time steering the steer is answered in a
            // separate follow-up turn, so appending it here lands it between
            // this reply and the next — [reply, steer, steerResponse].
            if (state?.retryFailed) {
              // v0.9.1 需求14 测试期：重试耗尽——error 分隔线（同 JSONL 投影）。
              assistantContent.push({
                type: "phase_divider",
                phase: "error",
                title: `请求失败：${state.retryFailed.finalError}`,
              });
            } else if (state?.error) {
              assistantContent.push({ type: "text", text: state.error });
            } else if (
              explicitFailure
              && assistantContent.length === 0
              && (chunk.data.reason === "Error" || chunk.data.reason === "MaxTokens")
            ) {
              // 需求15：无任何回复内容的失败（协议层未单独下发 Error 事件，
              // 仅 TurnComplete 携带失败原因）也要可见——通用错误气泡兜底。
              assistantContent.push({
                type: "text",
                text: deps.t("sessions.turnFailedBubble", "本轮对话失败（{{reason}}），请检查模型与账号配置后重试")
                  .replace("{{reason}}", chunk.data.reason),
              });
            }
            if (assistantContent.length > 0) {
              newMessages.push({ role: "assistant", content: assistantContent, timestamp: Date.now(), ...replyFields });
            }
            if (queuedSteers.length > 0) {
              if (deps.supportsSteerRef.current && !isAbortedTurn) {
                // Pi-RPC 正常完成：the queued steer is answered in a follow-up
                // turn. Commit it as a user message now; the response arrives in
                // the next turn_complete. followUpExpected pre-creates a "thinking"
                // state so the gap isn't blank.
                // v0.9.4 需求7 缺陷二兕底：Abort 路径不适用此保证（pi 队列
                // 已被 clear_queue 作废），走真实重发分支。
                newMessages.push({
                  role: "user",
                  content: [{ type: "text", text: queuedSteers[0].text }],
                  timestamp: Date.now(),
                });
                followUpExpected = true;
                consumeSteerFromQueue(1);
                dropLivePlaceholders(1);
              } else {
                // No mid-turn steer (ACP/claude-code): the queued guide was
                // never injected, so no follow-up reply will come. Send it as a
                // real new message (mirrors Route 2) so the agent actually
                // processes it. Do NOT commit it as a user message here —
                // send_message's own turn_complete will commit guide+reply
                // naturally (committing now would duplicate it). The actual
                // streamStore.start + send_message runs AFTER the drop below
                // (same as Route 2) — otherwise this turn's drop(cid) would
                // clear the freshly-started stream.
                const guideItem = queuedSteers[0];
                consumeSteerFromQueue(1);
                dropLivePlaceholders(1);
                guideToSendAfterDrop = guideItem;
              }
            }
          }

          // v0.9.4 需求7 测试期重构：本地乐观提交防重——停止时 onAbort 先于
          // 本事件执行（abort_chat 快速返回），已本地提交过 partial/交错内容
          //（abortLocalCommitRef 标记）。此处跳过重复提交，但下方的收口
          //（steering 重发）、流 drop、标记清理照常——turn_complete 仍是唯一回
          // 合终结者。
          // v0.9.5 需求2 测试期修正：防重判定由 has(key) 升级为回合令牌比对
          //（localCommittedAbort 已提前定义，见上方）——标记值与当前流
          // turnToken 相等才跳过：① 晚到的 turn_complete(Aborted)（实测 5.5
          // 分钟后才到——pi 滞留）只收口不再提交；② 上一回合终结者丢失残留的
          // 陈旧标记不再误杀新回合的提交（令牌不等）。标记在本流收口时清理，
          // 正常后续回合不受影响。
          if (isAbortedTurn && (localCommittedAbort(finalKey) || localCommittedAbort(cid))) {
            newMessages.length = 0;
          }
          // Resolve the base messages from the cache (preferring real id).
          const baseMessages =
            getCachedSessionMessages(finalKey)
            ?? getCachedSessionMessages(cid)
            ?? [];
          const updated = [...baseMessages, ...newMessages];
          setCachedSessionMessages(finalKey, updated);
          if (cid !== finalKey) setCachedSessionMessages(cid, updated);
          // v0.10.3 需求2 批次07：机枢代送的回合由直播提交进缓存了——结束事件据此判「页面接着流了」，不补读。
          if (state?.hubTurnNo !== undefined) noteHubTurnCommitted(finalKey, state.hubTurnNo);
          // v0.9.8 需求23：会话列表里这个会话的消息换成这一份（与正文、缓存是同一个数组）。
          // 侧栏搜索与摘要读的是列表，而列表只在读取时从磁盘读一次（此后只有新会话第一轮
          // 结束才重读）：同一个会话第二轮起再聊的内容侧栏搜不到，徽标数停在旧的一份上，
          // 和正文的黄底数对不上。不重读整个列表——重读要把项目里每个会话文件全量解析。
          // v0.10.2 需求10：同时把这一行的最后活跃时间补成现在（回合结束了，行要跟着动：
          // 分组归「今天」、行尾时间更新）——后台聊完的会话也走这里，一并归位。
          deps.syncSessionListMessagesRef.current?.(finalKey, updated, { touchLastActive: true });

          // Persist interaction blocks to JSONL (best-effort). The session's
          // `path` field is the JSONL file location for existing sessions; new
          // sessions may only have the project directory, in which case we skip
          // the write (the interaction data is still in the cache, and the
          // session loader filters interaction tool_use blocks on reload).
          if (interactionInsertions.length > 0) {
            const sessionList = deps.sessionsRef.current;
            const sessionPath = sessionList?.find(s => s.id === finalKey)?.path
              ?? sessionList?.find(s => s.id === cid)?.path
              ?? "";
            invokeCommand("persist_interaction_blocks", {
              agentId: deps.activeIdRef.current ?? "",
              sessionPath,
              sessionId: finalKey,
              encodedName: deps.projectIdRef.current,
              interactions: interactionInsertions.map(ins => ({
                index: ins.index,
                request_id: ins.requestId ?? null,
                prompt: ins.prompt,
                options: ins.options,
                answer: ins.answer,
                selected_options: ins.selectedOptions ?? [],
                origin: ins.origin ?? null,
              })),
            }).catch((err: unknown) => {
              devLog("session", "Failed to persist interaction blocks:", err);
            });
          }

          // Persist the in-progress assistant text/thinking of an ABORTED turn
          // so it survives a refresh. Claude Code's transcript is owned by the
          // external `claude` CLI, which writes at message-completion
          // boundaries and ABANDONS an interrupted message — so the JSONL a
          // refresh reads would otherwise lack the partial the user already
          // saw (opencode/jishu no-op their adapter: they persist their own
          // store incrementally). Best-effort + idempotent: the backend strips
          // anything Claude already durably wrote, so the racing onAbort path
          // re-calling this is a safe no-op.
          if (isAbortedTurn && (state?.text || state?.thinking)) {
            const sessionList = deps.sessionsRef.current;
            const partialSessionPath = sessionList?.find(s => s.id === finalKey)?.path
              ?? sessionList?.find(s => s.id === cid)?.path
              ?? "";
            invokeCommand("persist_partial_assistant", {
              agentId: deps.activeIdRef.current ?? "",
              sessionPath: partialSessionPath,
              sessionId: finalKey,
              encodedName: deps.projectIdRef.current,
              text: state?.text ?? "",
              thinking: state?.thinking ?? "",
            }).catch((err: unknown) => {
              devLog("session", "Failed to persist partial assistant after abort:", err);
            });
          }

          // If the user is currently viewing this session, reflect the update
          // immediately. Otherwise the cache will be used the next time they
          // switch back to this session (without a JSONL reload).
          const viewed = deps.selectedSessionRef.current;
          const shouldKeepFollowingOutput = !deps.isAwayFromBottomRef.current;
          if (viewed === cid || viewed === finalKey) {
            deps.setSessionMessages(updated);
          }

          // Convert the streaming bubble into the formal MessageView row in a
          // single paint. drop() schedules the normal external-store update;
          // forcing a synchronous flush here can remove the live row before
          // React commits its formal Markdown replacement.
          streamStore.drop(cid);
          deps.abortLocalCommitRef.current.delete(finalKey);
          deps.abortLocalCommitRef.current.delete(cid);
          if ((viewed === cid || viewed === finalKey) && shouldKeepFollowingOutput) {
            // The live turn and its committed Markdown use different DOM
            // subtrees. Wait for both the stream-store notification and the
            // Markdown layout before fixing the viewport at the output end.
            // If the user scrolled up, preserve their reading position.
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                const currentViewed = deps.selectedSessionRef.current;
                if (currentViewed !== cid && currentViewed !== finalKey) return;
                const scrollEl = deps.messageAreaRef.current;
                if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
              });
            });
          }
          // This was a genuine completion (had text, or the follow-up window
          // elapsed) — clear the spurious-completion marker so it does not
          // suppress a later legitimate turn_complete for this session.
          deps.pendingReplyStartedAtRef.current.delete(finalKey);
          deps.pendingReplyStartedAtRef.current.delete(cid);

          // v0.9.4 需求7 测试期修复：Abort 回合终结兑底闸门——steer 队列/占位
          // 的清理此前全靠各提交路径精确配对，任何一条漏清（事件丢失/文本
          // 展开变形/时序交错）都会残留「已引导」占位僵尸（流 drop 后
          // steerTexts 归零，占位隐藏失效全部重现，用户实测双条）。Abort 后
          // pi 队列已被 clear_queue 作废，残留无意义，此处清零。仅限 Abort：
          // 正常完成的多条引导第 2+ 条留在队列等 pi 的 follow-up turn，其
          // turn_complete 自会提交，不能误杀。（followUpExpected /
          // guideToSendAfterDrop 的新流在下方 start，不受影响。）
          if (isAbortedTurn) {
            // v0.9.4 需求7 测试期重构收口：暂存重发（SteerCoordinator
            // pendingResend）与队列残留兑底（事件丢失场景）合并去重后走
            // 真实重发通道（顺序：原回合已提交，B 重发在后）。两个候选键
            // 各取一次（takeResend 一次性语义，取空无副作用）。
            // v0.10.1 需求9：队列残留（queueOf）并入重发集合——clear_queue
            // 丢失 / pi 回传为空（hub 对 texts 为空不发 steer_queue_cleared，
            // pi_rpc_runtime）时没有 pendingResend 可依，旧代码在这里
            // resetAborted 把队首之外的残留直接清掉（每一条都要有去处）。
            // guideToSendAfterDrop 的那条在分支里已消费，不在 queueOf 里。
            const resend = [
              ...steerCoordinator.takeResend(finalKey),
              ...steerCoordinator.takeResend(cid),
              ...steerCoordinator.queueOf(steerQueueKey),
            ];
            devLog("pipeline", "Abort 收口：重发合并", { resend: resend.length, hasGuide: guideToSendAfterDrop !== null });
            if (resend.length > 0) {
              // v0.9.8 需求3：resend 条目化后按文本合并去重，上下文取任一
              // 条目（同会话同项目），保持发送跟会话走。
              const merged = new Set([
                ...(guideToSendAfterDrop !== null ? [guideToSendAfterDrop.text] : []),
                ...resend.map((item) => item.text),
              ]);
              guideToSendAfterDrop = {
                text: [...merged].join("\n\n"),
                context: (guideToSendAfterDrop ?? resend[0]).context,
              };
            }
            // Abort 终结清零：pi 队列已作废，残留即僵尸（占位随队列投影消失）。
            // 需求9：可重发的残留已在上面并入重发集合，这里清掉的是空队列。
            steerCoordinator.resetAborted(steerQueueKey);
            if (cid !== steerQueueKey) steerCoordinator.resetAborted(cid);
          }

          if (followUpExpected) {
            // A committed steer will be answered in a FOLLOW-UP turn (a
            // leftover not delivered mid-turn in a tool turn, or the appended
            // steer in a no-tool turn). Pre-create an empty streaming state so
            // the "thinking" indicator shows immediately and PERSISTS until the
            // agent actually responds — otherwise there's a blank gap until the
            // response's first chunk re-activates the state via the
            // content-chunk guard above. Mid-turn steers are folded into the
            // committed segments above, so they do NOT trigger this. Use the
            // resolved key + re-alias cid so response chunks route correctly
            // after the drop cleared the alias map.
            //
            // No timeout: the answering turn is guaranteed — the runtime
            // itself converts the idle guide into a fresh prompt turn (the
            // guide's steer_injected echo confirms delivery), so this state
            // always has a designated collector: either content arrives (fills
            // it; the indicator is naturally replaced by the reply) or that
            // turn's turn_complete fires (drops the state, covering empty or
            // error responses). An arbitrary cutoff would kill the indicator
            // before a slow model's first token, exactly the bug we're fixing.
            streamStore.start(finalKey, null, [], { committedUserMessage: true });
            if (cid !== finalKey) streamStore.alias(finalKey, cid);
            deps.pendingReplyStartedAtRef.current.set(finalKey, Date.now());
          }

          // ACP (no mid-turn steer): a queued guide that couldn't be injected
          // is sent as a real new message now that this turn's drop has settled.
          // Mirrors Route 2 — start the stream + record the spurious-completion
          // marker + fire send_message in an async IIFE so the reply fills the
          // "thinking" state naturally.
          if (guideToSendAfterDrop !== null) {
            const guideItem = guideToSendAfterDrop;
            // Start the reply stream WITHOUT pendingUserMessage: send_message
            // already delivered the guide to the backend (it's in the JSONL),
            // so the reply's turn_complete must NOT re-commit it as a user
            // message (that would duplicate it). We commit the guide into the
            // cache ourselves here, exactly once.
            streamStore.start(finalKey, null, [], { committedUserMessage: true });
            if (cid !== finalKey) streamStore.alias(finalKey, cid);
            deps.pendingReplyStartedAtRef.current.set(finalKey, Date.now());
            const guideBase =
              getCachedSessionMessages(finalKey)
              ?? getCachedSessionMessages(cid)
              ?? [];
            const guideUpdated = [...guideBase, {
              role: "user" as const,
              content: [{ type: "text" as const, text: guideItem.text }],
              timestamp: Date.now(),
            }];
            setCachedSessionMessages(finalKey, guideUpdated);
            if (cid !== finalKey) setCachedSessionMessages(cid, guideUpdated);
            if (deps.selectedSessionRef.current === cid || deps.selectedSessionRef.current === finalKey) {
              deps.setSessionMessages(guideUpdated);
            }
            // v0.9.8 需求3：按暂存条目自带的会话发送上下文投递（跟会话走，
            // 与界面停留项目无关）——修前读当前界面项目，双项目并行时 A 会话
            // 的补发消息按 B 目录执行并落 B 项目（数据级串台）。
            void (async () => {
              try {
                await invokeCommand("send_message", {
                  agentId: guideItem.context.agentId,
                  projectPath: guideItem.context.projectPath,
                  sessionId: finalKey,
                  message: guideItem.text,
                });
              } catch (err) {
                devLog("pipeline", "Failed to send queued guide:", err);
                streamStore.drop(finalKey);
              }
            })();
          }

          // Route 2：回合结束自动发送暂存消息（见 deliverNextStagedGuide；
          // 与手动引导正交——手动引导的后续回合自己会触发 turn_complete
          // 再评估，故 followUpExpected 时不在这里发）。
          if (!followUpExpected) deliverNextStagedGuide(cid, finalKey, "turn_complete");

          if (isNewSessionStream) {
            deps.newSessionStreamIdsRef.current.delete(cid);
            deps.newSessionStreamIdsRef.current.delete(finalKey);
            // 新会话在列表里还没有这一项，上面的同步落空——重读列表把它加进来；
            // 重读完成后这一项以正文那一份为准（重读读到的是磁盘上的文件）。
            // v0.9.8 评审修复轮 R2：重读是异步的（要把项目里每个会话文件解析
            // 一遍），期间这个会话的缓存可能已经前进（回合结束自动发出的下
            // 一条消息写进了缓存）——同步缓存里**此刻最新**的一份，不拿回合
            // 结束时的旧快照去覆盖它。
            deps.refetchSessionsRef.current?.(true)
              .then(() => deps.syncSessionListMessagesRef.current?.(
                finalKey,
                getCachedSessionMessages(finalKey) ?? updated,
              ))
              .catch((e) => devLog("session", "refetch sessions after turn failed:", e));
          }

        }
      }
    }).then((fn) => {
      if (cancelled) {
        fn();
      } else {
        unlistenFn = fn;
      }
    });

  // eslint-disable-next-line react-hooks/exhaustive-deps
  return () => {
    cancelled = true;
    if (unlistenFn) unlistenFn();
    if (deps.deliverStagedRef) deps.deliverStagedRef.current = null;
  };
}
