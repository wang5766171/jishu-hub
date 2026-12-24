/**
 * 待办面板 · 子代理 UI（v0.10.3 需求13 批次03；批次04 改侧边栏）——子代理
 * 行、它名下的待办节、过程视图（MessageView 只读复用）与数据装配（后端
 * subagent_child_* 命令的轮询装配）。
 *
 * 批次04（用户裁决「点子智能体查看是参考产物中心的逻辑，实现侧边栏查看」）：
 * 待办卡片改回纯悬浮，不再内容切换；点子代理（或它的待办）→ 选中态写进
 * 模块级 store + ctx.openPanel(target:"sidebar")，右侧侧边栏（照产物中心开
 * 文件预览的同一套宿主 / 槽位 / 打开关闭路）打开 TodoTranscriptSidebar
 * 渲染过程；「回到待办」清选中 + 只收侧栏（卡片是落点）。
 *
 * 轮询纪律（代定 E(需求13)-5）：面板 / 侧栏开着才拉；有在跑的子代理时每
 * 1.5s 一轮，都不在跑了拉完一轮就停；文件没变大就不重拉（解析有缓存，但传
 * Message[] 走 IPC，省一次是一次）。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Bot, CircleAlert, CircleCheck, Loader2 } from "lucide-react";
import { MessageView } from "@/components/sessions/message-view";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";
import type { SessionKernelContext, SidebarPanelProps } from "../types";
import type { Message } from "@/types";
import { childTodoProjection, deriveSubagentCalls, deriveTodoState, matchChildRun } from "./todo-subagent";
import type { SubagentCallView, SubagentChildRun } from "./todo-subagent";

/** 插件 id（挂载声明与侧栏激活路由用；定义在本模块避免与 todo-board.tsx 循环引用）。 */
export const TODO_BOARD_PLUGIN_ID = "session.todo-board";

// ── 插件私有状态（当前选中要看过程的子代理；悬浮卡片点击写入，侧栏面板读取）──
// 照产物中心 previewState 的样式（artifacts.tsx）：模块级 store + 会话作用域
//（切会话不串）+ version 自增驱动重读。

interface TranscriptSelection {
  /** 归属会话（null = 已清空/无上下文）；与当前会话不等 = 该会话看不到这个选中。 */
  sessionKey: string | null;
  callId: string | null;
  /** 自增：同一条再选一次也驱动重开。 */
  version: number;
}

let transcriptSelection: TranscriptSelection = { sessionKey: null, callId: null, version: 0 };
const transcriptListeners = new Set<() => void>();

function setTranscriptSelection(callId: string | null, sessionKey: string | null): void {
  transcriptSelection = { sessionKey, callId, version: transcriptSelection.version + 1 };
  for (const fn of transcriptListeners) fn();
}

function getTranscriptSnapshot(): TranscriptSelection {
  return transcriptSelection;
}

function subscribeTranscript(cb: () => void): () => void {
  transcriptListeners.add(cb);
  return () => transcriptListeners.delete(cb);
}

/** 测试复位（照 session-sidebar 的 resetSessionSidebarForTest 先例）：模块级
 * 选中态跨用例残留会让侧栏用例互相污染， beforeEach 里清一次。 */
export function resetTranscriptSelectionForTest(): void {
  transcriptSelection = { sessionKey: null, callId: null, version: 0 };
  for (const fn of transcriptListeners) fn();
}

/** 悬浮卡片点一个子代理（或它的待办）：选中它并把过程视图开到右侧侧栏
 * （照产物中心开文件预览的路：ctx.openPanel 带 target="sidebar"）。 */
export function openSubagentTranscript(
  ctx: Pick<SessionKernelContext, "sessionId" | "openPanel">,
  callId: string,
  agentName: string,
): void {
  setTranscriptSelection(callId, ctx.sessionId);
  ctx.openPanel(TODO_BOARD_PLUGIN_ID, { target: "sidebar" });
  devLog("panel", `子代理过程开到右侧侧栏：${agentName}`, {
    callId,
    agentName,
    action: "subagent-transcript-open",
  });
}

/** 轮询节奏（毫秒）：与上游 update 节流同量级（代定 E(需求13)-5 定的）。 */
const POLL_INTERVAL_MS = 1500;

