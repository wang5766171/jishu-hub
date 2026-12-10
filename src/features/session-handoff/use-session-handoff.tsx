/**
 * 聚合会话在会话页上的那一层（v0.10.1 需求6，二段）。
 *
 * 会话页的逻辑不变：它手里的 `sessionMessages` 还是「当前这一段」的消息，收发、停止、编辑重发都走
 * 原来的路（K15：聚合只在切换后出现）。这里在它上面算出要画的东西：
 *
 * - `viewMessages`：展开的分段 + 当前一段（没有聚合会话 = `sessionMessages` 本身，一个字节都不多）；
 * - `rowHeader` / `trailing`：交给 `MessageView`，在某一行上方画折叠组头和切换说明卡；
 * - `fullMessages`：全部分段（含折叠的）——导出、给插件的数据面用它（导出整份，E43）；
 * - 切换入口要的东西：候选智能体、能不能切、`switchTo`。
 *
 * 数据从后端取（`api.ts`）：这条会话是不是某个聚合会话的当前一段（换了会话、回合结束就重问一次——
 * 「那次内部提示词挂在第几条用户消息上」是后端读会话算的）；已经结束的分段各自的消息按需取一次。
 * 「哪些段展开着」记在浏览器本地存储（纯显示层状态，按聚合会话记，E32）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useAgent } from "@/agents";
import { NEW_SESSION_PLACEHOLDER, isNoSessionSelected } from "@/features/session-kernel/session-placeholder";
import { getCommandCenterStepForSession } from "@/features/command-center/api";
import type { Message, Project } from "@/types";
import { describeHandoffError, getEarlierSegments, lookupHandoff, switchHandoff } from "./api";
import {
  groupInsertsByIndex,
  lastUserBelongsToCurrent,
  loadExpanded,
  planHandoffView,
  saveExpanded,
  type HandoffInsert,
  type HandoffView,
} from "./handoff-view";
import { currentSegment, type HandoffSegment, type HandoffSession, type SegmentMessages } from "./types";
import { HandoffGroupHeader, HandoffSwitchCard } from "./components/handoff-group";
import type { HandoffCandidate } from "./components/handoff-switcher";

export interface UseSessionHandoffDeps {
  activeId: string | null;
  projectId: string | null;
  selectedSession: string | null;
  currentProject: Project | null;
  /** 会话页手里的那一份：当前这一段的消息。 */
  sessionMessages: Message[];
  /** 现在是不是在搜索（搜索时全部分段都进来）。 */
  isSearching: () => boolean;
  /** 这一段还在回复。 */
  turnActive: boolean;
  /** 流式期间才有的那条「正要发出的用户消息」——新一段的第一条发出时说明卡画在它上方。 */
  streamingUserMessage: string | null;
  /** 会话此刻显示的标题（聚合会话的标题跟它走，标题一个）。给取法：会话清单在页面里读得比这里晚。 */
  title: () => string | null;
  /** 打开一条会话（经页面那个打开函数）。 */
  openSession: (sessionId: string) => void;
  /** 切换没成的时候告诉用户为什么。 */
  onError: (description: string) => void;
}

export interface SessionHandoff {
  /** 聚合会话；这条会话没切换过 → null。 */
  handoff: HandoffSession | null;
  /** 会话头上显示的标题（聚合会话的）；不是聚合会话 → null。 */
  title: string | null;
  /** 画出来的消息。没有聚合会话时就是 `sessionMessages` 本身。 */
  viewMessages: Message[];
  /** 全部分段的消息（含折叠的）：导出、给插件的数据面用。没有聚合会话时同 `viewMessages`。 */
  fullMessages: Message[];
  /** 交给 `MessageView`：某一行上方要画的东西；没有聚合会话 → null（行为和以前一样）。 */
  rowHeader: ((messageIndex: number) => ReactNode) | null;
  /** 交给 `MessageView`：全部行的最后再画的东西。 */
  trailing: ReactNode;
  /** 最后一条用户消息在当前一段里才给编辑重发（折叠的段只读，不能重发）。 */
  editAllowed: boolean;
  /** 切换入口：候选智能体。 */
  candidates: HandoffCandidate[];
  /** 这一段还在回复，或正在切换：切换入口置灰。 */
  switchDisabled: boolean;
  /** 现在停在「在它里面查看原始会话」打开的那一页上（聚合会话里已经结束的一段）：这一页不能再切换智能体。 */
  finishedSegmentView: boolean;
  /** 切换智能体：成了返回 true（界面当场变：会话页换到新一段）。 */
  switchTo: (targetAgentId: string, reason?: string) => Promise<boolean>;
  /** 现在的智能体叫什么。 */
  agentLabelOf: (agentId: string) => string;
}

