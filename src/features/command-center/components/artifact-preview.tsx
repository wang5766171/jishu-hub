/**
 * 产物预览栏（v0.10.0 公司实测反馈轮第 13 条，用户：「可以直接侧边栏预览，也可以打开资源管理器进行
 * 管理」）。读取与渲染走会话页产物中心同一套：`read_text_file` / `read_image_as_data_url` 读，
 * `ArtifactPreviewBody` 画。工具栏三件事：刷新、打开文件夹（资源管理器里定位到这个文件）、用系统
 * 默认应用打开。读不到 / 打不开的原因写在栏里（指挥台零弹窗）。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { FolderOpen, RotateCw, SquareArrowOutUpRight, X } from "lucide-react";
import { invokeCommand } from "@/hooks/use-invoke";
import { userFacingError } from "@/lib/user-facing-error";
import {
  ArtifactPreviewBody,
  artifactKind,
  type LoadedArtifact,
} from "@/features/session-kernel/plugins/builtin/artifact-preview";
import { InlineNotice } from "./inline-notice";

interface TextFilePreview {
  content: string;
  truncated: boolean;
  size: number;
}

const TOOL_BUTTON = "rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40";

export function ArtifactPreview({ file, onClose }: { file: string | null; onClose?: () => void }) {
  const { t } = useTranslation();
  const kind = file ? artifactKind(file) : null;
  const [loaded, setLoaded] = useState<LoadedArtifact | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (!file || !kind) {
      setLoaded(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    if (kind === "image") {
      invokeCommand<string>("read_image_as_data_url", { path: file })
        .then((dataUrl) => {
          if (!cancelled) setLoaded({ kind, content: null, dataUrl, truncated: false });
        })
        .catch((e) => {
          if (cancelled) return;
          setLoaded(null);
          setError(userFacingError(e));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    } else {
      invokeCommand<TextFilePreview>("read_text_file", { path: file })
        .then((result) => {
          if (cancelled) return;
          setLoaded({ kind, content: result.content, dataUrl: null, truncated: result.truncated });
          setError(result.truncated ? t("commandCenter.artifacts.truncated") : null);
        })
        .catch((e) => {
          if (cancelled) return;
          setLoaded(null);
          setError(userFacingError(e));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [file, kind, refreshNonce, t]);

  const run = (command: "reveal_in_file_manager" | "open_with_default_app") => {
    if (!file) return;
    setActionError(null);
    invokeCommand(command, { path: file }).catch((e) => setActionError(userFacingError(e)));
  };

  return (
    <div className="flex h-full min-h-0 flex-col" data-artifact-preview>
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border/40 px-2.5 py-1.5">
        <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground" title={file ?? undefined} data-preview-path>
          {file ?? t("commandCenter.artifacts.pick")}
        </span>
        <button
          type="button"
          title={t("commandCenter.artifacts.refresh")}
          aria-label={t("commandCenter.artifacts.refresh")}
          disabled={!file}
          onClick={() => setRefreshNonce((n) => n + 1)}
          className={TOOL_BUTTON}
        >
          <RotateCw className={"h-3.5 w-3.5" + (loading ? " animate-spin" : "")} />
        </button>
        <button
          type="button"
          title={t("commandCenter.artifacts.openFolder")}
          aria-label={t("commandCenter.artifacts.openFolder")}
          disabled={!file}
          onClick={() => run("reveal_in_file_manager")}
          className={TOOL_BUTTON}
        >
          <FolderOpen className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          title={t("commandCenter.artifacts.openInSystem")}
          aria-label={t("commandCenter.artifacts.openInSystem")}
          disabled={!file}
          onClick={() => run("open_with_default_app")}
          className={TOOL_BUTTON}
        >
          <SquareArrowOutUpRight className="h-3.5 w-3.5" />
        </button>
        {onClose && (
          <button
            type="button"
            title={t("commandCenter.artifacts.closePreview")}
            aria-label={t("commandCenter.artifacts.closePreview")}
            onClick={onClose}
            className={TOOL_BUTTON}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {actionError !== null && (
        <InlineNotice tone="error" className="shrink-0">
          {t("commandCenter.artifacts.openFailed", { reason: actionError })}
        </InlineNotice>
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        <ArtifactPreviewBody
          file={file}
          reloadKey={`${file ?? ""}-${refreshNonce}`}
          isUrl={false}
          loaded={loaded}
          loading={loading}
          error={error}
        />
      </div>
    </div>
  );
}
