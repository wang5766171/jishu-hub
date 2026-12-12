import { memo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, Minimize2 } from "lucide-react";
import { useSessionUsage } from "@/lib/session-usage";
import { formatTokens } from "@/lib/format-tokens";
import { useInvoke } from "@/hooks/use-invoke";
import { useDismiss } from "@/hooks/use-dismiss";
// 问号提示在能力基座里（页面目录可以引用内核；反过来不行）
import { HelpHint } from "@/features/session-kernel/capabilities/renderers/components/help-hint";
import { useReturnFocus } from "@/features/session-kernel/capabilities/renderers/use-return-focus";
import { cn } from "@/lib/utils";

/**
 * 上下文水位圆环（v0.7.3 需求2）：模型选择器旁的常驻水位指示，点击弹出详情。
 * 数据源为 session-usage store（turn_complete usage）；总量或剩余缺失
 * （codex / 未对话的新会话）时不渲染。颜色分级与 TUI footer 一致：
 * ≤70% 灰、>70% 琥珀、>90% 红。
 *
 * v0.7.4 需求1 A3：compact prop 提供时（capability CONTEXT_COMPACT 门控，
 * 由调用方决定），弹层内渲染「立即压缩」按钮与「自动压缩」开关。
 */

export interface ContextRingCompactControls {
  onCompact: () => void;
  compacting: boolean;
  /** Hub 偏好；null = 跟随 agent 默认（未配置） */
  autoCompaction: boolean | null;
  onAutoCompactionChange: (enabled: boolean) => void;
}

