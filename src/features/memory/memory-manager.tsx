/**
 * 记忆管理的主从布局：左列表、右编辑区，全部页面内完成，
 * 零弹窗。全局页（记忆与进化）与项目页（项目记忆）共用这一个组件——只差一个层
 * 参数；机制设置 / 导入导出只有全局页有，由页面经 props 传进来。
 *
 * 选中态用「文件名 + 版本号」做编辑器的 key：换条目、保存成功之后都是重新挂载，
 * 编辑区从磁盘现状（或暂存草稿）重新起步，不在前端维护「保存后的本地副本」。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Brain, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SectionHeaderRow } from "@/components/ui/section-header-row";
import { cn } from "@/lib/utils";
import { devLog } from "@/lib/dev-log";
import { errorText, memoryDelete } from "./api";
import { MemoryEditor } from "./memory-editor";
import { MemoryList } from "./memory-list";
import { InlineNotice, type NoticeTone } from "./notice";
import {
  clearMemoryDraft, isDraftDirty, memoryDraftKey, NEW_ENTRY_KEY, useDraftVersion,
} from "./drafts";
import { isStaleEntry } from "./format";
import { useMemoryLayer, useMemoryRows, type StatusFilter } from "./use-memory-layer";
import type { InjectLogEntry, LayerArgs, MemoryEntry, MemoryScope } from "./types";

/** 操作结果提示停留的时间。 */
export const NOTICE_AUTO_HIDE_MS = 4000;

export interface MemoryManagerProps {
  scope: MemoryScope;
  projectPath?: string;
  title: string;
  /** 页头右侧追加的动作（导入 / 导出）。 */
  actions?: ReactNode;
  /** 给了就在右侧编辑区的位置渲染它（导入面板），替代编辑器。 */
  sidePanel?: ReactNode;
  /** 右侧顶部附加的提示（导入结果等）。 */
  banner?: ReactNode;
  /** 页底附加区（全局页：机制设置）。 */
  footer?: ReactNode;
  /** 注入记录（新在前）——编辑区的「上次注入」取自这里；项目页不传。 */
  injectLog?: InjectLogEntry[];
  /** 外层要求重新对账并刷新（导入之后加一）。 */
  reloadKey?: number;
  /** 空态文案（项目层换一套）。 */
  emptyTitleKey?: string;
  emptyDescKey?: string;
  /**
   * 布局：side = 左列表右编辑区（管理页，默认）；stack = 列表在上、编辑区在下
   * （项目详情的窄面板放不下左右两栏）。
   */
  layout?: MemoryLayout;
  /** 进来直接落新建态（记忆页「添加项目记忆」选完项目落进来，v0.10.2 需求9）。 */
  autoCreate?: boolean;
}

export type MemoryLayout = "side" | "stack";

interface ActionNotice {
  tone: NoticeTone;
  text: string;
}

