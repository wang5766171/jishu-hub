/**
 * 一张插件卡的渲染（v0.10.1 需求1 B4-2：从 PluginsPage 的 renderCard 拆出来，只搬位置、不改行为）。
 * 原来是组件里的闭包；它要用到的页面状态、动作和几个设置函数从这里显式传进来（deps）。
 * 函数体原样搬过来，没有改成组件（里面没有 hook；调用处仍在清单的 map 里）。
 */
import type { Dispatch, SetStateAction } from "react";
import type { useTranslation } from "react-i18next";
import { AgentLogo } from "@/agents";
import type { AgentStatus } from "@/agents/types";
import { PluginIcon } from "@/components/ui/icon-picker";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import type { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { cn } from "@/lib/utils";
import { Download, Info, LayoutDashboard, Lightbulb, Loader2, Pencil, RefreshCw, Settings2, Trash2 } from "lucide-react";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";
// v0.10.1 需求5 F2：官方件的「怎么用」点了再打开装后引导卡（与其他入口同一个出口）。
import { showInstallGuide } from "@/features/equipment/guide-card";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { generalizeEngineCodename } from "../engine-codename";
import { type useMarketUpdates, type SkillUpdateStatus } from "../plugin-market-updates";
import { MountFaces } from "./mount-faces";
import {
  type ExtGuiDep,
  type ImplKind,
  type PluginCategory,
  type PluginDescriptor,
  FORM_BADGE,
  HUB_SHIPPED_EXTRA,
  IDENTITY_BADGE,
  IMPL_BADGE,
  SOURCE_BADGE,
  formOf,
  identityOf,
  localizedPluginText,
  pluginDisplayName,
  sessionTextKeysOf,
  sourceOf,
} from "./model";

/** 这张卡的渲染要用到的页面状态、动作和设置函数（30 项——拆之前它直接闭包着这些）。 */
export interface PluginCardDeps {
  t: ReturnType<typeof useTranslation>["t"];
  tr: (key: string, fallback: string) => string;
  agents: AgentStatus[];
  busyIds: Set<string>;
  installingIds: Set<string>;
  spotlightId: string | null;
  pendingIds: Set<string>;
  skillLedger: Record<string, string>;
  /** 需求22 确认90：「启用前就在」的技能副本分布（卡上「副本是你自己放的」提示）。 */
  skillPreexisting?: Array<{ dir_name: string; agents: string[] }>;
  mcpHealth: Record<string, { status: string; error: string | null }>;
  pluginDeps: Map<string, ExtGuiDep[]>;
  batchUpdates: ReturnType<typeof useMarketUpdates>;
  skillUpdates: SkillUpdateStatus[] | null;
  checkingUpdates: boolean;
  updateBusy: string | null;
  implOfCard: (p: PluginDescriptor) => ImplKind | null;
  handleToggle: (plugin: PluginDescriptor, enabled: boolean) => void;
  handleRemove: (plugin: PluginDescriptor) => void;
  handleInstall: (plugin: PluginDescriptor, status: AgentStatus) => void;
  withBusy: (id: string, action: () => Promise<void>) => Promise<void>;
  mergeSkillUpdate: (status: SkillUpdateStatus) => void;
  refresh: () => Promise<void>;
  alertDialog: ReturnType<typeof useConfirmDialog>["alert"];
  confirmDialog: ReturnType<typeof useConfirmDialog>["confirm"];
  setActiveTab: (tab: PluginCategory) => void;
  setSearch: (value: string) => void;
  setCreateOpen: (open: boolean) => void;
  setEditPluginId: (id: string | null) => void;
  setDetailTab: (tab: "info" | "settings" | "source") => void;
  setDetailTarget: (target: PluginDescriptor | null) => void;
  setPanelTarget: (target: PluginDescriptor | null) => void;
  setPanelOutputs: Dispatch<SetStateAction<Record<number, string>>>;
  setUpdateBusy: Dispatch<SetStateAction<string | null>>;
  /** v0.10.1 需求5 F2：官方件的「怎么用」（插件 id → 引导卡要的那一行）。给了才出「怎么用」按钮。 */
  usageHints?: Map<string, UsageHintEntry>;
}

/** 官方件的「怎么用」资料（取自精选清单）。 */
export interface UsageHintEntry {
  title: string;
  description: string;
  usageHint?: string;
  kind: "plugin" | "extension" | "composed";
}

export function renderPluginCard(plugin: PluginDescriptor, deps: PluginCardDeps) {
  const {
    t, tr, agents, busyIds, installingIds, spotlightId, pendingIds, skillLedger, skillPreexisting, mcpHealth, pluginDeps,
    batchUpdates, skillUpdates, checkingUpdates, updateBusy, implOfCard,
    handleToggle, handleRemove, handleInstall, withBusy, mergeSkillUpdate, refresh,
    alertDialog, confirmDialog, setActiveTab, setSearch, setCreateOpen, setEditPluginId,
    setDetailTab, setDetailTarget, setPanelTarget, setPanelOutputs, setUpdateBusy, usageHints,
  } = deps;
  const busy = busyIds.has(plugin.id);
  const installing = installingIds.has(plugin.id);
  // 需求5：健康状态 join（内置与 manifest 插件的安装检测承接）。
  const status = agents.find((a) => a.id === plugin.id);
  const installed = status?.health?.installed ?? null;
  const cliVersion = status?.health?.version ?? null;
  // 系统件和随包补充表里的件不给「编辑文件 / 卸载」：清单每次启动都补回来，卸载还会顺手清掉
  // 停用标记（收口批 评审 R-D P1-4）。
  const canRemove = !plugin.system && !HUB_SHIPPED_EXTRA.has(plugin.id);
  const textKeys = sessionTextKeysOf(plugin);
  const localized = plugin.kind === "session" ? {} : localizedPluginText(plugin);
  const cardName = pluginDisplayName(plugin, t);
      return (
        <div
          key={plugin.id}
          data-plugin-card={plugin.id}
          className={cn(
            "flex flex-col gap-1.5 rounded-lg border border-l2 bg-background p-3 transition-colors hover:border-border",
            spotlightId === plugin.id && "ring-2 ring-primary animate-pulse"
          )}
        >
          {/* 首行：图标 + 名称 + 开关（workbuddy 卡头形态）。 */}
          <div className="flex items-center gap-2">
            {plugin.kind === 'builtin' ? (
              <AgentLogo agentId={plugin.id} size={26} />
            ) : (
              <PluginIcon icon={plugin.icon} size={26} />
            )}
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium" title={cardName}>
              {cardName}
            </span>
            {plugin.core ? (
              <span className="text-2xs text-muted-foreground/60">—</span>
            ) : (
              <Switch
                checked={plugin.enabled}
                disabled={busy}
                onCheckedChange={(checked) => handleToggle(plugin, checked)}
                aria-label={tr("plugins.toggle", "启用/禁用")}
              />
            )}
          </div>
          {/* 徽章行：状态收敛（禁用显眼、其余轻量；核心引擎类目内不再重复徽章）。 */}
          <div className="flex min-h-[16px] flex-wrap items-center gap-1">
            {!plugin.enabled && !plugin.core && (
              <Badge variant="outline" className="px-1 py-0 text-2xs text-muted-foreground">
                {tr("plugins.disabledBadge", "已禁用")}
              </Badge>
            )}
            {/* 需求14 M4（G8 状态统一）：待确认安装一等徽标（红色角标引导——
                卡片直达确认动作，不必等 app 级模态轮询弹出）。 */}
            {pendingIds.has(plugin.id) && (
              <Badge variant="outline" className="border-l3 px-1 py-0 text-2xs text-(--state-warn-ink)">
                {tr("plugins.pendingBadge", "待确认")}
              </Badge>
            )}
            {/* v0.9.7 需求3 标签体系（十轮立三类 → 十八轮裁决 2026-11-15
                定四类拆分）：核心引擎专属徽章 → 来源（内置/自建/市场安装，
                从实现摘出独立成维）→ 实现方式（配置/混合；核心引擎卡无此
                维度不硬凑）→ 插件形态（显式声明优先/挂载位推导/无 UI 兜底）。 */}
            {identityOf(plugin, !!skillLedger[plugin.id]) === "core" && (() => {
              const identity = IDENTITY_BADGE.core;
              return (
                <Badge variant="outline" className={cn("px-1 py-0 text-2xs", identity.cls)}>
                  {tr(identity.key, identity.fallback)}
                </Badge>
              );
            })()}
            {(() => {
              const src = SOURCE_BADGE[sourceOf(plugin, !!skillLedger[plugin.id])];
              return (
                <Badge variant="outline" className={cn("px-1 py-0 text-2xs", src.cls)}>
                  {tr(src.key, src.fallback)}
                </Badge>
              );
            })()}
            {(() => {
              // 十八轮裁决：实现=纯实现语义（涉及代码即混合实现）；
              // implKindOf 对核心引擎卡返回 null——不标徽章不参与实现筛选。
              const impl = implOfCard(plugin);
              if (!impl) return null;
              const b = IMPL_BADGE[impl];
              return (
                <Badge variant="outline" className={cn("px-1 py-0 text-2xs", b.cls)}>
                  {tr(b.key, b.fallback)}
                </Badge>
              );
            })()}
            {(() => {
              const f = FORM_BADGE[formOf(plugin)];
              return (
                <Badge variant="outline" className="border-l2 px-1 py-0 text-2xs text-muted-foreground">
                  {tr(f.key, f.fallback)}
                </Badge>
              );
            })()}
            {plugin.has_mcp && (
              <Badge variant="outline" className="px-1 py-0 text-2xs">
                {tr("plugins.mcpBadge", "MCP")}
              </Badge>
            )}
            {plugin.has_mcp && mcpHealth[plugin.id] && (
              <span
                className="inline-flex items-center gap-1 text-2xs text-muted-foreground"
                title={mcpHealth[plugin.id].error ?? undefined}
              >
                <span
                  className={cn(
                    "inline-block size-1.5 rounded-full",
                    mcpHealth[plugin.id].status === "connected" ? "bg-(--state-ok)" : "bg-(--state-warn)",
                  )}
                />
                {mcpHealth[plugin.id].status === "connected"
                  ? tr("plugins.mcpConnected", "已连接")
                  : tr("plugins.mcpConnecting", "启动中·稍后自动恢复")}
              </span>
            )}
            {(() => {
              // 需求4 D4-8b：级联停用/手动覆盖呈现（登记簿 deps 驱动）。
              const deps = pluginDeps.get(plugin.id);
              if (!deps || deps.length === 0) return null;
              const stopped = deps.filter((d) => d.state === "disabled" || d.state === "missing");
              if (stopped.length === 0) return null;
              return (
                <Badge variant="outline" className="border-l3 px-1 py-0 text-2xs text-(--state-warn-ink)">
                  {!plugin.enabled
                    ? tr("market.cascadeDisabledTag", "因数据来源停用而停用")
                    : tr("market.manualOverrideWarn", "数据来源已停用（当前为手动启用）")}
                </Badge>
              );
            })()}
            {plugin.kind === "session" && <MountFaces pluginId={plugin.id} primary={formOf(plugin)} />}
          </div>
          {/* 需求4 D4-8b：基于行——适配件的数据来源（点击跳扩展包 tab 并以
              名称搜索定位）；空态守卫=无 deps 记录不露行。 */}
          {(() => {
            const deps = pluginDeps.get(plugin.id);
            if (!deps || deps.length === 0) return null;
            return (
              <div className="flex flex-wrap items-center gap-1 text-2xs text-muted-foreground/80">
                <span className="shrink-0">{tr("market.basedOnLabel", "基于")}</span>
                {deps.map((d) => (
                  <button
                    key={d.pkg_key}
                    type="button"
                    className={cn(
                      "max-w-[130px] truncate underline decoration-dotted underline-offset-2 hover:text-foreground",
                      (d.state === "disabled" || d.state === "missing") && "text-(--state-warn-ink)",
                    )}
                    title={d.pkg_key}
                    onClick={() => {
                      setActiveTab("extension");
                      setSearch(d.display);
                    }}
                  >
                    {d.display}
                  </button>
                ))}
              </div>
            );
          })()}
          {/* 说明（v0.9.3 需求11 用户裁决：中文说明取代 id/版本显示；编码与
           * 版本等运维信息收进 title 悬停）。来源链：session → i18n →
           * Rust description（[tool]/[skill] 首句或内置对照表）→ 类型兜底。
           * 说明只显示两行；被截断时全文在 title 里（v0.10.1 字号下限提到 11px 后更容易截断）。 */}
          {(() => {
            const description =
              plugin.kind === "session"
                ? tr(textKeys.description, textKeys.fallbackDescription)
                : localized.description
                  ? localized.description
                  : plugin.description
                    ? generalizeEngineCodename(plugin.description)
                    : tr(
                      plugin.kind === "builtin"
                        ? "plugins.descFallbackBuiltin"
                        : plugin.kind === "manifest"
                          ? "plugins.descFallbackManifest"
                          : "plugins.descFallbackTool",
                      plugin.kind === "builtin"
                        ? "内置智能体适配器"
                        : plugin.kind === "manifest"
                          ? "manifest 声明的自定义智能体"
                          : "自定义能力插件",
                    );
            return (
              <div
                className="line-clamp-2 min-h-[26px] text-2xs leading-[13px] text-muted-foreground/80"
                title={[
                  description,
                  plugin.id,
                  plugin.version ? `v${plugin.version}` : "",
                  installed != null
                    ? installed
                      ? `${tr("plugins.installed", "已安装")}${cliVersion ? ` v${cliVersion}` : ""}`
                      : tr("plugins.notInstalled", "未安装")
                    : "",
                  plugin.source_path ?? "",
                  !installed && status?.install_hint ? status.install_hint : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              >
                {description}
              </div>
            );
          })()}
          {/* 需求22 确认90：启用前就在的副本——「副本是你自己放的，禁用后还在」
           * （分布明细悬停可见；只在有记录的卡上露）。 */}
          {(() => {
            const mine = (skillPreexisting ?? []).filter(
              (c) => c.dir_name === plugin.id || c.dir_name.startsWith(`${plugin.id}__`),
            );
            const agentCount = new Set(mine.flatMap((c) => c.agents)).size;
            if (agentCount === 0) return null;
            return (
              <div
                className="text-2xs leading-snug text-muted-foreground/80"
                title={t("plugins.skillPreexistingCopiesTitle", "副本位置：{{agents}}", { agents: [...new Set(mine.flatMap((c) => c.agents))].join("、") })}
                data-skill-preexisting={plugin.id}
              >
                {t("plugins.skillPreexistingCopies", "这个技能在 {{n}} 处的副本是你自己放的，禁用插件后还在", { n: agentCount })}
              </div>
            );
          })()}
          {/* 动作行：安装 / 面板 / 详情 / 编辑 / 卸载 / 加载中。v0.9.3
              需求12 返工：详情（全插件）与设置编辑（有配置面的会话插件）
              图标钮直达模态。 */}
          <div className="mt-auto flex items-center gap-1 pt-0.5">
            {(busy || installing) && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
            {status && !installed && (status.native_install_command || status.install_hint) && (
              <Button
                variant="outline"
                size="sm"
                className="h-6 px-1.5 text-2xs"
                disabled={busy || installing}
                onClick={() => handleInstall(plugin, status)}
              >
                <Download className="h-3 w-3" />
                <span className="ml-0.5">{tr("env.install", "安装")}</span>
              </Button>
            )}
            {plugin.has_panel && (
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-1.5 text-2xs"
                onClick={() => {
                  setPanelTarget(plugin);
                  setPanelOutputs({});
                }}
              >
                <LayoutDashboard className="h-3 w-3" />
                <span className="ml-0.5">{tr("plugins.panelButton", "面板")}</span>
              </Button>
            )}
            {/* v0.10.1 需求5 F2：官方件的「怎么用」——引导卡关掉以后在这里回看。 */}
            {usageHints?.get(plugin.id) && (
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-1.5 text-2xs"
                data-plugin-howto={plugin.id}
                onClick={() => {
                  const entry = usageHints.get(plugin.id)!;
                  showInstallGuide([
                    { title: entry.title, kind: entry.kind, description: entry.description, usageHint: entry.usageHint },
                  ]);
                }}
              >
                <Lightbulb className="h-3 w-3" />
                <span className="ml-0.5">{tr("plugins.howToUse", "怎么用")}</span>
              </Button>
            )}
            <span className="flex-1" />
            {/* v0.9.7 需求3 十三轮：市场技能单卡检查更新（恢复——市场已装
                子页并入统一页时丢失）+检出新版时的更新按钮；与全部检查联动
                （全局检查每卡转圈，单查结果并入全局更新状态）。 */}
            {(() => {
              if (!skillLedger[plugin.id]) return null;
              const upd = skillUpdates?.find((u) => u.slug === plugin.id);
              const busyCard = updateBusy === plugin.id || batchUpdates.skillRunning;
              return (
                <>
                  {upd?.has_update && (
                    <Button
                      size="sm"
                      className="h-6 px-2 text-2xs"
                      disabled={busyCard}
                      onClick={() =>
                        void (async () => {
                          setUpdateBusy(plugin.id);
                          try {
                            await invokeCommand("skillhub_update", { slugs: [plugin.id] });
                            const status = await invokeCommand<SkillUpdateStatus>(
                              "skillhub_check_update",
                              { slug: plugin.id },
                            );
                            mergeSkillUpdate(status);
                            await refresh();
                          } catch (e) {
                            devLog("plugin", "skillhub_update failed:", e);
                            void alertDialog({ title: tr("plugins.actionFailed", "操作失败"), description: String(e) });
                          } finally {
                            // 第三轮评审修复：compare-and-clear——单值 busy 被
                            // 后发起的操作覆盖时，先完成者不得清掉后者的忙态
                            //（修前 finally 无条件置 null，另一卡 spinner 提前
                            // 消失且按钮解锁，可重复触发并发更新）。
                            setUpdateBusy((prev) => (prev === plugin.id ? null : prev));
                          }
                        })()
                      }
                    >
                      {busyCard ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
                      <span className="ml-0.5">{tr("market.updateOne", "更新")} v{upd.latest}</span>
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-2xs"
                    disabled={busyCard || checkingUpdates}
                    onClick={() =>
                      void (async () => {
                        setUpdateBusy(plugin.id);
                        try {
                          const status = await invokeCommand<SkillUpdateStatus>("skillhub_check_update", {
                            slug: plugin.id,
                          });
                          mergeSkillUpdate(status);
                        } catch (e) {
                          devLog("plugin", "skillhub_check_update failed:", e);
                          void alertDialog({ title: tr("plugins.actionFailed", "操作失败"), description: String(e) });
                        } finally {
                          setUpdateBusy((prev) => (prev === plugin.id ? null : prev));
                        }
                      })()
                    }
                  >
                    {busyCard || checkingUpdates ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3 w-3" />
                    )}
                    <span className="ml-0.5">{tr("market.checkUpdate", "检查更新")}</span>
                  </Button>
                </>
              );
            })()}
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              aria-label={tr("plugins.viewDetails", "详情")}
              title={tr("plugins.viewDetails", "详情")}
              onClick={() => {
                setDetailTab("info");
                setDetailTarget(plugin);
              }}
            >
              <Info className="h-3 w-3" />
            </Button>
            {plugin.kind === "session" &&
              listSessionPlugins().find((p) => p.id === plugin.id)?.configSchema && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6"
                  aria-label={tr("plugins.editSettings", "设置")}
                  title={tr("plugins.editSettings", "设置")}
                  onClick={() => {
                    setDetailTab("settings");
                    setDetailTarget(plugin);
                  }}
                >
                  <Settings2 className="h-3 w-3" />
                </Button>
              )}
            {/* v0.9.0 需求1 二期：系统插件隐藏编辑/卸载（随包分发、启动
             * 幂等重部署——编辑会被覆盖，卸载是无操作）。
             * 需求14 M4（G9 全类型可编辑）：组合/混合件编辑铅笔直达详情
             * 「源码」tab（可编辑保存）；A 家族维持表单向导编辑模式。
             * v0.10.0 收口批（评审 R-D P1-4）：随包补充表里的件同样不给——「HTML 预览」
             * 的清单每次启动补回来，卸载还会顺手清掉停用标记，等于把用户刚关掉的它悄悄打开
             * （后端 plugin_remove 也拒；这里是不给它露出来）。 */}
            {canRemove && (plugin.kind === "manifest" || plugin.kind === "tool") && (
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6"
                disabled={busy}
                aria-label={tr("plugins.edit", "编辑")}
                onClick={() => {
                  setCreateOpen(false);
                  setEditPluginId(plugin.id);
                }}
              >
                <Pencil className="h-3 w-3" />
              </Button>
            )}
            {!plugin.system && plugin.kind === "session" && (
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6"
                disabled={busy}
                aria-label={tr("plugins.editSource", "编辑源码")}
                title={tr("plugins.editSource", "编辑源码")}
                onClick={() => {
                  setDetailTab("source");
                  setDetailTarget(plugin);
                }}
              >
                <Pencil className="h-3 w-3" />
              </Button>
            )}
            {canRemove && (plugin.composed || plugin.kind === "manifest" || plugin.kind === "tool") ? (
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-(--state-err-ink) hover:text-(--state-err-ink)"
                disabled={busy}
                aria-label={tr("plugins.remove", "卸载")}
                onClick={() => {
                  if (plugin.composed) {
                    // 用户实测补修（2026-11-15）：补确认弹窗——修前组合件
                    // 卸载静默直删（「点击没反应」观感），与 A 家族
                    // handleRemove 的 destructive 确认交互对齐；失败显性
                    // 弹窗（修前只 console.warn）。
                    // 第四轮评审修复：①包进 withBusy（与 A 家族对齐——
                    // 慢删除期间按钮灰化防重复触发，refresh/错误弹窗复用
                    // 同链）；②删除后清 detailTarget（修前详情面板残留
                    // 已删插件信息）。
                    void (async () => {
                      const ok = await confirmDialog({
                        title: t("plugins.removeTitle", { name: pluginDisplayName(plugin, t) }),
                        description: t("plugins.removeDesc"),
                        confirmText: t("plugins.removeConfirm"),
                        variant: "destructive",
                      });
                      if (!ok) return;
                      await withBusy(plugin.id, async () => {
                        await invokeCommand("composed_plugin_delete", { id: plugin.id });
                        setDetailTarget(null);
                      });
                    })();
                    return;
                  }
                  handleRemove(plugin);
                }}
              >
                <Trash2 className="h-3 w-3" />
              </Button>
            ) : null}
          </div>
        </div>
      );
}
