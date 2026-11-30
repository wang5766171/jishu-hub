/**
 * 记忆层的数据装载（v0.10.0 需求1）：一层的条目列表、打开时的对账、检索。
 *
 * 管理页没有缓存层——列表即文件实况（04 §五），所以每次保存 / 删除 / 清理之后
 * 都重新拉列表，不在前端维护「增删改后的本地副本」。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { devLog } from "@/lib/dev-log";
import { errorText, memoryCheck, memoryList, memorySearch } from "./api";
import { isStaleEntry } from "./format";
import type { LayerArgs, MemoryEntry, MemoryHit } from "./types";

export type LayerStatus = "loading" | "ready" | "error";

export interface CheckNotice {
  /** 本次对账自动补了清单条目的文件数。 */
  added: number;
}

interface UseMemoryLayerResult {
  entries: MemoryEntry[];
  status: LayerStatus;
  error: string | null;
  checkNotice: CheckNotice | null;
  clearCheckNotice: () => void;
  /**
   * 重新拉列表。check = true 时先对账（有文件无清单条目的自动补上），页面打开
   * 与导入之后用；普通保存 / 删除之后不带——对账要拿目录锁，不必每次都走。
   */
  reload: (options?: { check?: boolean }) => Promise<void>;
}

function layerIdOf(layer: LayerArgs): string {
  return `${layer.scope}:${layer.projectPath ?? ""}`;
}

export function useMemoryLayer(layer: LayerArgs, reloadKey?: number): UseMemoryLayerResult {
  const [entries, setEntries] = useState<MemoryEntry[]>([]);
  const [status, setStatus] = useState<LayerStatus>("loading");
  const [error, setError] = useState<string | null>(null);
  const [checkNotice, setCheckNotice] = useState<CheckNotice | null>(null);
  const runIdRef = useRef(0);
  const layerRef = useRef(layer);
  layerRef.current = layer;
  const layerId = layerIdOf(layer);

  const reload = useCallback(async (options?: { check?: boolean }) => {
    const runId = ++runIdRef.current;
    try {
      if (options?.check) {
        const report = await memoryCheck(layerRef.current);
        if (runId !== runIdRef.current) return;
        if (report.added_rows.length > 0) setCheckNotice({ added: report.added_rows.length });
      }
      const rows = await memoryList(layerRef.current);
      if (runId !== runIdRef.current) return;
      setEntries(rows);
      setError(null);
      setStatus("ready");
    } catch (err) {
      if (runId !== runIdRef.current) return;
      devLog("ipc", "memory layer load failed", { layer: layerRef.current.scope, error: errorText(err).slice(0, 200) });
      setError(errorText(err));
      setStatus("error");
    }
  }, []);

  // 首次挂载与换层：对账 + 拉列表。
  useEffect(() => {
    setStatus("loading");
    void reload({ check: true });
  }, [layerId, reload]);

  // 外层要求刷新（导入之后）。首次渲染的那一次由上面的挂载 effect 负责。
  const lastReloadKeyRef = useRef(reloadKey);
  const mountedRef = useRef(false);
  useEffect(() => {
    const changed = lastReloadKeyRef.current !== reloadKey;
    lastReloadKeyRef.current = reloadKey;
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    if (changed) void reload({ check: true });
  }, [reloadKey, reload]);

  const clearCheckNotice = useCallback(() => setCheckNotice(null), []);

  return { entries, status, error, checkNotice, clearCheckNotice, reload };
}

export type StatusFilter = "all" | "formal" | "alternate" | "candidate" | "stale";

export interface MemoryRow {
  entry: MemoryEntry;
  /** 只在正文里命中（文件名 / 摘要 / 标签都没命中）时的片段。 */
  snippet?: string;
}

const FULL_TEXT_DEBOUNCE_MS = 250;

/** 本机过滤：状态、标签、关键词（文件名 / 摘要 / 标签）。 */
function filterLocal(entries: MemoryEntry[], keyword: string, statusFilter: StatusFilter, tagFilter: string): MemoryEntry[] {
  return entries.filter((entry) => {
    // 失效行在「全部」里照常列出（置灰、带清理）；分级筛选不含失效行，「已失效」只列失效行。
    const stale = isStaleEntry(entry);
    if (statusFilter === "stale") {
      if (!stale) return false;
    } else if (stale) {
      if (statusFilter !== "all") return false;
    } else if (statusFilter !== "all" && entry.meta.tier !== statusFilter) {
      return false;
    }
    if (tagFilter && !entry.tags.includes(tagFilter)) return false;
    if (!keyword) return true;
    return `${entry.file}\n${entry.summary}\n${entry.tags.join("\n")}`.toLowerCase().includes(keyword);
  });
}

/**
 * 列表筛选：文件名 / 摘要 / 标签在本机过滤；这三处都没命中时再问后端做全文检索，
 * 把只在正文里命中的条目补进结果（标出命中片段）。用了状态 / 标签筛选时不做全文。
 */
export function useMemoryRows(
  layer: LayerArgs,
  entries: MemoryEntry[],
  query: string,
  statusFilter: StatusFilter,
  tagFilter: string,
): { rows: MemoryRow[]; searching: boolean } {
  const keyword = query.trim().toLowerCase();
  const narrow = statusFilter !== "all" || tagFilter !== "";
  const local = filterLocal(entries, keyword, statusFilter, tagFilter);
  const [hits, setHits] = useState<MemoryHit[]>([]);
  const [searching, setSearching] = useState(false);
  const layerId = layerIdOf(layer);

  useEffect(() => {
    if (!keyword || narrow) {
      setHits([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      memorySearch({ scope: layer.scope, projectPath: layer.projectPath }, keyword)
        .then((result) => {
          if (!cancelled) setHits(result);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          devLog("ipc", "memory search failed", { error: errorText(err).slice(0, 200) });
          setHits([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, FULL_TEXT_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [layerId, keyword, narrow, layer.scope, layer.projectPath]);

  const seen = new Set(local.map((entry) => entry.file));
  const rows: MemoryRow[] = local.map((entry) => ({ entry }));
  for (const hit of hits) {
    if (seen.has(hit.entry.file) || isStaleEntry(hit.entry)) continue;
    seen.add(hit.entry.file);
    rows.push({ entry: hit.entry, snippet: hit.snippet });
  }
  return { rows, searching };
}
