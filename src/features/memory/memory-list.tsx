/**
 * 记忆列表（全局页与项目页共用，04 §六「学一次用两处」）。
 *
 * 行 = 状态点 + 文件名 + 分级徽标 + 摘要一行 + 相对时间；失效行置灰并带两段式
 * 「清理」。只负责展示与点击回调，数据与选中态在 MemoryManager。
 */
import type { ReactNode } from "react";
import { Search, TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { NEW_ENTRY_KEY } from "./drafts";
import { formatRelativeTime, isStaleEntry, tierLabelKey, type Translate } from "./format";
import { TwoStepButton } from "./two-step-button";
import type { MemoryRow, StatusFilter } from "./use-memory-layer";
import type { MemoryEntry } from "./types";

export const STATUS_FILTERS: StatusFilter[] = ["all", "formal", "alternate", "candidate", "stale"];

export function statusFilterLabelKey(filter: StatusFilter): string {
  switch (filter) {
    case "formal":
      return "memory.tierFormal";
    case "alternate":
      return "memory.tierAlternate";
    case "candidate":
      return "memory.tierCandidate";
    case "stale":
      return "memory.stale";
    default:
      return "memory.filterAll";
  }
}

export interface MemoryListProps {
  rows: MemoryRow[];
  /** 当前选中的文件名（NEW_ENTRY_KEY = 新建那条）。 */
  selectedKey: string | null;
  /** 留着未保存草稿的文件名。 */
  dirtyFiles: ReadonlySet<string>;
  /** 处于「新建」模式：列表顶部多一行「新建记忆」。 */
  creating: boolean;
  newDraftDirty: boolean;
  query: string;
  onQueryChange: (value: string) => void;
  statusFilter: StatusFilter;
  onStatusFilterChange: (value: StatusFilter) => void;
  tagFilter: string;
  onTagFilterChange: (value: string) => void;
  tags: string[];
  searching: boolean;
  loading: boolean;
  /** 全层一条都没有（空态引导）。 */
  empty: boolean;
  /** 空态文案（项目层换一套）。 */
  emptyTitleKey?: string;
  emptyDescKey?: string;
  onSelect: (key: string) => void;
  /** 失效行的清理（两段式确认后调用）。 */
  onCleanup: (entry: MemoryEntry) => void;
  onCreate: () => void;
}

const SELECT_CLASS = "h-8 rounded-md border border-input bg-transparent px-2 text-xs text-foreground outline-none focus-visible:border-ring";

export function MemoryList(props: MemoryListProps) {
  const { t } = useTranslation();
  const {
    rows, selectedKey, dirtyFiles, creating, newDraftDirty, query, onQueryChange,
    statusFilter, onStatusFilterChange, tagFilter, onTagFilterChange, tags,
    searching, loading, empty, emptyTitleKey = "memory.listEmptyTitle", emptyDescKey = "memory.listEmptyDesc",
    onSelect, onCleanup, onCreate,
  } = props;

  let body: ReactNode;
  if (loading) {
    body = (
      <div className="space-y-2 p-2">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    );
  } else if (empty && !creating) {
    body = (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <p className="text-sm text-foreground">{t(emptyTitleKey)}</p>
        <p className="text-xs text-muted-foreground">{t(emptyDescKey)}</p>
        <Button size="sm" variant="outline" onClick={onCreate}>
          {t("memory.addFirst")}
        </Button>
      </div>
    );
  } else if (rows.length === 0 && !creating) {
    body = <p className="p-6 text-center text-xs text-muted-foreground">{t("memory.noMatches")}</p>;
  } else {
    body = (
      <ul className="p-1">
        {creating ? (
          <NewMemoryRow selected={selectedKey === NEW_ENTRY_KEY} dirty={newDraftDirty} onSelect={() => onSelect(NEW_ENTRY_KEY)} />
        ) : null}
        {rows.map(({ entry, snippet }) => (
          <MemoryListRow
            key={entry.file}
            entry={entry}
            snippet={snippet}
            selected={selectedKey === entry.file}
            dirty={dirtyFiles.has(entry.file)}
            t={t}
            onSelect={() => onSelect(entry.file)}
            onCleanup={() => onCleanup(entry)}
          />
        ))}
      </ul>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-memory-list="">
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            aria-label={t("memory.search")}
            placeholder={t("memory.searchPlaceholder")}
            className="h-8 w-full rounded-md border border-input bg-transparent pl-8 pr-2 text-sm outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
          />
        </div>
        <select
          value={tagFilter}
          onChange={(e) => onTagFilterChange(e.target.value)}
          aria-label={t("memory.tagFilter")}
          className={SELECT_CLASS}
        >
          <option value="">{t("memory.filterAll")}</option>
          {tags.map((tag) => (
            <option key={tag} value={tag}>{tag}</option>
          ))}
        </select>
        <select
          value={statusFilter}
          onChange={(e) => onStatusFilterChange(e.target.value as StatusFilter)}
          aria-label={t("memory.statusFilter")}
          className={SELECT_CLASS}
        >
          {STATUS_FILTERS.map((filter) => (
            <option key={filter} value={filter}>{t(statusFilterLabelKey(filter))}</option>
          ))}
        </select>
      </div>

      <div
        className="mt-2 min-h-0 flex-1 overflow-y-auto rounded-md border border-border/60"
        role="listbox"
        aria-label={t("memory.listLabel")}
      >
        {body}
      </div>
      {searching ? <p className="mt-1 text-[11px] text-muted-foreground">{t("memory.searchingContent")}</p> : null}
    </div>
  );
}

interface MemoryListRowProps {
  entry: MemoryEntry;
  snippet?: string;
  selected: boolean;
  dirty: boolean;
  t: Translate;
  onSelect: () => void;
  onCleanup: () => void;
}

function MemoryListRow({ entry, snippet, selected, dirty, t, onSelect, onCleanup }: MemoryListRowProps) {
  const stale = isStaleEntry(entry);
  return (
    <li className="flex items-center gap-1" data-memory-item={entry.file}>
      <button
        type="button"
        role="option"
        aria-selected={selected}
        data-memory-row={entry.file}
        onClick={onSelect}
        // 失效行没有文件可读，不进编辑区——它唯一的操作是行尾的「清理」。
        disabled={stale}
        title={stale ? t("memory.staleRowHint") : undefined}
        className={cn(
          "flex min-w-0 flex-1 items-start gap-2 rounded-md px-2 py-2 text-left transition-fast",
          selected ? "bg-accent text-accent-foreground" : "hover:bg-accent/40",
          stale && "opacity-60",
        )}
      >
        <StatusDot stale={stale} />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="truncate text-sm font-medium">{entry.file}</span>
            <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
              {stale ? t("memory.stale") : t(tierLabelKey(entry.meta?.tier))}
            </Badge>
            {dirty ? (
              <span
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
                title={t("memory.unsavedTitle")}
                aria-label={t("memory.unsavedTitle")}
              />
            ) : null}
          </span>
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
            {stale ? t("memory.staleRowHint") : (snippet ?? entry.summary)}
          </span>
        </span>
        <span className="shrink-0 pt-0.5 text-[11px] text-muted-foreground">
          {formatRelativeTime(entry.meta?.updated_at, t)}
        </span>
      </button>
      {stale ? (
        <TwoStepButton
          label={t("memory.cleanup")}
          confirmLabel={t("memory.clickAgainCleanup")}
          size="xs"
          onConfirm={onCleanup}
          resetKey={entry.file}
        />
      ) : null}
    </li>
  );
}

/** 状态点：正式 ●；失效 ⚠。 */
function StatusDot({ stale }: { stale: boolean }) {
  return (
    <span className="mt-1.5 flex h-3 w-3 shrink-0 items-center justify-center" aria-hidden="true">
      {stale ? (
        <TriangleAlert className="h-3 w-3 text-muted-foreground" />
      ) : (
        <span className="h-1.5 w-1.5 rounded-full bg-primary" />
      )}
    </span>
  );
}

/** 「新建记忆」那一行（插在列表顶部；保存才真正落文件）。 */
export function NewMemoryRow({ selected, dirty, onSelect }: { selected: boolean; dirty: boolean; onSelect: () => void }) {
  const { t } = useTranslation();
  return (
    <li data-memory-item={NEW_ENTRY_KEY}>
      <button
        type="button"
        role="option"
        aria-selected={selected}
        data-memory-row={NEW_ENTRY_KEY}
        onClick={onSelect}
        className={cn(
          "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left transition-fast",
          selected ? "bg-accent text-accent-foreground" : "hover:bg-accent/40",
        )}
      >
        <span className="flex h-3 w-3 shrink-0 items-center justify-center" aria-hidden="true">
          <span className="h-1.5 w-1.5 rounded-full border border-muted-foreground" />
        </span>
        <span className="truncate text-sm font-medium">{t("memory.newMemoryRow")}</span>
        {dirty ? (
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" title={t("memory.unsavedTitle")} />
        ) : null}
      </button>
    </li>
  );
}
