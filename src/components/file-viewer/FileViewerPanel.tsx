import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, FileText, FolderSearch, GitCompare } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { invokeCommand } from "@/hooks/use-invoke";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { Button } from "@/components/ui/button";
import { RightSidebar } from "@/components/sidebar/right-sidebar";
import { cn } from "@/lib/utils";
import type { DiffPreview, DiffRow } from "@/lib/text-preview";
import { clampPanelWidth, defaultPanelWidth, fitPanelWidth, loadPanelWidth, savePanelWidth } from "@/lib/panel-width";
import { resolveViewerPath } from "./path-resolve";
import { SkeletonLines } from "@/components/ui/skeleton-blocks";

export type ViewerTarget =
  | { kind: "file"; path: string; line?: number }
  | { kind: "diff"; path: string; diff?: DiffPreview | null }
  | { kind: "history"; path: string };

interface FileViewerContextValue {
  open: boolean;
  target: ViewerTarget | null;
  /** 面板实际占宽（含默认值回退），供「三栏顶开」的布局 margin 共用。 */
  effectiveWidth: number;
  openViewer: (target: ViewerTarget) => void;
  closeViewer: () => void;
}

interface TextFilePreview {
  path: string;
  content: string;
  truncated: boolean;
  size: number;
}

const FileViewerContext = createContext<FileViewerContextValue>(null!);

