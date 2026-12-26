/**
 * 会话选择/加载与发送链（v0.9.3 需求10 收官刀②，chat-page 拆解）：
 * 会话切换（缓存优先/流式截断/滚动记忆）、乐观会话列表、发送时的流注册
 * 与缓存播种、通知点击定位整体迁出。逻辑逐字搬迁，交互语义零变化。
 *
 * v0.9.8 需求24 续（用户裁决「任务会话的逻辑改成和普通会话一致」）：**打开任何会话
 * 都走 handleSelectSession**。记离开位置、收起预览、读消息、刷新用量、定位在这里只有
 * 一份（v0.10.0 清除任务实现后不再有第二种会话，这条路径是唯一的）。
 *
 * v0.9.8 评审修复轮 R2（用户裁决 5：打开软件进入会话 → 最底部；离开再回来 → 离开的
 * 位置；记忆只在本次运行期）：定位指令在**发起读取之前**挂好，打开函数不等读取结果。
 * 此前指令是等读取回来之后才投的——「显示消息」先一步提交，渲染抢在指令之前完成，
 * 指令落空，应用启动后每个会话的第一次打开空白约 0.8 秒、停在最开头。现在：
 * - 视图停在哪只有打开函数投的指令这一个决定方，指令带着会话归属；
 * - 读盘期间屏幕上不放上一个会话的消息（清空 + 遮蔽），空白不超过读取耗时；
 * - 读取回来之后的收尾（显示消息、刷新用量、搜索跳转）都先复核「用户还停在这个会话上」。
 *
 * 职责边界：本钩子拥有 optimisticSessions；会话消息 state（sessionMessages）留在页面
 *（读写面横跨渲染区），经 setter/ref 注入。refreshSessionUsage 定义序在钩子之后，经 ref
 * 运行时取用。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { devLog } from "@/lib/dev-log";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { invokeCommand } from "@/hooks/use-invoke";
import { streamStore } from "@/hooks/use-stream-store";
import { isStaleAfterHubTurn, takeJustReconciled } from "@/features/session-kernel/kernel/hub-turns";
import { getPlanTurnTitle } from "@/features/command-center/api";
import {
  getCachedSessionMessages,
  setCachedSessionMessages,
} from "@/features/session-kernel/kernel/session-cache";
import { isNoSessionSelected } from "@/features/session-kernel/session-placeholder";
import { filterInvisibleUserMessages } from "./chat-page-utils";
import type { ScrollAction } from "./use-chat-scroll";
import type { Message, Project, ReplyModel, Session } from "@/types";

/**
 * 读一个会话的消息并显示（见 useSessionSelection 里的实现）。
 * 缓存里有、又不要求重读时**同步返回**——打开函数靠这一点在消息上屏的同一轮提交之前
 * 投出定位指令；多等一拍，定位指令就没人消费（v0.9.8 需求24 续实测：回来停不到原处）。
 */
export type ReloadSessionMessages = (sessionId: string, agentId: string | null, fresh?: boolean) => Message[] | Promise<Message[]>;

