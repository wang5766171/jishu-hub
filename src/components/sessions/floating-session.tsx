import { useState, useEffect, useCallback, useRef, type ReactNode } from "react";
import { listen, emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useTranslation } from "react-i18next";
import { CheckCircle2, CircleSlash2, Bell, Loader2, Bot, X, Maximize2, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { devLog } from "@/lib/dev-log";
import { ThemeProvider, useTheme } from "@/hooks/use-theme";
import { usePluginTheme } from "@/features/theme/plugin-theme";
import { streamStore, useSessionStream } from "@/hooks/use-stream-store";
import type { AgentEventPayload } from "@/types";

/**
 * 悬浮窗应用的根（v0.10.3 需求21）：主入口 main.tsx 的 ?floating 分支渲染它。
 *
 * 挂上和主窗口同一套主题：ThemeProvider（基座属性、字号、密度；内部 AppearancePreferences
 * 用布局效果在第一帧前落到根元素）+ usePluginTheme（主题插件的样式表装载、data-jishu-theme
 * 与基座属性、回落判定）——以前悬浮窗只在挂载时把 localStorage 快照原样写进 data-theme 一次，
 * 插件 id 没有规则命中就落回浅色，切主题也不跟。打开前不闪浅色由两层保证：index.html 内联
 * 脚本按基座档快照设 data-theme（bundle 加载前），这里的布局效果接上（bundle 首帧）。
 */
export function FloatingSessionApp() {
  return (
    <ThemeProvider>
      <FloatingThemeBridge>
        <FloatingSessionView />
      </FloatingThemeBridge>
    </ThemeProvider>
  );
}
/** 悬浮窗里的主题桥：装载主题插件的样式表；监听主窗口的切主题广播（theme-changed），
 *  收到后走同一条 setTheme 链路——装载器、基座属性、快照全自动跟上。改自己存的配色 / 换背景图
 *  不走这条：后端广播 plugins-changed，装载器订阅它实现热更（与主窗口同一套）。 */
function FloatingThemeBridge({ children }: { children: ReactNode }) {
  usePluginTheme();
  const { setTheme } = useTheme();

  useEffect(() => {
    let cancelled = false;
    let unlistenFn: (() => void) | null = null;
    listen<{ theme?: unknown }>("theme-changed", (event) => {
      const next = event.payload?.theme;
      if (typeof next !== "string" || !next.trim()) return;
      devLog("capability", `[floating] 主题变更通知已收，跟主窗口切到 ${next}`);
      setTheme(next);
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenFn = fn;
    });
    return () => {
      cancelled = true;
      unlistenFn?.();
    };
  }, [setTheme]);

  return <>{children}</>;
}

/**
 * 取正在输出的内容的**最新一行**（v0.10.3 需求21 确认76：思考时是思考内容、回答时是正文；
 * 悬浮窗只有一行高）。从末尾往前找第一个非空行，全空返回空串——调用方自己退回「思考中」。
 * 与会话页直播区读的是同一条流、同一套累加（streamStore），这里只决定「一行里显示哪一段」。
 */
export function latestLine(source: string): string {
  const lines = source.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line) return line;
  }
  return "";
}

/** turn_complete 落哪个终态（确认77）：Aborted = 你点过停止 → stopped；Error / MaxTokens 或
 *  流上已有错误文本 → error；其余（Complete 等）→ complete。纯函数，终态映射在这一个地方。 */
export function turnOutcomeOf(reason: string, storeError: string | undefined): "stopped" | "error" | "complete" {
  if (reason === "Aborted") return "stopped";
  if (reason === "Error" || reason === "MaxTokens" || (storeError ?? "") !== "") return "error";
  return "complete";
}

/**
 * Floating mini window content for monitoring a session's streaming status.
 * Rendered when the app detects `?floating=<sessionId>` in the URL.
 */
