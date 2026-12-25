import { useCallback, useEffect, useState, type HTMLAttributes } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatMoney, turnCostSymbol } from "@/lib/money";
// token 数的写法全应用一份（lib/format-tokens）；问号提示在能力基座里——内建插件不引用页面目录
//（评审 P1）
import { formatTokens } from "@/lib/format-tokens";
import { devLog } from "@/lib/dev-log";
import { HelpHint } from "../../capabilities/renderers/components/help-hint";
import { SESSION_PLUGIN_CONTRACT_VERSION } from "../types";
import { SkeletonLines } from "./reading-skeleton";
import type { SessionPluginDescriptor, SessionKernelContext } from "../types";

/**
 * 用量成本面板（v0.9.2 需求1 M4，用户圈定首期 #26）——数据源 usage.db
 * （权威记账在 Rust turn_end 侧），面板只读展示：总览 / 会话排行 / 近 7 日
 * token 趋势。首个纯数据型 dock-panel（无任务依赖）。
 *
 * 保温花费单列（v0.10.1 需求1 C-2）：保温是另一类请求，金额不并进累计成本——
 * 总览里单独一格（记过保温才出现），按日成本与会话排行的悬停明细里也单列。
 * 保温那一列是引擎按模型价目报上来的数（美元，写法和引擎自己的提示一致），不套套餐价格：
 * 套餐价只有输入 / 输出两档，而保温请求的量几乎全在缓存读取上，套上去会算成 0。
 *
 * 回合金额（累计成本、近 7 日成本、会话排行）是哪种钱看后端有没有套套餐价格：套了是元（¥），没套是引擎按
 * 模型价目记的美元（$）。符号跟着实际币种走——一律写 ¥ 等于把美元的数写成人民币。
 */

interface UsageTotals {
  sessions: number;
  input_tokens: number;
  output_tokens: number;
  /** 回合成本（不含保温）。 */
  total_cost: number;
  tool_calls: number;
  /** 保温（v0.10.1 需求1 C-2）：单列，不并进 total_cost。 */
  warm_cost: number;
  warm_count: number;
}

interface UsageSessionRow {
  session_id: string;
  agent_id: string;
  input_tokens: number;
  output_tokens: number;
  total_cost: number;
  updated_at: number;
  /** 保温花费（C-2）：单列。 */
  warm_cost: number;
}

interface UsageDailyRow {
  day: string;
  input_tokens: number;
  output_tokens: number;
  /** v0.9.3 需求7：当日成本（记账值或套餐计价覆盖）。 */
  cost: number;
  /** 当日保温花费（C-2）：单列；只有保温、没有回合的日子回合各列是 0。 */
  warm_cost: number;
}

interface UsageOverview {
  totals: UsageTotals;
  top_sessions: UsageSessionRow[];
  daily: UsageDailyRow[];
  /** 回合金额是不是按套餐价格算的（是 → 元 ¥，不是 → 引擎记的美元 $）；false 且记账成本为 0 时隐藏金额。 */
  pricing_applied?: boolean;
}

/** 保温花费的写法（美元，规则见 `lib/money.ts`）。 */
export function formatWarmCost(cost: number): string {
  return formatMoney("$", cost);
}