// 需求27（页面分步渲染骨架占位）：加载态单一来源——「选中的会话首屏消息还在读」。
// 打开链唯一收口点 handleSelectSession 里读盘（没缓存）时置位，消息上屏的唯一出口 show()
// 里复位——「加载中」和「空」在这里分清，画面（骨架 / 发起屏）只认这一个布尔，别处不再各算一套。
// 就地重读（刷新 / 方案落地重读 / 编辑回滚 / 流收口对账）不走打开函数，不置位——
// 画面上旧内容不动、读完原位替换，不画骨架。
//
// 走查修复轮 F1（2026-12-25）：复位口少了一个——读盘途中点了「新对话」，读回来时选中态
// 已不是它、show() 按选中态守卫直接 return 不复位，「加载中」就一直挂着；接着在新对话里
// 发第一句，选中态变成新会话号，画面按「选中了且在读」画骨架，把整段回答盖到回合结束。
// 弃读的路径也要复位（clearMessagesLoading）：新对话路径（chat-page 的 handleNewSession）、
// 新会话首句（handleMessageSent 新会话分支）。show() 的早退分支**仍不复位**：早退有两种——
// 弃读（新对话）与「切去别的会话、那条还在读」，后者复位会把还在读的那条的骨架提前撤掉。
// 存放在模块级（不进 hook 体内的 React state）：钩子被包在跟滚动记忆等共用一个渲染闭包的
// 测试台里，钩子体内的 setState 会在读盘路径上多出中间渲染、扰乱挂定位指令的 useLayoutEffect
// 时序（React 19 并发渲染下实测：离开位置的记录丢失）；外部 store + useSyncExternalStore
// 是为外部单源设计的那条路，订阅方（chat-page）照常响应，钩子本体零渲染影响。
//
// 需求27 批次02（切回会话区闪发起屏反馈）：同一份单源再添一个布尔——「恢复期挂起还在」。
// 跳转指令上层约 500ms 就撤（app 层 jumpToSession），而 deferred open 的挂起自己记着、
// 等清单落定才开——指令撤掉之后到打开之前这段窗口，pendingSessionOpen（只认指令）已经
// 翻 false、会话还没选中，发起屏判定把恢复期当成「空会话」闪出（骨架 → 空发起屏 → 内容）。
// 恢复态由持有挂起的 use-deferred-session-open 写（置位 / 复位都在它那里，别处不写），
// 与 messagesLoading 共用同一份订阅集合——仍是同一套单一来源，不是第二套 store。
let messagesLoadingValue = false;
let sessionRecoveryValue = false;
const messagesLoadingSubs = new Set<() => void>();

/** 骨架画面订阅口（chat-page 用 useSyncExternalStore 接）。 */
export function subscribeToMessagesLoading(onChange: () => void): () => void {
  messagesLoadingSubs.add(onChange);
  return () => {
    messagesLoadingSubs.delete(onChange);
  };
}

/** 恢复期订阅口（chat-page 用 useSyncExternalStore 接；与 messagesLoading 同一份订阅集合）。 */
export function subscribeToSessionRecovery(onChange: () => void): () => void {
  return subscribeToMessagesLoading(onChange);
}

/** 读当前加载态（测试与画面同源）。 */
export function getMessagesLoading(): boolean {
  return messagesLoadingValue;
}

/** 读当前恢复期（测试与画面同源）。 */
export function getSessionRecovery(): boolean {
  return sessionRecoveryValue;
}

/** 恢复期置位 / 复位（持有挂起的 use-deferred-session-open 写，别处不写）。 */
export function setSessionRecovery(next: boolean): void {
  if (sessionRecoveryValue === next) return;
  sessionRecoveryValue = next;
  for (const sub of messagesLoadingSubs) sub();
}

/** 测试复位（模块级单例不随用例自动清——afterEach 归零）。 */
export function resetMessagesLoadingForTest(): void {
  setMessagesLoading(false);
  setSessionRecovery(false);
}

/**
 * 弃读复位（走查修复轮 F1）：「新对话」= 不等在读的那条首屏了——新对话路径
 *（chat-page 的 handleNewSession，选中态落到占位、消息手动清空）与新会话首句
 *（handleMessageSent 新会话分支，选中态落到新会话号）就地清掉加载态，别让它挂着、
 * 把新会话的回答盖进骨架。只有「不要在读的那条了」的路径调用；切到别的会话不算弃读
 *（那次打开自己置位、自己的 show 复位），所以 show() 的选中态守卫早退仍不复位。
 */
export function clearMessagesLoading(): void {
  setMessagesLoading(false);
}

function setMessagesLoading(next: boolean): void {
  if (messagesLoadingValue === next) return;
  messagesLoadingValue = next;
  for (const sub of messagesLoadingSubs) sub();
}

