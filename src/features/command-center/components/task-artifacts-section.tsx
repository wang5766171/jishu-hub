/**
 * 看板里的「产物」区块（v0.10.0 公司实测反馈轮第 13 条 → 用户装包后第二轮反馈：「产物合并进看板tab」）。
 *
 * 列在步骤区下面：按「批次 → 步骤 → 文件」排这个任务产出的文件（相对项目根的路径，悬停看全路径）；
 * 点一个文件，右边浮出一栏预览（`ArtifactPreview`：读取与动作走会话页产物中心同几个命令）；
 * 每行悬停有「打开文件夹」（资源管理器里定位到这个文件）。
 *
 * 哪些文件算产物、什么时候重读：`task-artifacts.ts` / `use-task-artifacts.ts`。
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { File, FileCode2, FileText, FolderOpen, Image as ImageIcon, Loader2, RotateCw } from "lucide-react";
import type { ArtifactKind } from "@/features/session-kernel/plugins/builtin/artifact-preview";
import { invokeCommand } from "@/hooks/use-invoke";
import { userFacingError } from "@/lib/user-facing-error";
import { useCommandCenter } from "../use-command-center";
import type { ArtifactBatch, ArtifactStep } from "../task-artifacts";
import { useTaskArtifacts } from "../use-task-artifacts";
import { ArtifactPreview } from "./artifact-preview";
import { InlineNotice } from "./inline-notice";
import { StepStatusBadge } from "./status-badge";

const KIND_ICON: Record<ArtifactKind, typeof File> = {
  html: FileCode2,
  image: ImageIcon,
  markdown: FileText,
  text: File,
};

function StepFiles({ entry, onPick, onReveal }: {
  entry: ArtifactStep;
  onPick: (file: string) => void;
  onReveal: (file: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <li className="pl-1" data-artifact-step={entry.step.id}>
      <div className="flex items-center gap-2 py-1">
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground/90">
          {entry.step.position}. {entry.step.title}
        </span>
        <StepStatusBadge status={entry.step.status} />
      </div>
      {entry.unreadable !== null && (
        <p className="px-2 py-1 text-xs text-muted-foreground" data-artifact-unreadable>
          {t("commandCenter.artifacts.unreadable", { reason: entry.unreadable })}
        </p>
      )}
      <ol className="flex flex-col gap-0.5">
        {entry.files.map((file) => {
          const Glyph = KIND_ICON[file.kind] ?? File;
          return (
            <li key={file.file} className="group flex items-center gap-1">
              <button
                type="button"
                onClick={() => onPick(file.file)}
                title={file.file}
                data-artifact-file={file.file}
                className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs text-muted-foreground transition-fast hover:bg-accent/50 hover:text-foreground"
              >
                <Glyph className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{file.rel}</span>
              </button>
              <button
                type="button"
                title={t("commandCenter.artifacts.openFolder")}
                aria-label={t("commandCenter.artifacts.openFolder")}
                onClick={() => onReveal(file.file)}
                data-artifact-reveal={file.file}
                className="rounded p-1 text-muted-foreground opacity-0 transition-fast hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
              >
                <FolderOpen className="h-3.5 w-3.5" />
              </button>
            </li>
          );
        })}
      </ol>
    </li>
  );
}

export function TaskArtifactsSection() {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const detail = cc.detail;
  const taskId = detail?.task.id ?? null;
  const { groups, loading, error, reload } = useTaskArtifacts(detail);
  const [picked, setPicked] = useState<{ taskId: string; file: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const total = groups.reduce((n, group) => n + group.steps.reduce((m, entry) => m + entry.files.length, 0), 0);
  // 点过的才预览（换任务关掉）。
  const preview = picked && picked.taskId === taskId ? picked.file : null;

  const reveal = (file: string) => {
    setActionError(null);
    invokeCommand("reveal_in_file_manager", { path: file }).catch((e) => setActionError(userFacingError(e)));
  };

  return (
    <section className="flex flex-col gap-2" data-artifacts-section>
      <div className="flex items-center gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">{t("commandCenter.artifacts.title")}</h3>
        <span className="text-xs tabular-nums text-muted-foreground" data-artifact-count>
          {t("commandCenter.artifacts.count", { n: total })}
        </span>
        <button
          type="button"
          title={t("commandCenter.artifacts.refresh")}
          aria-label={t("commandCenter.artifacts.refresh")}
          onClick={reload}
          className="ml-auto rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <RotateCw className={"h-3.5 w-3.5" + (loading ? " animate-spin" : "")} />
        </button>
      </div>
      {error !== null && (
        <InlineNotice tone="error">{error}</InlineNotice>
      )}
      {actionError !== null && (
        <InlineNotice tone="error">{t("commandCenter.artifacts.openFailed", { reason: actionError })}</InlineNotice>
      )}
      {error === null && loading && groups.length === 0 ? (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground" data-artifact-loading>
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
          {t("commandCenter.artifacts.loading")}
        </p>
      ) : error === null && groups.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-artifact-empty title={t("commandCenter.artifacts.emptyHint")}>
          {t("commandCenter.artifacts.empty")}
        </p>
      ) : (
        <ol className="flex flex-col gap-3" data-artifact-list>
          {groups.map((group: ArtifactBatch) => (
            <li key={group.no} data-artifact-batch={group.no}>
              <div className="text-xs font-medium text-foreground/80">
                {t("commandCenter.artifacts.batch", { n: group.no })}
              </div>
              {group.instruction !== null && (
                <p className="text-xs leading-relaxed text-muted-foreground" data-artifact-instruction>
                  {group.instruction}
                </p>
              )}
              <ol className="flex flex-col gap-1.5 pl-2">
                {group.steps.map((entry) => (
                  <StepFiles key={entry.step.id} entry={entry} onPick={(file) => setPicked(taskId ? { taskId, file } : null)} onReveal={reveal} />
                ))}
              </ol>
            </li>
          ))}
        </ol>
      )}
      {preview !== null && <ArtifactDrawer file={preview} onClose={() => setPicked(null)} />}
    </section>
  );
}

/** 右边浮出来的预览栏（盖在内容上面，不挤走看板）。 */
function ArtifactDrawer({ file, onClose }: { file: string; onClose: () => void }) {
  return (
    <div
      className="fixed bottom-4 right-4 top-14 z-40 flex w-[min(40rem,calc(100vw-3rem))] flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl"
      data-artifact-drawer
    >
      <ArtifactPreview file={file} onClose={onClose} />
    </div>
  );
}