function UsagePanelBody({ ctx }: { ctx: SessionKernelContext }) {
  const { t } = useTranslation();
  const [data, setData] = useState<UsageOverview | null>(null);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setData(await invoke<UsageOverview>("usage_overview"));
    } catch (error) {
      devLog("ipc", "usage overview failed:", error);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const maxDaily = Math.max(1, ...(data?.daily.map((d) => d.input_tokens + d.output_tokens) ?? [1]));
  const maxDailyCost = Math.max(...(data?.daily.map((d) => d.cost) ?? [0]), 0.0001);
  // 金额显隐：配置了套餐价格、或记账成本非 0 才显示
  const showCost = Boolean(data?.pricing_applied) || (data?.totals.total_cost ?? 0) > 0;
  // 回合金额是哪种钱：套了套餐价格是元（¥），没套是引擎按模型价目记的美元（$）
  const costSymbol = turnCostSymbol(data?.pricing_applied);
  // 保温那一格：记过保温才出现（不显示无意义的 0）。金额只在真的有数时写——引擎没报价的保温
  // 记下来就是 0，那是「不知道价格」不是「免费」，只写次数、不冒充 $0.000（v0.10.1 评审 P2-17）
  const showWarm = (data?.totals.warm_count ?? 0) > 0;
  const warmHasPrice = (data?.totals.warm_cost ?? 0) > 0;
  const warmOf = (cost: number) =>
    cost > 0 ? ` · ${t("sessionPlugins.usage.warmCostOf", { cost: formatWarmCost(cost) })}` : "";

  return (
    <div className="flex h-full min-h-0 flex-col text-xs">
      <div className="flex items-center gap-2 px-1 py-1">
        <span className="font-medium text-foreground">
          {t("sessionPlugins.usage.title", "用量总览")}
        </span>
        <button
          type="button"
          onClick={() => void refresh()}
          className="ml-auto rounded p-1 text-muted-foreground hover:bg-hover hover:text-foreground"
          title={t("sessionPlugins.usage.refresh", "刷新")}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
        </button>
      </div>
      {data ? (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-1 pb-2">
          <div className="grid grid-cols-2 gap-1.5">
            <Stat label={t("sessionPlugins.usage.totalTokens", "累计 Token")} value={formatTokens(data.totals.input_tokens + data.totals.output_tokens)} />
            {showCost ? (
              <Stat label={t("sessionPlugins.usage.totalCost", "累计成本")} value={`${costSymbol}${data.totals.total_cost.toFixed(2)}`} />
            ) : null}
            <Stat label={t("sessionPlugins.usage.sessions", "会话数")} value={String(data.totals.sessions)} />
            <Stat label={t("sessionPlugins.usage.toolCalls", "工具调用")} value={formatTokens(data.totals.tool_calls)} />
            {showWarm && (
              <Stat
                data-usage-warm=""
                className="col-span-2"
                label={t("sessionPlugins.usage.warmCost", "保温花费")}
                hint={t("sessionPlugins.usage.warmHelp", "")}
                value={
                  warmHasPrice
                    ? formatWarmCost(data.totals.warm_cost)
                    : t("sessionPlugins.usage.warmCount", { count: data.totals.warm_count })
                }
                sub={warmHasPrice ? t("sessionPlugins.usage.warmCount", { count: data.totals.warm_count }) : undefined}
              />
            )}
          </div>
          {data.daily.length > 0 && (
            <div>
              <div className="mb-1 text-2xs font-medium text-muted-foreground">
                {t("sessionPlugins.usage.last7days", "近 7 日 Token")}
              </div>
              <div className="flex h-16 items-end gap-1">
                {data.daily.map((d) => (
                  <div key={d.day} className="flex flex-1 flex-col items-center gap-0.5" title={`${d.day}: ${formatTokens(d.input_tokens + d.output_tokens)}`}>
                    <div
                      className="w-full rounded-sm bg-primary/50"
                      style={{ height: `${Math.max(3, ((d.input_tokens + d.output_tokens) / maxDaily) * 52)}px` }}
                    />
                    <span className="text-2xs text-muted-foreground/60">{d.day.slice(5)}</span>
                  </div>
                ))}
              </div>
              {/* v0.9.3 需求7：按日成本曲线（记账值或套餐计价；悬停明细）。 */}
              {showCost && (
                <div className="mt-2">
                  <div className="mb-1 text-2xs font-medium text-muted-foreground">
                    {t("sessionPlugins.usage.last7daysCost", "近 7 日成本")}
                  </div>
                  <div className="flex h-12 items-end gap-1">
                    {data.daily.map((d) => (
                      <div
                        key={d.day}
                        className="flex flex-1 flex-col items-center gap-0.5"
                        title={`${d.day}: ${costSymbol}${d.cost.toFixed(4)}${warmOf(d.warm_cost)}`}
                      >
                        <div
                          className="w-full rounded-sm bg-(--state-warn)"
                          style={{ height: `${Math.max(d.cost > 0 ? 3 : 1, (d.cost / maxDailyCost) * 36)}px` }}
                        />
                        <span className="text-2xs text-muted-foreground/60">{d.day.slice(5)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
          {data.top_sessions.length > 0 && (
            <div>
              <div className="mb-1 text-2xs font-medium text-muted-foreground">
                {t("sessionPlugins.usage.topSessions", "用量排行")}
              </div>
              <div className="space-y-0.5">
                {data.top_sessions.map((row) => {
                  const info = ctx.resolveSessionInfo(row.session_id);
                  const kindLabel = info?.kind === "session"
                    ? t("sessionPlugins.usage.kindSession", "会话")
                    : t("sessionPlugins.usage.kindUnknown", "其他项目");
                  const kindCls = info?.kind === "session"
                    ? "bg-muted text-muted-foreground"
                    : "bg-muted/60 text-muted-foreground/60";
                  return (
                    <div key={row.session_id} className="flex items-center gap-1.5 rounded px-1.5 py-1 hover:bg-hover">
                      <span className={cn("shrink-0 rounded px-1 text-2xs leading-4", kindCls)}>{kindLabel}</span>
                      <span
                        className="min-w-0 flex-1 truncate text-foreground/80"
                        title={
                          (info ? `${info.title}（${row.session_id}）` : row.session_id) +
                          warmOf(row.warm_cost)
                        }
                      >
                        {info?.title ?? row.session_id.slice(0, 14) + "…"}
                      </span>
                      <span className="shrink-0 text-muted-foreground">{formatTokens(row.input_tokens + row.output_tokens)}</span>
                      {showCost && (
                        <span className="w-12 shrink-0 text-right tabular-nums text-foreground/70">{costSymbol}{row.total_cost.toFixed(3)}</span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center text-muted-foreground">
          {loading ? (
            /* 需求27 批次03：读取期画行骨架，不再写「加载中…」文字（空态分支照旧） */
            <div className="w-full p-4" data-usage-loading="">
              <SkeletonLines lines={4} widths={["w-1/3", "w-full", "w-full", "w-2/3"]} />
            </div>
          ) : (
            t("sessionPlugins.usage.empty", "暂无用量数据")
          )}
        </div>
      )}
    </div>
  );
}

function Stat({
  label,
  value,
  hint,
  sub,
  className,
  ...rest
}: {
  label: string;
  value: string;
  /** 标签旁的问号提示。 */
  hint?: string;
  /** 金额后面跟着的一句小字（比如次数）。 */
  sub?: string;
  className?: string;
} & HTMLAttributes<HTMLDivElement>) {
  return (
    <div {...rest} className={cn("rounded-md border border-l2 px-2 py-1.5", className)}>
      <div className="flex items-center text-2xs text-muted-foreground">
        <span>{label}</span>
        {hint && <HelpHint content={hint} />}
      </div>
      <div className="mt-0.5 flex items-baseline gap-1.5 text-sm font-semibold tabular-nums text-foreground">
        <span>{value}</span>
        {sub && <span className="text-2xs font-normal text-muted-foreground">{sub}</span>}
      </div>
    </div>
  );
}

export const usagePanelPlugin: SessionPluginDescriptor = {
  id: "session.usage",
  displayNameKey: "sessionPlugins.usage.name",
  displayNameFallback: "用量成本面板",
  descriptionKey: "sessionPlugins.usage.description",
  descriptionFallback: "token/成本/会话排行与趋势",
  contractVersion: SESSION_PLUGIN_CONTRACT_VERSION,
  source: "builtin",
  permissions: ["invoke:usage.query"],
  mounts: [
    {
      kind: "dock-panel",
      titleKey: "sessionPlugins.usage.panelTitle",
      titleFallback: "用量",
      Component: UsagePanelBody,
      defaultSlot: "float"  /* 需求13：悬浮窗类插件默认悬浮形态 */,
    },
  ],
};
