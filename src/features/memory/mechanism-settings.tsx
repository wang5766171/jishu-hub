/**
 * 机制设置（记忆与进化页的页底折叠区）：注入时机、注入阈值、钉住预算，
 * 以及「注入记录」折叠清单。改动即时落盘（验收 18）；越界取值由后端拒绝，这里
 * 只负责把原因显示出来并退回上一次生效的值。全部页面内形态，零弹窗。
 *
 * 同一份设置还有一处入口：个性化指令页的「总开关」改的是同一个文件里的
 * instructions_enabled——所以每次展开注入记录都重新读一次，不持有陈旧副本。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, Settings2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { devLog } from "@/lib/dev-log";
import { invokeCommand } from "@/hooks/use-invoke";
import { openStepSession } from "@/lib/command-center-nav";
import { errorText, memorySettingsGet, memorySettingsSet } from "./api";
import { formatDateTime, timingLabelKey } from "./format";
import { InlineNotice } from "./notice";
import type { InjectLogEntry, MemorySettings, MemorySettingsView } from "./types";

/** 自动压缩的默认阈值（项目设置里可改，这里只作并列展示）。 */
export const AUTO_COMPACTION_PERCENT = 90;
/** 阈值滑杆提交前的停顿（拖动过程中不逐格写盘）。 */
export const THRESHOLD_COMMIT_DEBOUNCE_MS = 300;

/** hub_plugin_sessions 返回行（snake_case）：解析「注入记录」每行的会话标题与跳转用。 */
interface HubSessionRow {
  id: string;
  title: string;
  agent_id: string | null;
  project_path: string | null;
}

interface MechanismSettingsProps {
  /** 外层要求重新读取（导入之后加一）。 */
  refreshKey?: number;
  /** 每次读到或改动了设置时回调（页面把注入记录转给编辑区的「上次注入」）。 */
  onViewChange?: (view: MemorySettingsView) => void;
}