export const ContextRing = memo(function ContextRing({
  sessionId,
  agentId,
  projectPath,
  compact,
}: {
  sessionId: string | null;
  /** v0.8.0 需求9 收尾：用于回填时重读全局压缩阈值配置。 */
  agentId?: string | null;
  /** 需求4（v0.9.4）：会话所属项目根——项目级 .jishu-agent/settings.json
   * 的 compaction 优先于全局（对齐 pi deepMerge 语义），环按生效值展示。 */
  projectPath?: string | null;
  compact?: ContextRingCompactControls;
}) {
  const { t } = useTranslation();
  const usage = useSessionUsage(sessionId);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const ringButtonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  // v0.8.0 需求9 收尾：压缩触发点 = 窗口 × 阈值%（用户口径：90% 即用到
  // 900k 时压缩）。随用量回填实时重读全局阈值（refreshKey = usage.updatedAt，
  // 每轮 turn_complete 变化）——配置改动下一轮回填即生效，不缓存创建时的值。
  const { data: agentConfig } = useInvoke<Record<string, unknown>>(
    agentId && sessionId ? "load_config" : "",
    agentId && sessionId ? { agentId } : undefined,
    usage?.updatedAt,
  );
  // 需求4（v0.9.4）：项目级覆盖优先（load_project_settings 返回
  // ProjectSettings，compaction 形状同全局）；与 pi deepMerge(project over
  // global) 对齐。无项目/无覆盖时回落全局。
  const { data: projectSettings } = useInvoke<{ compaction?: { thresholdPercent?: unknown } }>(
    agentId && sessionId && projectPath ? "load_project_settings" : "",
    agentId && sessionId && projectPath ? { agentId, projectPath } : undefined,
    usage?.updatedAt,
  );
  const projectThresholdRaw = projectSettings?.compaction?.thresholdPercent;
  const globalThresholdRaw = (agentConfig?.compaction as { thresholdPercent?: unknown } | undefined)?.thresholdPercent;
  const projectThreshold =
    typeof projectThresholdRaw === "number" && Number.isFinite(projectThresholdRaw)
      ? Math.round(projectThresholdRaw)
      : null;
  const globalThreshold =
    typeof globalThresholdRaw === "number" && Number.isFinite(globalThresholdRaw)
      ? Math.round(globalThresholdRaw)
      : null;
  // 两级均未配置 → pi 默认 90（compaction.ts:135），标注「默认」消除错觉。
  const thresholdIsDefault = projectThreshold === null && globalThreshold === null;
  const thresholdPercent = (() => {
    const pct = projectThreshold ?? globalThreshold ?? 90;
    return Math.min(99, Math.max(1, pct));
  })();
  const compactionTriggerTokens =
    usage?.contextWindowTotal && usage.contextWindowTotal > 0
      ? Math.floor((usage.contextWindowTotal * thresholdPercent) / 100)
      : null;

  // 点外面关、按 Esc 关（v0.10.1 需求1 A2-2）。留在下面两个提前返回之前。
  useDismiss(rootRef, open, () => setOpen(false));
  // 焦点在弹层里时关掉，焦点还回环上（v0.10.1 评审 P2-4：弹层里的钮是可以 Tab 进去的）。同样留在提前返回之前。
  useReturnFocus(popoverRef, open, ringButtonRef);

  if (!sessionId || !usage) return null;
  if (usage.contextRemaining == null || !usage.contextWindowTotal) return null;

  const pct = Math.min(
    100,
    Math.max(0, Math.round((1 - usage.contextRemaining / usage.contextWindowTotal) * 100)),
  );
  const tone =
    pct > 90 ? "text-(--state-err-ink)" : pct > 70 ? "text-(--state-warn-ink)" : "text-muted-foreground";
  const title = t("sessions.usageContextUsed", { percent: String(pct) });

  const R = 6;
  const C = 2 * Math.PI * R;

  return (
    <span ref={rootRef} className="relative inline-flex shrink-0 items-center">
      <button
        ref={ringButtonRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={title}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={title}
        data-context-ring=""
        className={cn(
          "inline-flex h-6 w-6 items-center justify-center rounded-full transition-fast hover:bg-hover",
          tone,
        )}
      >
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 -rotate-90">
          {/* 底环 */}
          <circle cx="8" cy="8" r={R} fill="none" stroke="currentColor" strokeWidth="2" opacity="0.22" />
          {/* 进度弧：dashoffset 随水位增长 */}
          <circle
            cx="8"
            cy="8"
            r={R}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={C}
            strokeDashoffset={C * (1 - pct / 100)}
          />
        </svg>
      </button>
      {open && (
        // 飘着的弹层用「突出」那一档（E121）：描边 l3、突出投影、浮层材质——和别的弹层同一个写法
        <div
          ref={popoverRef}
          className="absolute bottom-[calc(100%+0.45rem)] right-0 z-[90] w-56 rounded-xl border border-l3 bg-popover/95 p-2.5 text-xs shadow-prominent backdrop-menu"
        >
          <div className={cn("font-medium leading-tight", tone)}>{title}</div>
          <div className="mt-1 text-muted-foreground tabular-nums">
            {/* v0.8.0 需求9 收尾：分子改为已用量（used/total 惯例），
                原先分子放剩余量与直觉相反。 */}
            {t("sessions.usageWatermarkDetail", {
              used: formatTokens(
                (usage.contextWindowTotal ?? 0) - (usage.contextRemaining ?? 0),
              ),
              total: formatTokens(usage.contextWindowTotal),
            })}
          </div>
          {(usage.inputTokens > 0 || usage.outputTokens > 0 || usage.totalCost > 0) && (
            <div className="mt-1.5 space-y-0.5 border-t border-l1 pt-1.5 tabular-nums text-muted-foreground">
              {/* 不展示累计输入/输出（用户裁决）：任何累计口径都不符合直觉
                  （输入侧见 usage_segment 注释；输出绝对值随场景差异大）。
                  保留水位、构成占比、缓存命中率与压缩次数；明细见 SQLite。 */}
              {/* 构成按输出内容估算的百分比呈现（消息/思考/工具三分全量，
                  MCP 无归因标志并入工具）；参考 zcode 圆环样式，便于阅读。 */}
              {(() => {
                const estTool = usage.estBuiltinTool + usage.estMcpTool;
                const denom = usage.estThinking + usage.estText + estTool;
                if (denom <= 0) return null;
                const pct = (v: number) => `${Math.round((v / denom) * 100)}%`;
                return (
                  <div className="space-y-0.5">
                    {/* 标题用常规行样式，子项缩小淡化为次级（用户裁决互换）。 */}
                    <div className="flex items-center">
                      <span>{t("sessions.usageEstGroup")}</span>
                      <HelpHint content={t("sessions.usageEstHelp")} />
                    </div>
                    <div className="flex items-center justify-between text-2xs text-muted-foreground/70">
                      <span>{t("sessions.usageEstMessage")}</span>
                      <span>{pct(usage.estText)}</span>
                    </div>
                    <div className="flex items-center justify-between text-2xs text-muted-foreground/70">
                      <span>{t("sessions.usageEstThinking")}</span>
                      <span>{pct(usage.estThinking)}</span>
                    </div>
                    <div className="flex items-center justify-between text-2xs text-muted-foreground/70">
                      <span>{t("sessions.usageEstTool")}</span>
                      <span>{pct(estTool)}</span>
                    </div>
                  </div>
                );
              })()}
              {/* 平均缓存命中率 =（输入缓存+输出缓存）/全部处理量（用户口径）。 */}
              {usage.cacheRead + usage.cacheWrite > 0 && (() => {
                const cached = usage.cacheRead + usage.cacheWrite;
                const total = usage.inputTokens + usage.outputTokens + cached;
                return (
                  <div className="mt-1 flex items-center justify-between border-t border-l1 pt-1">
                    <span>{t("sessions.usageCacheHit")}</span>
                    <span>{`${Math.round((cached / total) * 100)}%`}</span>
                  </div>
                );
              })()}
              {usage.compactions > 0 && (
                <div className="mt-1 border-t border-l1 pt-1 text-muted-foreground/80">
                  {t("sessions.usageCompactions", { count: String(usage.compactions) })}
                </div>
              )}
            </div>
          )}
          {compact && (
            <div className="mt-1.5 space-y-1.5 border-t border-l1 pt-1.5">
              <button
                type="button"
                disabled={compact.compacting}
                onClick={compact.onCompact}
                className="flex w-full items-center justify-center gap-1.5 rounded-md border border-l2 px-2 py-1.5 text-2xs transition-fast hover:bg-hover disabled:opacity-60"
              >
                {compact.compacting ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Minimize2 className="h-3 w-3" />
                )}
                {compact.compacting
                  ? t("sessions.compactRunning")
                  : t("sessions.compactNow")}
              </button>
              <label className="flex cursor-pointer items-center justify-between text-2xs text-muted-foreground">
                <span>{t("sessions.autoCompaction")}</span>
                <input
                  type="checkbox"
                  className="h-3 w-3"
                  checked={compact.autoCompaction ?? true}
                  onChange={(e) => compact.onAutoCompactionChange(e.target.checked)}
                />
              </label>
              {compactionTriggerTokens !== null && (
                <p className="text-2xs leading-tight text-muted-foreground/70 tabular-nums">
                  {t("sessions.usageCompactionBudget", {
                    tokens: formatTokens(compactionTriggerTokens),
                    percent: String(thresholdPercent),
                  })}
                  {thresholdIsDefault && (
                    <span className="ml-1 text-muted-foreground/50">
                      {t("sessions.usageThresholdDefault", "（默认）")}
                    </span>
                  )}
                </p>
              )}
              <p className="text-2xs leading-tight text-muted-foreground/60">
                {t("sessions.compactHint")}
              </p>
            </div>
          )}
        </div>
      )}
    </span>
  );
});
