/**
 * 记忆编辑区（右侧，全局页与项目页共用）。页面内就地编辑，零弹窗（04 §三）。
 *
 * - 新建（entry = null）：文件名默认「未命名.md」可改；保存才真正落文件。
 * - 已有：文件名 / 标签 / 摘要 / 正文就地改；保存只提交有改动的字段，改文件名 =
 *  改名（后端把文件与清单条目放在同一事务里）。
 * - 删除是两段式确认。
 * - 每次输入都写进内存草稿：切换条目或切走页面再回来不丢；保存成功才清草稿。
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { devLog } from "@/lib/dev-log";
import { errorReason, errorText, hasErrorPrefix, memoryAdd, memoryDelete, memoryRead, memoryUpdate } from "./api";
import {
  clearMemoryDraft, draftsEqual, entryBaseline, getMemoryDraft, memoryDraftKey, NEW_ENTRY_KEY, setMemoryDraft, type MemoryDraft,
} from "./drafts";
import {
  formatDate, formatDateTime, formatRelativeTime, formatSize, parseTags, timingLabelKey, tierLabelKey,
} from "./format";
import { InlineNotice, WarningBar } from "./notice";
import { TwoStepButton } from "./two-step-button";
import { useCtrlSave } from "./use-ctrl-save";
import type { InjectLogEntry, LayerArgs, MemoryEntry } from "./types";

/** 正文超过这个体积时提示拆分（不阻断保存）。 */
export const LARGE_MEMORY_BYTES = 64 * 1024;

interface MemoryEditorProps {
  layer: LayerArgs;
  /** null = 新建模式。 */
  entry: MemoryEntry | null;
  /** 注入记录（新在前），用来显示这一条上次是什么时候注入的。 */
  injectLog: InjectLogEntry[];
  /** 保存成功。返回的 Promise 在列表刷新完成时兑现——编辑器在这期间保持「保存中」。 */
  onSaved: (file: string) => Promise<void>;
  onDeleted: (file: string) => Promise<void>;
}

