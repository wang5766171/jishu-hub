/**
 * 看板里的「产物」区块（v0.10.0 公司实测反馈轮第 13 条 → 用户装包后第二轮反馈：「产物合并进看板tab」）。
 *
 * 列在步骤区下面：按「批次 → 步骤 → 文件」排这个任务产出的文件（相对项目根的路径，悬停看全路径）。
 * 点一个文件，右侧栏里打开的是**会话页那一个产物中心**（标签栏 + 预览 + 刷新 / 打开文件夹 / 系统打开
 * 都在那里，这里不另做一套——用户 2026-12-04：「任务指挥台看板中打开产物，现在看侧边栏是一个新的样式，
 * 应该将会话的产物中心引进来进行使用，不要单独实现」）；标题旁的按钮打开产物中心看这个任务的全部产物；
 * 每行悬停有「打开文件夹」（资源管理器里定位到这个文件）。
 *
 * 哪些文件算产物、什么时候重读：`task-artifacts.ts` / `use-task-artifacts.ts`。
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { File, FileCode2, FileText, FolderOpen, Image as ImageIcon,  PanelRightOpen, RotateCw } from "lucide-react";
import type { ArtifactKind } from "@/features/session-kernel/plugins/builtin/artifact-preview";
import { invokeCommand } from "@/hooks/use-invoke";
import { userFacingError } from "@/lib/user-facing-error";
import type { ArtifactBatch, ArtifactStep } from "../task-artifacts";
import { useTaskArtifactsContext } from "../use-task-artifacts";
import { InlineNotice } from "./inline-notice";
import { useBoardArtifactCenter } from "./right-sidebar";
import { StepStatusBadge } from "./status-badge";
import { SkeletonLines } from "@/components/ui/skeleton-blocks";

const KIND_ICON: Record<ArtifactKind, typeof File> = {
  html: FileCode2,
  image: ImageIcon,
  markdown: FileText,
  text: File,
};

const TOOL_BUTTON =
  "rounded p-1 text-muted-foreground transition-fast hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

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
                className="flex min-h-(--row-h) min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 text-left text-xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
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
                className="rounded p-1 text-muted-foreground opacity-0 transition-fast hover:bg-hover hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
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
  const { groups, loading, error, reload } = useTaskArtifactsContext();
  // 在右侧栏里打开会话页的产物中心（产物中心插件停用着时是 null）。
  const openCenter = useBoardArtifactCenter();
  const [actionError, setActionError] = useState<string | null>(null);
  const total = groups.reduce((n, group) => n + group.steps.reduce((m, entry) => m + entry.files.length, 0), 0);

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
        <span className="ml-auto flex items-center gap-1">
          {openCenter !== null && total > 0 && (
            <button
              type="button"
              title={t("commandCenter.artifacts.openCenter")}
              aria-label={t("commandCenter.artifacts.openCenter")}
              onClick={() => openCenter(null)}
              data-artifact-open-center=""
              className={TOOL_BUTTON}
            >
              <PanelRightOpen className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            title={t("commandCenter.artifacts.refresh")}
            aria-label={t("commandCenter.artifacts.refresh")}
            onClick={reload}
            className={TOOL_BUTTON}
          >
            <RotateCw className={"h-3.5 w-3.5" + (loading ? " animate-spin" : "")} />
          </button>
        </span>
      </div>
      {error !== null && (
        <InlineNotice tone="error">{error}</InlineNotice>
      )}
      {actionError !== null && (
        <InlineNotice tone="error">{t("commandCenter.artifacts.openFailed", { reason: actionError })}</InlineNotice>
      )}
      {error === null && loading && groups.length === 0 ? (
        /* 需求27 批次03：读取期画行骨架，不再画转圈与「读取中」文字 */
        <div data-artifact-loading className="flex flex-col gap-2 py-2">
          <SkeletonLines lines={3} widths={["w-1/2", "w-2/3", "w-2/5"]} />
        </div>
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
                  <StepFiles
                    key={entry.step.id}
                    entry={entry}
                    onPick={(file) => openCenter?.(file)}
                    onReveal={reveal}
                  />
                ))}
              </ol>
            </li>
          ))}
        </ol>
      )}
      {/* 产物中心插件停用着：点文件没有预览，说清楚怎么开（每行上的「打开文件夹」照常能用）。 */}
      {openCenter === null && total > 0 && (
        <p className="text-xs text-muted-foreground" data-artifact-center-off>
          {t("commandCenter.artifacts.centerOff")}
        </p>
      )}
    </section>
  );
}
