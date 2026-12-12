import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import type { ToolCall } from "./types";
import { StatusBadge } from "./status-badge";
import { ToolStatusDot } from "./status-dot";
import { KindIcon, kindLabel } from "./kind-icon";
import { FileReadBody } from "./bodies/FileEditBody";
import { ShellExecBody } from "./bodies/ShellExecBody";
import { SearchBody } from "./bodies/SearchBody";
import { OtherBody } from "./bodies/OtherBody";
import { matchToolResultRenderer } from "@/features/session-kernel/plugins/mounts/use-block-renderers";
import { useFileViewer } from "@/components/file-viewer";
import { ChevronDown, ChevronRight, FileSearch, TriangleAlert } from "lucide-react";
import { fullOutputUnsavedReason } from "./full-output-note";
import { buildDiffPreview, getToolPath } from "@/lib/text-preview";
import { useCommandExpanded } from "./command-expand-state";

/**
 * v0.10.0 需求5 第 1 条：命令卡表头默认最多显示这么多行。
 * 用户原话：「命令行卡片，默认展示指定最多三行，展开才显示全部」。
 */
export const COMMAND_COLLAPSE_LINES = 3;

/** v0.9.4 需求8：running 态实时计时（每秒 tick；完成态用 endedAt 差值，
 * 无 tick）。返回与既有 duration 展示同格式的字符串。 */