export function FileViewerProvider({ children, projectPath }: { children: ReactNode; projectPath?: string | null }) {
  const { t } = useTranslation();
  const { alert: alertDialog, dialogNode: confirmDialogNode } = useConfirmDialog();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<ViewerTarget | null>(null);
  const [content, setContent] = useState<TextFilePreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"preview" | "diff">("preview");
  const projectPathRef = useRef(projectPath);
  projectPathRef.current = projectPath;

  // v0.8.0 需求4：面板宽度（null = 未设置，回退默认 min(560px,44vw)）。
  const [width, setWidth] = useState<number | null>(() => loadPanelWidth());
  // v0.8.0 需求4 补充：跟踪视口宽，默认宽度（窗口 25%）与三栏 margin 随窗口变化。
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  // v0.9.2 测试期：HTML 页面预览（agent preview_html 落点）需要可视宽度，
  // 未自定义宽度时默认占视口一半（用户裁决：至少一半）；其余目标走既有默认。
  const isHtmlPage = /\.(html|htm)$/i.test(target?.path ?? "");
  const effectiveWidth =
    width ?? (isHtmlPage ? Math.round(viewportWidth / 2) : defaultPanelWidth(viewportWidth));
  const widthRef = useRef<number | null>(width);
  widthRef.current = width;
  const contentScrollRef = useRef<HTMLDivElement | null>(null);

  const applyWidth = useCallback((next: number) => {
    const clamped = clampPanelWidth(next, window.innerWidth);
    widthRef.current = clamped;
    setWidth(clamped);
  }, []);

  // 窗口尺寸变化时被动 clamp（不持久化，下次恢复用户设置的值）。
  useEffect(() => {
    const onResize = () => {
      setViewportWidth(window.innerWidth);
      if (widthRef.current !== null) {
        setWidth(clampPanelWidth(widthRef.current, window.innerWidth));
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 左缘拖拽调整宽度（v0.8.0 需求4）：拖动 / 松手的接管在公共右侧栏外壳里，这里只
  // 给三个回调——拖动时按「窗口右缘到光标」定宽，松手持久化，双击按内容自适应。
  const handleResizeMove = useCallback((next: number) => {
    applyWidth(next);
  }, [applyWidth]);

  const handleResizeEnd = useCallback(() => {
    if (widthRef.current !== null) savePanelWidth(widthRef.current);
  }, []);

  // 双击自适应：按当前内容自然宽度（scrollWidth，whitespace-pre 不折行）放宽。
  const handleFitWidth = useCallback(() => {
    const scrollWidth = contentScrollRef.current?.scrollWidth;
    if (!scrollWidth || scrollWidth <= 0) {
      widthRef.current = null;
      setWidth(null);
      return;
    }
    applyWidth(fitPanelWidth(scrollWidth, window.innerWidth));
    savePanelWidth(widthRef.current ?? clampPanelWidth(scrollWidth, window.innerWidth));
  }, [applyWidth]);

  // v0.8.0 需求4：资源管理器定位 / 关联应用打开（失败弹结构化错误）。
  const handleReveal = useCallback(async () => {
    if (!target?.path) return;
    try {
      await invokeCommand("reveal_in_file_manager", { path: target.path });
    } catch (err) {
      void alertDialog({ title: t("fileViewer.revealFailedTitle", "打开资源管理器失败"), description: String(err) });
    }
  }, [target?.path, alertDialog, t]);

  const handleOpenWith = useCallback(async () => {
    if (!target?.path) return;
    try {
      await invokeCommand("open_with_default_app", { path: target.path });
    } catch (err) {
      void alertDialog({ title: t("fileViewer.openFailedTitle", "打开文件失败"), description: String(err) });
    }
  }, [target?.path, alertDialog, t]);

  const openViewer = useCallback((t: ViewerTarget) => {
    // v0.8.0 需求4 补充：read 工具的路径可为相对路径，打开时以当前项目根
    // 解析为绝对路径（详见 path-resolve.ts）。ref 取值避免 projectPath 变化
    // 重建回调。
    const resolved = { ...t, path: resolveViewerPath(t.path, projectPathRef.current) };
    setTarget(resolved);
    setTab(resolved.kind === "diff" ? "diff" : "preview");
    setOpen(true);
  }, []);

  const closeViewer = useCallback(() => {
    setOpen(false);
    setTarget(null);
  }, []);

  useEffect(() => {
    if (!open || !target?.path) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setContent(null);

    invokeCommand<TextFilePreview>("read_text_file", { path: target.path })
      .then((result) => {
        if (!cancelled) setContent(result);
      })
      .catch((err) => {
        if (!cancelled) setError(String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, target?.path]);

  const diff = target?.kind === "diff" ? target.diff : null;
  const hasPath = Boolean(target?.path);
  // v0.8.0 需求4 补充：md 文件按主流 agent 预览方式渲染（正文自动换行，
  // 内嵌代码块横向滚动），其余文本文件按行号源码视图（长行随宽度换行）。
  const isMarkdown = /\.(md|markdown|mdx)$/i.test(target?.path ?? "");

  return (
    <FileViewerContext.Provider value={{ open, target, effectiveWidth, openViewer, closeViewer }}>
      {children}
      {open && target && (
        <RightSidebar
          title={target.path}
          width={`${effectiveWidth}px`}
          collapseLabel={t("fileViewer.collapse", "收起预览")}
          onCollapse={closeViewer}
          data={{ "data-file-viewer": "" }}
          onResize={handleResizeMove}
          onResizeEnd={handleResizeEnd}
          onResizeReset={handleFitWidth}
          actions={
            hasPath ? (
              <>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => void handleReveal()}
                  title={t("fileViewer.reveal", "在资源管理器中显示")}
                >
                  <FolderSearch className="h-3.5 w-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => void handleOpenWith()}
                  title={t("fileViewer.openWith", "用关联应用打开")}
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </Button>
              </>
            ) : undefined
          }
        >

          <div className="flex items-center gap-1 border-b border-l1 px-3 pt-2">
            <TabButton active={tab === "preview"} onClick={() => setTab("preview")} icon={<FileText className="h-3.5 w-3.5" />}>
              {t("fileViewer.preview", "预览")}
            </TabButton>
            {target.kind === "diff" && (
              <TabButton active={tab === "diff"} onClick={() => setTab("diff")} icon={<GitCompare className="h-3.5 w-3.5" />}>
                {t("fileViewer.changes", "变更")}
              </TabButton>
            )}
            {/* v0.8.0 需求4 补充：变更行数收敛到 tab 行右侧——diff 视图原有
                独立文件名头（第三行）与其他预览不一致，已移除；仅在「变更」
                tab 激活时展示（用户复验反馈）。 */}
            {tab === "diff" && target.kind === "diff" && diff && (
              <span className="ml-auto inline-flex shrink-0 items-center gap-1 pb-1 font-mono text-sm font-semibold">
                <span className="text-[var(--diff-added-fg)]">+{diff.added}</span>
                <span className="text-[var(--diff-removed-fg)]">-{diff.removed}</span>
              </span>
            )}
          </div>

          <div ref={contentScrollRef} className="flex-1 overflow-auto bg-background/35">
            {tab === "diff" && target.kind === "diff" ? (
              diff ? <DiffTable diff={diff} /> : <EmptyState text={t("fileViewer.noDiff", "没有可展示的变更比对")} />
            ) : loading ? (
              /* 需求27 批次03：读取期画文本行骨架，不再画转圈与「正在读取」文字 */
              <div className="flex h-full flex-col justify-center gap-2 px-6 py-4" data-file-loading="">
                <SkeletonLines lines={5} widths={["w-1/2", "w-full", "w-full", "w-3/4", "w-2/3"]} gapClass="gap-2.5" />
              </div>
            ) : error ? (
              <EmptyState text={error} />
            ) : content ? (
              isHtmlPage ? (
                <HtmlPagePreview content={content.content} truncated={content.truncated} />
              ) : isMarkdown ? (
                <MarkdownPreview content={content.content} truncated={content.truncated} />
              ) : (
                <TextPreview content={content.content} truncated={content.truncated} />
              )
            ) : (
              <EmptyState text={t("fileViewer.empty", "没有可预览的文本内容")} />
            )}
          </div>
        </RightSidebar>
      )}
      {confirmDialogNode}
    </FileViewerContext.Provider>
  );
}

function TabButton({
  active,
  children,
  icon,
  onClick,
}: {
  active: boolean;
  children: ReactNode;
  icon: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-t-lg px-3 py-1.5 text-sm transition-fast",
        active
          ? "border-b-2 border-foreground bg-active text-foreground"
          : "text-muted-foreground hover:bg-hover hover:text-foreground",
      )}
    >
      {icon}
      {children}
    </button>
  );
}

function TextPreview({ content, truncated }: { content: string; truncated: boolean }) {
  const { t } = useTranslation();
  const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  return (
    <div className="font-mono text-[var(--font-size-prose)]">
      {lines.map((line, index) => (
        <div key={index} className="grid grid-cols-[3.5rem_minmax(0,1fr)]">
          <span className="select-none border-r border-l1 px-3 py-0.5 text-right text-muted-foreground/70">
            {index + 1}
          </span>
          {/* v0.8.0 需求4 补充：长行随面板宽度换行（行号按逻辑行对齐），
              不再被 whitespace-pre 挤出横向滚动。 */}
          <span className="whitespace-pre-wrap break-words px-3 py-0.5 text-foreground/80">{line || " "}</span>
        </div>
      ))}
      {truncated && (
        <div className="border-t border-l1 px-3 py-2 text-sm text-muted-foreground">
          {t("fileViewer.truncated", "内容过长，已截断显示。")}
        </div>
      )}
    </div>
  );
}

const REMARK_PLUGINS = [remarkGfm];
const REHYPE_PLUGINS = [rehypeHighlight];

/** v0.9.2 测试期：HTML 页面渲染（agent preview_html 工具落点）——iframe
 * srcDoc 沙箱渲染（允许脚本/表单/弹窗，不给同源：页面可交互，又不触达
 * Hub 自身上下文）。截断的 HTML 无法完整渲染，提示后仍尽力显示。 */
function HtmlPagePreview({ content, truncated }: { content: string; truncated: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="flex h-full min-h-0 flex-col">
      <iframe
        title={t("fileViewer.htmlPreview", "HTML 页面预览")}
        sandbox="allow-scripts allow-forms allow-popups"
        srcDoc={content}
        className="min-h-0 w-full flex-1 border-0 bg-card"
      />
      {truncated && (
        <div className="border-t border-l2 bg-fill px-3 py-1.5 text-xs text-(--state-warn-ink)">
          {t("fileViewer.htmlTruncated", "内容超过 512KB 已截断，页面可能渲染不完整。")}
        </div>
      )}
    </div>
  );
}

/** v0.8.0 需求4 补充：md 渲染预览。复用消息区的 markdown-prose 样式
 * （pre 已带 overflow-x:auto，代码块单独横向滚动），正文随面板宽度换行。 */
function MarkdownPreview({ content, truncated }: { content: string; truncated: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="px-4 py-3">
      <div className="markdown-prose">
        <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS}>
          {content}
        </ReactMarkdown>
      </div>
      {truncated && (
        <div className="mt-2 border-t border-l1 pt-2 text-sm text-muted-foreground">
          {t("fileViewer.truncated", "内容过长，已截断显示。")}
        </div>
      )}
    </div>
  );
}

function DiffTable({ diff }: { diff: DiffPreview }) {
  return (
    <div className="font-mono text-[var(--font-size-prose)]">
      {/* v0.8.0 需求4 补充：diff 行随面板宽度换行（容器占满宽度，行内
          文本列 minmax(0,1fr) 约束），不再横向撑出滚动。 */}
      <div className="w-full">
        {diff.rows.map((row, index) => (
          <DiffLine key={index} row={row} />
        ))}
      </div>
    </div>
  );
}

function DiffLine({ row }: { row: DiffRow }) {
  return (
    <div
      className={cn(
        "grid w-full grid-cols-[3rem_3rem_minmax(0,1fr)]",
        row.kind === "add" && "bg-[var(--diff-added)] text-[var(--diff-added-fg)]",
        row.kind === "remove" && "bg-[var(--diff-removed)] text-[var(--diff-removed-fg)]",
      )}
    >
      <span className="select-none border-r border-l1 px-2 py-0.5 text-right text-muted-foreground/70">
        {row.oldLine ?? ""}
      </span>
      <span className="select-none border-r border-l1 px-2 py-0.5 text-right text-muted-foreground/70">
        {row.newLine ?? ""}
      </span>
      <span className="whitespace-pre-wrap break-words px-3 py-0.5">
        {row.kind === "add" ? "+" : row.kind === "remove" ? "-" : " "}
        {row.text || " "}
      </span>
    </div>
  );
}

function EmptyState({ text }: { text: string }) {
  return (
    <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
      {text}
    </div>
  );
}

export function useFileViewer() {
  return useContext(FileViewerContext);
}
