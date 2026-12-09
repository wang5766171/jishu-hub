/**
 * 会话钉住页面（v0.10.0 需求1 §3.5 形态二，M-o）：盖在会话消息区之上的整页视图
 * （不是弹窗、不是抽屉），由会话头的 📌 角标打开。主从布局与记忆页同款：左边
 * 清单、右边就地编辑。本页只管「对话记忆」（会话级钉住），不显示任何持久记忆。
 *
 * 全部操作零弹窗：移除 / 转为项目记忆是两段式按钮，结果是页面内提示。
 * 预算判定（超预算 / 单条超限）在后端做，这里只按返回值显示黄色警告条。
 * 右侧编辑区在 ./pinned-editor（PinnedEditor）。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Pin as PinIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { devLog } from "@/lib/dev-log";
import { errorText, memoryPinList } from "./api";
import { isDraftDirty, NEW_PIN_KEY, pinDraftKey, useDraftVersion } from "./drafts";
import { formatShortDateTime } from "./format";
import { notifyPinsChanged, usePinVersion } from "./pin-events";
import { InlineNotice, WarningBar, type NoticeTone } from "./notice";
import { PinnedEditor } from "./pinned-editor";
import type { PinAddResult, PinListView, PinToProjectResult } from "./types";

/** 操作结果提示停留的时间。 */
export const PIN_NOTICE_AUTO_HIDE_MS = 4000;

export interface SessionPinnedPageProps {
  sessionId: string;
  /** 当前项目路径；没有项目时「转为项目记忆」不可用。 */
  projectPath: string | null;
  onBack: () => void;
}

type Status = "loading" | "ready" | "error";

interface Notice {
  tone: NoticeTone;
  text: string;
}

/** 把一次加入 / 修改结果里的「单条超限」并进清单：只动这一条，其余不变。 */
export function withOverLimit(ids: readonly string[], id: string, over: boolean): string[] {
  const rest = ids.filter((value) => value !== id);
  return over ? [...rest, id] : rest;
}

