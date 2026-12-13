/**
 * 会话用量的前端缓存层（v0.8.0 需求10 重构）。
 *
 * 权威来源是 Hub 侧 SQLite（usage.db）：Rust 在 turn_end 记账，与前端页面
 * 是否在场无关。本模块只做展示缓存——`get_session_usage` 命令拉取后经
 * `setSessionUsage` 写入，圆环组件经 `useSessionUsage` 订阅。
 * （历史：v0.7.3 起为前端内存累计、需求8 曾迁 localStorage——均因切页/重启
 * 漏计与「记录类数据优先 SQLite」原则被取代。）
 */

export interface SessionUsage {
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheWrite: number;
  totalCost: number;
  /** 最近一次上报的剩余上下文（绝对 token 数；缺省为 null）。 */
  contextRemaining: number | null;
  /** 最近一次上报的上下文总窗口（水位百分比分母；缺省为 null）。 */
  contextWindowTotal: number | null;
  /** 输出构成估算（≈2.5 字符/token 粗估，仅供对比）。 */
  estThinking: number;
  estText: number;
  estBuiltinTool: number;
  /** 前向预留：MCP 归因（暂无标志，计入 estBuiltinTool 展示）。 */
  estMcpTool: number;
  estToolResults: number;
  toolCalls: number;
  segments: number;
  compactions: number;
  updatedAt: number;
  /**
   * 保温花费（v0.10.1 需求1 C-2）：模型闲着 / 流式输出期间，为了让上一轮的缓存不过期而
   * 另外发的请求的花费。**单独一类，不包含在 totalCost 里**；warmCount 是这类请求的次数。
   * 没记过（或老版本后端）就是 0。
   */
  warmCost: number;
  warmCount: number;
  /**
   * 本轮花费（v0.10.1 需求1 C-3）：最近这一轮（你发一句到它答完）的生成花费，是 totalCost 的一部分。
   * 回合花销挂件显示的就是它；没记过就是 0。
   */
  turnCost: number;
  /**
   * 这一行的回合金额（totalCost、turnCost）是不是按套餐价格算的：是 → 元（¥），不是 → 引擎按模型价目
   * 记的美元（$）。挂件写金额前面的符号看它。保温不走这个记号（永远是引擎报的数）。
   */
  pricingApplied: boolean;
}

/** Hub 那边一行用量（`get_session_usage` 命令的返回；字段名是后端的蛇形命名）。 */
export interface SessionUsageRowFromHub {
  input_tokens?: number;
  output_tokens?: number;
  cache_read?: number;
  cache_write?: number;
  total_cost?: number;
  context_remaining?: number | null;
  context_window_total?: number | null;
  est_thinking?: number;
  est_text?: number;
  est_builtin_tool?: number;
  est_mcp_tool?: number;
  est_tool_results?: number;
  tool_calls?: number;
  segments?: number;
  compactions?: number;
  updated_at?: number;
  warm_cost?: number;
  warm_count?: number;
  turn_cost?: number;
  pricing_applied?: boolean;
}

/** Hub 整行 → 缓存行。缺的字段按 0 / null 算（没记过的会话、老版本后端）。 */
export function sessionUsageFromRow(row: SessionUsageRowFromHub): SessionUsage {
  return {
    inputTokens: row.input_tokens ?? 0,
    outputTokens: row.output_tokens ?? 0,
    cacheRead: row.cache_read ?? 0,
    cacheWrite: row.cache_write ?? 0,
    totalCost: row.total_cost ?? 0,
    contextRemaining: row.context_remaining ?? null,
    contextWindowTotal: row.context_window_total ?? null,
    estThinking: row.est_thinking ?? 0,
    estText: row.est_text ?? 0,
    estBuiltinTool: row.est_builtin_tool ?? 0,
    estMcpTool: row.est_mcp_tool ?? 0,
    estToolResults: row.est_tool_results ?? 0,
    toolCalls: row.tool_calls ?? 0,
    segments: row.segments ?? 0,
    compactions: row.compactions ?? 0,
    updatedAt: row.updated_at ?? 0,
    warmCost: row.warm_cost ?? 0,
    warmCount: row.warm_count ?? 0,
    turnCost: row.turn_cost ?? 0,
    pricingApplied: row.pricing_applied ?? false,
  };
}

const store = new Map<string, SessionUsage>();
const listeners = new Set<() => void>();
let version = 0;

function emit(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function snapshotFor(sessionId: string | null | undefined): SessionUsage | null {
  if (!sessionId) return null;
  return store.get(sessionId) ?? null;
}

const emptySnapshot = null;

/** 用后端权威数据整行覆盖缓存（get_session_usage 命令的返回写入点）。 */
export function setSessionUsage(sessionId: string, row: SessionUsage): void {
  if (!sessionId) return;
  store.set(sessionId, row);
  emit();
}

/** 清空某会话缓存（会话删除等场景预留）。 */
export function clearSessionUsage(sessionId: string): void {
  if (store.delete(sessionId)) emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

import { useSyncExternalStore } from "react";

/** 订阅某会话的累计用量（无数据返回 null）。 */
export function useSessionUsage(sessionId: string | null | undefined): SessionUsage | null {
  return useSyncExternalStore(
    subscribe,
    () => {
      void version; // 版本号递增驱动快照失效
      return snapshotFor(sessionId);
    },
    () => emptySnapshot,
  );
}

/** 测试辅助：清空全部缓存。 */
export function resetAllSessionUsageForTest(): void {
  store.clear();
  emit();
}

/** 测试辅助：读取某会话当前缓存快照。 */
/** 非组件场景的快照读取（v0.9.2 底座增强：插件 ctx sessionMeta 消费）。 */
export function getSessionUsage(sessionId: string): SessionUsage | null {
  return getSessionUsageSnapshotForTest(sessionId);
}

export function getSessionUsageSnapshotForTest(sessionId: string): SessionUsage | null {
  return snapshotFor(sessionId);
}