export interface SelectSessionOptions {
  /** 按完整视图打开——即使当前有搜索词、该会话有命中，也不落到命中处
   *（v0.9.8 需求23 补充轮「进入会话」：退出搜索并按平时的方式打开）。 */
  fullView?: boolean;
}

export interface SessionSelectionDeps {
  projectId: string | null;
  activeId: string | null;
  currentProject: Project | null;
  sessions: Session[] | null;
  // 会话消息 state（页面持有）
  setSessionMessages: (messages: Message[]) => void;
  sessionMessagesRef: RefObject<Message[]>;
  setSelectedSession: (id: string | null) => void;
  selectedSessionRef: RefObject<string | null>;
  // 滚动/访问记录（页面持有 ref；内存态——关闭软件即清，本次运行期内有效）
  messageAreaRef: RefObject<HTMLDivElement | null>;
  scrollMemory: RefObject<Map<string, number | "bottom">>;
  visitedSessions: RefObject<Set<string>>;
  /** 滚动指令：打开函数是唯一的写入方，滚动系统在消息就绪的那一帧消费。 */
  scrollAction: RefObject<ScrollAction | null>;
  /** 当前选中的会话（选中态变了 / 页面卸载时记下离开的会话的滚动位置）。 */
  selectedSession: string | null;
  /** 滚动系统最近一次量到的某个会话的位置（离开记录的样本）。 */
  lastScrollPositionOf: (sessionId: string) => "bottom" | number | undefined;
  /** 需求9 补充3：指令投递时同步武装滚动遮蔽（定位完成前内容不上屏）。
   *  返回「解除这一次武装」的函数——读到空、装载失败时没有可定位的内容，用它当场解除。 */
  armScroll: (sessionId: string) => () => void;
  // 流式标记
  newSessionStreamIdsRef: RefObject<Set<string>>;
  // 邻接动作
  closeViewer: () => void;
  refreshSessionUsageRef: RefObject<(sessionId: string) => void>;
  /** 读消息的实现由本钩子填（页面建 ref 是因为要作为依赖传进来；重挂载对账经它重读）。 */
  reloadSessionMessagesRef: RefObject<ReloadSessionMessages>;
  // v0.9.8 需求23：搜索态（见 use-search-lens）——有命中的会话打开时落到命中处；
  // 搜索态下离开会话不记滚动位置。
  isInSearchLens: (sessionId: string) => boolean;
  landsOnSearchHit: (sessionId: string) => boolean;
  jumpToSearchHit: (sessionId: string) => void;
  /** v0.10.2 需求10：给列表里某一行打本地补丁（只换这一项，其余项保持原引用）。
   *  已有会话发出消息时把这一行的最后活跃时间补成现在（发出即归「今天」，不等回合结束），
   *  不重读整张清单。可省：省了就是现状行为（不动列表）。 */
  patchSessionRow?: (sessionId: string, patch: Partial<Session>) => void;
}

