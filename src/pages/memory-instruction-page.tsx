// 个性化指令页（管理页「记忆与指令」分组 · 子页 1）。
// 页面即编辑器：全局指令的多行文本直接在页面里改，保存按钮 + Ctrl+S；总开关、
// 历史版本回滚都是页面内形态——零弹窗（用户裁决）。
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { History, RotateCcw } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useDismiss } from "@/hooks/use-dismiss";
import { useReturnFocus } from "@/features/session-kernel/capabilities/renderers/use-return-focus";
import { devLog } from "@/lib/dev-log";
import { errorText, memoryInstructionGet, memoryInstructionRestore, memoryInstructionSave, memorySettingsGet, memorySettingsSet } from "@/features/memory/api";
import { clearInstructionDraft, getInstructionDraft, setInstructionDraft } from "@/features/memory/drafts";
import { formatDateTime } from "@/features/memory/format";
import { InlineNotice, type NoticeTone } from "@/features/memory/notice";
import { TwoStepButton } from "@/features/memory/two-step-button";
import { useCtrlSave } from "@/features/memory/use-ctrl-save";
import type { InstructionView, MemorySettings } from "@/features/memory/types";

/** 空态里的三个示例（点击插入正文）。 */
const EXAMPLES = [
  { labelKey: "memory.exampleChinese", textKey: "memory.exampleChineseText" },
  { labelKey: "memory.exampleJava", textKey: "memory.exampleJavaText" },
  { labelKey: "memory.exampleConcise", textKey: "memory.exampleConciseText" },
] as const;

/** 编辑区的行数随正文增长（自动增高），超过上限后在框内滚动。 */
const MIN_ROWS = 10;
const MAX_ROWS = 32;
const ROW_HEIGHT_PX = 24;
const TEXTAREA_PADDING_PX = 32;

function editorRows(text: string): number {
  const lines = text.split("\n").length;
  return Math.min(MAX_ROWS, Math.max(MIN_ROWS, lines + 1));
}

interface Notice {
  tone: NoticeTone;
  text: string;
}

