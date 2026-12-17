/**
 * v0.10.2 需求12 · 文件改动清单每一行的操作（审查 / 打开 / 定位 / 复制路径）。
 *
 * 分层：动作要开预览面板、走 IPC、写剪贴板——都是页面装配层的事；内核 shell
 * （turn-group-view 的 FileChangesCard）只开槽位（renderRowActions / footer），
 * 这里把槽位接满。与产物中心同一组后端命令、同一种失败提示（真实错误原文，
 * 不静默吞错——v0.9.3 测试期「点击没反应」的教训）。
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { Check, Copy, TriangleAlert, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { invokeCommand } from "@/hooks/use-invoke";
import { useFileViewer } from "@/components/file-viewer";
import { resolveViewerPath } from "@/components/file-viewer/path-resolve";
import type { FileChangeEntry } from "@/features/session-kernel/view-model/build-turn-segments";
import { FileChangesCard } from "@/features/session-kernel/shell/turn-group-view";
import { devLog } from "@/lib/dev-log";

/**
 * 复制相对路径的口径：清单行上的路径是工具入参的原样值——已是相对的直接给；
 * 绝对路径且恰在项目根下时换成根下相对段（Windows 盘符大小写不敏感），
 * 不在根下（项目外）或无项目根时不强扭，原样给出。
 */
export function relativeProjectPath(path: string, projectPath: string | null | undefined): string {
  if (!path || !projectPath) return path;
  const isAbsolute = /^([a-zA-Z]:[\\/]|\\\\|\/)/.test(path);
  if (!isAbsolute) return path;
  const normalize = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const normalized = normalize(path);
  const root = normalize(projectPath);
  if (!root) return path;
  if (normalized.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
    return normalized.slice(root.length + 1);
  }
  return path;
}

/** 行内动作 → 卡片底部提示条的错误上报（状态在 WithActions 这层持有）。 */
type ReportFileActionError = (title: string, detail: string) => void;
const FileChangeErrorContext = createContext<ReportFileActionError>(() => {});

/** 一行的操作区：审查 / 打开 / 定位（文字钮）+ 复制绝对路径、复制相对路径（图标+短字）。 */
function FileChangeRowActions({ change, projectPath }: { change: FileChangeEntry; projectPath?: string | null }) {
  const { t } = useTranslation();
  const { openViewer } = useFileViewer();
  const reportError = useContext(FileChangeErrorContext);
  const [copied, setCopied] = useState<"abs" | "rel" | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    return () => clearTimeout(timerRef.current);
  }, []);

  // 打开/定位的路径按项目根补全（预览面板同口径；openViewer 内部自己补全，传原样值）。
  const absolutePath = resolveViewerPath(change.path, projectPath);
  const relativePath = relativeProjectPath(change.path, projectPath);

  const report = useCallback(
    (action: string, err: unknown) => {
      const detail = String(err);
      // 打日志的理由：失败比成功更要留痕——真实错误原文 + 路径，排障时好从日志还原。
      devLog("ipc", `file-changes ${action} failed: ${detail} (path: ${change.path})`);
      reportError(action, detail.length > 160 ? `${detail.slice(0, 160)}…` : detail);
    },
    [change.path, reportError],
  );

  const runCommand = async (command: "open_with_default_app" | "reveal_in_file_manager", action: string) => {
    try {
      await invokeCommand(command, { path: absolutePath });
    } catch (err) {
      report(action, err);
    }
  };

  const copy = async (kind: "abs" | "rel", text: string, action: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(null), 1500);
    } catch (err) {
      report(action, err);
    }
  };

  const microButton =
    "inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-2xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground";

  return (
    <span className="flex shrink-0 items-center gap-0.5" data-turn-file-actions="">
      {change.diff && (
        <button
          type="button"
          className={microButton}
          onClick={() => openViewer({ kind: "diff", path: change.path, diff: change.diff })}
          title={t("turnGroup.reviewTitle")}
          aria-label={t("turnGroup.review")}
        >
          {t("turnGroup.review")}
        </button>
      )}
      <button
        type="button"
        className={microButton}
        onClick={() => void runCommand("open_with_default_app", t("turnGroup.openTitle"))}
        title={t("turnGroup.openTitle")}
        aria-label={t("turnGroup.open")}
      >
        {t("turnGroup.open")}
      </button>
      <button
        type="button"
        className={microButton}
        onClick={() => void runCommand("reveal_in_file_manager", t("turnGroup.revealTitle"))}
        title={t("turnGroup.revealTitle")}
        aria-label={t("turnGroup.reveal")}
      >
        {t("turnGroup.reveal")}
      </button>
      <button
        type="button"
        className={microButton}
        onClick={() => void copy("abs", absolutePath, t("turnGroup.copyAbsolute"))}
        title={t("turnGroup.copyAbsolute")}
        aria-label={t("turnGroup.copyAbsolute")}
      >
        {copied === "abs" ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
        {t("turnGroup.copyAbsShort")}
      </button>
      <button
        type="button"
        className={microButton}
        onClick={() => void copy("rel", relativePath, t("turnGroup.copyRelative"))}
        title={t("turnGroup.copyRelative")}
        aria-label={t("turnGroup.copyRelative")}
      >
        {copied === "rel" ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
        {t("turnGroup.copyRelShort")}
      </button>
    </span>
  );
}

/**
 * 接满槽位的文件改动卡：行上带操作、底部带失败提示条。提示条是后端真实
 * 错误原文（如实提示，验收 #4），点关闭或 5 秒后自动消散（不打断阅读）。
 */
export interface FileChangesCardWithActionsProps {
  changes: FileChangeEntry[];
  projectPath?: string | null;
}

export function FileChangesCardWithActions({ changes, projectPath }: FileChangesCardWithActionsProps) {
  const { t } = useTranslation();
  const [error, setError] = useState<{ title: string; detail: string } | null>(null);
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(null), 5000);
    return () => clearTimeout(timer);
  }, [error]);
  const report = useCallback<ReportFileActionError>((title, detail) => setError({ title, detail }), []);
  return (
    <FileChangeErrorContext.Provider value={report}>
      <FileChangesCard
        changes={changes}
        renderRowActions={(change) => <FileChangeRowActions change={change} projectPath={projectPath} />}
        footer={
          error ? (
            <div role="alert" className="flex items-start gap-2 border-t border-l1 px-3 py-2 text-2xs">
              <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-(--state-err-ink)" />
              <div className="min-w-0">
                <span className="font-medium text-(--state-err-ink)">
                  {t("turnGroup.actionFailed", "操作失败")}
                </span>
                <span className="ml-1 break-all text-muted-foreground">
                  {error.title}：{error.detail}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setError(null)}
                className="ml-auto shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
                title={t("common.close", "关闭")}
                aria-label={t("common.close", "关闭")}
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ) : null
        }
      />
    </FileChangeErrorContext.Provider>
  );
}
