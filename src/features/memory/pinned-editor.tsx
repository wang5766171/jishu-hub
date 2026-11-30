/**
 * 钉住页面的编辑区（v0.10.0 需求1 §3.5 形态二）：摘要 + 内容就地编辑，保存（含 Ctrl+S）、
 * 两段式「移除」与「转为项目记忆」。手动添加（item = null）保存才落盘；每次输入都写进
 * 内存草稿，切换条目再回来不丢。全部页面内形态，零弹窗。
 */
import { useId, useState } from "react";
import { Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { devLog } from "@/lib/dev-log";
import { errorText, hasErrorPrefix, memoryPinAdd, memoryPinRemove, memoryPinToProject, memoryPinUpdate } from "./api";
import { clearPinDraft, getPinDraft, NEW_PIN_KEY, pinDraftKey, setPinDraft, type PinDraft } from "./drafts";
import { formatShortDateTime, originLabelKey } from "./format";
import { parseOriginMessageIndex } from "./pin-context";
import { notifyPinsChanged } from "./pin-events";
import { InlineNotice, WarningBar } from "./notice";
import { TwoStepButton } from "./two-step-button";
import { useCtrlSave } from "./use-ctrl-save";
import type { PinAddResult, PinnedItem, PinToProjectResult } from "./types";

export interface PinnedEditorProps {
  sessionId: string;
  /** null = 手动添加（保存才落盘）。 */
  item: PinnedItem | null;
  projectPath: string | null;
  /** 这一条本身超过单条上限（提示拆分）。 */
  singleOverLimit: boolean;
  onAdded: (result: PinAddResult) => Promise<void>;
  onSaved: (result: PinAddResult) => Promise<void>;
  onRemoved: (id: string) => Promise<void>;
  onConverted: (result: PinToProjectResult, id: string) => Promise<void>;
}

function pinsEqual(a: PinDraft, b: PinDraft): boolean {
  return a.summary === b.summary && a.content.replace(/\r\n/g, "\n") === b.content.replace(/\r\n/g, "\n");
}

export function PinnedEditor({ sessionId, item, projectPath, singleOverLimit, onAdded, onSaved, onRemoved, onConverted }: PinnedEditorProps) {
  const { t } = useTranslation();
  const isNew = item === null;
  const draftKey = pinDraftKey(sessionId, item?.id ?? NEW_PIN_KEY);
  const summaryId = useId();
  const contentId = useId();
  const [draft, setDraft] = useState<PinDraft>(() => getPinDraft(draftKey) ?? { summary: item?.summary ?? "", content: item?.content ?? "" });
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const baseline: PinDraft = { summary: item?.summary ?? "", content: item?.content ?? "" };
  const dirty = !pinsEqual(draft, baseline);

  const patch = (next: Partial<PinDraft>) => {
    const merged = { ...draft, ...next };
    setDraft(merged);
    setPinDraft(draftKey, merged, !pinsEqual(merged, baseline));
    setError(null);
  };

  const describeError = (err: unknown): string => {
    if (hasErrorPrefix(err, "PIN_EMPTY:")) return t("memory.contentRequired");
    if (hasErrorPrefix(err, "PIN_DUPLICATE:")) return t("memory.pinDuplicateEdit");
    if (hasErrorPrefix(err, "PIN_TRANSIENT:")) return t("memory.noticeTransient");
    return errorText(err);
  };

  const handleSave = async () => {
    if (saving || busy || !dirty) return;
    if (!draft.content.trim()) {
      setError(t("memory.contentRequired"));
      return;
    }
    setSaving(true);
    let addedId: string | null = null;
    try {
      const summary = draft.summary.trim();
      if (isNew) {
        const result = await memoryPinAdd(sessionId, { summary: summary || undefined, content: draft.content, origin: "manual" });
        clearPinDraft(draftKey);
        setError(null);
        addedId = result.item.id;
        await onAdded(result);
      } else {
        const changes: { summary?: string; content?: string } = {};
        if (summary !== item.summary) changes.summary = summary;
        if (draft.content !== item.content) changes.content = draft.content;
        if (Object.keys(changes).length === 0) return;
        const result = await memoryPinUpdate(sessionId, item.id, changes);
        clearPinDraft(draftKey);
        setError(null);
        await onSaved(result);
      }
      notifyPinsChanged(sessionId, addedId ? "add" : "update", addedId);
    } catch (err) {
      devLog("ipc", "pin save failed", { isNew, error: errorText(err).slice(0, 200) });
      setError(describeError(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDiscard = () => {
    setDraft(baseline);
    clearPinDraft(draftKey);
    setError(null);
  };

  const handleRemove = async () => {
    if (!item || saving || busy) return;
    setBusy(true);
    try {
      await memoryPinRemove(sessionId, item.id);
      clearPinDraft(draftKey);
      setError(null);
      await onRemoved(item.id);
      notifyPinsChanged(sessionId);
    } catch (err) {
      devLog("ipc", "pin remove failed", { error: errorText(err).slice(0, 200) });
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConvert = async () => {
    if (!item || !projectPath || saving || busy) return;
    setBusy(true);
    try {
      const result = await memoryPinToProject(sessionId, item.id, projectPath);
      clearPinDraft(draftKey);
      setError(null);
      await onConverted(result, item.id);
    } catch (err) {
      devLog("ipc", "pin to project failed", { error: errorText(err).slice(0, 200) });
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = useCtrlSave(() => { void handleSave(); });
  const originIndex = parseOriginMessageIndex(item?.origin_message_id);

  return (
    <div className="flex h-full min-h-0 flex-col" onKeyDown={onKeyDown} data-pin-editor={item?.id ?? NEW_PIN_KEY}>
      {singleOverLimit ? (
        <WarningBar className="mb-3" data-testid="pin-single-over-limit">{t("memory.singleOverLimit")}</WarningBar>
      ) : null}
      {dirty ? (
        <InlineNotice tone="info" className="mb-3" data-testid="pin-unsaved">
          {t("memory.unsavedTitle")}
          <span className="text-muted-foreground"> · {t("memory.unsavedHint")}</span>
        </InlineNotice>
      ) : null}
      {error ? <InlineNotice tone="error" className="mb-3" onDismiss={() => setError(null)}>{error}</InlineNotice> : null}

      <div>
        <Label htmlFor={summaryId}>{t("memory.summary")}</Label>
        <Input
          id={summaryId}
          value={draft.summary}
          onChange={(e) => patch({ summary: e.target.value })}
          onKeyDown={onKeyDown}
          placeholder={isNew ? t("memory.pinSummaryPlaceholder") : undefined}
          className="mt-1 text-sm"
        />
      </div>
      <div className="mt-3 flex min-h-0 flex-1 flex-col">
        <Label htmlFor={contentId}>{t("memory.content")}</Label>
        <textarea
          id={contentId}
          value={draft.content}
          onChange={(e) => patch({ content: e.target.value })}
          onKeyDown={onKeyDown}
          spellCheck={false}
          placeholder={t("memory.pinContentPlaceholder")}
          className="mt-1 min-h-[14rem] w-full flex-1 resize-none rounded-md border border-input bg-transparent p-3 font-mono text-sm leading-relaxed outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
        />
      </div>

      <div className="mt-3 flex items-center gap-2">
        {dirty ? (
          <Button variant="ghost" size="sm" onClick={handleDiscard} disabled={saving || busy}>
            {t("memory.discard")}
          </Button>
        ) : null}
        <div className="flex-1" />
        {!isNew ? (
          <>
            <TwoStepButton
              label={t("memory.toProject")}
              confirmLabel={t("memory.clickAgainToProject")}
              onConfirm={() => void handleConvert()}
              disabled={!projectPath || saving || busy}
              title={!projectPath ? t("memory.noProjectForConvert") : undefined}
            />
            <TwoStepButton
              label={t("memory.remove")}
              confirmLabel={t("memory.clickAgainRemove")}
              icon={<Trash2 className="h-3.5 w-3.5" />}
              onConfirm={() => void handleRemove()}
              disabled={saving || busy}
            />
          </>
        ) : null}
        <Button size="sm" variant={dirty ? "default" : "outline"} onClick={() => void handleSave()} disabled={!dirty || saving || busy}>
          {saving ? t("common.saving") : t("memory.save")}
        </Button>
      </div>

      {!isNew && item ? (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
          <span>{t("memory.pinnedAt", { time: formatShortDateTime(item.added_at) })}</span>
          <span aria-hidden="true">·</span>
          <span>{t(originLabelKey(item.origin))}</span>
          {originIndex !== null ? (
            <>
              <span aria-hidden="true">·</span>
              <span>{t("memory.fromMessage", { index: originIndex })}</span>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