export function MemoryInstructionPage() {
  const { t } = useTranslation();
  const [view, setView] = useState<InstructionView | null>(null);
  const [settings, setSettings] = useState<MemorySettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState(() => getInstructionDraft() ?? "");
  // 挂载时就带着没保存的草稿（上次编辑后没保存就切走了）→ 提示一句已恢复。
  const [restored, setRestored] = useState(() => getInstructionDraft() !== null);
  const [saving, setSaving] = useState(false);
  const [restoring, setRestoring] = useState<number | null>(null);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  // 「历史」是折叠面板当浮层用的：按 Esc 可关（v0.10.1 评审 P1，验收口径「所有浮层与表单 Esc 可关」）。
  // 只要 Esc 那一半——点到外面不收（页面正文是编辑区，点进去写两句不该把面板带走）。
  // ref 落在包着触发钮和面板的那一层上，焦点还回「历史」钮；和别的钩子一样放在提前返回之前（本组件没有提前返回）。
  const historyWrapRef = useRef<HTMLDivElement>(null);
  const historyPanelRef = useRef<HTMLDivElement>(null);
  const historyTriggerRef = useRef<HTMLButtonElement>(null);
  useDismiss(historyWrapRef, historyOpen, () => setHistoryOpen(false), { outside: false });
  useReturnFocus(historyPanelRef, historyOpen, historyTriggerRef);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      memoryInstructionGet(),
      // 总开关只是页头的一个控件：读不到设置时不影响编辑指令正文。
      memorySettingsGet().catch(() => null),
    ]).then(([instruction, settingsView]) => {
      if (cancelled) return;
      setView(instruction);
      if (settingsView) setSettings(settingsView.settings);
      setDraft(getInstructionDraft() ?? instruction.content);
    }).catch((err: unknown) => {
      if (cancelled) return;
      devLog("ipc", "instruction load failed", { error: errorText(err).slice(0, 200) });
      setLoadError(errorText(err));
      setDraft(getInstructionDraft() ?? "");
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const dirty = view !== null ? draft !== view.content : getInstructionDraft() !== null;
  const enabled = settings?.instructions_enabled === true;
  const history = view?.history ?? [];

  const edit = (next: string) => {
    setDraft(next);
    setInstructionDraft(next);
    setError(null);
  };

  const handleSave = useCallback(async () => {
    if (saving || !dirty) return;
    setSaving(true);
    try {
      const next = await memoryInstructionSave(draft);
      setView(next);
      // 后端保存时去掉尾部空白——编辑区与磁盘现状保持逐字相同，才不会误判成「又有修改」。
      setDraft(next.content);
      clearInstructionDraft();
      setRestored(false);
      setNotice({ tone: "success", text: t("memory.instructionSaved") });
    } catch (err) {
      devLog("ipc", "instruction save failed", { error: errorText(err).slice(0, 200) });
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }, [dirty, saving, draft, t]);

  const handleDiscard = () => {
    setDraft(view?.content ?? "");
    clearInstructionDraft();
    setRestored(false);
    setError(null);
  };

  const handleToggle = async (next: boolean) => {
    if (!settings || switching) return;
    const previous = settings;
    setSettings({ ...settings, instructions_enabled: next });
    setSwitching(true);
    try {
      setSettings(await memorySettingsSet({ ...settings, instructions_enabled: next }));
    } catch (err) {
      // 后端拒绝（或写盘失败）：开关退回原位，原因显示出来。
      setSettings(previous);
      devLog("ipc", "instruction switch failed", { error: errorText(err).slice(0, 200) });
      setError(errorText(err));
    } finally {
      setSwitching(false);
    }
  };

  const handleRestore = async (index: number) => {
    if (restoring !== null) return;
    setRestoring(index);
    try {
      const next = await memoryInstructionRestore(index);
      setView(next);
      setDraft(next.content);
      clearInstructionDraft();
      setRestored(false);
      setError(null);
      setNotice({ tone: "success", text: t("memory.rolledBack") });
    } catch (err) {
      devLog("ipc", "instruction restore failed", { index, error: errorText(err).slice(0, 200) });
      setError(errorText(err));
    } finally {
      setRestoring(null);
    }
  };

  const handleCopy = async () => {
    try {
      if (!navigator.clipboard) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(draft);
      setNotice({ tone: "success", text: t("memory.copied") });
    } catch (err) {
      devLog("ipc", "instruction copy failed", { error: errorText(err).slice(0, 200) });
      setError(t("memory.copyFailed"));
    }
  };

  // 点示例：正文为空就直接填入，否则另起一行追加。
  const insertExample = (text: string) => {
    edit(draft.trim() === "" ? text : `${draft.replace(/\s+$/, "")}\n${text}`);
  };

  const onKeyDown = useCtrlSave(() => { void handleSave(); });
  const onTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Ctrl+S 在输入框里也要拦（否则浏览器弹出「保存网页」）。
    onKeyDown(e);
    // Tab 在纯文本编辑区里插入缩进，而不是把焦点跳走。
    if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const el = e.currentTarget;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      edit(`${draft.slice(0, start)}  ${draft.slice(end)}`);
    }
  };

  const loading = view === null && loadError === null;
  const chars = draft.length;

  return (
    <div className="flex h-full min-h-0 max-w-(--settings-content-max-w) flex-col gap-4 p-6" data-memory-instruction-page="">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-semibold">{t("memory.instructionTitle")}</h2>
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <Switch
              id="memory-instruction-switch"
              checked={enabled}
              disabled={settings === null || switching}
              onCheckedChange={(next) => void handleToggle(next)}
            />
            <Label htmlFor="memory-instruction-switch" className="cursor-pointer">{t("memory.masterSwitch")}</Label>
            <span className="text-xs text-muted-foreground">{t("memory.switchHint")}</span>
          </div>
          <Collapsible open={historyOpen} onOpenChange={setHistoryOpen}>
            <div ref={historyWrapRef} className="relative flex flex-col gap-2">
              <CollapsibleTrigger asChild>
                <Button ref={historyTriggerRef} variant="outline" size="sm">
                  <History className="h-3.5 w-3.5" />
                  {t("memory.history")}
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div ref={historyPanelRef} className="absolute right-0 top-full z-20 mt-1 w-80 rounded-lg border border-l2 bg-[image:var(--surface-panel)] p-3 shadow-prominent" data-testid="memory-history-panel">
                  {history.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{t("memory.historyEmpty")}</p>
                  ) : (
                    <ul className="space-y-2">
                      {history.map((version, index) => (
                        <li key={`${version.saved_at}:${index}`} className="flex items-start gap-2" data-memory-history={index}>
                          <div className="min-w-0 flex-1">
                            <div className="text-2xs text-muted-foreground">
                              {formatDateTime(version.saved_at)}
                              <span aria-hidden="true"> · </span>
                              {t("memory.charsCount", { count: version.chars })}
                              <span aria-hidden="true"> · </span>
                              {t("memory.charsDelta", { delta: signed(version.chars - (view?.content.length ?? 0)) })}
                            </div>
                            <p className="truncate text-xs text-foreground">{version.content.trim().split("\n")[0] || t("memory.emptyVersion")}</p>
                          </div>
                          <TwoStepButton
                            label={t("memory.rollback")}
                            confirmLabel={t("memory.clickAgainRollback")}
                            size="xs"
                            disabled={dirty || restoring !== null}
                            onConfirm={() => void handleRestore(index)}
                          />
                        </li>
                      ))}
                    </ul>
                  )}
                  {history.length > 0 && dirty ? (
                    <p className="mt-2 text-2xs text-muted-foreground">{t("memory.rollbackBlocked")}</p>
                  ) : null}
                </div>
              </CollapsibleContent>
            </div>
          </Collapsible>
          {dirty ? (
            <Button variant="ghost" size="sm" onClick={handleDiscard} disabled={saving}>
              <RotateCcw className="h-3.5 w-3.5" />
              {t("memory.discard")}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant={dirty ? "default" : "outline"}
            onClick={() => void handleSave()}
            disabled={!dirty || saving || view === null}
          >
            {saving ? t("common.saving") : t("memory.save")}
          </Button>
        </div>
      </header>

      {restored ? (
        <InlineNotice tone="info" onDismiss={() => setRestored(false)} data-testid="memory-instruction-restored">
          {t("memory.draftRestored")}
        </InlineNotice>
      ) : null}
      {dirty ? (
        <InlineNotice tone="info" data-testid="memory-instruction-unsaved">
          {t("memory.unsavedTitle")}
          <span className="text-muted-foreground"> · {t("memory.unsavedLeaveHint")}</span>
        </InlineNotice>
      ) : null}
      {notice ? (
        <InlineNotice tone={notice.tone} onDismiss={() => setNotice(null)} data-testid="memory-instruction-notice">{notice.text}</InlineNotice>
      ) : null}
      {error ? (
        <InlineNotice tone="error" onDismiss={() => setError(null)}>{error}</InlineNotice>
      ) : null}
      {loadError ? (
        <InlineNotice tone="error">{t("memory.loadFailed", { reason: loadError })}</InlineNotice>
      ) : null}

      {loading ? (
        <Skeleton className="min-h-[18rem] flex-1" />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-l2 bg-card">
          <textarea
            value={draft}
            onChange={(e) => edit(e.target.value)}
            onKeyDown={onTextareaKeyDown}
            aria-label={t("memory.instructionEditorLabel")}
            placeholder={t("memory.instructionPlaceholder")}
            spellCheck={false}
            style={{ minHeight: editorRows(draft) * ROW_HEIGHT_PX + TEXTAREA_PADDING_PX }}
            className="min-h-[16rem] w-full flex-1 resize-none bg-transparent p-4 text-sm leading-relaxed text-foreground outline-none transition-[box-shadow] placeholder:text-muted-foreground focus-visible:ring-[3px] focus-visible:ring-ring/30"
          />
          {draft.trim() === "" ? (
            <div className="flex flex-wrap items-center gap-2 border-t border-l1 px-4 py-3" data-testid="memory-instruction-examples">
              <span className="text-xs text-muted-foreground">{t("memory.examplesLabel")}</span>
              {EXAMPLES.map((example) => (
                <button
                  key={example.labelKey}
                  type="button"
                  onClick={() => insertExample(t(example.textKey))}
                  className="rounded-full border border-l2 px-2.5 py-1 text-xs text-foreground transition-fast hover:bg-hover"
                >
                  {t(example.labelKey)}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      )}

      <footer className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
        <span data-testid="memory-instruction-info">
          {enabled || settings === null
            ? t("memory.instructionInfo", { chars })
            : t("memory.instructionInfoOff", { chars })}
        </span>
        <div className="flex items-center gap-2">
          <span className="text-2xs">{t("memory.saveShortcutHint")}</span>
          <Button variant="outline" size="sm" onClick={() => void handleCopy()} disabled={loading}>
            {t("memory.copy")}
          </Button>
        </div>
      </footer>
    </div>
  );
}

/** 带符号的字数差（历史版本相对当前）。 */
function signed(delta: number): string {
  if (delta === 0) return "±0";
  return delta > 0 ? `+${delta}` : `−${Math.abs(delta)}`;
}