export function useSessionSelection(deps: SessionSelectionDeps) {
  const { t } = useTranslation();
  const {
    projectId,
    activeId,
    currentProject,
    sessions,
    setSessionMessages,
    sessionMessagesRef,
    setSelectedSession,
    selectedSessionRef,
    messageAreaRef,
    scrollMemory,
    visitedSessions,
    scrollAction,
    selectedSession,
    lastScrollPositionOf,
    armScroll,
    newSessionStreamIdsRef,
    closeViewer,
    refreshSessionUsageRef,
    reloadSessionMessagesRef,
    isInSearchLens,
    landsOnSearchHit,
    jumpToSearchHit,
    patchSessionRow,
  } = deps;

  // v0.10.2 需求10：行级补丁函数经 ref 取最新（handleMessageSent 的 useCallback deps 不含它，
  // 直接闭包会捕获旧引用）。页面传的是 setSessions 包装，引用稳定；ref 模式不依赖这一点。
  const patchSessionRowRef = useRef<SessionSelectionDeps["patchSessionRow"]>(undefined);
  patchSessionRowRef.current = patchSessionRow;

  const [optimisticSessions, setOptimisticSessions] = useState<Session[]>([]);

  // Auto-clear optimistic sessions once real session appears in backend list
  useEffect(() => {
    if (sessions && optimisticSessions.length > 0) {
      setOptimisticSessions(prev => prev.filter(opt => !sessions.some(s => s.id === opt.id)));
    }
  }, [sessions]);

  const handleSelectSessionRef = useRef<(sessionId: string, options?: SelectSessionOptions) => void>(() => {});

  /**
   * 离开当前会话时记下它的滚动位置（下一次打开按这个位置恢复）。
   * v0.9.4 需求7 测试期修复八：滚动记忆语义化——离开时在底部（距底 100px 内，与
   * isAwayFromBottom 同口径）记 "bottom" 而非绝对像素：离开后回合继续追加内容
   *（后台回复/引号重发），回来按旧像素恢复会落在中间旧消息处（用户实测：底部离开
   * 回来定位到历史消息）。
   * v0.9.8 需求23：这个会话正以搜索态显示（只显示命中行）时，此刻的像素位置在完整
   * 列表里没有意义——不记，保留它进入搜索前的位置。
   * v0.9.8 评审修复轮 R2：离开的是占位（新对话）时不记——它们不是会话，
   * 记下的位置永远没人用，只会留下垃圾条目。
   * 二轮评审 R3（P1-1）：记录只有这一个写点，挂在选中态的变化上（下面的 useLayoutEffect）。
   * 修前只有「点别的会话」「切项目」两条路径记得调它；经「新对话」离开、切到管理页
   *（页面卸载）都不记，回来落在最底部或上一次的旧位置——裁决 5 的「离开再回来进入
   * 离开的位置」只覆盖了两种离开方式。
   * 二轮评审 R3（P2-3）：样本取滚动系统最近一次量到的值，不在离开那一刻现量；这个会话的
   * 定位指令还挂着没执行（读盘期间就切走了）时不记——那时屏幕上是空的。
   * leaving：离开的那个会话。
   */
  const noteLeavingSession = useCallback((leaving: string | null) => {
    if (!leaving || isNoSessionSelected(leaving) || isInSearchLens(leaving)) return;
    if (scrollAction.current?.sessionId === leaving) return;
    // 这个会话本次运行里还没有过一次完整的显示（读盘期间就切走了，样本没记过）：
    // 不拿「底部」顶替——那会盖掉它原有的记忆
    const position = lastScrollPositionOf(leaving);
    if (position === undefined) return;
    devLog("session", "离开会话（记下滚动位置）", { session: leaving, position });
    scrollMemory.current.set(leaving, position);
  }, [scrollAction, scrollMemory, isInSearchLens, lastScrollPositionOf]);

  // 选中态从某个会话变成别的（别的会话、新对话、切项目后的空），或者页面卸载
  //（切到管理页）：那一刻记下离开的会话的位置。回调经 ref 取最新的，效果本身只在
  // 选中态变化时重跑——别的依赖变了不会被当成「离开了一次」。
  const noteLeavingRef = useRef(noteLeavingSession);
  noteLeavingRef.current = noteLeavingSession;
  useLayoutEffect(() => {
    const leaving = selectedSession;
    return () => noteLeavingRef.current(leaving);
  }, [selectedSession]);

  /** 当前这次遮蔽武装的解除函数（armScroll 的返回值）——读到空、装载失败时用它当场解除。 */
  const armReleaseRef = useRef<(() => void) | null>(null);
  /** 每个会话最新一次读取的序号：读回来时对不上，说明之后又读过一次（换了智能体重读、
   *  重新打开），这次的结果是旧的，不上屏、不进缓存。 */
  const readSeqRef = useRef(new Map<string, number>());
  /** 打开的序号：读盘回来时对不上，说明用户之后又打开过别的会话，这次打开的收尾不再做。 */
  const openSeqRef = useRef(0);

  /**
   * 把读到的消息放上屏。磁盘读回来时用户可能已经切到别的会话：结果照常记进缓存，但不往屏幕上放。
   * 这个会话还挂着没执行的定位指令时，遮蔽跟着消息走：
   * - 有内容：消息上屏的那一帧指令才执行，遮蔽与消息同一批武装（读盘超过了保险时长的话，
   *   遮蔽已经被保险解除过——定位完成前不上屏要靠这里重新武装），定位完成后由滚动系统解除；
   * - 没有内容（空会话、装载失败）：没有可定位的东西，当场解除遮蔽，不等保险。
   */
  const show = (sessionId: string, messages: Message[]) => {
    if (selectedSessionRef.current !== sessionId) return;
    if (scrollAction.current?.sessionId === sessionId) {
      if (messages.length > 0) {
        armReleaseRef.current = armScroll(sessionId);
      } else {
        armReleaseRef.current?.();
        armReleaseRef.current = null;
      }
    }
    setSessionMessages(messages);
    // 需求27：首屏消息到位（或读失败回退空列表）——骨架可以撤了（覆盖层淡出、内容显现）。
    setMessagesLoading(false);
  };

  /**
   * 读一个会话的消息并显示。
   * - 缓存优先：流式结束后的缓存里带着交互卡等内容，回放比磁盘上的更完整；
   * - 没有缓存才从磁盘读。要求重读（fresh）时：先显示缓存避免闪空，随后读磁盘上的
   * 最新一份替换；
   * - 会话正在流式输出时，磁盘上已有本轮的用户消息——截掉它及其后，交给流式气泡渲染
   *（v0.8.0 需求7）；
   * - 同一个会话读过不止一次时只认最新那一次的结果（两次读可能乱序返回）。
   */
  reloadSessionMessagesRef.current = (sessionId: string, agentId: string | null, fresh = false): Message[] | Promise<Message[]> => {
    const cached = getCachedSessionMessages(sessionId);
    // v0.10.3 需求2 批次07：上次读盘之后这条会话上有过机枢代送的回合（完成汇报 / 停下转告 / 排队话）、页面没接着流
    // ——缓存里的那一份是旧的（2026-12-26 08:37 那轮简报与回复就是这样被 07:38 的旧缓存挡住的）：不用缓存，读盘。
    const staleAfterHubTurn = isStaleAfterHubTurn(sessionId);
    if (cached && !fresh && !staleAfterHubTurn) {
      show(sessionId, cached);
      return cached;
    }
    if (cached) show(sessionId, cached);
    const seq = (readSeqRef.current.get(sessionId) ?? 0) + 1;
    readSeqRef.current.set(sessionId, seq);
    const isLatestRead = () => readSeqRef.current.get(sessionId) === seq;
    return invokeCommand<Message[]>("get_session_messages", {
      agentId: agentId ?? activeId ?? "",
      sessionId,
      encodedName: projectId,
    })
      .then((messages) => {
        let visibleMessages = filterInvisibleUserMessages(messages);
        const pending = streamStore.getState(sessionId)?.pendingUserMessage ?? null;
        if (streamStore.isStreaming(sessionId) && pending != null) {
          for (let i = visibleMessages.length - 1; i >= 0; i--) {
            const m = visibleMessages[i];
            if (m.role !== "user") continue;
            const text = m.content.find((c) => c.type === "text")?.text ?? null;
            if (text === pending) {
              visibleMessages = visibleMessages.slice(0, i);
              break;
            }
          }
        }
        // 之后又读过一次：这次的结果是旧的，不上屏、不覆盖缓存
        if (!isLatestRead()) return visibleMessages;
        setCachedSessionMessages(sessionId, visibleMessages);
        show(sessionId, visibleMessages);
        return visibleMessages;
      })
      .catch(() => {
        if (!isLatestRead()) return cached ?? [];
        if (!cached) show(sessionId, []);
        return cached ?? [];
      });
  };

  /**
   * v0.10.0（2026-12-01 公司实测「任务中的步骤会自己停……会话已经结束了，实际也没有完成」）：
   * 任务步骤的会话是引擎在后台发起的，人后来才点进去时前端没有它的流式状态——页面只把磁盘上的
   * 消息摆出来，输入框给的是发送而不是停止，正在跑的命令折叠在工作记录里，看着像执行者自己停了；
   * 其实是它发出的一条命令一直没返回，模型在等结果。打开会话时前端没有它的流，就问一次后端
   * 「这一轮还在跑吗」，在跑就接上这条流（`streamStore.attachRunning`）。
   * - 前端已有流式状态的不问：那是这里发起或跟着看过一轮的，状态是真的；
   * - 答回来之前这条会话已经有流了（人在这里发了话、它的事件先到）：不覆盖；
   * - 答回来之前这一轮已经结束了（那时没有流，终结者进不了流）：不接——接上的是一条等不到结束的流
   *   （收口批评审 R-B P1-1；靠流式状态里记的「回合结束」次数对号）；
   * - 查询失败按「不在跑」处理：页面照旧，它的下一个事件到达时流会自己起来（`pushTracked`）。
   * 引擎私下问主智能体（复核 / 处置）的那一轮事件不发界面，后端答「不在跑」——这里接不上，
   * 也不该接。出方案的那一轮发界面、接得上：它开头那条「正在出方案」分隔线后端只在头一批事件里发一次，
   * 页面这时才挂上来已经错过了——所以接流的同时问一次「这一轮是不是出方案」，是就把分隔线补上
   * （v0.10.0 需求2 装包后第七轮反馈第 2 条：从看板发起的任务，分派者不出思考、不调工具时，方案出来
   * 之前会话里什么都没有）。这一问失败不影响接流。
   * 接流的同时还问一次「这一轮正在用哪个模型回答」（`chat_turn_model`）：`reply_model` 事件是这一轮开头发的，
   * 页面这时才挂上来已经错过了，没有它，会话头右上角的模型名会停在上一条回复的那个上，直到下一条助手
   * 消息开始。问不到（别家智能体的传输、模型还在想）就照旧，后面的事件到了流里会自己记上。
   */
  const attachRunningTurn = (sessionId: string) => {
    if (streamStore.hasState(sessionId)) return;
    const asked = streamStore.turnEndSerial(sessionId);
    void Promise.all([
      invokeCommand<boolean>("chat_turn_active", { sessionId }),
      getPlanTurnTitle(sessionId).catch(() => null),
      invokeCommand<ReplyModel | null>("chat_turn_model", { sessionId }).catch(() => null),
    ])
      .then(([active, planTitle, replyModel]) => {
        if (active && !streamStore.hasState(sessionId) && streamStore.turnEndSerial(sessionId) === asked) {
          const divider = typeof planTitle === "string" && planTitle !== "" ? { title: planTitle } : undefined;
          streamStore.attachRunning(sessionId, divider, replyModel ?? null);
        }
      })
      .catch(() => {});
  };

  /**
   * 打开会话——所有会话都走这里（v0.9.8 需求24 续）。
   * 做的事只有这一份：收起预览 → 改选中态（离开位置随之记下、未读随之清，见
   * useLayoutEffect 与 useUnreadClearedOnView）→ 挂定位指令 → 读消息。
   *
   * 不等读取结果（v0.9.8 评审修复轮 R2）：定位指令在发起读取**之前**挂好。消费点本来就等
   *「消息非空」才执行——消息在缓存里，指令在消息上屏的同一轮提交里被消费；要走磁盘，
   * 读回来那一帧被消费。等读取回来再投，渲染会抢在指令之前提交，指令落空。
   */
  const handleSelectSession = (sessionId: string, options?: SelectSessionOptions) => {
    if (sessionId === selectedSessionRef.current || !projectId) return;

    // v0.8.0 需求4 补充：切换会话自动收起右侧预览——预览的文件属于上一会话
    // 上下文，跨会话保留易误导。同会话重复点击已被上方守卫拦截。
    closeViewer();

    const isFirstVisit = !visitedSessions.current.has(sessionId);
    // v0.9.6 需求4 补充⑨「打开会话 = 已读」不在这里做：清未读跟着选中态走
    //（useUnreadClearedOnView，v0.9.8 需求24）。
    // 首次访问的登记不依赖读取完成——读盘慢、读到一半切走，它也已经访问过了。
    visitedSessions.current.add(sessionId);
    setSelectedSession(sessionId);
    selectedSessionRef.current = sessionId;

    // Live steer placeholders keep their per-session keys（渲染按
    // selectedSession 键取，切走不会串显）——不清空：清空会把后台会话
    // 仍排队的引导占位一并抹掉，切回时占位消失、直到插入成功才复现
    //（v0.9.3 需求10 测试期修复：用户实测「切走再回，引导不显示」）。

    // ── 定位：打开后视图停在哪只在这里决定 ──
    // 指令带着会话归属：读盘期间用户去了别处（新对话、切项目……这些切换不经这个函数），
    // 滚动系统发现选中的不是它，就把指令作废、解除遮蔽，不会按到后来显示的会话上。
    const landsOnHit = !options?.fullView && landsOnSearchHit(sessionId);
    armReleaseRef.current = armScroll(sessionId);
    if (landsOnHit) {
      // v0.9.8 需求23：搜索态下打开有命中的会话——视图落到第一处命中，由消息视图
      // 当帧定位（搜索跳转信号）。这里不投「到底/恢复」：打开会话的滚动与搜索
      // 导航争同一个位置时，贴底跟随会把视图每帧拉回底部，命中留在屏幕外。
      // 上一个会话还没执行的指令一并撤掉：消费点只认「消息非空」，不撤会按到这个会话的消息上。
      scrollAction.current = null;
    } else {
      const saved = scrollMemory.current.get(sessionId);
      scrollAction.current = isFirstVisit || saved === undefined || saved === "bottom"
        ? { type: "bottom", sessionId }
        : { type: "restore", top: saved, sessionId };
    }

    /** 读取的收尾：读完了、而且用户还停在这个会话上才做。 */
    const settle = () => {
      // 会话打开即拉取权威用量（含重启后的历史累计）。
      refreshSessionUsageRef.current?.(sessionId);
      // 搜索跳转的信号要和消息一起到：消息视图收到信号当场处理，消息还没就绪时发，它定位不到
      if (landsOnHit) jumpToSearchHit(sessionId);
    };

    // ── 读消息 ──
    // 有缓存用缓存（流式结束后缓存里带着交互卡等；流式中不重读 JSONL，
    // 否则已落盘的用户消息会和流式气泡各出现一次）。
    const loaded = reloadSessionMessagesRef.current(sessionId, null);
    // 前端没有这条会话的流式状态：问一次后端「这一轮还在跑吗」，在跑就接上（见 attachRunningTurn）。
    attachRunningTurn(sessionId);
    if (!(loaded instanceof Promise)) {
      settle();
      return;
    }
    // 等磁盘：屏幕上不放上一个会话的消息（消息区此刻已遮住），读回来直接落在最终位置。
    // 需求27：等磁盘的这段是「加载中」不是「空」——置位，画面画骨架（缓存命中不走这里，
    // 不闪骨架；show() 复位，就地重读不经这条打开函数、不置位）。
    setMessagesLoading(true);
    setSessionMessages([]);
    const seq = ++openSeqRef.current;
    void loaded.then(() => {
      // 读盘期间用户又打开过别的会话：这次打开的收尾不做（晚到的结果除了进缓存不留痕迹）
      if (openSeqRef.current !== seq || selectedSessionRef.current !== sessionId) return;
      settle();
    });
  };
  handleSelectSessionRef.current = handleSelectSession;

  // v0.9.3 测试期（通知点击跳回收尾）：deep-link 转发的 desktop-notify-click
  //（点击系统通知 → jishu-hub://session/<id> → single-instance/冷启动 → Rust
  // 聚焦 + 广播）→ 经 ref 调最新 handleSelectSession 定位会话。监听挂在
  // chat-page 而非插件的 lastCtx 间接层——冷启动（应用未运行时点通知中心）
  // 与未发过通知的场景同样可靠。
  useEffect(() => {
    const unlistenPromise = listen<{ sessionId?: string | null }>("desktop-notify-click", (event) => {
      const sid = event.payload?.sessionId;
      if (sid) handleSelectSessionRef.current(sid);
    });
    return () => {
      void unlistenPromise.then((fn) => fn());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleMessageSent = useCallback((sid: string, msg: string, toolIds?: string[]) => {
    // For new sessions, register a stream entry here. For existing sessions,
    // chat-input.tsx already called streamStore.start() before invoking
    // send_message, so we skip to avoid resetting accumulated chunks.
    if (!streamStore.hasState(sid)) {
      streamStore.start(sid, msg, toolIds ?? []);
    }

    const isNewSessionSend = !selectedSessionRef.current || selectedSessionRef.current === "new";
    if (isNewSessionSend) {
      newSessionStreamIdsRef.current.add(sid);
      const newOptSession: Session = {
        id: sid,
        path: currentProject?.path || "",
        messages: [],
        display_name: t("sessions.newChat"),
        started_at: new Date().toISOString(),
        last_active: new Date().toISOString(),
      };
      setOptimisticSessions(prev => [newOptSession, ...prev]);
      setSelectedSession(sid);
      selectedSessionRef.current = sid;
      // 走查修复轮 F1：首句发出、选中态落到新会话号之前，先清掉可能在挂着的加载态——
      // 读盘途中点过「新对话」的话，那条读的 show() 被选中态守卫拦住、永远轮不到复位；
      // 不在这里清，骨架会把新会话的整段回答盖住直到回合结束。弃读复位口径见 store 注释。
      clearMessagesLoading();
      // Seed the cache for this brand-new session with whatever the user is
      // currently looking at (an empty list for a fresh session).
      setCachedSessionMessages(sid, []);
      setSessionMessages([]);
    } else {
      // Existing session: snapshot the currently displayed messages so we can
      // append the assistant turn on completion without re-reading JSONL.
      // v0.10.3 需求2 批次07（c）：发话前刚补读过（机枢代送的回合把缓存弄旧了）——界面状态比缓存慢一拍，
      // 快照取补读回来的那一份（缓存里），不取还没重渲染的旧界面。
      if (takeJustReconciled(sid)) {
        const reconciled = getCachedSessionMessages(sid);
        if (reconciled) {
          setCachedSessionMessages(sid, reconciled);
          patchSessionRowRef.current?.(sid, { last_active: new Date().toISOString() });
          return;
        }
      }
      setCachedSessionMessages(sid, sessionMessagesRef.current);
      // v0.10.2 需求10（确认35）：发出消息那一刻就把这一行的最后活跃时间补成现在——
      // 分组立刻归「今天」、行尾时间跟着变，不等回合结束，也不重读整张清单。
      // 引擎此刻已把用户消息同步落盘（appendFileSync），本地补的时刻与磁盘 mtime 一致；
      // 下次整表重读时被磁盘值对齐。审批代发也走本函数，一并归位。
      patchSessionRowRef.current?.(sid, { last_active: new Date().toISOString() });
    }

    requestAnimationFrame(() => {
      if (messageAreaRef.current) {
        messageAreaRef.current.scrollTop = messageAreaRef.current.scrollHeight;
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProject?.path]);

  return {
    optimisticSessions,
    setOptimisticSessions,
    handleSelectSession,
    handleSelectSessionRef,
    /** 读一个会话的消息并显示（页面重挂载对账时重读当前会话用）。 */
    reloadSessionMessagesRef,
    handleMessageSent,
  };
}
