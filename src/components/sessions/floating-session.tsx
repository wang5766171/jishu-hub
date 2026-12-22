import { useState, useEffect, useCallback, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useTranslation } from "react-i18next";
import { CheckCircle2, Loader2, Bot, X, Maximize2 } from "lucide-react";
import { cn } from "@/lib/utils";
import type { AgentEventPayload } from "@/types";

// Apply theme from localStorage for floating window
function applyStoredTheme() {
  const theme = localStorage.getItem("jishu-hub-theme") || "dark";
  document.documentElement.setAttribute("data-theme", theme);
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

  const [status, setStatus] = useState<"idle" | "running" | "complete">("idle");
  const [lastText, setLastText] = useState("");
  const [toolName, setToolName] = useState("");
  const textRef = useRef("");
  const acceptedSessionIdsRef = useRef(new Set(sessionId ? [sessionId] : []));
  const [resolvedSessionId, setResolvedSessionId] = useState<string | null>(null);
  const restoreSessionId = resolvedSessionId || sessionId;

  const handleRestore = useCallback(async () => {
    await emit("floating-restore", { sessionId: restoreSessionId, agentId, projectEncoded, taskId: taskId || undefined });
    getCurrentWindow().destroy();
  }, [restoreSessionId, agentId, projectEncoded, taskId]);

  // Apply theme on mount
  useEffect(() => { applyStoredTheme(); }, []);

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
        } else if (chunk.data.kind === "thinking") {
          setStatus("running");
          setToolName("");
          textRef.current = "";
          setLastText("");
        } else if (chunk.data.kind === "tool_use_start") {
          setStatus("running");
          setToolName(chunk.data.tool);
          textRef.current = "";
          setLastText("");
        } else if (chunk.data.kind === "tool_use_result") {
          setToolName("");
        } else if (chunk.data.kind === "text_delta") {
          setStatus("running");
          setToolName("");
          textRef.current += chunk.data.delta;
          // Show last ~60 chars
          const t = textRef.current;
          setLastText(t.length > 60 ? "..." + t.slice(-57) : t);
        } else if (chunk.data.kind === "turn_complete") {
          setStatus("complete");
          textRef.current = "";
          setLastText("");
          setToolName("");
        } else if (chunk.data.kind === "error") {
          setStatus("complete");
          setToolName("");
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
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    let unlistenFn: (() => void) | null = null;

    listen<{ session_id: string }>("chat-message-sent", (event) => {
      if (acceptsSession(event.payload.session_id)) {
        setStatus("running");
        textRef.current = "";
        setLastText("");
        setToolName("");
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenFn = fn;
    });

    return () => {
      cancelled = true;
      unlistenFn?.();
    };
  }, [sessionId, acceptsSession]);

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
        {status === "running" && (
          <div className="flex flex-col gap-1 min-w-0 w-full">
            {toolName && (
              <div className="flex items-center gap-1.5">
                <Loader2 className="h-3 w-3 animate-spin text-primary-ink shrink-0" />
                <span className="text-xs text-foreground font-medium truncate">{toolName}</span>
              </div>
            )}
            {lastText && (
              <p className="text-2xs text-muted-foreground truncate leading-tight">{lastText}</p>
            )}
            {!toolName && !lastText && (
              <div className="flex items-center gap-1.5">
                <Loader2 className="h-3 w-3 animate-spin text-primary-ink shrink-0" />
                <span className="text-xs text-muted-foreground">{t("sessions.thinkingDots")}</span>
              </div>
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

function StatusIndicator({ status }: { status: "idle" | "running" | "complete" }) {
  return (
    <div
      className={cn(
        "h-2 w-2 rounded-full shrink-0",
        status === "idle" && "bg-muted-foreground/40",
        status === "running" && "animate-pulse",
        status === "complete" && "bg-(--state-ok)",
      )}
      style={status === "running" ? { backgroundColor: "var(--floating-indicator, var(--color-primary))" } : undefined}
    />
  );
}
