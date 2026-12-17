// v0.9.8 需求5（合并版）：会话内装备推荐卡（L2 主战场）。
// agent 在回复中输出 <JISHU-EQUIP-RECOMMEND>{json}</JISHU-EQUIP-RECOMMEND>
// 块（组套协议，目录注入见 equip-catalog.md）——message-view 解析助手文本
// 里的该块并渲染成本卡：口径小字+贴任务理由+勾选微调+一键串行安装。
//
// 硬闸（hub 侧强制，不靠 agent 自觉）：
// - 每会话推荐卡渲染上限 = 配置 session_limit（超出渲染弱化提示行）；
// - 已推未装的 ref 不再进新卡（equip_recommended 过滤）；
// - 同一张卡再画一遍不算新卡（块里的每一件都是这个会话已经推过的）：不占次数、不再记。
// 画像落盘：块 profile 字段 → task_profiles 表（L1 消费的数据源）。

import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Download, Loader2, Minus, Sparkles, X } from "lucide-react";
import { invokeCommand } from "@/hooks/use-invoke";
import { cn } from "@/lib/utils";
import {
  fetchEquipmentTags,
  fetchEquipConfig,
  fetchRecommended,
  fetchRecommendedCount,
  recordRecommended,
  saveProfile,
  type CatalogEntry,
} from "@/features/equipment/api";
import { buildCatalog } from "@/features/equipment/match";
import { fetchInstalledRefs, isInstalledRef } from "@/features/equipment/installed";
import { kindNameOf, useEquipmentRunner } from "@/features/equipment/runner";
import { InstallProgressLine } from "@/features/equipment/install-progress-line";
// v0.10.1 需求5 F1 / H3：装完出引导卡（与其他入口同一个出口）；条目旁标口径小字。
import { showGuideForRefs } from "@/features/equipment/guide-card";
import { EquipBasisNote } from "@/features/equipment/stars";
// 分段函数与载荷类型在下层（src/lib/equip-segments.ts）：搜索文本也要按同一个分段取。
// 这里再导出，既有导入方不用改。
import { extractEquipSegments, type EquipRecommendPayload } from "@/lib/equip-segments";
export { extractEquipSegments };
export type { EquipRecommendItem, EquipRecommendPayload, EquipSegment } from "@/lib/equip-segments";

/** 会话 id 供给（MessageView 提供127；TextBlock 深层消费免逐层透传）。 */
export const EquipSessionContext = createContext<string | null>(null);

interface CardRow {
  ref: string;
  reason: string;
  entry: CatalogEntry;
}

/**
 * 推荐卡本体。mount 时一次性装载数据（目录合并/已装态/硬闸判定），
 * 之后纯本地交互。安装走共享执行器（取消/重试/失败原因继承）。
 */
