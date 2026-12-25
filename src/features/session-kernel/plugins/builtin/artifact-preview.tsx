/**
 * 产物预览的按类型渲染（v0.10.0 公司实测反馈轮第 13 条从 `artifacts.tsx` 抽出，DOM 不变）：
 * URL（dev server 直连）/ HTML（沙箱 iframe）/ 图片 / Markdown / 文本，外加读不到时的提示。
 * 会话页的产物中心与指挥台的「产物」页签共用这一套。
 */
import { useTranslation } from "react-i18next";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { FileQuestion } from "lucide-react";
import { SkeletonLines } from "./reading-skeleton";

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i;
const MARKDOWN_EXT = /\.(md|markdown|mdx)$/i;
const HTML_EXT = /\.(html?|xhtml)$/i;

export type ArtifactKind = "html" | "image" | "markdown" | "text";

export function artifactKind(file: string): ArtifactKind {
  if (HTML_EXT.test(file)) return "html";
  if (IMAGE_EXT.test(file)) return "image";
  if (MARKDOWN_EXT.test(file)) return "markdown";
  return "text";
}

export interface LoadedArtifact {
  kind: ArtifactKind;
  /** text/markdown/html：文本内容。 */
  content: string | null;
  /** image：data URL。 */
  dataUrl: string | null;
  truncated: boolean;
}

export interface ArtifactPreviewBodyProps {
  /** 正在预览的文件（URL 或路径）；没有 → 空态。 */
  file: string | null;
  /** 变了就重画（刷新语义可感知：key 带着它）。 */
  reloadKey: string;
  /** URL 预览（dev server 直连）。 */
  isUrl: boolean;
  loaded: LoadedArtifact | null;
  loading: boolean;
  error: string | null;
}

export function ArtifactPreviewBody({ file, reloadKey, isUrl, loaded, loading, error }: ArtifactPreviewBodyProps) {
  const { t } = useTranslation();
  return (
    <>
      {/* URL 预览（dev server 直连）：allow-same-origin 使 SPA 获得自身
          localhost 源的 localStorage/路由能力（与 app 源不同，沙箱内无法
          触达 tauri IPC）；key 携 refreshNonce 使「刷新」真实重载页面。 */}
      {isUrl && file ? (
        <iframe
          key={`url-${reloadKey}`}
          title={t("sessionPlugins.artifacts.panelTitle", "产物中心")}
          sandbox="allow-scripts allow-forms allow-popups allow-same-origin allow-modals allow-downloads"
          src={file}
          className="min-h-0 w-full flex-1 border-0 bg-card"
        />
      ) : error && !loaded ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <FileQuestion className="h-6 w-6 text-muted-foreground/40" />
          <div className="text-xs text-muted-foreground">
            {t("sessionPlugins.artifacts.unsupported", "该文件暂不支持预览（可经「...」用系统默认应用打开）")}
          </div>
          <div className="max-w-full truncate text-2xs text-muted-foreground/60" title={error}>
            {error}
          </div>
        </div>
      ) : loaded?.kind === "html" && loaded.content != null ? (
        <iframe
          key={reloadKey}
          title={t("sessionPlugins.artifacts.panelTitle", "产物中心")}
          sandbox="allow-scripts allow-forms allow-popups"
          srcDoc={loaded.content}
          className="min-h-0 w-full flex-1 border-0 bg-card"
        />
      ) : loaded?.kind === "image" && loaded.dataUrl ? (
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-muted/20 p-3">
          {/* key 强制重载（刷新语义可感知）。 */}
          <img
            key={reloadKey}
            src={loaded.dataUrl}
            alt={file ?? ""}
            className="max-h-full max-w-full object-contain"
          />
        </div>
      ) : loaded?.kind === "markdown" && loaded.content != null ? (
        <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
          <div className="markdown-prose" key={reloadKey}>
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{loaded.content}</ReactMarkdown>
          </div>
        </div>
      ) : loaded?.content != null ? (
        <pre
          key={reloadKey}
          className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words px-4 py-3 font-mono text-xs leading-relaxed text-foreground/85"
        >
          {loaded.content}
        </pre>
      ) : (
        /* 需求27 批次03：读取期画行骨架，不再写「读取中…」文字（空态分支照旧） */
        <div className="flex-1 px-6 py-4" data-artifact-preview-loading="">
          {loading ? (
            <SkeletonLines lines={6} widths={["w-1/3", "w-full", "w-full", "w-2/3", "w-full", "w-1/2"]} gapClass="gap-2.5" />
          ) : (
            t("sessionPlugins.artifacts.empty", "暂无预览")
          )}
        </div>
      )}
      {error && loaded ? (
        <div className="shrink-0 border-t border-l2 bg-fill px-3 py-1 text-2xs text-(--state-warn-ink)">
          {error}
        </div>
      ) : null}
    </>
  );
}