export function FloatingSessionView() {
  const { t } = useTranslation();
  const params = new URLSearchParams(window.location.search);
  const sessionId = params.get("floating") || "";
  const sessionName = decodeURIComponent(params.get("name") || sessionId.slice(0, 8));
  const agentId = params.get("agent") || "";
  const agentName = decodeURIComponent(params.get("agentName") || agentId);
  const projectEncoded = params.get("project") || "";
  // v0.10.3 需求18：悬浮的是哪个任务的主会话（任务列表右键开窗时 URL 带）。「恢复」时随事件带回去，
  // 主窗口据此回指挥台这个任务（不带 = 普通会话的悬浮窗，照旧回常规会话页）。
  const taskId = params.get("task") || "";

  /**
   * 悬浮窗状态（确认76/77）：idle 等任务、running 在跑（那一行显示正在输出的内容）、
   * awaiting 等你确认（审批 / 提问卡挂着）、error 出错了（带原因）、stopped 被你停止、
   * complete 任务已完成。以前 error/Aborted 都落 complete（都显示「任务已完成」）、
   * awaiting 无提示——三种情况如实显示（确认77）。
   */
  const [status, setStatus] = useState<"idle" | "running" | "awaiting" | "error" | "stopped" | "complete">("idle");
  /** 出错时的原因（error 事件的 message；turn_complete(Error) 时 store 也已记下）。
   *  只打摘要不打整段正文（日志纪律）：渲染层 truncate。 */
  const [errorMsg, setErrorMsg] = useState("");
  /** 内容显示阶段（确认76）：思考时显示思考、回答时换成正文；调工具时照旧工具名、工具回来回到内容。
   *  store 只累加内容不记阶段，这一步是悬浮窗自己的显示状态。 */
  const [phase, setPhase] = useState<"thinking" | "text">("thinking");
  const acceptedSessionIdsRef = useRef(new Set(sessionId ? [sessionId] : []));
  const [resolvedSessionId, setResolvedSessionId] = useState<string | null>(null);
  const restoreSessionId = resolvedSessionId || sessionId;
  // v0.10.3 需求21：与会话页直播区同一条流、同一套累加——事件喂进 streamStore（同一份
  // reducer，含快照回声守卫），渲染层从这里读累加结果；不再自己拼末尾几十个字。
  const stream = useSessionStream(restoreSessionId || null);

  const handleRestore = useCallback(async () => {
    await emit("floating-restore", { sessionId: restoreSessionId, agentId, projectEncoded, taskId: taskId || undefined });
    getCurrentWindow().destroy();
  }, [restoreSessionId, agentId, projectEncoded, taskId]);

  useEffect(() => {
    acceptedSessionIdsRef.current = new Set(sessionId ? [sessionId] : []);
    setResolvedSessionId(null);
  }, [sessionId]);

  const acceptsSession = useCallback((id: string) => {
    return acceptedSessionIdsRef.current.has(id);
  }, []);

  // Enable window dragging on the title area
  const handleDrag = useCallback(async (e: React.MouseEvent) => {
    if (e.button === 0) {
      await getCurrentWindow().startDragging();
    }
  }, []);

  // Listen to agent-event for this session
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    let unlistenFn: (() => void) | null = null;

    listen<AgentEventPayload>("agent-event", (event) => {
      const chunks = Array.isArray(event.payload) ? event.payload : [event.payload];
      for (const chunk of chunks) {
        if (!acceptsSession(chunk.session_id)) continue;
        if (agentId && chunk.agent_id !== agentId) continue;

        if (chunk.data.kind === "session_resolved") {
          acceptedSessionIdsRef.current.add(chunk.data.session_id);
          setResolvedSessionId(chunk.data.session_id);
        } else if (chunk.data.kind === "user_message") {
          // 新回合开始（后端报「用户消息进了会话历史」，输入框 / 指挥台派发都发）：
          // 悬浮窗没有主窗口那套回合收口管线，上一回合的累加自己清——drop 后 pushTracked
          // 会起新流，显示回到新回合的内容。
          streamStore.drop(chunk.session_id);
          streamStore.pushTracked(chunk.session_id, chunk);
          devLog("panel", "[floating] 新回合开始，上一回合累加已清", { session: chunk.session_id.slice(0, 8) });
          setStatus("running");
          setErrorMsg("");
          setPhase("thinking");
        } else {
          // 同一套累加规则：lifecycle 之外的内容事件都进 store（无流时的内容事件会自动起流）。
          streamStore.pushTracked(chunk.session_id, chunk);
          if (chunk.data.kind === "thinking") {
            setStatus("running");
            setPhase("thinking");
          } else if (chunk.data.kind === "text_delta") {
            setStatus("running");
            setPhase("text");
          } else if (chunk.data.kind === "tool_use_start") {
            setStatus("running");
            devLog("panel", "[floating] 工具调用中", { session: chunk.session_id.slice(0, 8), tool: chunk.data.tool });
          } else if (chunk.data.kind === "approval_request" || chunk.data.kind === "interaction_request") {
            // 等你确认（确认77）：审批卡 / 提问卡挂着——以前悬浮窗什么都不提示。
            // 回答后回合继续（thinking/text 继续）自动回到 running；回合终结时落终态。
            streamStore.end(chunk.session_id);
            setStatus("awaiting");
            devLog("panel", "[floating] 会话在等你确认", { session: chunk.session_id.slice(0, 8), kind: chunk.data.kind });
          } else if (chunk.data.kind === "error") {
            // 出错（确认77）：如实显示原因——以前并入 complete 显示「任务已完成」。
            streamStore.end(chunk.session_id);
            setErrorMsg(chunk.data.message);
            setStatus("error");
            devLog("panel", "[floating] 回合出错", { session: chunk.session_id.slice(0, 8), message: chunk.data.message.slice(0, 80) });
          } else if (chunk.data.kind === "turn_complete") {
            // 流终结：isStreaming 翻 false（主窗口是收口管线调 end/drop，悬浮窗自己翻）。
            // 终态按 reason 分流（确认77，映射在 turnOutcomeOf）：Aborted = 已停止；
            // Error / MaxTokens → 出错了（原因 store 里 error 事件已带）；其余 → 任务已完成。
            const { reason } = chunk.data;
            streamStore.end(chunk.session_id);
            const outcome = turnOutcomeOf(reason, streamStore.getState(chunk.session_id)?.error);
            if (outcome === "error") {
              setErrorMsg((prev) => prev || streamStore.getState(chunk.session_id)?.error
                || (reason === "MaxTokens" ? "__MAX_TOKENS__" : ""));
            }
            setStatus(outcome);
            devLog("panel", `[floating] 回合结束（${reason} → ${outcome}）`, { session: chunk.session_id.slice(0, 8) });
          }
        }
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenFn = fn;
    });

    return () => {
      cancelled = true;
      unlistenFn?.();
    };
  }, [sessionId, agentId, acceptsSession]);

  // Also listen for new messages sent (reset to running)
  // v0.10.3 需求21 删掉：chat-message-sent 全仓没有发送方（死监听）；用户发新消息后
  // 后端的 user_message 事件就是「新回合开始」的信号，上面的 agent-event 分支已处理。

  return (
    <div className="flex flex-col h-screen w-screen select-none overflow-hidden bg-background border border-l2 rounded-lg">
      {/* Draggable title bar */}
      <div
        onMouseDown={handleDrag}
        className="flex items-center gap-2 px-3 h-8 shrink-0 border-b-2 border-border cursor-move"
        style={{ background: "var(--color-layer-1, var(--color-card))" }}
      >
        <span className="flex h-3 w-3 shrink-0 items-center justify-center text-muted-foreground">
          <Bot className="h-3 w-3" />
        </span>
        <span className="text-xs font-medium truncate flex-1" title={sessionName}>{sessionName}</span>
        {/* 需求2（v0.9.4）：dev 下悬浮窗标题栏同步展示徽标（与主窗同款）。 */}
        {import.meta.env.DEV && (
          <span className="shrink-0 rounded border border-l2 bg-fill px-1 py-px text-2xs font-bold tracking-widest text-(--state-warn-ink)">
            DEV
          </span>
        )}
        <button
          type="button"
          // 测试锚点（集中测试 P-6）：悬浮窗「恢复」钮的 title 走词典（「恢复会话」/
          // Restore session），积木按 title="恢复" 定位永远不中；给一个稳定记号供它定位。
          data-floating-restore=""
          onMouseDown={(e) => e.stopPropagation()}
          onClick={handleRestore}
          className="h-4 w-4 flex items-center justify-center rounded-full opacity-60 hover:opacity-100 hover:bg-muted-foreground/20 transition-all ml-1.5"
          title={t("sessions.floatingRestore", "恢复")}
        >
          <Maximize2 className="h-2.5 w-2.5" />
        </button>
        <button
          type="button"
          title={t("common.close")}
          aria-label={t("common.close")}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => { getCurrentWindow().destroy(); }}
          className="h-4 w-4 flex items-center justify-center rounded-full opacity-60 hover:opacity-100 hover:bg-muted-foreground/20 transition-all ml-1"
        >
          <X className="h-2.5 w-2.5" />
        </button>
      </div>

      {/* Agent row: status indicator + agent display name */}
      <div
        onMouseDown={handleDrag}
        className="flex items-center gap-2 px-3 h-6 shrink-0 border-b border-l1 cursor-move"
        style={{ background: "var(--color-layer-1, var(--color-card))" }}
      >
        <span className="flex h-3 w-3 shrink-0 items-center justify-center">
          <StatusIndicator status={status} />
        </span>
        <span
          className="text-2xs text-muted-foreground truncate"
          title={agentName}
        >
          {agentName}
        </span>
      </div>

      {/* Content area */}
      <div className="flex-1 flex items-center px-3 py-2 min-h-0">
        {status === "idle" && (
          <span className="text-xs text-muted-foreground">{t("sessions.floatingIdle", "等待任务...")}</span>
        )}
        {status === "running" && <RunningLine stream={stream} phase={phase} />}
        {status === "awaiting" && (
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-(--attention-waiting) shrink-0" />
            <span className="text-xs font-medium text-(--attention-waiting)">
              {t("sessions.floatingAwaiting", "等你确认")}
            </span>
          </div>
        )}
        {status === "stopped" && (
          <div className="flex items-center gap-2">
            <CircleSlash2 className="h-4 w-4 text-muted-foreground shrink-0" />
            <span className="text-xs font-medium text-muted-foreground">
              {t("sessions.floatingStopped", "已停止")}
            </span>
          </div>
        )}
        {status === "error" && (
          <div className="flex flex-col gap-0.5 min-w-0 w-full">
            <div className="flex items-center gap-2">
              <XCircle className="h-4 w-4 text-(--state-err-ink) shrink-0" />
              <span className="text-xs font-medium text-(--state-err-ink)">
                {t("sessions.floatingError", "出错了")}
              </span>
            </div>
            {errorMsg && (
              <p className="text-2xs text-muted-foreground truncate leading-tight" title={errorMsg}>
                {errorMsg === "__MAX_TOKENS__" ? t("sessions.floatingMaxTokens", "输出超出长度上限") : errorMsg}
              </p>
            )}
          </div>
        )}
        {status === "complete" && (
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 text-(--state-ok-ink) shrink-0" />
            <span className="text-xs font-medium text-(--state-ok-ink)">
              {t("sessions.floatingComplete", "任务已完成")}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

function StatusIndicator({ status }: { status: "idle" | "running" | "awaiting" | "error" | "stopped" | "complete" }) {
  return (
    <div
      className={cn(
        "h-2 w-2 rounded-full shrink-0",
        status === "idle" && "bg-muted-foreground/40",
        status === "running" && "animate-pulse",
        status === "awaiting" && "bg-(--attention-waiting)",
        status === "error" && "bg-(--state-err)",
        status === "stopped" && "bg-muted-foreground/60",
        status === "complete" && "bg-(--state-ok)",
      )}
      style={status === "running" ? { backgroundColor: "var(--floating-indicator, var(--color-primary))" } : undefined}
    />
  );
}

/**
 * 正在跑的那一行（v0.10.3 需求21 确认76）：显示「正在输出的内容的最新一行」。
 *
 * 内容读 streamStore（与会话页直播区同一条流、同一套累加），这里只决定优先级：
 * 调工具时照旧显示工具名（活跃工具 = 最后一个还没结束的），工具回来回到内容；
 * 思考时显示思考的最新一行、回答时换成正文的最新一行（phase 跟着事件走）；
 * 内容还没到（阶段刚开始、增量在途中）退回「思考中...」。一行里放不下由 truncate
 * 末尾省略（收法：取最新一行 + CSS 截断，不再像以前那样拼末尾几十个字）。
 */
function RunningLine({ stream, phase }: { stream: ReturnType<typeof useSessionStream>; phase: "thinking" | "text" }) {
  const { t } = useTranslation();
  const activeToolName = stream?.tools.filter((tool) => !tool.endedAt);
  const activeTool = activeToolName && activeToolName.length > 0 ? activeToolName[activeToolName.length - 1]!.name : "";
  const thinkingLine = latestLine(stream?.thinking ?? "");
  const textLine = latestLine(stream?.text ?? "");
  const line = phase === "thinking" ? (thinkingLine || textLine) : (textLine || thinkingLine);

  if (activeTool) {
    return (
      <div className="flex flex-col gap-1 min-w-0 w-full">
        <div className="flex items-center gap-1.5">
          <Loader2 className="h-3 w-3 animate-spin text-primary-ink shrink-0" />
          <span className="text-xs text-foreground font-medium truncate">{activeTool}</span>
        </div>
        {line && <p className="text-2xs text-muted-foreground truncate leading-tight">{line}</p>}
      </div>
    );
  }
  if (line) {
    return <p className="text-2xs text-muted-foreground truncate leading-tight w-full">{line}</p>;
  }
  return (
    <div className="flex items-center gap-1.5">
      <Loader2 className="h-3 w-3 animate-spin text-primary-ink shrink-0" />
      <span className="text-xs text-muted-foreground">{t("sessions.thinkingDots")}</span>
    </div>
  );
}