export function MemoryManager({
  scope, projectPath, title, actions, sidePanel, banner, footer, injectLog = [], reloadKey,
  emptyTitleKey, emptyDescKey, layout = "side", autoCreate = false,
}: MemoryManagerProps) {
  const { t } = useTranslation();
  const layer = useMemo<LayerArgs>(() => (scope === "project" ? { scope, projectPath } : { scope }), [scope, projectPath]);
  const { entries, status, error: loadError, checkNotice, clearCheckNotice, reload } = useMemoryLayer(layer, reloadKey);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [tagFilter, setTagFilter] = useState("");
  const [switchNotice, setSwitchNotice] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<ActionNotice | null>(null);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const switchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selectedKey;
  useDraftVersion();

  useEffect(() => () => {
    if (noticeTimer.current !== null) clearTimeout(noticeTimer.current);
    if (switchTimer.current !== null) clearTimeout(switchTimer.current);
  }, []);

  const showActionNotice = useCallback((notice: ActionNotice) => {
    setActionNotice(notice);
    if (noticeTimer.current !== null) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setActionNotice(null), NOTICE_AUTO_HIDE_MS);
  }, []);

  // 换层（理论上不会发生，组件按层挂载）时清空选中与筛选。
  useEffect(() => {
    setSelectedKey(null);
    setQuery("");
    setStatusFilter("all");
    setTagFilter("");
  }, [scope, projectPath]);

  // 选完项目落进来直接进新建态（v0.10.2 需求9）：声明在「换层清空」之后，同一轮挂载里
  // 最后执行，才不会被上面的清空抹掉。不拿「只落一次」的 ref 守卫：开发实例整体开着
  // StrictMode，挂载后的 effect 会重放一遍——清空重放、落新建被守卫接住不补，新建态就丢了
  // （开发实例上「选完项目停在空态」就是这么来的，用例见 memory-evolve-page.test.tsx 的
  // StrictMode 那条）。改成无条件把空选中补成新建态：用户已选中的（手动点了别的条目）不动。
  useEffect(() => {
    if (!autoCreate) return;
    setSelectedKey((prev) => (prev === null ? NEW_ENTRY_KEY : prev));
  }, [autoCreate]);

  const selectedEntry = selectedKey !== null && selectedKey !== NEW_ENTRY_KEY
    ? entries.find((entry) => entry.file === selectedKey) ?? null
    : null;

  // 选中的条目在刷新后不见了（别处删了文件）：退回未选中。
  useEffect(() => {
    if (status === "ready" && selectedKey !== null && selectedKey !== NEW_ENTRY_KEY && !selectedEntry) {
      setSelectedKey(null);
    }
  }, [status, selectedKey, selectedEntry]);

  const creating = selectedKey === NEW_ENTRY_KEY;
  const dirtyFiles = useMemo(() => {
    const set = new Set<string>();
    for (const entry of entries) {
      if (isDraftDirty(memoryDraftKey(layer, entry.file))) set.add(entry.file);
    }
    return set;
  }, [entries, layer]);
  const newDraftDirty = isDraftDirty(memoryDraftKey(layer, NEW_ENTRY_KEY));
  const tags = useMemo(() => {
    const all = new Set<string>();
    for (const entry of entries) {
      if (isStaleEntry(entry)) continue;
      for (const tag of entry.tags) all.add(tag);
    }
    return [...all].sort((a, b) => a.localeCompare(b));
  }, [entries]);
  const { rows, searching } = useMemoryRows(layer, entries, query, statusFilter, tagFilter);

  const select = useCallback((key: string) => {
    // 离开的那一条留着未保存的修改 → 轻提示（草稿已暂存，回来还在）。
    const previous = selectedRef.current;
    if (previous !== null && previous !== key && isDraftDirty(memoryDraftKey(layer, previous))) {
      setSwitchNotice(previous === NEW_ENTRY_KEY ? t("memory.newMemoryRow") : previous);
      if (switchTimer.current !== null) clearTimeout(switchTimer.current);
      switchTimer.current = setTimeout(() => setSwitchNotice(null), 6000);
    }
    setSelectedKey(key);
  }, [layer, t]);

  const startCreate = () => select(NEW_ENTRY_KEY);

  const handleSaved = useCallback(async (file: string) => {
    await reload();
    setSelectedKey(file);
    setRevision((n) => n + 1);
    showActionNotice({ tone: "success", text: t("memory.saved") });
  }, [reload, showActionNotice, t]);

  const handleDeleted = useCallback(async (file: string) => {
    await reload();
    setSelectedKey((previous) => (previous === file ? null : previous));
    setRevision((n) => n + 1);
    showActionNotice({ tone: "success", text: t("memory.deleted", { file }) });
  }, [reload, showActionNotice, t]);

  const handleCleanup = useCallback(async (entry: MemoryEntry) => {
    if (cleanupBusy) return;
    setCleanupBusy(true);
    try {
      await memoryDelete(layer, entry.file);
      clearMemoryDraft(memoryDraftKey(layer, entry.file));
      await reload();
      showActionNotice({ tone: "success", text: t("memory.cleaned", { file: entry.file }) });
    } catch (err) {
      devLog("ipc", "memory cleanup failed", { file: entry.file, error: errorText(err).slice(0, 200) });
      showActionNotice({ tone: "error", text: errorText(err) });
    } finally {
      setCleanupBusy(false);
    }
  }, [cleanupBusy, layer, reload, showActionNotice, t]);

  const editorKey = `${selectedKey ?? "none"}:${revision}`;

  let editor: ReactNode;
  if (sidePanel !== undefined) {
    editor = sidePanel;
  } else if (creating) {
    editor = (
      <MemoryEditor key={editorKey} layer={layer} entry={null} injectLog={injectLog} onSaved={handleSaved} onDeleted={handleDeleted} />
    );
  } else if (selectedEntry) {
    editor = (
      <MemoryEditor key={editorKey} layer={layer} entry={selectedEntry} injectLog={injectLog} onSaved={handleSaved} onDeleted={handleDeleted} />
    );
  } else {
    editor = (
      <div className="flex h-full items-center justify-center rounded-lg border border-dashed border-l2 p-8 text-center">
        <div>
          <Brain className="mx-auto h-8 w-8 text-muted-foreground" />
          <p className="mt-3 text-sm text-foreground">{t("memory.selectPrompt")}</p>
          <p className="mt-1 text-xs text-muted-foreground">{t("memory.boundaryNote")}</p>
        </div>
      </div>
    );
  }

  const staleCount = entries.filter(isStaleEntry).length;
  // 「还不知道有几条」（第一次读到之前、读失败）和「确实一条都没有」要分开：不知道的时候计数不写 0。
  const countKnown = status === "ready" || entries.length > 0;

  return (
    <div className={cn("flex h-full min-h-0 max-w-(--settings-content-max-w) flex-col gap-4", layout === "stack" ? "gap-3 p-3" : "p-6")} data-memory-manager={scope}>
      {/* v0.10.3 需求17：区块标题行共用件——「新增」等操作紧跟标题，不再两端对齐（行尾不放东西） */}
      <SectionHeaderRow
        className="mb-0"
        heading={title ? <h2 className="text-xl font-semibold">{title}</h2> : <span />}
        actions={
          <>
            <Button size="sm" onClick={startCreate}>
              <Plus className="h-3.5 w-3.5" />
              {t("memory.add")}
            </Button>
            {actions}
          </>
        }
      />

      {checkNotice ? (
        <InlineNotice tone="info" onDismiss={clearCheckNotice} data-testid="memory-check-notice">
          {t("memory.checkAdded", { count: checkNotice.added })}
        </InlineNotice>
      ) : null}
      {actionNotice ? (
        <InlineNotice tone={actionNotice.tone} onDismiss={() => setActionNotice(null)} data-testid="memory-action-notice">
          {actionNotice.text}
        </InlineNotice>
      ) : null}
      {loadError ? (
        // 读不到也是「不知道」：说出来并给「重试」（v0.10.1 评审 P2-2）。以前这一条上的「关闭」钮点了其实是重读。
        <InlineNotice
          tone="error"
          action={
            <Button size="xs" variant="outline" onClick={() => void reload({ check: true })}>
              {t("common.retry")}
            </Button>
          }
        >
          {t("memory.loadFailed", { reason: loadError })}
        </InlineNotice>
      ) : null}

      <div className={cn("flex min-h-0 flex-1", layout === "stack" ? "flex-col gap-3" : "gap-4")}>
        <aside className={cn("flex shrink-0 flex-col min-h-0", layout === "stack" ? "h-48" : "w-[19rem]")}>
          <MemoryList
            rows={rows}
            selectedKey={selectedKey}
            dirtyFiles={dirtyFiles}
            creating={creating}
            newDraftDirty={newDraftDirty}
            query={query}
            onQueryChange={setQuery}
            statusFilter={statusFilter}
            onStatusFilterChange={setStatusFilter}
            tagFilter={tagFilter}
            onTagFilterChange={setTagFilter}
            tags={tags}
            searching={searching}
            loading={status === "loading"}
            // 空态引导只给「读到了、确实一条都没有」；读不到的时候列表区空着
            empty={status === "ready" && entries.length === 0}
            unreadable={status === "error" && entries.length === 0}
            emptyTitleKey={emptyTitleKey}
            emptyDescKey={emptyDescKey}
            onSelect={select}
            onCleanup={(entry) => void handleCleanup(entry)}
            onCreate={startCreate}
          />
          {/* 清单还没读到过、或者读不到：计数写「–」，不下「一条都没有」的结论（D10 乙，同 D9 丙的规矩）。重读时旧清单还在，照旧显示真实数量。 */}
          <p
            className="mt-2 text-2xs text-muted-foreground"
            data-testid="memory-count"
            aria-busy={status === "loading" && !countKnown}
          >
            {!countKnown
              ? "–"
              : staleCount > 0
                ? t("memory.countLineWithStale", { count: entries.length - staleCount, stale: staleCount })
                : t("memory.countLine", { count: entries.length })}
          </p>
        </aside>

        <section className="flex min-w-0 flex-1 flex-col min-h-0">
          {banner}
          {switchNotice ? (
            <InlineNotice tone="info" className="mb-3" onDismiss={() => setSwitchNotice(null)} data-testid="memory-draft-notice">
              {t("memory.draftKept", { file: switchNotice })}
            </InlineNotice>
          ) : null}
          {editor}
        </section>
      </div>

      {footer}
    </div>
  );
}