/** 一个子代理调用的装配数据（对上号的 run + 已拉到的子会话正文）。 */
export interface ChildEntry {
  runId: string | null;
  messages: Message[];
  /** 拉取 / 匹配的失败原因（如实给面板显示，不吞）。 */
  error: string | null;
}

const EMPTY_ENTRY: ChildEntry = { runId: null, messages: [], error: null };

/**
 * 子代理数据装配：面板挂着时轮询后端拿子会话清单与正文。完成的调用按
 * runId 精确、在跑的按任务文本对号（todo-subagent.matchChildRun，并列 /
 * 落空的分支决策有 devLog）。返回 每个调用 → 装配数据。
 */
export function useSubagentChildren(
  ctx: SessionKernelContext,
  calls: SubagentCallView[],
): Map<string, ChildEntry> {
  const [entries, setEntries] = useState<Map<string, ChildEntry>>(new Map());
  /** entries 的 ref 镜像：tick 里要读「上一轮落下的那一帧」。effect 不随 entries
   * 重建，闭包里的 entries 永远是 effect 建起来那一刻的旧帧——直接读会让每轮都
   * 当作没拉过、全部重拉，「文件没变大不重拉」就落空了（收口走查修的）。 */
  const entriesRef = useRef(entries);
  /** 每个 callId 最近一次拉到的文件字节数（重拉判断；文件没变大不重拉）。 */
  const fetchedRef = useRef(new Map<string, number>());
  const seqRef = useRef(0);

  // calls 的稳定键：callId + 运行态 + runId 变化才重排 effect（轮询不因名字等展示字段抖动重启）。
  const callsKey = calls
    .map((c) => `${c.callId}:${c.running ? 1 : 0}:${c.runId ?? ""}:${c.isError ? 1 : 0}`)
    .join("|");
  const callsRef = useRef(calls);
  // 同步到 ref 放进 effect（React Compiler 规则：render 期间不摸 ref）——
  // 排在轮询 effect 之前声明，轮询首轮拿到的就是本轮的 calls。
  useEffect(() => {
    callsRef.current = calls;
  });
  const sessionId = ctx.sessionId ?? "";
  // 测试替身的 ctx 可能不带 sessionMeta（既有面板用例就是最小 stub）：按缺省处理。
  const encodedName = ctx.sessionMeta?.projectEncodedName ?? "";

  useEffect(() => {
    if (callsKey.length === 0) return;
    let alive = true;
    /** 对一个调用做一轮对号 +（文件变大才）拉正文；有状态变化返回 true。 */
    const refreshCall = async (
      call: SubagentCallView,
      runs: readonly SubagentChildRun[],
      next: Map<string, ChildEntry>,
      isCurrent: () => boolean,
    ): Promise<boolean> => {
      const { run } = matchChildRun(call, runs);
      const runId = run?.run_id ?? null;
      const bytes = run?.size_bytes ?? -1;
      const before = next.get(call.callId) ?? EMPTY_ENTRY;
      const alreadyFetched = fetchedRef.current.get(call.callId);
      if (!run) {
        // 之前对上过、现在对不上了（子会话目录被外部清掉）：如实降级。
        if (before.runId === null && before.error === null) return false;
        next.set(call.callId, { runId: null, messages: before.messages, error: null });
        return true;
      }
      // run 对上了：换号 / 文件变大 / 上次拉失败才重拉（面板开着每 1.5s 一轮，
      // 文件没变不重传 Message[]）。
      const unchanged = before.runId === runId && alreadyFetched === bytes && before.error === null;
      if (unchanged) return false;
      try {
        const messages = await invokeCommand<Message[]>("subagent_child_messages", {
          agentId: "jishu",
          sessionId,
          encodedName,
          runId,
        });
        if (!alive || !isCurrent()) return false;
        fetchedRef.current.set(call.callId, bytes);
        next.set(call.callId, { runId, messages, error: null });
        return true;
      } catch (error) {
        if (!alive || !isCurrent()) return false;
        const message = String(error).slice(0, 160);
        // 分支决策：匹配到了但读不到（fork 派单的进行中定位落空等）如实记。
        devLog("panel", `子代理正文拉取失败：${message}`, {
          agent: call.agentName,
          runId,
          action: "subagent-messages-error",
        });
        next.set(call.callId, {
          runId,
          messages: before.messages,
          error: message,
        });
        return true;
      }
    };
    const tick = async () => {
      const seq = ++seqRef.current;
      let runs: SubagentChildRun[] = [];
      try {
        runs = await invokeCommand<SubagentChildRun[]>("subagent_child_runs", {
          agentId: "jishu",
          sessionId,
          encodedName,
        });
      } catch (error) {
        // 清单拉不到（会话还没有子会话目录是常态）不算错误：面板按无数据处理。
        devLog("panel", `子代理清单拉取失败（按无数据处理）：${String(error).slice(0, 120)}`, {
          action: "subagent-runs-error",
        });
      }
      if (!alive || seq !== seqRef.current) return;
      const next = new Map(entriesRef.current);
      let changed = false;
      for (const call of callsRef.current) {
        if (await refreshCall(call, runs, next, () => seq === seqRef.current)) changed = true;
        if (!alive || seq !== seqRef.current) return;
      }
      if (changed) {
        entriesRef.current = next;
        setEntries(next);
      }
    };
    // 只在还有子代理在跑时持续轮询；都不在跑了拉完这一轮就停（清单与正文都
    // 不会再变，没必要每 1.5s 扫一次目录、记一行日志）。
    const timer = calls.some((c) => c.running) ? window.setInterval(tick, POLL_INTERVAL_MS) : null;
    void tick();
    return () => {
      alive = false;
      if (timer !== null) window.clearInterval(timer);
    };
    // entries 不进依赖：tick 读 ref 镜像里的上一帧，只在 changed 时落新 Map（轮询语义不变）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [callsKey, sessionId, encodedName]);

  return entries;
}

/** 从一个子代理的子会话正文派生它名下的待办（主会话同一把尺子）。 */
export function childTodoState(messages: Message[]) {
  return deriveTodoState(childTodoProjection(messages));
}

/** 子代理行（可点：点它把过程视图开到右侧侧栏——照产物中心的路）。 */
export function SubagentCallRow({
  call,
  onClick,
}: {
  call: SubagentCallView;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  const tr = (key: string, fallback: string) => (t(key) === key ? fallback : t(key));
  const statusText = call.running
    ? tr("sessionPlugins.todoBoard.agentRunning", "执行中")
    : call.isError
      ? tr("sessionPlugins.todoBoard.agentFailed", "失败")
      : tr("sessionPlugins.todoBoard.agentDone", "已完成");
  return (
    <button
      type="button"
      onClick={onClick}
      data-subagent-row={call.callId}
      className="flex w-full items-center gap-1.5 px-3 py-1 text-left text-xs leading-snug transition-fast hover:bg-hover"
    >
      {call.running ? (
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary-ink" />
      ) : call.isError ? (
        <CircleAlert className="h-3.5 w-3.5 shrink-0 text-(--state-warn-ink)" />
      ) : (
        <CircleCheck className="h-3.5 w-3.5 shrink-0 text-[var(--icon-success)]" />
      )}
      <span className="min-w-0 flex-1 truncate font-medium">
        <Bot className="mr-1 inline h-3 w-3 align-[-1px]" />
        {call.agentName}
        <span className="ml-1.5 font-normal text-muted-foreground">{statusText}</span>
      </span>
      {call.finalOutputPreview && (
        <span
          className="max-w-[10rem] truncate text-2xs text-muted-foreground"
          title={call.finalOutputPreview}
        >
          {call.finalOutputPreview}
        </span>
      )}
    </button>
  );
}

/**
 * 过程视图：一个子代理的完整过程（它说的话、调的工具、结果），常规会话页
 * 同一套消息画法（MessageView，只读 flat）；还在跑时数据面在上层按节奏拉，
 * 视图只管「贴底跟随」。批次04 起它活在右侧侧栏里（对话区不动）。
 */
export function SubagentTranscriptView({
  call,
  messages,
  error,
  running,
  sessionId,
  projectPath,
  onBack,
}: {
  call: SubagentCallView;
  messages: Message[];
  error: string | null;
  running: boolean;
  sessionId: string | null;
  projectPath: string | null;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const tr = (key: string, fallback: string) => (t(key) === key ? fallback : t(key));
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  const messageCount = messages.length;

  // 还在跑持续更新：用户没往上翻（贴底）时，新内容到了跟到底部。
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messageCount]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-subagent-transcript={call.callId}>
      <div className="flex items-center gap-2 border-b border-l1 px-2 py-1.5">
        <button
          type="button"
          onClick={onBack}
          data-subagent-back=""
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
        >
          <ArrowLeft className="h-3 w-3" />
          {tr("sessionPlugins.todoBoard.backToTodos", "回到待办")}
        </button>
        <span className="ml-auto inline-flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
          {running && <Loader2 className="h-3 w-3 animate-spin text-primary-ink" />}
          <span className="truncate font-medium text-foreground/85">{call.agentName}</span>
        </span>
      </div>
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto py-1"
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {error ? (
          <div className="p-3 text-xs text-muted-foreground" data-subagent-transcript-error="">
            {tr("sessionPlugins.todoBoard.transcriptUnavailable", "暂时读不到它的过程记录")}
            {`: ${error}`}
          </div>
        ) : messages.length === 0 ? (
          <div className="p-3 text-xs text-muted-foreground">
            {tr("sessionPlugins.todoBoard.transcriptLoading", "正在读它的过程记录…")}
          </div>
        ) : (
          <MessageView
            messages={messages}
            sessionId={sessionId}
            flat
            scrollContainerRef={scrollRef}
            projectPath={projectPath}
          />
        )}
      </div>
    </div>
  );
}

/**
 * 子代理过程侧栏（v0.10.3 需求13 批次04）：sidebar-panel 挂载的组件，照
 * 产物中心侧栏的挂法——悬浮卡片点子代理时选中态写进模块 store、
 * ctx.openPanel(target:"sidebar") 把右侧栏顶开，这里读选中态拉正文渲染；
 * 「回到待办」清选中 + 只收侧栏（ctx.closePanel 带 target，卡片是落点）。
 * 选中已失效（切了会话 / 已清空）如实显示空态提示，不猜。
 */
export function TodoTranscriptSidebar({ ctx }: SidebarPanelProps) {
  const { t } = useTranslation();
  const tr = (key: string, fallback: string) => (t(key) === key ? fallback : t(key));
  const sel = useSyncExternalStore(subscribeTranscript, getTranscriptSnapshot);
  const [messages, setMessages] = useState<Parameters<typeof deriveTodoState>[0] | null>(null);
  useEffect(() => ctx.subscribe.messages((msgs) => setMessages(msgs)), [ctx]);
  const calls = useMemo(() => (messages ? deriveSubagentCalls(messages) : []), [messages]);
  // 会话作用域：选中不是本会话的（切了会话）看不到——如实空态。
  const call = useMemo(
    () =>
      sel.sessionKey !== null && sel.sessionKey === ctx.sessionId && sel.callId
        ? calls.find((c) => c.callId === sel.callId) ?? null
        : null,
    [calls, sel.sessionKey, sel.callId, ctx.sessionId],
  );
  const children = useSubagentChildren(ctx, call ? [call] : []);
  const entry = call ? children.get(call.callId) : undefined;

  if (!call) {
    return (
      <div className="flex flex-1 items-center justify-center p-4 text-xs text-muted-foreground" data-subagent-transcript-empty="">
        {tr("sessionPlugins.todoBoard.transcriptEmpty", "在待办卡片里点一个子代理，看它的过程")}
      </div>
    );
  }
  return (
    <SubagentTranscriptView
      call={call}
      messages={entry?.messages ?? []}
      error={entry?.error ?? null}
      running={call.running}
      sessionId={ctx.sessionId}
      projectPath={ctx.sessionMeta?.projectPath ?? null}
      onBack={() => {
        setTranscriptSelection(null, null);
        ctx.closePanel({ target: "sidebar" });
        devLog("panel", "子代理过程侧栏收起，回到待办卡片", { action: "subagent-transcript-close" });
      }}
    />
  );
}