function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}m ${s}s`;
}

function useRunningElapsed(startedAt: number | undefined, endedAt: number | undefined): string | null {
  const [, forceTick] = useState(0);
  const isRunning = startedAt !== undefined && endedAt === undefined;
  useEffect(() => {
    if (!isRunning) return;
    const timer = window.setInterval(() => forceTick((n) => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning]);
  if (startedAt === undefined) return null;
  if (endedAt !== undefined) {
    const dur = endedAt - startedAt;
    return dur >= 0 ? `${(dur / 1000).toFixed(1)}s` : null;
  }
  return formatElapsed(Date.now() - startedAt);
}

/** v0.9.4 需求8：运行中实时输出区（长时 bash 类工具的中间输出快照，
 * 等宽滚动区 + 自动贴底，不撑开布局——与「卡死」明确区分）。 */
function PartialOutputBlock({ text }: { text: string }) {
  const { t } = useTranslation();
  const preRef = useRef<HTMLPreElement | null>(null);
  const lastLenRef = useRef(0);
  useEffect(() => {
    // 只在新增内容时贴底（用户上翻阅读时不拉回）。
    if (preRef.current && text.length >= lastLenRef.current) {
      preRef.current.scrollTop = preRef.current.scrollHeight;
    }
    lastLenRef.current = text.length;
  }, [text]);
  const display = text.length > 4000 ? text.slice(text.length - 4000) : text;
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5 text-[0.82em] text-muted-foreground">
        <span className="inline-block h-1.5 w-1.5 rounded-full bg-[var(--tool-running)] animate-pulse" />
        {t("sessions.toolRunningBackground", "后台执行中，输出实时刷新")}
      </div>
      <pre
        ref={preRef}
        className="font-mono text-[0.92em] bg-[var(--tool-card-code-bg)] border border-l2 rounded-[6px] p-2.5 overflow-x-auto max-h-56 overflow-y-auto whitespace-pre-wrap break-all"
      >{display}</pre>
    </div>
  );
}

function ToolCallCardBody({ call }: { call: ToolCall }) {
  // v0.9.4 需求8：运行中且已有中间输出 → body 区先展示实时输出（命令
  // 行等 input 信息仍在，由 ShellExecBody 呈现）；完成态维持既有渲染。
  if (call.status === "running" && call.partialOutput) {
    return (
      <div className="space-y-2">
        <ToolCallCardBodyResolved call={call} />
        <PartialOutputBlock text={call.partialOutput} />
      </div>
    );
  }
  return <ToolCallCardBodyResolved call={call} />;
}

function ToolCallCardBodyResolved({ call }: { call: ToolCall }) {
  switch (call.kind) {
    case "file_read":
    case "file_write":
    case "file_edit":
    case "file_delete":
      return <FileReadBody input={call.input} output={call.output} kind={call.kind} />;
    case "shell_exec":
      return <ShellExecBody input={call.input} output={call.output} error={call.error} />;
    case "search":
      return <SearchBody input={call.input} output={call.output} />;
    default:
      return <OtherBody input={call.input} output={call.output} details={call.details} kind={call.kind} toolName={call.toolName} />;
  }
}

const statusBorder: Record<ToolCall["status"], string> = {
  pending: "border-dashed border-muted-foreground/35",
  running: "border-solid border-[var(--tool-card-border)]",
  success: "border-solid border-[var(--tool-card-border)]",
  error: "border-solid border-[var(--tool-error)]",
  aborted: "border-solid border-muted-foreground/25 opacity-70",
};

export const ToolCallCard = memo(function ToolCallCard({ call }: { call: ToolCall }) {
  // v0.9.5 需求4（用户裁决）：默认恒收起——流式/完成/错误态一律收起，
  // 仅用户点击展开（要观察长时执行或错误详情时主动点开）。
  // 需求4 Q1 修正（2026-11-21）：被插件认领的 tool-output 卡默认展开——
  // 用户装了 GUI 适配件就是为了看到效果，折叠等于白装。
  const hasClaim = call.kind === "other" || call.kind === "web"
    ? Boolean(matchToolResultRenderer(call.toolName))
    : false;
  const [expanded, setExpanded] = useState(hasClaim);
  const { openViewer } = useFileViewer();
  const { t } = useTranslation();
  const diff = call.kind === "file_edit" || call.kind === "file_write" ? buildDiffPreview(call.input) : null;
  // v0.10.1 需求1 C-7：输出被截断、完整输出又没存下来的原因——卡片的脚注，收起时也看得见。
  const fullOutputError = fullOutputUnsavedReason(call.details);
  // v0.8.0 需求2 Phase 1：位置优先取渲染意图（归一化层提取），
  // 缺失（历史数据）回退输入解析。
  const viewPath = call.view?.locations?.[0]?.path;
  const path = viewPath
    || getToolPath(call.input)
    || (call.input.command as string)
    || (call.input.pattern as string)
    || "";
  // 收起态命令不做字符串截断（v0.9.5 需求4 用户实测：前导 ... 看不到命令开头）——DOM 里始终是完整命令。
  const shortPath = path;
  // v0.10.0 需求5 第 1 条（用户：「命令行卡片，默认展示指定最多三行，展开才显示全部。就是在会话中，命令行
  // 有的太长了，占一页都经常遇到」）：命令卡的表头默认只显示前 3 行，右边给「展开（还有 N 行）」。
  // - 折叠靠 CSS 按视觉行数截：一行很长、自动折成多行的也算；所以文字还在 DOM 里（按文字查找、选中复制不受影响）。
  // - 展开状态按这一张卡记（切走再回来、流式转回放都还在；见 command-expand-state）。
  // - 卡身（点表头展开看输出）是另一回事：那里本来就显示完整命令，不受这个折叠影响。
  const commandText = call.kind === "shell_exec" && typeof call.input.command === "string" ? call.input.command : null;
  const hiddenLines = commandText !== null ? Math.max(0, commandText.split(/\r?\n/).length - COMMAND_COLLAPSE_LINES) : 0;
  const [commandExpanded, setCommandExpanded] = useCommandExpanded(call.id);
  const [commandOverflows, setCommandOverflows] = useState(false);
  // 逻辑行数没超、但一行很长被自动折成多行时，也要折叠并出「展开」：没折叠的时候量一下高度够不够 3 行。
  //（已折叠时不量——折叠后高度恒为 3 行，量了会来回翻。）
  const clampCommand = commandText !== null && !commandExpanded && (hiddenLines > 0 || commandOverflows);
  const clampAppliedRef = useRef(false);
  clampAppliedRef.current = clampCommand;
  const textRef = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el || commandText === null || commandExpanded) {
      setCommandOverflows(false);
      return;
    }
    const measure = () => {
      if (clampAppliedRef.current) return;
      const lineHeight = Number.parseFloat(window.getComputedStyle(el).lineHeight);
      setCommandOverflows(
        Number.isFinite(lineHeight) && lineHeight > 0 && el.getBoundingClientRect().height > lineHeight * COMMAND_COLLAPSE_LINES + 1,
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [commandText, commandExpanded]);
  const showCommandToggle = commandText !== null && (hiddenLines > 0 || commandOverflows);
  const commandToggleLabel = hiddenLines > 0
    ? t("tools.commandExpandLines", { count: hiddenLines })
    : t("tools.commandExpand");
  const duration = useRunningElapsed(call.startedAt, call.endedAt);
  const isFile = call.kind.startsWith("file_") && path;
  // v0.9.1 需求3 #3 测试期补充：powershell 与 bash 共用 shell_exec 卡片
  // （同款渲染/审批），但徽标按真实工具名显示——否则 PowerShell 原生调用
  // 顶着 "Bash" 徽标，用户实测误判成"还是 bash 套壳"。
  const headerLabel =
    call.kind === "shell_exec" && call.toolName.toLowerCase() === "powershell"
      ? "PowerShell"
      : kindLabel(call.kind);

  return (
    <div
      style={{ fontSize: "var(--font-size-prose)" }}
      className={cn(
        // v0.10.1 需求1 B2-4：圆角与输入 / 卡片一档，hairline 描边，不铺投影；失败时描边用错误色
        "overflow-hidden rounded-lg border bg-[var(--tool-card-bg)] text-[1em] transition-colors",
        statusBorder[call.status],
      )}
    >
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full min-h-(--row-h) flex items-center gap-2 px-3 py-1 text-left hover:bg-hover transition-fast"
      >
        <ToolStatusDot status={call.status} />
        <KindIcon kind={call.kind} />
        <span className="text-2xs font-semibold text-muted-foreground uppercase tracking-wide">
          {headerLabel}
        </span>
        <span
          ref={textRef}
          data-command-text=""
          className={cn(
            "min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-[0.95em] text-[var(--color-foreground)]",
            clampCommand && "line-clamp-3",
          )}
          title={path}
        >
          {shortPath}
        </span>
        {showCommandToggle && (
          <span
            role="button"
            tabIndex={0}
            data-command-toggle=""
            title={commandExpanded ? t("tools.commandCollapse") : commandToggleLabel}
            onClick={(event) => {
              event.stopPropagation();
              setCommandExpanded(!commandExpanded);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                event.stopPropagation();
                setCommandExpanded(!commandExpanded);
              }
            }}
            className="shrink-0 rounded-[6px] px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-hover hover:text-foreground"
          >
            {commandExpanded ? t("tools.commandCollapse") : commandToggleLabel}
          </span>
        )}
        {diff && (
          <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[0.9em] font-semibold">
            <span className="text-[var(--diff-added-fg)]">+{diff.added}</span>
            <span className="text-[var(--diff-removed-fg)]">-{diff.removed}</span>
          </span>
        )}
        {isFile && (
          <span
            role="button"
            tabIndex={0}
            title={t("fileViewer.openFile", "打开文件")}
            onClick={(event) => {
              event.stopPropagation();
              openViewer({ kind: diff ? "diff" : "file", path, diff });
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                event.stopPropagation();
                openViewer({ kind: diff ? "diff" : "file", path, diff });
              }
            }}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-hover hover:text-foreground"
          >
            <FileSearch className="h-3.5 w-3.5" />
          </span>
        )}
        {duration && (
          <span className="text-[0.82em] text-muted-foreground shrink-0">{duration}</span>
        )}
        <StatusBadge status={call.status} retried={call.retriedSuccess} />
        {expanded ? (
          <ChevronDown className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
        )}
      </button>

      {expanded && (
        <div data-call-body="" className="border-t border-l1 px-3 py-2">
          <ToolCallCardBody call={call} />
        </div>
      )}

      {fullOutputError !== null && (
        <div
          data-full-output-unsaved=""
          className="flex items-start gap-1.5 border-t border-l1 px-3 py-1.5 text-2xs text-muted-foreground"
        >
          {/* 警告图标当文字用：读主题契约的警告文字色（外观页对比度警示点同一个写法）——原来写死的 amber-600 不跟主题走 */}
          <TriangleAlert className="mt-px h-3.5 w-3.5 shrink-0 text-[var(--state-warn-ink)]" aria-hidden="true" />
          <span className="min-w-0 break-all">{t("tools.fullOutputUnsaved", { reason: fullOutputError })}</span>
        </div>
      )}
    </div>
  );
});