export const EquipRecommendCard = memo(function EquipRecommendCard({
  payload,
}: {
  payload: EquipRecommendPayload;
}) {
  const sessionId = useContext(EquipSessionContext);
  const { t } = useTranslation();
  const runner = useEquipmentRunner();
  const [phase, setPhase] = useState<"loading" | "hidden" | "limited" | "ready">("loading");
  const [rows, setRows] = useState<CardRow[]>([]);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [expandedFail, setExpandedFail] = useState<string | null>(null);
  const profileRef = useRef(payload.profile);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        // 配置闸：总开关/会话卡链路关 → 不渲染。
        const config = await fetchEquipConfig();
        if (cancelled || !config.enabled || !config.session_card) {
          setPhase("hidden");
          return;
        }
        if (!sessionId) {
          setPhase("hidden");
          return;
        }
        // 这张卡以前画过没有：块里的每一件都在「这个会话已经推过」的清单里，就是同一张卡又画了一遍
        //（这一轮结束会话重读、切走再回来、重开应用都会再画）。再画的不算新推：不占每会话的次数、不再记。
        // 修前每画一次都当成一张新卡，被自己第一次画时记下的那一笔挡掉——卡出来一下就变成「本次会话已推荐过」。
        const recommended = new Set(await fetchRecommended(sessionId));
        if (cancelled) return;
        const drawnBefore = recommended.size > 0 && payload.items.every((item) => item.ref && recommended.has(item.ref));
        if (!drawnBefore) {
          // 限次硬闸：已达每会话上限 → 弱化提示行（不再渲染完整卡）。
          const count = await fetchRecommendedCount(sessionId);
          if (cancelled) return;
          if (count >= config.session_limit) {
            setPhase("limited");
            return;
          }
        }
        // 目录合并 + 已装集（三份台账同一处归一——评审修复轮 R2 / R2-6：与市场
        // 页、输入框建议条同源）。读不到已装集时不出卡：已装态不明不推荐。
        const [curated, tagRows, installedRefs] = await Promise.all([
          invokeCommand<Array<{ id: string; kind: string; title: string; description: string; required: boolean; tags?: string[]; stars?: number }>>(
            "market_list_curated",
            { scene: null },
          ).catch(() => []),
          fetchEquipmentTags(),
          fetchInstalledRefs(),
        ]);
        if (cancelled) return;
        if (!installedRefs) {
          setPhase("hidden");
          return;
        }
        const catalog = buildCatalog(curated ?? [], tagRows);
        const byRef = new Map(catalog.map((c) => [c.ref, c]));
        // 防重复推：别的卡已经推过、还没装的 ref 不进这一张（同一张卡再画一遍不算「别的卡推过」）。
        const nextRows: CardRow[] = [];
        for (const item of payload.items) {
          if (!item.ref || isInstalledRef(installedRefs, item.ref) || (!drawnBefore && recommended.has(item.ref))) continue;
          const entry =
            byRef.get(item.ref) ??
            ({
              ref: item.ref,
              title: item.ref.replace(/^(curated:|skillhub:|pi:)/, ""),
              tags: [],
              stars: 3,
            } as CatalogEntry);
          nextRows.push({ ref: item.ref, reason: item.reason || "", entry });
        }
        if (nextRows.length === 0) {
          setPhase("hidden");
          return;
        }
        if (!drawnBefore) {
          // 记已推（限次计数+防重数据面）+ 画像落盘（L1 数据源）。
          await recordRecommended(sessionId, nextRows.map((r) => r.ref));
          const profile = profileRef.current;
          if (profile?.scene || profile?.keywords?.length) {
            await saveProfile(sessionId, profile.scene ?? "custom", (profile.keywords ?? []).slice(0, 8));
          }
        }
        if (cancelled) return;
        setRows(nextRows);
        setChecked(new Set(nextRows.map((r) => r.ref)));
        setPhase("ready");
      } catch {
        if (!cancelled) setPhase("hidden");
      }
    })();
    return () => {
      cancelled = true;
    };
    // 故意空依赖：mount 一次性装载（payload 引用稳定——块解析产物）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 安装 meta：via=会话卡链路；tags=画像关键词与理由交集（安装时机固化原料）。 */
  const metaFor = (row: CardRow) => {
    const keywords = profileRef.current?.keywords ?? [];
    const tags = keywords.filter((k) => row.reason.includes(k)).slice(0, 4);
    return { via: "recommend-card", title: row.entry.title, tags: tags.length > 0 ? tags : keywords.slice(0, 3) };
  };

  /** 还能装的选中行：勾选且本轮未落定——已成功的不重复装，失败的走「重试失败
   *  项」；「未安装」的行（取消剩余项、撞名时取消）可以再点。 */
  const pendingRefs = useMemo(() => {
    const settled = new Set(
      runner.statuses.filter((s) => s.state === "ok" || s.state === "fail").map((s) => s.ref),
    );
    return rows.filter((r) => checked.has(r.ref) && !settled.has(r.ref)).map((r) => r.ref);
  }, [rows, checked, runner.statuses]);

  // v0.10.1 需求5 F1：这一轮落定时，装成的几件出一张汇总引导卡（装了什么 /
  // 要不要配置 / 怎么用）——与其他入口同一个出口。每一轮只出一次；一件都没装成不出。
  //（钩子必须在前面的提前返回之前：下面按 phase 有几处 return。）
  const settledRun = !runner.running && runner.statuses.length > 0;
  const guideShownForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!settledRun) return;
    const installed = runner.statuses.filter((s) => s.state === "ok");
    const runKey = installed.map((s) => s.ref).join("\n");
    if (installed.length === 0 || guideShownForRef.current === runKey) return;
    guideShownForRef.current = runKey;
    void showGuideForRefs(
      installed.map((s) => {
        const row = rows.find((r) => r.ref === s.ref);
        return { ref: s.ref, title: row?.entry.title, description: row?.entry.description };
      }),
    );
    // 只在「落定」那一刻看一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settledRun]);

  if (phase === "hidden" || phase === "loading") return null;

  if (phase === "limited") {
    return (
      <div className="my-1 rounded-[8px] border border-l1 bg-[var(--tool-card-bg)] px-3 py-2 text-xs text-muted-foreground" data-equip-recommend="limited" data-no-search="">
        {t("equip.recommendAlreadyDone", "本次会话已推荐过插件，可到插件市场查看更多")}
      </div>
    );
  }

  const done = settledRun;
  const okCount = runner.statuses.filter((s) => s.state === "ok").length;
  const failed = runner.statuses.filter((s) => s.state === "fail");
  const skipped = runner.statuses.filter((s) => s.state === "skipped");

  return (
    <div
      className="my-1.5 overflow-hidden rounded-[8px] border border-primary/35 bg-[var(--tool-card-bg)] shadow-sm"
      data-equip-recommend="card"
      // 卡上的标题与理由是异步取回的另一份文字，不属于这条消息的正文：不计入搜索命中
      //（与标签占位、插件角标同一个标注；二轮评审 R3 P2-11）
      data-no-search=""
    >
      <div className="flex items-center gap-1.5 bg-primary/10 px-3 py-2">
        <Sparkles className="h-3.5 w-3.5 text-primary-ink" />
        <span className="text-xs font-semibold">{t("equip.recommendTitle", "为这个任务推荐插件")}</span>
      </div>
      <div className="space-y-1 px-3 py-2">
        {rows.map((row) => {
          const st = runner.statuses.find((s) => s.ref === row.ref);
          const isChecked = checked.has(row.ref);
          return (
            <label
              key={row.ref}
              className={cn("flex items-start gap-2 rounded-lg border px-2.5 py-2", st?.state === "ok" ? "border-l1 opacity-70" : "border-l2")}
            >
              <input
                type="checkbox"
                className="mt-0.5 h-3.5 w-3.5 accent-primary"
                checked={isChecked}
                disabled={runner.running || st?.state === "ok"}
                onChange={(e) =>
                  setChecked((prev) => {
                    const next = new Set(prev);
                    if (e.target.checked) next.add(row.ref);
                    else next.delete(row.ref);
                    return next;
                  })
                }
              />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="truncate text-xs font-medium text-foreground">{row.entry.title}</span>
                  <EquipBasisNote entry={row.entry} t={t} />
                  <span className="shrink-0 text-2xs text-muted-foreground">
                    {kindNameOf(row.ref, row.entry.kind, t)}
                  </span>
                </span>
                {row.reason && (
                  <span className="mt-0.5 block text-2xs leading-snug text-muted-foreground">{row.reason}</span>
                )}
                {st?.state === "fail" && (
                  <span className="mt-0.5 block">
                    <button
                      type="button"
                      className="text-2xs text-(--state-err-ink) underline-offset-2 hover:underline"
                      onClick={(e) => {
                        e.preventDefault();
                        setExpandedFail(expandedFail === row.ref ? null : row.ref);
                      }}
                    >
                      {t("equip.installFailedWhy", "安装失败，查看原因")}
                    </button>
                    {expandedFail === row.ref && (
                      <span className="mt-0.5 block max-h-24 overflow-y-auto break-all font-mono text-2xs text-(--state-err-ink)/80">
                        {(st.error ?? "").slice(0, 200)}
                      </span>
                    )}
                  </span>
                )}
                {/* 未安装：取消剩余项时没轮到，或撞名确认时取消——不是失败。 */}
                {st?.state === "skipped" && (
                  <span className="mt-0.5 block text-2xs text-muted-foreground">{t("equip.installSkipped", "未安装")}</span>
                )}
                {st?.state === "confirm" && (
                  <span className="mt-0.5 block text-2xs text-(--state-warn-ink)">{t("equip.installConfirm", "需确认")}</span>
                )}
                {/* 需求14：装中行显示「安装中·已用时·走到哪一步」（同一出口同一份进度）。 */}
                {st?.state === "running" && <InstallProgressLine ref={row.ref} />}
              </span>
              {st?.state === "running" && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary-ink" />}
              {st?.state === "confirm" && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-(--state-warn-ink)" />}
              {st?.state === "ok" && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--icon-success)]" />}
              {st?.state === "fail" && <X className="h-3.5 w-3.5 shrink-0 text-(--state-err-ink)" />}
              {st?.state === "skipped" && <Minus className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
            </label>
          );
        })}
        {/* ④：含技能项时的安全说明行（与单品安装披露口径对齐）。 */}
        {runner.hasSkill && !done && (
          <p className="px-0.5 text-2xs text-muted-foreground/80">
            {t("equip.skillSafetyNote", "技能项将安装到本地技能目录，安装时会校验完整性与路径安全")}
          </p>
        )}
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-l1 px-3 py-2">
        {done ? (
          <span className="text-xs text-muted-foreground">
            {skipped.length > 0
              ? t("equip.installDoneSkipped", {
                  defaultValue: "安装完成：成功 {{ok}} 项、失败 {{fail}} 项、未安装 {{skip}} 项",
                  ok: okCount,
                  fail: failed.length,
                  skip: skipped.length,
                })
              : t("equip.installDone", { defaultValue: "安装完成：成功 {{ok}} 项、失败 {{fail}} 项", ok: okCount, fail: failed.length })}
          </span>
        ) : (
          <span className="text-2xs text-muted-foreground">
            {t("equip.recommendHint", "取消勾选可跳过不需要的插件")}
          </span>
        )}
        <span className="flex items-center gap-1.5">
          {runner.running ? (
            <button
              type="button"
              className="rounded-md border border-l2 px-2 py-1 text-2xs text-muted-foreground hover:text-foreground"
              onClick={() => runner.cancel()}
            >
              {t("equip.cancelRemaining", "取消剩余项")}
            </button>
          ) : (
            failed.length > 0 && (
              <button
                type="button"
                className="rounded-md border border-l2 px-2 py-1 text-2xs hover:bg-hover"
                onClick={() => runner.retryFailed()}
              >
                {t("equip.retryFailed", "重试失败项")}
              </button>
            )
          )}
          {/* 运行中不出安装按钮：点了会对同一批件并行再装一轮（评审修复轮 R2 / M-3）。 */}
          {!runner.running && pendingRefs.length > 0 && (
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-2xs font-medium text-primary-foreground disabled:opacity-50"
              onClick={() => {
                const items = rows.filter((r) => pendingRefs.includes(r.ref)).map((r) => ({ ref: r.ref, meta: metaFor(r) }));
                if (items.length > 0) runner.run(items);
              }}
            >
              <Download className="h-3 w-3" />
              {t("equip.installSelected", { defaultValue: "安装选中项 ({{n}})", n: pendingRefs.length })}
            </button>
          )}
        </span>
      </div>
      {/* 执行器的撞名确认卡（与市场页同一组件、同一份文案）。 */}
      {runner.conflictDialogNode}
    </div>
  );
});