/** 等页面跟着智能体变化把选中态清掉之后再打开会话：最多等这么久（每 50 毫秒看一次）。 */
const OPEN_WAIT_TRIES = 40;

export function useSessionHandoff(deps: UseSessionHandoffDeps): SessionHandoff {
  const { t } = useTranslation();
  const { agents, setChatAgent } = useAgent();
  const [handoff, setStateHandoff] = useState<HandoffSession | null>(null);
  const [earlier, setEarlier] = useState<SegmentMessages[]>([]);
  /** 这条会话是任务的某一步的会话：切换 = 换执行者重做，事件不经过指挥台的智能体不能用。 */
  const [stepSession, setStepSession] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [expandedAll, setExpandedAll] = useState<Record<string, number[]>>(() => loadExpanded());
  /** 切换之后（或点「在它里面查看原始会话」之后）要打开的那一条：等页面换完智能体再开。 */
  const openRequestRef = useRef<{ agentId: string; key: string; title: string } | null>(null);
  const [rawTitle, setRawTitle] = useState<{ key: string; title: string } | null>(null);

  // 最新的入参 / 最新的聚合会话：给异步流程和定时器用（它们的闭包不能停在某一帧）。
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const handoffRef = useRef(handoff);
  handoffRef.current = handoff;

  const sessionKey =
    deps.selectedSession && !isNoSessionSelected(deps.selectedSession) && deps.selectedSession !== NEW_SESSION_PLACEHOLDER
      ? deps.selectedSession
      : null;
  const lookupKey = deps.activeId && sessionKey && deps.projectId ? `${deps.activeId}:${sessionKey}` : "";
  const messageCount = deps.sessionMessages.length;

  // 这条会话是不是某个聚合会话的当前一段。换了会话就把上一条的都清掉；同一条会话里回合结束
  // （消息条数变了）再问一次——说明卡的位置是后端读会话算出来的。
  useEffect(() => {
    if (!lookupKey || !deps.activeId || !sessionKey) {
      setStepSession(false);
      return;
    }
    const agentId = deps.activeId;
    let cancelled = false;
    void lookupHandoff(agentId, sessionKey)
      .then((found) => {
        if (!cancelled) setStateHandoff(found);
      })
      .catch(() => undefined);
    void getCommandCenterStepForSession(sessionKey)
      .then((info) => {
        if (!cancelled) setStepSession(Boolean(info && "step_id" in info));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // messageCount：回合结束后重问（见上）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lookupKey, messageCount]);

  // 换了会话：上一条聚合会话的东西（分段消息、记下的原始会话标题）不留。
  const seenKeyRef = useRef<string>("");
  useEffect(() => {
    if (seenKeyRef.current === lookupKey) return;
    seenKeyRef.current = lookupKey;
    setEarlier([]);
    if (!lookupKey) {
      setStateHandoff(null);
      setRawTitle(null);
    }
  }, [lookupKey]);

  // 已经结束的分段各自的消息：聚合会话的分段有增减才重取。
  const closedCount = handoff ? Math.max(handoff.segments.length - 1, 0) : 0;
  const lastClosedEnd = handoff && handoff.segments.length > 1 ? handoff.segments[handoff.segments.length - 2]?.end_index : null;
  const closedSignature = handoff ? `${handoff.id}|${closedCount}|${lastClosedEnd ?? ""}` : "";
  const fetchedRef = useRef<string>("");
  useEffect(() => {
    // 重取的凭据里带上会话号：新一段的临时号换成真实号时，上面按「换了会话」把分段消息清空了，
    // 可聚合会话还是同一个、分段也没增减——只认 id 和分段签名的话这里不会再跑，上一段的组头就没了
    //（2026-12-09 真机：切到 Claude Code 发了第一条之后）。
    const stamp = `${lookupKey}|${closedSignature}`;
    if (!handoff || !closedSignature || fetchedRef.current === stamp) return;
    const handoffId = handoff.id;
    let cancelled = false;
    void getEarlierSegments(handoffId)
      .then((parts) => {
        if (cancelled) return;
        fetchedRef.current = stamp;
        setEarlier(parts);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [handoff?.id, closedSignature, lookupKey]);

  const expandedKey = handoff?.id ?? "";
  const expanded = useMemo(
    () => new Set<number>(expandedKey ? expandedAll[expandedKey] ?? [] : []),
    [expandedAll, expandedKey],
  );
  const toggleSegment = useCallback(
    (index: number) => {
      if (!expandedKey) return;
      setExpandedAll((all) => {
        const current = all[expandedKey] ?? [];
        const next = current.includes(index)
          ? current.filter((n) => n !== index)
          : [...current, index].sort((a, b) => a - b);
        const saved = { ...all, [expandedKey]: next };
        saveExpanded(saved);
        return saved;
      });
    },
    [expandedKey],
  );

  const searching = deps.isSearching();
  const view = useMemo<HandoffView | null>(
    () =>
      handoff
        ? planHandoffView({ handoff, earlier, current: deps.sessionMessages, expanded, searching })
        : null,
    // deps.isSearching 每次渲染都是新函数，用算出来的 searching 代替。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [handoff, earlier, deps.sessionMessages, expanded, searching],
  );
  const fullMessages = useMemo<Message[]>(
    () =>
      handoff
        ? planHandoffView({ handoff, earlier, current: deps.sessionMessages, expanded, searching: true }).messages
        : deps.sessionMessages,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [handoff, earlier, deps.sessionMessages],
  );

  const agentLabelOf = useCallback(
    (agentId: string) => agents.find((agent) => agent.id === agentId)?.display_name || agentId,
    [agents],
  );

  // 等页面跟着智能体变化把选中态清空（chat-page 里那一条效果）之后再打开要开的那一条。
  const openSessionRef = useRef(deps.openSession);
  openSessionRef.current = deps.openSession;
  const activeIdRef = useRef(deps.activeId);
  activeIdRef.current = deps.activeId;
  const scheduleOpen = useCallback(() => {
    let tries = 0;
    const attempt = () => {
      const request = openRequestRef.current;
      if (!request) return;
      if (activeIdRef.current !== request.agentId && tries < OPEN_WAIT_TRIES) {
        tries += 1;
        window.setTimeout(attempt, 50);
        return;
      }
      openRequestRef.current = null;
      if (activeIdRef.current === request.agentId) openSessionRef.current(request.key);
    };
    window.setTimeout(attempt, 0);
  }, []);

  /** 切到那家智能体、打开它这一段的原生会话（只读地看）。 */
  const openOriginal = useCallback(
    (segment: HandoffSegment) => {
      const title = handoffRef.current?.title ?? "";
      setRawTitle({ key: segment.session_key, title });
      setChatAgent(segment.agent_id);
      openRequestRef.current = { agentId: segment.agent_id, key: segment.session_key, title };
      scheduleOpen();
    },
    [setChatAgent, scheduleOpen],
  );

  const renderInsert = useCallback(
    (insert: HandoffInsert): ReactNode => {
      if (insert.kind === "group") {
        return (
          <HandoffGroupHeader
            key={`group-${insert.segment.index}`}
            segment={insert.segment}
            agentLabel={agentLabelOf(insert.segment.agent_id)}
            collapsed={insert.collapsed}
            error={insert.error}
            onToggle={() => toggleSegment(insert.segment.index)}
            onOpenOriginal={() => openOriginal(insert.segment)}
          />
        );
      }
      const session = handoffRef.current;
      if (!session) return null;
      return (
        <HandoffSwitchCard
          key={`card-${insert.segment.index}`}
          segment={insert.segment}
          handoff={session}
          fromLabel={agentLabelOf(insert.segment.switched_from ?? "")}
          toLabel={agentLabelOf(insert.segment.agent_id)}
        />
      );
    },
    [agentLabelOf, toggleSegment, openOriginal],
  );

  const insertsByIndex = useMemo(() => (view ? groupInsertsByIndex(view.inserts) : null), [view]);
  const rowHeader = useCallback(
    (messageIndex: number): ReactNode => {
      const list = insertsByIndex?.get(messageIndex);
      if (!list || list.length === 0) return null;
      return <>{list.map(renderInsert)}</>;
    },
    [insertsByIndex, renderInsert],
  );

  // 列表最后的那些：当前一段还没有消息时折叠组头落在这里；新一段的第一条正要发出时说明卡也在这里
  // （流式的那条消息画在列表后面，卡片正好在它上方）。
  const last = handoff ? currentSegment(handoff) : null;
  const streamingNow = deps.streamingUserMessage !== null;
  const trailing = useMemo<ReactNode>(() => {
    if (!view || !handoff) return null;
    const tail = view.inserts.filter((insert) => insert.before >= view.messages.length);
    const pendingCard = Boolean(last && last.handoff_pending && streamingNow);
    if (tail.length === 0 && !pendingCard) return null;
    return (
      <>
        {tail.map(renderInsert)}
        {pendingCard && last && (
          <HandoffSwitchCard
            key={`card-${last.index}`}
            segment={last}
            handoff={handoff}
            fromLabel={agentLabelOf(last.switched_from ?? "")}
            toLabel={agentLabelOf(last.agent_id)}
          />
        )}
      </>
    );
  }, [view, handoff, last, streamingNow, renderInsert, agentLabelOf]);

  const candidates = useMemo<HandoffCandidate[]>(
    () =>
      agents.map((agent) => {
        const installed = agent.health?.installed === true || agent.config_dir_exists === true;
        const forTask = stepSession || handoff?.origin.kind === "step";
        const cliTransport = agent.transport === "cli" || agent.transport === "embedded";
        const usable = installed && !(forTask && cliTransport);
        return {
          id: agent.id,
          label: agent.display_name,
          current: agent.id === deps.activeId,
          usable,
          unusableReason: !installed ? "notInstalled" : usable ? null : "notForTasks",
          usedBefore: Boolean(
            handoff?.segments.some(
              (segment) => segment.agent_id === agent.id && segment !== handoff.segments[handoff.segments.length - 1],
            ),
          ),
        };
      }),
    [agents, deps.activeId, stepSession, handoff],
  );

  const switchTo = useCallback(
    async (targetAgentId: string, reason?: string): Promise<boolean> => {
      const now = depsRef.current;
      if (!now.activeId || !sessionKey || !now.currentProject || !now.projectId || switching) return false;
      setSwitching(true);
      try {
        const next = await switchHandoff({
          handoffId: handoffRef.current?.id ?? null,
          agentId: now.activeId,
          sessionId: sessionKey,
          targetAgentId,
          projectPath: now.currentProject.path,
          projectEncoded: now.currentProject.encoded_name,
          title: now.title() ?? undefined,
          reason,
        });
        const target = currentSegment(next);
        setRawTitle(null);
        setChatAgent(targetAgentId);
        openRequestRef.current = { agentId: targetAgentId, key: target?.session_key ?? "", title: next.title };
        scheduleOpen();
        return true;
      } catch (error) {
        now.onError(describeHandoffError(error, t));
        return false;
      } finally {
        setSwitching(false);
      }
    },
    [sessionKey, switching, setChatAgent, scheduleOpen, t],
  );

  // 聚合会话的标题是空白（建它的时候这条会话还没起名）就当没有：会话头照显示原来的标题。
  const aggregateTitle = handoff && handoff.title.trim() ? handoff.title : null;
  const title =
    aggregateTitle ?? (rawTitle && sessionKey && rawTitle.key === sessionKey ? rawTitle.title : null);
  // 「在它里面查看原始会话」打开的那一页：聚合会话里已经结束的一段，从这里不能再切（后端也拦）。
  const finishedSegmentView = Boolean(rawTitle && sessionKey && rawTitle.key === sessionKey);
  const viewMessages = view ? view.messages : deps.sessionMessages;
  return {
    handoff,
    title,
    viewMessages,
    fullMessages,
    rowHeader: view ? rowHeader : null,
    trailing,
    editAllowed: view ? lastUserBelongsToCurrent(view) : true,
    candidates,
    switchDisabled: deps.turnActive || switching || !sessionKey || finishedSegmentView,
    finishedSegmentView,
    switchTo,
    agentLabelOf,
  };
}