interface EditorError {
  /** 出错的输入框（显示在它下面）。 */
  field?: "file" | "summary" | "content";
  text: string;
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * 这一条最近一次被注入的时间与时机。注入记录里的条目形如「全局 · 文件名 · 摘要」
 * （后端 memory_inject 写入），第二段就是文件名。
 */
export function findLastInject(log: InjectLogEntry[], file: string): InjectLogEntry | null {
  for (const record of log) {
    for (const line of record.entries ?? []) {
      const parts = line.split(" · ");
      if (parts.length >= 2 && parts[1] === file) return record;
    }
  }
  return null;
}

/** 保存失败的原因 → 显示位置与文案（结构化前缀在这里分支，其余原样显示）。 */
export function describeSaveError(err: unknown, t: (key: string) => string): EditorError {
  if (hasErrorPrefix(err, "MEMO_EXISTS:")) return { field: "file", text: t("memory.nameExists") };
  if (hasErrorPrefix(err, "MEMO_INVALID_NAME:")) return { field: "file", text: errorReason(err, "MEMO_INVALID_NAME:") };
  if (hasErrorPrefix(err, "MEMO_NOT_FOUND:")) return { field: "file", text: t("memory.notFoundOnDisk") };
  return { text: errorText(err) };
}

export function MemoryEditor({ layer, entry, injectLog, onSaved, onDeleted }: MemoryEditorProps) {
  const { t } = useTranslation();
  const isNew = entry === null;
  const draftKey = memoryDraftKey(layer, entry?.file ?? NEW_ENTRY_KEY);
  const defaultName = t("memory.defaultFileName");
  const fileId = useId();
  const tagsId = useId();
  const summaryId = useId();
  const contentId = useId();

  // 磁盘上的正文（新建模式没有）。null = 还在读。
  const [diskContent, setDiskContent] = useState<string | null>(isNew ? "" : null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<MemoryDraft>(() => {
    const saved = getMemoryDraft(draftKey);
    if (saved) return saved;
    return entry
      ? entryBaseline(entry, "")
      : { file: defaultName, summary: "", tags: "", content: "" };
  });
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<EditorError | null>(null);
  useEffect(() => {
    if (isNew) return;
    let cancelled = false;
    setDiskContent(null);
    setLoadError(null);
    memoryRead(layer, entry.file)
      .then((file) => {
        if (cancelled) return;
        setDiskContent(file.content);
        // 没有暂存草稿时，编辑区从磁盘现状起步；有草稿（上次没保存就走开了）则保留草稿。
        if (!getMemoryDraft(draftKey)) setDraft(entryBaseline(entry, file.content));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        devLog("ipc", "memory read failed", { file: entry.file, error: errorText(err).slice(0, 200) });
        setLoadError(errorText(err));
        setDiskContent("");
      });
    return () => {
      cancelled = true;
    };
    // entry 随父组件的 key 一起换（换条目 = 重新挂载），这里只认这一条的文件名。
  }, [layer.scope, layer.projectPath, entry?.file, isNew]);

  const ready = diskContent !== null;
  // 现状：已有条目 = 磁盘上的文件名 / 摘要 / 标签 / 正文；新建 = 空白。
  const baseline: MemoryDraft | null = ready
    ? (entry ? entryBaseline(entry, diskContent ?? "") : { file: defaultName, summary: "", tags: "", content: "" })
    : null;
  const dirty = baseline !== null && !draftsEqual(draft, baseline);
  const largeBytes = useMemo(() => utf8Length(draft.content), [draft.content]) > LARGE_MEMORY_BYTES;
  const diskSize = entry && !isNew && ready && !dirty ? entry.size_bytes : utf8Length(draft.content);

  // 草稿的「是否有未保存修改」标记按磁盘现状算；正文读完之前输入框是禁用的，
  // 所以这里一定拿得到现状。
  const alignedRef = useRef(false);
  useEffect(() => {
    if (!ready || !baseline || alignedRef.current) return;
    alignedRef.current = true;
    if (getMemoryDraft(draftKey)) setMemoryDraft(draftKey, draft, !draftsEqual(draft, baseline));
  }, [ready, baseline, draft, draftKey]);

  const patch = (next: Partial<MemoryDraft>) => {
    const merged = { ...draft, ...next };
    setDraft(merged);
    if (baseline) setMemoryDraft(draftKey, merged, !draftsEqual(merged, baseline));
    setError(null);
  };

  const handleSave = async () => {
    if (!baseline || saving || busy) return;
    const file = draft.file.trim();
    const summary = draft.summary.trim();
    const tags = parseTags(draft.tags);
    if (!file) {
      setError({ field: "file", text: t("memory.fileNameRequired") });
      return;
    }
    if (!draft.content.trim()) {
      setError({ field: "content", text: t("memory.contentRequired") });
      return;
    }
    // 已有的条目摘要不能清空（后端同样拒绝）；新建时留空则由正文首行代劳。
    if (!isNew && !summary && entry.summary.trim() !== "") {
      setError({ field: "summary", text: t("memory.summaryRequired") });
      return;
    }
    setSaving(true);
    try {
      let savedFile: string;
      if (isNew) {
        const saved = await memoryAdd(layer, { file, summary, tags, content: draft.content, source: "manual", force: false });
        savedFile = saved.file;
      } else {
        const changes: { summary?: string; tags?: string[]; content?: string; newFile?: string } = {};
        if (file !== entry.file) changes.newFile = file;
        if (summary !== entry.summary) changes.summary = summary;
        if (tags.join("\u0000") !== entry.tags.join("\u0000")) changes.tags = tags;
        if (draft.content !== (diskContent ?? "")) changes.content = draft.content;
        if (Object.keys(changes).length === 0) {
          setSaving(false);
          return;
        }
        const saved = await memoryUpdate(layer, entry.file, changes);
        savedFile = saved.file;
      }
      clearMemoryDraft(draftKey);
      if (!isNew && savedFile !== entry.file) clearMemoryDraft(memoryDraftKey(layer, savedFile));
      setError(null);
      await onSaved(savedFile);
    } catch (err) {
      devLog("ipc", "memory save failed", { file, isNew, error: errorText(err).slice(0, 200) });
      setError(describeSaveError(err, t));
    } finally {
      setSaving(false);
    }
  };

  const handleDiscard = () => {
    if (!baseline) return;
    setDraft(baseline);
    clearMemoryDraft(draftKey);
    setError(null);
  };

  const handleDelete = async () => {
    if (!entry || isNew || saving || busy) return;
    setBusy(true);
    try {
      await memoryDelete(layer, entry.file);
      clearMemoryDraft(draftKey);
      await onDeleted(entry.file);
    } catch (err) {
      devLog("ipc", "memory delete failed", { file: entry.file, error: errorText(err).slice(0, 200) });
      setError({ text: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = useCtrlSave(() => { void handleSave(); });
  const lastInject = entry && !isNew ? findLastInject(injectLog, entry.file) : null;
  const lastInjectTime = lastInject
    ? (new Date(lastInject.at).toDateString() === new Date().toDateString()
      ? formatRelativeTime(lastInject.at, t)
      : formatDateTime(lastInject.at))
    : "";

  return (
    <div className="flex h-full min-h-0 flex-col" onKeyDown={onKeyDown} data-memory-editor={entry?.file ?? NEW_ENTRY_KEY}>
      {largeBytes ? (
        <WarningBar className="mb-3" data-testid="memory-size-warning">
          {t("memory.tooLarge", { size: formatSize(utf8Length(draft.content)) })}
        </WarningBar>
      ) : null}
      {dirty ? (
        <InlineNotice tone="info" className="mb-3" data-testid="memory-unsaved">
          {t("memory.unsavedTitle")}
          <span className="text-muted-foreground"> · {t("memory.unsavedHint")}</span>
        </InlineNotice>
      ) : null}
      {error && !error.field ? (
        <InlineNotice tone="error" className="mb-3" onDismiss={() => setError(null)}>{error.text}</InlineNotice>
      ) : null}
      {loadError ? (
        <InlineNotice tone="error" className="mb-3">{loadError}</InlineNotice>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="min-w-0">
          <Label htmlFor={fileId}>{t("memory.fileName")}</Label>
          <Input
            id={fileId}
            value={draft.file}
            onChange={(e) => patch({ file: e.target.value })}
            onKeyDown={onKeyDown}
            disabled={!ready}
            spellCheck={false}
            aria-invalid={error?.field === "file" || undefined}
            className="mt-1 font-mono text-sm"
          />
          {error?.field === "file" ? <p className="mt-1 text-xs text-(--state-err-ink)" role="alert">{error.text}</p> : null}
        </div>
        <div className="min-w-0">
          <Label htmlFor={tagsId}>{t("memory.tags")}</Label>
          <Input
            id={tagsId}
            value={draft.tags}
            onChange={(e) => patch({ tags: e.target.value })}
            onKeyDown={onKeyDown}
            disabled={!ready}
            placeholder={t("memory.tagsPlaceholder")}
            className="mt-1 text-sm"
          />
        </div>
      </div>
      <div className="mt-3">
        <Label htmlFor={summaryId}>{t("memory.summary")}</Label>
        <Input
          id={summaryId}
          value={draft.summary}
          onChange={(e) => patch({ summary: e.target.value })}
          onKeyDown={onKeyDown}
          disabled={!ready}
          placeholder={isNew ? t("memory.summaryPlaceholder") : undefined}
          aria-invalid={error?.field === "summary" || undefined}
          className="mt-1 text-sm"
        />
        {error?.field === "summary" ? <p className="mt-1 text-xs text-(--state-err-ink)" role="alert">{error.text}</p> : null}
      </div>

      <div className="mt-3 flex min-h-0 flex-1 flex-col">
        <Label htmlFor={contentId}>{t("memory.content")}</Label>
        {ready ? (
          <textarea
            id={contentId}
            value={draft.content}
            onChange={(e) => patch({ content: e.target.value })}
            onKeyDown={onKeyDown}
            spellCheck={false}
            aria-invalid={error?.field === "content" || undefined}
            placeholder={t("memory.contentPlaceholder")}
            className="mt-1 min-h-[14rem] w-full flex-1 resize-none rounded-md border border-input bg-transparent p-3 font-mono text-sm leading-relaxed outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
          />
        ) : (
          <Skeleton className="mt-1 min-h-[14rem] w-full flex-1" />
        )}
        {error?.field === "content" ? <p className="mt-1 text-xs text-(--state-err-ink)" role="alert">{error.text}</p> : null}
      </div>

      <div className="mt-3 flex items-center gap-2">
        {dirty ? (
          <Button variant="ghost" size="sm" onClick={handleDiscard} disabled={saving || busy}>
            <RotateCcw className="h-3.5 w-3.5" />
            {t("memory.discard")}
          </Button>
        ) : null}
        <div className="flex-1" />
        {!isNew ? (
          <TwoStepButton
            label={t("memory.delete")}
            confirmLabel={t("memory.clickAgainDelete")}
            icon={<Trash2 className="h-3.5 w-3.5" />}
            onConfirm={() => void handleDelete()}
            disabled={saving || busy}
          />
        ) : null}
        <Button
          size="sm"
          variant={dirty ? "default" : "outline"}
          onClick={() => void handleSave()}
          disabled={!ready || !dirty || saving || busy}
        >
          {saving ? t("common.saving") : t("memory.save")}
        </Button>
      </div>

      {!isNew && entry ? (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-muted-foreground">
          <span>{t(tierLabelKey(entry.meta?.tier))}</span>
          <span aria-hidden="true">·</span>
          <span>{t("memory.metaHits", { count: entry.meta?.hit_count ?? 0 })}</span>
          <span aria-hidden="true">·</span>
          <span>{t("memory.metaCreated", { date: formatDate(entry.meta?.created_at) })}</span>
          <span aria-hidden="true">·</span>
          {lastInject ? (
            <span>
              {t("memory.lastInject", { time: lastInjectTime, timing: t(timingLabelKey(lastInject.timing)) })}
            </span>
          ) : (
            <span>{t("memory.lastInjectNone")}</span>
          )}
          <span aria-hidden="true">·</span>
          <span>{t("memory.metaSize", { size: formatSize(diskSize) })}</span>
        </div>
      ) : null}
    </div>
  );
}
