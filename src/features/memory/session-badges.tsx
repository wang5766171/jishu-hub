/**
 * 会话头的两个徽标（v0.10.0 需求1，04 §六「会话头部轻入口」）。
 *
 * - 记忆徽标：当前空间（全局 + 当前项目）的持久记忆条数；点开列出前 5 条摘要与
 *   「管理全部」——回答「这个对话里 AI 知道我什么」。
 * - 📌 钉入徽标：本会话钉住内容的条数，没有钉入时灰显；点击由外层打开钉住页面
 *   （会话页自己管那个覆盖层）。
 *
 * 两个徽标都只读后端给的数字，不在前端推断；项目路径 / 会话号变化时重新读。
 */
import { useCallback, useEffect, useState } from "react";
import { Brain, Pin } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { devLog } from "@/lib/dev-log";
import { openManagePage } from "@/lib/app-nav";
import { errorText, memoryCounts, memoryHeads, memoryPinList } from "./api";
import { usePinVersion } from "./pin-events";
import type { MemoryCounts, MemoryHead } from "./types";

/** 下拉里最多列几条摘要。 */
export const MEMORY_HEADS_LIMIT = 5;

interface MemoryBadgeProps {
  /** 当前项目的路径；没有项目时只算全局层。 */
  projectPath: string | null;
  /** 外层要求重新读条数（如从管理页回来）。 */
  refreshKey?: number | string;
}

export function MemoryBadge({ projectPath, refreshKey }: MemoryBadgeProps) {
  const { t } = useTranslation();
  const [counts, setCounts] = useState<MemoryCounts | null>(null);
  const [heads, setHeads] = useState<MemoryHead[] | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setCounts(null);
    memoryCounts(projectPath)
      .then((next) => {
        if (!cancelled) setCounts(next);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        devLog("ipc", "memory counts failed", { error: errorText(err).slice(0, 200) });
        setCounts(null);
      });
    return () => {
      cancelled = true;
    };
  }, [projectPath, refreshKey]);

  const loadHeads = useCallback(() => {
    memoryHeads(projectPath, MEMORY_HEADS_LIMIT)
      .then(setHeads)
      .catch((err: unknown) => {
        devLog("ipc", "memory heads failed", { error: errorText(err).slice(0, 200) });
        setHeads([]);
      });
  }, [projectPath]);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) loadHeads();
  };

  const total = counts ? counts.global + counts.project : null;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          title={t("memory.badgeMemory")}
          aria-label={t("memory.badgeMemory")}
          data-memory-badge={total ?? "unknown"}
          className={cn(total === 0 && "text-muted-foreground/50")}
        >
          <Brain className="h-3.5 w-3.5" />
          {total !== null ? (
            <span className="ml-0.5 text-[11px] font-medium tabular-nums">{total}</span>
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-2">
        <div className="flex items-center justify-between px-2 py-1">
          <span className="text-xs font-medium">{t("memory.badgeMemoryTitle")}</span>
          {total !== null ? (
            <span className="text-[11px] text-muted-foreground">{t("memory.badgeCount", { count: total })}</span>
          ) : null}
        </div>
        {heads === null ? (
          <p className="px-2 py-3 text-xs text-muted-foreground">{t("common.loading")}</p>
        ) : heads.length === 0 ? (
          <p className="px-2 py-3 text-xs text-muted-foreground">{t("memory.badgeEmpty")}</p>
        ) : (
          <ul className="max-h-64 overflow-y-auto">
            {heads.map((head) => (
              <li key={`${head.scope}:${head.entry.file}`} className="rounded-md px-2 py-1.5" data-memory-head={head.entry.file}>
                <div className="flex items-center gap-1.5 text-xs">
                  <span className="shrink-0 text-[10px] text-muted-foreground">
                    {head.scope === "project" ? t("memory.scopeProject") : t("memory.scopeGlobal")}
                  </span>
                  <span className="truncate font-medium">{head.entry.file}</span>
                </div>
                {head.entry.summary ? <p className="truncate text-[11px] text-muted-foreground">{head.entry.summary}</p> : null}
              </li>
            ))}
          </ul>
        )}
        <Button
          variant="ghost"
          size="sm"
          className="mt-1 w-full justify-start"
          onClick={() => {
            setOpen(false);
            openManagePage("memory-evolve");
          }}
        >
          {t("memory.manageAll")}
        </Button>
      </PopoverContent>
    </Popover>
  );
}

interface PinBadgeProps {
  sessionId: string | null;
  /** 点击打开钉住页面（会话页里的覆盖层）。 */
  onOpenPinned: () => void;
}

export function PinBadge({ sessionId, onOpenPinned }: PinBadgeProps) {
  const { t } = useTranslation();
  const [count, setCount] = useState(0);
  const [overBudget, setOverBudget] = useState(false);
  // 右键钉入、钉住页面里的增删都经 pin-events 通知——这里按版本号重读。
  const pinVersion = usePinVersion(sessionId);

  useEffect(() => {
    if (!sessionId) {
      setCount(0);
      setOverBudget(false);
      return;
    }
    let cancelled = false;
    memoryPinList(sessionId)
      .then((view) => {
        if (cancelled) return;
        setCount(view.count);
        setOverBudget(view.over_budget);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        devLog("ipc", "pin list failed", { error: errorText(err).slice(0, 200) });
        setCount(0);
        setOverBudget(false);
      });
    return () => {
      cancelled = true;
    };
    // pinVersion：清单变了就重读（它在依赖里只为触发）。
  }, [sessionId, pinVersion]);

  return (
    <Button
      variant="ghost"
      size="icon-xs"
      title={overBudget ? t("memory.badgePinnedOverBudget") : t("memory.badgePinned")}
      aria-label={t("memory.badgePinned")}
      data-pin-badge={count}
      onClick={onOpenPinned}
      className={cn(count === 0 && "text-muted-foreground/50")}
    >
      <Pin className="h-3.5 w-3.5" />
      {count > 0 ? (
        <span className="ml-0.5 text-[11px] font-medium tabular-nums">{count}</span>
      ) : null}
    </Button>
  );
}