export function SessionPinnedPage({ sessionId, projectPath, onBack }: SessionPinnedPageProps) {
  const { t } = useTranslation();
  const pinVersion = usePinVersion(sessionId);
  const [view, setView] = useState<PinListView | null>(null);
  const [status, setStatus] = useState<Status>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [overLimitIds, setOverLimitIds] = useState<string[]>([]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [switchNotice, setSwitchNotice] = useState<string | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const switchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runIdRef = useRef(0);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selectedId;
  useDraftVersion();

  const load = useCallback(async () => {
    const runId = ++runIdRef.current;
    try {
      const next = await memoryPinList(sessionId);
      if (runId !== runIdRef.current) return;
      setView(next);
      setStatus("ready");
      setLoadError(null);
    } catch (err) {
      if (runId !== runIdRef.current) return;
      devLog("ipc", "pin list failed", { error: errorText(err).slice(0, 200) });
      setLoadError(errorText(err));
      setStatus("error");
    }
  }, [sessionId]);

  // 打开页面、换会话、清单有变动（右键钉入、本页增删）都重新读清单。
  useEffect(() => {
    setStatus((previous) => (previous === "ready" ? previous : "loading"));
    void load();
  }, [load, pinVersion]);

  useEffect(() => () => {
    if (noticeTimer.current !== null) clearTimeout(noticeTimer.current);
    if (switchTimer.current !== null) clearTimeout(switchTimer.current);
  }, []);

  const showNotice = useCallback((next: Notice) => {
    setNotice(next);
    if (noticeTimer.current !== null) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), PIN_NOTICE_AUTO_HIDE_MS);
  }, []);

  // 换会话：选中态与警告清空。
  useEffect(() => {
    setSelectedId(null);
    setOverLimitIds([]);
    setSwitchNotice(null);
  }, [sessionId]);

  const items = view?.items ?? [];
  const selectedItem = selectedId !== null && selectedId !== NEW_PIN_KEY
    ? items.find((item) => item.id === selectedId) ?? null
    : null;
  // 选中的条目被移走（转成项目记忆、别处删了）：退回未选中。
  useEffect(() => {
    if (status === "ready" && selectedId !== null && selectedId !== NEW_PIN_KEY && !selectedItem) {
      setSelectedId(null);
    }
  }, [status, selectedId, selectedItem]);

  const creating = selectedId === NEW_PIN_KEY;

  const select = useCallback((id: string) => {
    const previous = selectedRef.current;
    if (previous !== null && previous !== id && isDraftDirty(pinDraftKey(sessionId, previous))) {
      setSwitchNotice(previous === NEW_PIN_KEY ? t("memory.newPinRow") : t("memory.pinnedTitle"));
      if (switchTimer.current !== null) clearTimeout(switchTimer.current);
      switchTimer.current = setTimeout(() => setSwitchNotice(null), 6000);
    }
    setSelectedId(id);
  }, [sessionId, t]);

  const syncAfterWrite = useCallback(async (result: PinAddResult, text: string) => {
    await load();
    setSelectedId(result.item.id);
    setRevision((n) => n + 1);
    setOverLimitIds((ids) => withOverLimit(ids, result.item.id, result.single_over_limit));
    showNotice({ tone: "success", text });
  }, [load, showNotice]);

  const handleAdded = useCallback((result: PinAddResult) => syncAfterWrite(result, t("memory.pinAdded")), [syncAfterWrite, t]);
  const handleSaved = useCallback((result: PinAddResult) => syncAfterWrite(result, t("memory.saved")), [syncAfterWrite, t]);

  const handleRemoved = useCallback(async (id: string) => {
    await load();
    setSelectedId((previous) => (previous === id ? null : previous));
    setRevision((n) => n + 1);
    setOverLimitIds((ids) => withOverLimit(ids, id, false));
    showNotice({ tone: "success", text: t("memory.pinRemoved") });
  }, [load, showNotice, t]);

  const handleConverted = useCallback(async (result: PinToProjectResult, id: string) => {
    setView(result.pinned);
    setSelectedId((previous) => (previous === id ? null : previous));
    setRevision((n) => n + 1);
    setOverLimitIds((ids) => withOverLimit(ids, id, false));
    notifyPinsChanged(sessionId);
    showNotice({ tone: "success", text: t("memory.converted", { file: result.memory.file }) });
  }, [sessionId, showNotice, t]);

  let editor: ReactNode;
  if (status === "loading" && !view) {
    editor = (
      <div className="space-y-3 p-3">
        <Skeleton className="h-8 w-full" />
        <Skeleton className="min-h-[16rem] w-full flex-1" />
      </div>
    );
  } else if (creating || selectedItem) {
    editor = (
      <PinnedEditor
        key={`${selectedId}:${revision}`}
        sessionId={sessionId}
        item={creating ? null : selectedItem}
        projectPath={projectPath}
        singleOverLimit={selectedItem ? overLimitIds.includes(selectedItem.id) : false}
        onAdded={handleAdded}
        onSaved={handleSaved}
        onRemoved={handleRemoved}
        onConverted={handleConverted}
      />
    );
  } else {
    editor = (
      <div className="flex h-full items-center justify-center rounded-lg border border-dashed border-l2 p-8 text-center">
        <div>
          <PinIcon className="mx-auto h-8 w-8 text-muted-foreground" />
          <p className="mt-3 text-sm text-foreground">{t("memory.pinSelectPrompt")}</p>
        </div>
      </div>
    );
  }

  const dirtyIds = new Set(items.filter((item) => isDraftDirty(pinDraftKey(sessionId, item.id))).map((item) => item.id));

  return (
    // 面自己带不透明的底（v0.10.1 需求1 B3-1）：盖在消息区上，背景图配色下全局底色是透明的——只写全局底色会透出底下的消息
    <div className="absolute inset-0 z-30 flex min-h-0 flex-col rounded-lg border border-l2 bg-[image:var(--surface-panel)] shadow-prominent" data-session-pinned-page={sessionId}>
      <header className="flex min-h-(--control-h-lg) shrink-0 items-center gap-3 border-b border-l1 px-3">
        {/* 「返回会话」是次级按钮，箭头是图标——和「返回工作区」「返回重选」同一种（v0.10.1 需求1 A2-3）。 */}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onBack}
          title={t("memory.backToSession")}
        >
          <ArrowLeft />
          {t("memory.backToSession")}
        </Button>
        <h2 className="flex min-w-0 items-center gap-1.5 truncate text-[13px] font-medium text-foreground">
          {t("memory.pinnedTitle")}
          {/* 清单还没读到、或者读不到：条数写「–」，不写 0（D9 丙的通例，v0.10.1 评审 P2-2） */}
          <span className="text-muted-foreground" data-testid="pin-count" aria-busy={status === "loading" && !view}>
            {view ? `(${view.count})` : "(–)"}
          </span>
        </h2>
        <div className="flex-1" />
        <Button variant="ghost" size="sm" onClick={() => select(NEW_PIN_KEY)}>
          {t("memory.addManually")}
        </Button>
      </header>

      {view?.over_budget ? (
        <WarningBar className="mx-3 mt-2 shrink-0" data-testid="pin-over-budget">{t("memory.overBudget")}</WarningBar>
      ) : null}
      {notice ? (
        <InlineNotice tone={notice.tone} className="mx-3 mt-2 shrink-0" onDismiss={() => setNotice(null)} data-testid="pin-notice">{notice.text}</InlineNotice>
      ) : null}
      {loadError ? (
        // 读不到说出来、给重试（v0.10.1 评审 P2-2：这一条原来只有一句话，没有重试入口）
        <InlineNotice
          tone="error"
          className="mx-3 mt-2 shrink-0"
          action={
            <Button size="xs" variant="outline" onClick={() => void load()}>
              {t("common.retry")}
            </Button>
          }
        >
          {t("memory.loadFailed", { reason: loadError })}
        </InlineNotice>
      ) : null}

      <div className="flex min-h-0 flex-1 gap-3 p-3">
        <aside className="flex w-56 shrink-0 flex-col min-h-0">
          <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-l2 bg-card" role="listbox" aria-label={t("memory.pinnedTitle")}>
            {status === "loading" && !view ? (
              <div className="space-y-2 p-2">
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
              </div>
            ) : status === "error" && !view ? (
              // 清单没读出来、手里也没有上一次读到的：不写空态说明——读不到不等于一条都没钉住，原因和重试在上面
              null
            ) : items.length === 0 && !creating ? (
              <p className="p-4 text-center text-xs text-muted-foreground">{t("memory.pinnedEmpty")}</p>
            ) : (
              <ul className="p-1">
                {creating ? (
                  <PinRow
                    id={NEW_PIN_KEY}
                    title={t("memory.newPinRow")}
                    time=""
                    selected
                    dirty={isDraftDirty(pinDraftKey(sessionId, NEW_PIN_KEY))}
                    onSelect={() => select(NEW_PIN_KEY)}
                  />
                ) : null}
                {items.map((item) => (
                  <PinRow
                    key={item.id}
                    id={item.id}
                    title={item.summary || t("memory.noSummary")}
                    time={formatShortDateTime(item.added_at)}
                    selected={selectedId === item.id}
                    dirty={dirtyIds.has(item.id)}
                    onSelect={() => select(item.id)}
                  />
                ))}
              </ul>
            )}
          </div>
          {view ? (
            <p className="mt-1.5 text-2xs text-muted-foreground" data-testid="pin-budget">
              {t("memory.pinBudgetLine", { tokens: view.approx_tokens, budget: view.budget_tokens })}
            </p>
          ) : null}
        </aside>

        <section className="flex min-w-0 flex-1 flex-col min-h-0">
          {switchNotice ? (
            <InlineNotice tone="info" className="mb-3" onDismiss={() => setSwitchNotice(null)} data-testid="pin-draft-notice">
              {t("memory.draftKept", { file: switchNotice })}
            </InlineNotice>
          ) : null}
          {editor}
        </section>
      </div>
    </div>
  );
}

function PinRow({ id, title, time, selected, dirty, onSelect }: {
  id: string;
  title: string;
  time: string;
  selected: boolean;
  dirty: boolean;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  return (
    <li>
      <button
        type="button"
        role="option"
        aria-selected={selected}
        data-pin-row={id}
        onClick={onSelect}
        // 摘要会截断：悬浮提示给完整摘要（v0.10.1 需求1 B3-1，截断处补全称）
        title={title}
        className={cn(
          "flex min-h-(--row-h) w-full min-w-0 items-start gap-2 rounded-md px-2 py-2 text-left transition-fast",
          selected ? "bg-active text-foreground" : "hover:bg-hover",
        )}
      >
        <PinIcon className="mt-0.5 h-3 w-3 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-medium">{title}</span>
          {time ? <span className="mt-0.5 block text-2xs text-muted-foreground">{time}</span> : null}
        </span>
        {dirty ? <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-primary" title={t("memory.unsavedTitle")} /> : null}
      </button>
    </li>
  );
}