export function MechanismSettings({ refreshKey, onViewChange }: MechanismSettingsProps) {
  const { t } = useTranslation();
  const [view, setView] = useState<MemorySettingsView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  // 会话索引（hub_plugin_sessions）：展开「注入记录」时拉一次，把每行补上「哪个会话」。
  const [sessionIndex, setSessionIndex] = useState<Map<string, HubSessionRow> | null>(null);
  // 滑杆的即时值（拖动时先跟着手走，停稳后再提交）。
  const [threshold, setThreshold] = useState(50);
  const [budgetDraft, setBudgetDraft] = useState("4000");
  // 最近一次生效的设置：提交以它为基准（而不是闭包里的 state），写入按先后排队。
  const confirmedRef = useRef<MemorySettings | null>(null);
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const onViewChangeRef = useRef(onViewChange);
  onViewChangeRef.current = onViewChange;
  const viewRef = useRef<MemorySettingsView | null>(null);
  viewRef.current = view;

  const load = useCallback(async () => {
    try {
      const next = await memorySettingsGet();
      confirmedRef.current = next.settings;
      setThreshold(next.settings.inject_threshold_percent);
      setBudgetDraft(String(next.settings.pinned_budget_tokens));
      setView(next);
      setLoadError(null);
      onViewChangeRef.current?.(next);
    } catch (err) {
      devLog("ipc", "memory settings load failed", { error: errorText(err).slice(0, 200) });
      setLoadError(errorText(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** 会话索引：跨项目扫一遍 pi 会话（失败降级为空表——行退到短号 / 不可点）。 */
  const loadSessionIndex = useCallback(async () => {
    try {
      const rows = await invokeCommand<HubSessionRow[]>("hub_plugin_sessions");
      const list = Array.isArray(rows) ? rows : [];
      setSessionIndex(new Map(list.map((row) => [row.id, row])));
      // 关键数据：会话索引几条（不记正文）。
      devLog("ipc", "memory inject log: session index loaded", { count: list.length });
    } catch (err) {
      devLog("ipc", "memory inject log: session index failed", { error: errorText(err).slice(0, 200) });
      setSessionIndex(new Map());
    }
  }, []);

  const lastRefreshKeyRef = useRef(refreshKey);
  useEffect(() => {
    if (lastRefreshKeyRef.current === refreshKey) return;
    lastRefreshKeyRef.current = refreshKey;
    void load();
  }, [refreshKey, load]);

  /** 提交一处改动：后端拒绝时抛出原因，由调用方显示并退回。 */
  const apply = useCallback((patch: Partial<MemorySettings>): Promise<MemorySettings> => {
    const run = queueRef.current.then(async () => {
      const base = confirmedRef.current;
      if (!base) throw new Error(t("memory.settingsUnavailable"));
      const saved = await memorySettingsSet({ ...base, ...patch });
      confirmedRef.current = saved;
      setView((previous) => (previous ? { ...previous, settings: saved } : previous));
      if (viewRef.current) onViewChangeRef.current?.({ ...viewRef.current, settings: saved });
      return saved;
    });
    queueRef.current = run.catch(() => undefined);
    return run;
  }, [t]);

  const revertTo = useCallback((saved: MemorySettings) => {
    setThreshold(saved.inject_threshold_percent);
    setBudgetDraft(String(saved.pinned_budget_tokens));
  }, []);

  const reportError = useCallback((err: unknown, context: string) => {
    devLog("ipc", "memory settings rejected", { context, error: errorText(err).slice(0, 200) });
    setError(errorText(err));
  }, []);

  const handleModeChange = async (mode: "first_only" | "threshold") => {
    setError(null);
    try {
      const saved = await apply({ inject_mode: mode });
      revertTo(saved);
    } catch (err) {
      reportError(err, "inject_mode");
      if (confirmedRef.current) revertTo(confirmedRef.current);
    }
  };

  // 滑杆停稳后提交；与已生效的值相同（或被拖回去）就不写。
  useEffect(() => {
    if (!view || view.settings.inject_mode === "first_only") return;
    if (threshold === confirmedRef.current?.inject_threshold_percent) return;
    const timer = setTimeout(() => {
      setError(null);
      apply({ inject_threshold_percent: threshold })
        .then(revertTo)
        .catch((err: unknown) => {
          reportError(err, "inject_threshold_percent");
          if (confirmedRef.current) revertTo(confirmedRef.current);
        });
    }, THRESHOLD_COMMIT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [threshold, view, apply, revertTo, reportError]);

  const commitBudget = async () => {
    const base = confirmedRef.current;
    if (!base) return;
    const value = Number.parseInt(budgetDraft, 10);
    if (!Number.isFinite(value) || value <= 0) {
      setError(t("memory.budgetInvalid"));
      setBudgetDraft(String(base.pinned_budget_tokens));
      return;
    }
    if (value === base.pinned_budget_tokens) return;
    setError(null);
    try {
      const saved = await apply({ pinned_budget_tokens: value });
      revertTo(saved);
    } catch (err) {
      reportError(err, "pinned_budget_tokens");
      revertTo(base);
    }
  };

  const firstOnly = view?.settings.inject_mode === "first_only";
  const log = view?.inject_log ?? [];

  let body;
  if (!view && !loadError) {
    body = <Skeleton className="h-24 w-full" />;
  } else if (!view) {
    body = <InlineNotice tone="error" onDismiss={() => void load()}>{t("memory.loadFailed", { reason: loadError ?? "" })}</InlineNotice>;
  } else {
    body = (
      <div className="space-y-5">
        {error ? <InlineNotice tone="error" onDismiss={() => setError(null)} data-testid="memory-settings-error">{error}</InlineNotice> : null}

        <fieldset className="space-y-1.5">
          <legend className="mb-1 text-xs font-medium text-foreground">{t("memory.injectTiming")}</legend>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="radio"
              name="memory-inject-mode"
              value="threshold"
              checked={view.settings.inject_mode === "threshold"}
              onChange={() => void handleModeChange("threshold")}
              className="accent-primary"
            />
            <span>{t("memory.modeThreshold")}</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="radio"
              name="memory-inject-mode"
              value="first_only"
              checked={view.settings.inject_mode === "first_only"}
              onChange={() => void handleModeChange("first_only")}
              className="accent-primary"
            />
            <span>{t("memory.modeFirstOnly")}</span>
          </label>
          {firstOnly ? (
            <p className="pl-6 text-xs text-muted-foreground" data-testid="memory-first-only-warning">{t("memory.firstOnlyWarning")}</p>
          ) : null}
        </fieldset>

        <div>
          <div className="mb-1 text-xs text-muted-foreground">{t("memory.waterPolicyFamily")}</div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <div className="flex items-center justify-between">
                <label htmlFor="memory-inject-threshold" className="text-xs font-medium text-foreground">{t("memory.threshold")}</label>
                <span className="text-sm font-medium" data-testid="memory-threshold-value">{threshold}%</span>
              </div>
              <input
                id="memory-inject-threshold"
                type="range"
                min={10}
                max={70}
                step={1}
                value={threshold}
                disabled={firstOnly}
                onChange={(e) => setThreshold(Number(e.target.value))}
                className="w-full accent-primary disabled:opacity-50"
              />
              <div className="flex justify-between text-2xs text-muted-foreground">
                <span>10%</span>
                <span>70%</span>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">{t("memory.thresholdTradeoff")}</p>
            </div>
            <div className="rounded-md border border-l2 p-3">
              <div className="text-xs text-muted-foreground">{t("memory.compactionThreshold")}</div>
              <div className="text-lg font-medium">{AUTO_COMPACTION_PERCENT}%</div>
              <p className="text-2xs text-muted-foreground">{t("memory.compactionThresholdHint")}</p>
            </div>
          </div>
        </div>

        <div>
          <label htmlFor="memory-pinned-budget" className="text-xs font-medium text-foreground">{t("memory.pinnedBudget")}</label>
          <div className="mt-1 flex items-center gap-2">
            <input
              id="memory-pinned-budget"
              type="number"
              min={1}
              step={100}
              value={budgetDraft}
              onChange={(e) => setBudgetDraft(e.target.value)}
              onBlur={() => void commitBudget()}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void commitBudget();
                }
              }}
              className="h-(--control-h-md) w-28 rounded-md border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring"
            />
            <span className="text-xs text-muted-foreground">{t("memory.tokenUnit")}</span>
          </div>
          <p className="mt-1 text-2xs text-muted-foreground">{t("memory.pinnedBudgetHint")}</p>
        </div>

        <Collapsible
          open={logOpen}
          onOpenChange={(next) => {
            setLogOpen(next);
            if (next) {
              void load();
              // v0.10.3 需求12：每行补「哪个会话」——展开时拉会话索引。
              void loadSessionIndex();
            }
          }}
        >
          <CollapsibleTrigger asChild>
            <Button variant="ghost" size="sm" className="-ml-2">
              <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", logOpen && "rotate-180")} />
              {t("memory.injectLog")}
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="mt-2" data-testid="memory-inject-log">
              {log.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t("memory.injectLogEmpty")}</p>
              ) : (
                <ul className="space-y-1.5">
                  {log.map((record) => (
                    <InjectLogRow
                      key={`${record.at}:${record.session_id}`}
                      record={record}
                      session={sessionIndex?.get(record.session_id) ?? null}
                    />
                  ))}
                </ul>
              )}
            </div>
          </CollapsibleContent>
        </Collapsible>
      </div>
    );
  }

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="shrink-0 rounded-lg border border-l2"
      data-memory-mechanism=""
    >
      <CollapsibleTrigger asChild>
        <button type="button" className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-sm font-medium text-foreground transition-fast hover:bg-hover">
          <span className="flex items-center gap-2">
            <Settings2 className="h-4 w-4 text-muted-foreground" />
            {t("memory.mechanism")}
          </span>
          <ChevronDown className={cn("h-4 w-4 text-muted-foreground transition-transform", open && "rotate-180")} />
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="max-h-[46vh] overflow-y-auto border-t border-l1 px-4 py-3">
        {body}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** 一条注入记录：时间 · 会话 · 时机 · 水位 · 块体积 · 钉住条数，下面是块内的记忆条目。
 *  会话（v0.10.3 需求12）：标题从会话索引解析，点一下经 openStepSession 进那个会话；
 *  索引查不到但记录带着项目路径的退到短号、照样可点；都查不到的显示「未知会话」、不可点。
 *  会话钮带 `data-memory-inject-session-id`（记录里的会话号）：端到端用例按它找「这个会话的那一行」
 *  ——标题是模型生成的、不含用例暗号，按标题文本找行会与起标题竞速（收尾02 D6 补刀复测实锥）。 */
function InjectLogRow({ record, session }: { record: InjectLogEntry; session: HubSessionRow | null }) {
  const { t } = useTranslation();
  const water = record.water_percent !== null && record.water_percent !== undefined && record.water_source !== "unavailable";
  const projectPath = session?.project_path ?? record.project_path ?? null;
  const canOpen = Boolean(projectPath);
  const title = session?.title || (canOpen ? record.session_id.slice(0, 8) : null);
  const openSession = () => {
    if (!projectPath) return;
    openStepSession({ projectPath, sessionId: record.session_id, agentId: session?.agent_id ?? record.agent_id ?? null });
  };
  return (
    <li className="rounded-md border border-l2 px-3 py-2 text-xs" data-memory-inject-row="">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span>{formatDateTime(record.at)}</span>
        <span aria-hidden="true" className="text-muted-foreground">·</span>
        {canOpen ? (
          <button
            type="button"
            className="min-w-0 max-w-full truncate rounded bg-fill px-1.5 py-0.5 text-left transition-fast hover:bg-active"
            onClick={openSession}
            title={t("memory.injectLogSessionGoto")}
            data-testid="memory-inject-session"
            data-memory-inject-session-id={record.session_id}
          >
            {t("memory.injectLogSession", { title })}
          </button>
        ) : (
          <span className="text-muted-foreground">{t("memory.injectLogSessionUnknown")}</span>
        )}
        <span aria-hidden="true" className="text-muted-foreground">·</span>
        <span>{t(timingLabelKey(record.timing))}</span>
        <span aria-hidden="true" className="text-muted-foreground">·</span>
        <span>{water ? t("memory.waterPercent", { value: record.water_percent }) : t("memory.waterUnavailable")}</span>
        <span aria-hidden="true" className="text-muted-foreground">·</span>
        <span>{t("memory.blockChars", { count: record.block_chars })}</span>
        {record.instructions_chars > 0 ? (
          <>
            <span aria-hidden="true" className="text-muted-foreground">·</span>
            <span>{t("memory.instructionsChars", { count: record.instructions_chars })}</span>
          </>
        ) : null}
        <span aria-hidden="true" className="text-muted-foreground">·</span>
        <span>{t("memory.pinnedCount", { count: record.pinned_count })}</span>
      </div>
      {(record.entries ?? []).length > 0 ? (
        <ul className="mt-1 list-disc pl-4 text-muted-foreground">
          {(record.entries ?? []).map((line, index) => (
            <li key={`${index}:${line}`} className="break-words">{line}</li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-muted-foreground">{t("memory.injectNoEntries")}</p>
      )}
    </li>
  );
}
