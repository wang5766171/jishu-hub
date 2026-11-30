/**
 * 记忆的导入 / 导出（只有全局层有，M-q）。导出 = 一个 zip；导入先预览再应用，
 * 覆盖 / 合并两种模式，合并时的冲突在页面内的清单里逐条选择——全程零弹窗
 * （04 §三「导入/导出」、验收 20）。
 *
 * 路径选择走系统的文件对话框（@tauri-apps/plugin-dialog，api.ts 里的
 * pickExportPath / pickImportPath）；对话框只是选路径，确认与结果都在页面内。
 */
import { useState } from "react";
import { Download, Upload } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { devLog } from "@/lib/dev-log";
import { errorText, keepExistingKey } from "./api";
import { InlineNotice } from "./notice";
import { TwoStepButton } from "./two-step-button";
import type { ImportMode, ImportPreview, ImportPreviewRow, ImportResult } from "./types";

/** 预览表里一行的标识（页面内状态用，带层）；发给后端的「保留现有」键另见 keepExistingKey。 */
export function conflictKey(row: Pick<ImportPreviewRow, "scope" | "file">): string {
  return `${row.scope ?? "global"}/${row.file}`;
}

export function MemoryTransferButtons(props: { onImport: () => void; onExport: () => void; busy?: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      <Button size="sm" variant="outline" onClick={props.onImport} disabled={props.busy}>
        <Upload className="h-3.5 w-3.5" />
        {t("memory.import")}
      </Button>
      <Button size="sm" variant="outline" onClick={props.onExport} disabled={props.busy}>
        <Download className="h-3.5 w-3.5" />
        {t("memory.export")}
      </Button>
    </>
  );
}

interface ImportPanelProps {
  /** 导入包的完整路径（页面上只显示文件名）。 */
  path: string;
  preview: ImportPreview;
  onCancel: () => void;
  onApply: (mode: ImportMode, keepExisting: string[]) => Promise<ImportResult>;
  /** 导入完成（面板关闭由外层做）。 */
  onDone: (result: ImportResult) => void;
}

