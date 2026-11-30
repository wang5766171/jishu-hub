/**
 * 产物页签（v0.10.0 公司实测反馈轮第 13 条，用户：「任务指挥台增加产物查询，分批次呈现产物内容，
 * 可以直接侧边栏预览，也可以打开资源管理器进行管理」）。
 *
 * 左边是列表，按「批次 → 步骤 → 文件」排；右边是预览栏（`ArtifactPreview`）。没点过文件时预览栏先
 * 显示第一个文件。文件按项目根的相对路径显示（悬停看全路径）；每行右侧「打开文件夹」在资源管理器里
 * 定位到这个文件。会话读不到的步骤在它名下写明原因。
 *
 * 哪些文件算产物、什么时候重读：`task-artifacts.ts` / `use-task-artifacts.ts`。
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { File, FileCode2, FileText, FolderOpen, Image as ImageIcon, Loader2, RotateCw } from "lucide-react";
import type { ArtifactKind } from "@/features/session-kernel/plugins/builtin/artifact-preview";
import { invokeCommand } from "@/hooks/use-invoke";
import { cn } from "@/lib/utils";
import { userFacingError } from "@/lib/user-facing-error";
import { useCommandCenter } from "../use-command-center";
import type { ArtifactBatch, ArtifactStep, TaskArtifact } from "../task-artifacts";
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

function StepFiles({ entry, shown, onPick, onReveal }: {
  entry: ArtifactStep;
  shown: string | null;
  onPick: (file: string) => void;
  onReveal: (file: string) => void;
}) {
  const { t } = useTranslation();
  const Icon = (file: TaskArtifact) => KIND_ICON[file.kind] ?? File;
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
          const Glyph = Icon(file);
          const active = shown === file.file;
          return (
            <li key={file.file} className="group flex items-center gap-1">
              <button
                type="button"
                onClick={() => onPick(file.file)}
                aria-pressed={active}
                title={file.file}
                data-artifact-file={file.file}
                className={cn(
                  "flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs transition-fast",
                  active ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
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

export function TaskArtifacts() {
  const { t } = useTranslation();
  const cc = useCommandCenter();
  const detail = cc.detail;
  const taskId = detail?.task.id ?? null;
  const { groups, loading, error, reload } = useTaskArtifacts(detail);
  const [picked, setPicked] = useState<{ taskId: string; file: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const total = groups.reduce((n, group) => n + group.steps.reduce((m, entry) => m + entry.files.length, 0), 0);
  const first = groups[0]?.steps[0]?.files[0]?.file ?? null;
  // 点过的就预览点过的（换任务从头算）；没点过先预览第一个。
  const shown = picked && picked.taskId === taskId ? picked.file : first;

  const reveal = (file: string) => {
    setActionError(null);
    invokeCommand("reveal_in_file_manager", { path: file }).catch((e) => setActionError(userFacingError(e)));
  };

  return (
    <div className="flex h-full min-h-0 gap-3" data-artifacts>
      <div className="flex min-w-0 flex-col rounded-xl border border-border bg-card" style={{ width: "min(46%, 34rem)" }} data-artifact-list>
        <div className="flex shrink-0 items-center gap-2 border-b border-border/40 px-3 py-2">
          <span className="text-sm font-medium text-foreground">{t("commandCenter.artifacts.title")}</span>
          <span className="text-xs text-muted-foreground" data-artifact-count>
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
        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {error !== null && (
            <InlineNotice tone="error" className="mb-2">
              {error}
            </InlineNotice>
          )}
          {actionError !== null && (
            <InlineNotice tone="error" className="mb-2">
              {t("commandCenter.artifacts.openFailed", { reason: actionError })}
            </InlineNotice>
          )}
          {error === null && loading && groups.length === 0 && (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground" data-artifact-loading>
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              {t("commandCenter.artifacts.loading")}
            </p>
          )}
          {error === null && !loading && groups.length === 0 && (
            <div className="px-2 py-6 text-center" data-artifact-empty>
              <p className="text-sm text-muted-foreground">{t("commandCenter.artifacts.empty")}</p>
              <p className="mt-1 text-xs text-muted-foreground/80">{t("commandCenter.artifacts.emptyHint")}</p>
            </div>
          )}
          <ol className="flex flex-col gap-3">
            {groups.map((group: ArtifactBatch) => (
              <li key={group.no} data-artifact-batch={group.no}>
                <div className="sticky top-0 -mx-2 bg-card px-2 py-1 text-xs font-medium text-foreground/80">
                  {t("commandCenter.artifacts.batch", { n: group.no })}
                </div>
                {group.instruction !== null && (
                  <p className="px-2 pb-1 text-xs leading-relaxed text-muted-foreground" data-artifact-instruction>
                    {group.instruction}
                  </p>
                )}
                <ol className="flex flex-col gap-1.5 pl-2">
                  {group.steps.map((entry) => (
                    <StepFiles
                      key={entry.step.id}
                      entry={entry}
                      shown={shown}
                      onPick={(file) => setPicked(taskId ? { taskId, file } : null)}
                      onReveal={reveal}
                    />
                  ))}
                </ol>
              </li>
            ))}
          </ol>
        </div>
      </div>
      <div className="min-w-0 flex-1 overflow-hidden rounded-xl border border-border bg-card">
        <ArtifactPreview file={shown} />
      </div>
    </div>
  );
}