export function ImportPanel({ path, preview, onCancel, onApply, onDone }: ImportPanelProps) {
  const { t } = useTranslation();
  // 默认合并：不丢本机已有的记忆；要整体替换由用户自己切到「覆盖」。
  const [mode, setMode] = useState<ImportMode>("merge");
  // 冲突条目是否保留本机现有的一份（默认保留）。
  const [keepExisting, setKeepExisting] = useState<Record<string, boolean>>({});
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const conflicts = preview.files.filter((row) => row.conflict);

  const handleApply = async () => {
    if (applying) return;
    setApplying(true);
    setError(null);
    try {
      // 发给后端的是「保留现有」的条目键（后端按文件名比对，见 keepExistingKey）。
      const keep = mode === "merge"
        ? conflicts.filter((row) => keepExisting[conflictKey(row)] !== false).map(keepExistingKey)
        : [];
      const result = await onApply(mode, keep);
      onDone(result);
    } catch (err) {
      devLog("ipc", "memory import failed", { mode, error: errorText(err).slice(0, 200) });
      setError(errorText(err));
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-3" data-memory-import-panel="">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-medium">{t("memory.importTitle")}</h3>
          <p className="truncate text-xs text-muted-foreground" title={path}>
            {t("memory.importSource")}
            <span aria-hidden="true">: </span>
            {baseName(path)}
          </p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {preview.has_settings ? <Badge variant="secondary">{t("memory.importHasSettings")}</Badge> : null}
            {preview.has_instructions ? <Badge variant="secondary">{t("memory.importHasInstructions")}</Badge> : null}
            {preview.files.length === 0 ? <Badge variant="outline">{t("memory.importNoFiles")}</Badge> : null}
          </div>
        </div>
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={applying}>
          {t("common.cancel")}
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto rounded-md border border-border/60">
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-background text-left text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">{t("memory.colScope")}</th>
              <th className="px-3 py-2 font-medium">{t("memory.colFile")}</th>
              <th className="px-3 py-2 font-medium">{t("memory.colSummary")}</th>
              {mode === "merge" && conflicts.length > 0 ? (
                <th className="px-3 py-2 font-medium">{t("memory.colChoice")}</th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {preview.files.length === 0 ? (
              <tr>
                <td colSpan={4} className="px-3 py-6 text-center text-muted-foreground">{t("memory.importNoFiles")}</td>
              </tr>
            ) : preview.files.map((row) => (
              <tr key={conflictKey(row)} className="border-t border-border/40" data-memory-import-row={conflictKey(row)}>
                <td className="px-3 py-2 align-top text-muted-foreground">{scopeLabel(row.scope ?? "global", t)}</td>
                <td className="px-3 py-2 align-top font-medium">
                  {row.file}
                  {row.conflict ? (
                    <Badge variant="outline" className="ml-1.5 h-4 px-1.5 text-[10px]">{t("memory.conflict")}</Badge>
                  ) : null}
                </td>
                <td className="max-w-[18rem] px-3 py-2 align-top text-muted-foreground">
                  <span className="block truncate">{row.summary}</span>
                </td>
                {mode === "merge" && row.conflict ? (
                  <td className="px-3 py-2 align-top">
                    <div className="flex flex-wrap gap-3">
                      <label className="flex cursor-pointer items-center gap-1">
                        <input
                          type="radio"
                          name={`import-${conflictKey(row)}`}
                          checked={keepExisting[conflictKey(row)] !== false}
                          onChange={() => setKeepExisting((previous) => ({ ...previous, [conflictKey(row)]: true }))}
                          className="accent-primary"
                        />
                        <span>{t("memory.keepExisting")}</span>
                      </label>
                      <label className="flex cursor-pointer items-center gap-1">
                        <input
                          type="radio"
                          name={`import-${conflictKey(row)}`}
                          checked={keepExisting[conflictKey(row)] === false}
                          onChange={() => setKeepExisting((previous) => ({ ...previous, [conflictKey(row)]: false }))}
                          className="accent-primary"
                        />
                        <span>{t("memory.useImported")}</span>
                      </label>
                    </div>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <fieldset className="flex flex-wrap items-center gap-4">
        <legend className="mb-1 text-xs font-medium text-foreground">{t("memory.importMode")}</legend>
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input
            type="radio"
            name="memory-import-mode"
            value="overwrite"
            checked={mode === "overwrite"}
            onChange={() => setMode("overwrite")}
            className="accent-primary"
          />
          <span>{t("memory.modeOverwrite")}</span>
        </label>
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input
            type="radio"
            name="memory-import-mode"
            value="merge"
            checked={mode === "merge"}
            onChange={() => setMode("merge")}
            className="accent-primary"
          />
          <span>{t("memory.modeMerge")}</span>
        </label>
        <span className="text-[11px] text-muted-foreground">
          {mode === "overwrite" ? t("memory.modeOverwriteHint") : t("memory.modeMergeHint")}
        </span>
      </fieldset>

      {error ? <InlineNotice tone="error" onDismiss={() => setError(null)}>{error}</InlineNotice> : null}

      <div className="flex items-center justify-end gap-2">
        <TwoStepButton
          label={t("memory.startImport")}
          confirmLabel={t("memory.clickAgainImport")}
          onConfirm={() => void handleApply()}
          variant="default"
          disabled={applying || preview.files.length === 0}
          resetKey={mode}
        />
      </div>
    </div>
  );
}

function scopeLabel(scope: string, t: (key: string) => string): string {
  return scope === "project" ? t("memory.scopeProject") : t("memory.scopeGlobal");
}

/** 路径的最后一段（Windows 与 POSIX 分隔符都认）。 */
export function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}
