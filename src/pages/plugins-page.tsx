import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { invokeCommand } from "@/hooks/use-invoke";
import { NativeMcpSection } from "./native-mcp-section";
import { useAgent } from "@/agents";
import { Button } from "@/components/ui/button";
import { SectionHeaderRow } from "@/components/ui/section-header-row";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { AlertCircle, Loader2, Plus, RefreshCw } from "lucide-react";
import { PluginCreateDialog } from "./plugin-create-dialog";
import { PluginDetailModal, type DrawerPluginInfo } from "./plugin-detail-modal";
import { PluginComposeDialog } from "./plugin-compose-dialog";
// 3b（v0.9.5 需求1）：混合插件可视化向导（编辑器 + 预览 + API 参考）。
import { PluginHybridWizard } from "./plugin-hybrid-wizard";
// 3c（v0.9.5 需求1）：流水线向导（列表式阶段编排器）。
import { PluginPipelineWizard } from "./plugin-pipeline-wizard";
// 需求14 补齐：主题可视化向导。
import { PluginThemeWizard } from "./plugin-theme-wizard";
// 3a-1（v0.9.5 需求1，原需求26）：统一创建入口——类型选择卡片页分流。
import { PluginCreateEntry } from "./plugin-create-entry";
// v0.9.7 需求3 C2：插件市场面板（精选/扩展生态/技能市场三源一套交互）。
import { PluginMarketPanel } from "./plugin-market";
import { useMarketUpdates, type ExtensionUpdateStatus, type SkillUpdateStatus } from "./plugin-market-updates";
import { isMarketUpdated, subscribeMarketUpdate } from "@/lib/market-update-signal";
import { onPluginCenterOpen, onPluginCenterExtensionOpen, takePendingPluginCenterTarget, takePendingPluginCenterExtension, type PluginCenterTarget } from "@/lib/plugin-center-nav";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { composedVersion, subscribeComposed } from "@/features/session-kernel/capabilities/composition/loader";
import { FileCode2 } from "lucide-react";
import type { PluginDescriptor, PluginCategory, ImplKind, FormValue, PendingInstall, ExtDetailMeta, SourceValue } from "./plugins-page/model";
import { NPM_SOURCE_RE, adaptedAgentsOf, categoryOf, implKindOf, localizedPluginText, pluginDisplayName, formOf, sourceOf, PLUGIN_CATEGORIES } from "./plugins-page/model";
import { usePluginCenterData } from "./plugins-page/use-plugin-center-data";
import { usePluginCenterActions } from "./plugins-page/use-plugin-center-actions";
import { renderPluginCard, type UsageHintEntry } from "./plugins-page/plugin-card";
import { renderExtCards as renderExtCardsImpl } from "./plugins-page/ext-cards";
import { BuiltinHealthBanner } from "./plugins-page/builtin-health-banner";
import { renderUpdateBar } from "./plugins-page/update-bar";
import { renderFilterToolbar } from "./plugins-page/filter-toolbar";
import { renderPendingInstalls } from "./plugins-page/pending-installs";
import { renderExtLoading, renderExtUnreadable, renderPluginListUnreadable, renderSkillUnreadable } from "./plugins-page/tab-notices";
import { renderExtDetailDialog } from "./plugins-page/ext-detail-dialog";
import { renderPluginPanelDialog, usePluginPanel } from "./plugins-page/plugin-panel";
import { DevLogCard } from "./plugins-page/dev-log-card";
import { SkeletonCards } from "@/components/ui/skeleton-blocks";
export { localizedPluginText, pluginDisplayName } from "./plugins-page/model";


/** 插件中心页。数据源 plugin_list（统一插件模型），
 * 启停/卸载/重载均热生效（后端重建 registry，无需重启应用）。
 * 承接原环境检测页的智能体安装检测（未安装展示安装命令与
 * 一键安装；核心引擎仍走环境检测页）。 */
export function PluginsPage({
  onLaunchDescribe,
  onNavigateConfig,
}: {
  /** v0.9.7 需求3 C1：描述需求 → 跳会话页预填创作指令（app 层经
   * pluginCreateLaunch state 承接）。 */
  onLaunchDescribe?: (text: string) => void;
  /** v0.9.8 需求4：市场装后引导卡「需要配置」一键到配置位（Manage 层
   * navigateToAgentModels 通道复用）。 */
  onNavigateConfig?: () => void;
} = {}) {
  const { t } = useTranslation();
  const { alert: alertDialog, confirm: confirmDialog, dialogNode } = useConfirmDialog();
  // v0.9.3 需求13：组合清单异步装载完成后重算卡片（⚙ 设置钮/描述依赖前端描述符）。
  useSyncExternalStore(subscribeComposed, composedVersion, () => 0);
  const { agents, refreshHealth } = useAgent();
  // 数据面（清单 / 健康 / 已装扩展 / 技能台账 / 登记簿）在 usePluginCenterData 里；下面只留筛选和渲染。
  const {
    result, loading, setLoading, listUnreadable, mcpHealth, setExtInstalled, extInstalledUnreadable, setExtInstalledUnreadable,
    extInstalledLoaded,
    extVersions, setExtVersions, extPins, skillLedger, setSkillLedger, skillLedgerUnreadable, setSkillLedgerUnreadable,
    skillPreexisting, piindexMeta, extGui, pluginDeps, refresh, refreshExtGui, extSources,
  } = usePluginCenterData();
  // 动作层（开关 / 卸载 / 导入扩展 / 重新加载 / 安装）在 usePluginCenterActions 里（B4-2 拆出来的，只搬位置）。
  const {
    busyIds, installingIds, withBusy, handleToggle, handleRemove, handleImportExtension, handleReload, handleInstall,
  } = usePluginCenterActions({ t, alertDialog, confirmDialog, refresh, refreshExtGui, setLoading, refreshHealth, pluginDeps });
  const [createOpen, setCreateOpen] = useState(false);
  // 编辑模式目标（GUI 反馈：新增插件无法编辑）：manifest 插件可改表单覆盖写回。
  const [editPluginId, setEditPluginId] = useState<string | null>(null);
  // v0.9.3 需求12 P1（交互返工）：卡片显式按钮进入详情/编辑模态
  //（用户裁决：不点卡片弹出；编辑按钮直落设置 tab）。
  const [detailTarget, setDetailTarget] = useState<PluginDescriptor | null>(null);
  // v0.9.3 需求13 C3：新建组合插件向导。
  const [composeOpen, setComposeOpen] = useState(false);
  // 3a-1（v0.9.5 需求1）：统一创建入口（类型选择卡片页）。
  const [entryOpen, setEntryOpen] = useState(false);
  // 3b：混合插件向导。
  const [hybridOpen, setHybridOpen] = useState(false);
  // 批次6：创建入口业务形态 → 混合向导挂载预选。
  const [hybridPresetMount, setHybridPresetMount] = useState<"dock-panel" | "rail-widget" | "sidebar-panel" | "composer-trailing" | undefined>(undefined);
  // 3c：流水线向导。
  const [pipelineOpen, setPipelineOpen] = useState(false);
  // 需求14 补齐：主题向导。
  const [themeWizardOpen, setThemeWizardOpen] = useState(false);
  const [detailTab, setDetailTab] = useState<"info" | "settings" | "source">("info");
  // 声明式面板（弹窗开着的是哪件 / 每条的输出 / 正在执行哪一条 / 执行函数）在 plugin-panel.tsx 的 usePluginPanel 里。
  const panel = usePluginPanel();

  const [extUpdates, setExtUpdates] = useState<ExtensionUpdateStatus[] | null>(null);
  const [skillUpdates, setSkillUpdates] = useState<SkillUpdateStatus[] | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updateBusy, setUpdateBusy] = useState<string | null>(null);
  const batchUpdates = useMarketUpdates();

  // v0.10.1 需求5 F2：官方件的「怎么用」——取自精选清单，读一次；已装的官方件卡
  // 上有「怎么用」按钮，点了再打开装后引导卡（引导卡关掉以后在这里回看）。
  const [usageHints, setUsageHints] = useState<Map<string, UsageHintEntry>>(new Map());
  useEffect(() => {
    let cancelled = false;
    void invokeCommand<Array<{ id: string; kind: string; title: string; description: string; usage_hint?: string }>>(
      "market_list_curated",
      { scene: null },
    )
      .then((entries) => {
        if (cancelled || !Array.isArray(entries)) return;
        const map = new Map<string, UsageHintEntry>();
        for (const entry of entries) {
          const kind: UsageHintEntry["kind"] =
            entry.kind === "pi-package" ? "extension" : entry.kind === "composed" || entry.kind === "composed-theme" ? "composed" : "plugin";
          map.set(entry.id, { title: entry.title, description: entry.description, usageHint: entry.usage_hint, kind });
        }
        setUsageHints(map);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);


  /** 依赖某个扩展的界面插件，在提示里怎么称呼：有登记名用登记名，没有就用它的 id。 */
  const adapterNameOf = useCallback(
    (id: string) => {
      const found = result?.plugins.find((p) => p.id === id);
      return found ? pluginDisplayName(found, t) : id;
    },
    [result, t],
  );
  /** 适配件名点击 → 跳到该插件所在分类 tab 并聚光（复用 spotlight 事件）。 */
  const jumpToPlugin = useCallback((id: string) => {
    const hit = result?.plugins.find((p) => p.id === id);
    if (hit) {
      setSearch("");
      setActiveTab(categoryOf(hit));
    }
    window.dispatchEvent(new CustomEvent("jishu:plugin-spotlight", { detail: { id } }));
  }, [result]);
  /** 实现徽章/筛选判定（十八轮：市场感知移除——「市场安装」归来源维度
   * sourceOf；实现=纯实现语义，核心引擎卡返回 null 不参与）。 */
  const implOfCard = (p: PluginDescriptor): ImplKind | null => implKindOf(p);
  /** 单卡检查更新结果并入全局更新状态（十二轮裁决：全部检查与单独检查
   * 联动——单查结果即时反映到版本箭头/全部更新按钮可见性）。 */
  const mergeExtUpdate = (status: ExtensionUpdateStatus) =>
    setExtUpdates((prev) =>
      prev?.some((u) => u.package === status.package)
        ? prev.map((u) => (u.package === status.package ? status : u))
        : [...(prev ?? []), status],
    );
  const mergeSkillUpdate = (status: SkillUpdateStatus) =>
    setSkillUpdates((prev) =>
      prev?.some((u) => u.slug === status.slug)
        ? prev.map((u) => (u.slug === status.slug ? status : u))
        : [...(prev ?? []), status],
    );
  const [extDetailMeta, setExtDetailMeta] = useState<ExtDetailMeta | null>(null);
  // v0.10.3 需求9（确认40）：刚拨过开关的那张卡提示「下一句生效」——关 / 开只改
  // 磁盘上的登记与预热池，正在跑的会话不打断，下一句发送按启动签名漂移回收重拉。
  const [extToggleNotice, setExtToggleNotice] = useState<string | null>(null);


  // 需求25：混合插件加载失败自动回滚 → plugins-changed 广播 → 插件中心


  const tr = (key: string, fallback: string) => (t(key) === key ? fallback : t(key));

  // 分类用横向 tab（不用折叠分区），记忆最后选择。
  // v0.9.7 五类化：旧八类存量记忆值直接回落默认「core」。
  const TAB_KEY = "plugins-center-tab";
  const [activeTab, setActiveTab] = useState<PluginCategory>(() => {
    const saved = localStorage.getItem(TAB_KEY);
    return PLUGIN_CATEGORIES.some((c) => c.key === saved) ? (saved as PluginCategory) : "core";
  });
  const switchTab = (key: PluginCategory) => {
    setActiveTab(key);
    try {
      localStorage.setItem(TAB_KEY, key);
    } catch {
      // 存储不可用时仅本次会话生效
    }
  };
  // 批次2：实现维度筛选（与业务 tab 正交——双视角管理，v3 双维度设计）。
  // v0.9.7 需求3 二版（2026-11-14 裁决「检索标签对应」）：实现筛选与实现
  // 徽章一一对应。十八轮：实现回归纯语义（配置/混合；code 当前无产出件
  // 不放 chip），「内置/市场安装」chip 移除（归来源组）。
  type ImplFilter = ImplKind | "all";
  const [implFilter, setImplFilter] = useState<ImplFilter>("all");
  // 十八轮裁决（2026-11-15）：来源筛选——内置/自建/市场安装（「这种属于
  // 来源」），新增组排在实现后面、形态前面；与来源徽章一一对应。
  const [sourceFilter, setSourceFilter] = useState<SourceValue | "all">("all");
  // v0.9.7 需求3 十六轮（用户裁决）：形态筛选——九类挂载位+两兜底全量，
  // 与形态徽章一一对应（五值合并口径作废）。
  const [formFilter, setFormFilter] = useState<FormValue | "all">("all");
  // 十七轮：各筛选维度均「全部」才显示不参与筛选的专属区块（开发日志
  // 虚拟卡/原生 MCP 区/扩展包卡）——它们无形态/实现/来源徽章（与「筛选
  // 与徽章一一对应」裁决一致），筛选激活时挂着不动会被误读为命中。
  const filtersIdle = implFilter === "all" && sourceFilter === "all" && formFilter === "all";
  // 需求14 M4（G8 搜索）：跨分类搜索（id/名称/描述/路径/接管语言集命中）；
  // 非空时网格展示全库命中项（忽略当前 tab），实现维度筛选仍叠加。
  const [search, setSearch] = useState("");
  // v0.9.7 需求3 C2：插件中心顶部二级页签「已安装 | 插件市场」。
  const [view, setView] = useState<"installed" | "market">("installed");
  // v0.9.8 需求8 D8-1 L2：市场目录更新红点（人在别页时预拉取到达亮起，
  // 进入市场页即清——由 PluginMarketPanel 挂载置 marketOpen 清信号）。
  const marketDot = useSyncExternalStore(subscribeMarketUpdate, isMarketUpdated, () => false);
  // 需求14 M4（R7）：待确认安装页内一等分区（app 级确认模态保留——本区
  // 是「插件中心能自己发现」的补充入口，轮询同一 plugin_confirm_pending）。
  const [pendingInstalls, setPendingInstalls] = useState<PendingInstall[]>([]);
  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const list = await invokeCommand<unknown>("plugin_confirm_pending");
        if (alive) setPendingInstalls((list as PendingInstall[]) ?? []);
      } catch {
        /* 后端无待确认项或命令失败——静默 */
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 5000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);
  const pendingIds = useMemo(() => new Set(pendingInstalls.map((p) => p.id)), [pendingInstalls]);
  // v0.9.7 需求3 C1 回跳聚光：确认卡启用成功 → openManagePage("plugins") +
  // spotlight 事件 → 本页滚动到位 + ring 高亮 2s（P2-7：事件通道而非直设 tab）。
  const [spotlightId, setSpotlightId] = useState<string | null>(null);
  useEffect(() => {
    const onSpotlight = (e: Event) => {
      const id = (e as CustomEvent<{ id: string }>).detail?.id;
      if (!id) return;
      setSpotlightId(id);
      window.setTimeout(() => {
        document
          .querySelector(`[data-plugin-card="${id}"], [data-ext-card="${id}"]`)
          ?.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 120);
      window.setTimeout(() => setSpotlightId(null), 2200);
    };
    window.addEventListener("jishu:plugin-spotlight", onSpotlight);
    return () => window.removeEventListener("jishu:plugin-spotlight", onSpotlight);
  }, []);
  // v0.10.3 需求9 (D1-b)：市场「去插件中心打开」直达——切「已安装」视图 + 「扩展包」
  // 页签、清掉搜索与筛选（别让过滤条件把要找的那张卡藏住），再聚光到那张扩展包卡。
  // 请求先留存，到了再办（与上面的插件卡直达同一套规矩）。
  useEffect(() => {
    const open = (pkg: string) => {
      if (!pkg) return;
      setView("installed");
      setSearch("");
      setImplFilter("all");
      setSourceFilter("all");
      setFormFilter("all");
      setActiveTab("extension");
      window.setTimeout(() => {
        document
          .querySelector(`[data-ext-card="${pkg}"]`)
          ?.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 160);
    };
    const off = onPluginCenterExtensionOpen(open);
    const late = takePendingPluginCenterExtension();
    if (late) open(late);
    return off;
  }, []);
  // v0.10.0 一页纸批注第 5 条：从别处直达某张卡（任务指挥台的设置按钮 →「任务指挥台」卡）。
  // 切到它所在的分类、聚光；要开设置的直接打开详情弹窗的「设置」页。清单还没到时请求先留着，
  // 到了再办；页面刚挂载时事件已经发过了，靠留存的那一份补办。
  const [openTarget, setOpenTarget] = useState<PluginCenterTarget | null>(null);
  useEffect(() => {
    const off = onPluginCenterOpen(setOpenTarget);
    const late = takePendingPluginCenterTarget();
    if (late) setOpenTarget(late);
    return off;
  }, []);
  const pluginsLoaded = result != null;
  useEffect(() => {
    if (!openTarget || !pluginsLoaded) return;
    const target = openTarget;
    setOpenTarget(null);
    const plugin = result?.plugins.find((p) => p.id === target.id);
    if (!plugin) return; // 没有这张卡：停在插件中心就好
    setSearch("");
    setView("installed");
    setActiveTab(categoryOf(plugin));
    if (target.open === "settings") {
      setDetailTab("settings");
      setDetailTarget(plugin);
    }
    window.dispatchEvent(new CustomEvent("jishu:plugin-spotlight", { detail: { id: plugin.id } }));
    // 只在「有待办的请求」和「清单到了」这两件事变化时办；办的时候读最新的一份。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openTarget, pluginsLoaded]);
  /** 搜索命中：id/显示名/描述/来源路径 +（会话插件）块渲染器接管语言集。 */
  const matchesSearch = useCallback((p: PluginDescriptor) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    const langs = p.kind === "session"
      ? (listSessionPlugins().find((x) => x.id === p.id)?.mounts ?? []).flatMap((m) =>
          m.kind === "block-renderer" && "languages" in m ? (m.languages as string[]) : [],
        )
      : [];
    // 两种语言都搜得到：清单原来的字 + 随包件当前语言的字
    const localized = p.kind === "session" ? {} : localizedPluginText(p);
    return [
      p.id,
      p.display_name,
      p.description ?? "",
      localized.displayName ?? "",
      localized.description ?? "",
      p.source_path ?? "",
      ...langs,
    ]
      .join(" ")
      .toLowerCase()
      .includes(q);
  }, [search]);

  /** 扩展包搜索匹配（十四轮：搜索「pi-subagents」搜不到——生态件不在
   * plugin_list 且搜索态被隐藏；并入全库检索：包名/piindex 说明）。 */
  const pkgOfSource = useCallback((src: string) => {
    const m = src.match(NPM_SOURCE_RE);
    return m?.[1] ?? src.replace(/^npm:/, "");
  }, []);
  const matchesExtSearch = useCallback(
    (src: string) => {
      const q = search.trim().toLowerCase();
      if (!q) return true;
      const pkg = pkgOfSource(src);
      const meta = piindexMeta?.find((e) => e.npm_package === pkg);
      return [pkg, meta?.description ?? ""].join(" ").toLowerCase().includes(q);
    },
    [search, piindexMeta, pkgOfSource],
  );

  // v0.9.0 需求1 二期：MCP 解析器（mcp-resolver 系统插件）启用态——新建
  // 插件对话框的 MCP 区门控（列表未加载完成前按启用放行，避免首开误锁）。
  const mcpResolverEnabled = result
    ? (result.plugins.find((p) => p.id === "mcp-resolver")?.enabled ?? false)
    : true;
  // 需求20：skill 解析器启用态（新建插件 SKILL 区门控）。
  const skillResolverEnabled = result
    ? (result.plugins.find((p) => p.id === "skill-resolver")?.enabled ?? false)
    : true;


  /** v0.9.3 需求11：插件卡片（workbuddy 风格紧凑卡）——图标+名称+开关一行，
   * 徽章与元信息两行内收敛，动作按钮底部一行；网格自适应列数铺满区域。 */
  /** 一张插件卡的渲染在 plugin-card.tsx 里（B4-2 拆出来的，只搬位置）；它要用到的东西在这里一次传进去。 */
  const renderCard = (plugin: PluginDescriptor) =>
    renderPluginCard(plugin, {
      t, tr, agents, busyIds, installingIds, spotlightId, pendingIds, skillLedger, skillPreexisting, mcpHealth, pluginDeps,
      batchUpdates, skillUpdates, checkingUpdates, updateBusy, implOfCard,
      handleToggle, handleRemove, handleInstall, withBusy, mergeSkillUpdate, refresh,
      alertDialog, confirmDialog, setActiveTab, setSearch, setCreateOpen, setEditPluginId,
      setDetailTab, setDetailTarget, setPanelTarget: panel.setPanelTarget, setPanelOutputs: panel.setPanelOutputs,
      setUpdateBusy, usageHints,
    });

  /** v0.9.7 需求3（2026-11-14 裁决）：扩展包 tab 卡片——pi 生态件（npm/git）
   * 统一呈现：内置钉版件带「内置」徽章，支持更新与**还原原生版本**（钉版
   * 快照=hub 分发时版本）；市场安装件支持更新与卸载。说明来自 piindex。 */
  /** 扩展包卡的渲染在 ext-cards.tsx 里（B4-2 拆出来的，只搬位置）；默认传当前清单。 */
  const renderExtCards = (sources: string[] = extSources) =>
    renderExtCardsImpl(sources, {
      t, tr, onLaunchDescribe, adapterNameOf, jumpToPlugin, alertDialog, confirmDialog, batchUpdates,
      extGui, extPins, extUpdates, extVersions, piindexMeta, checkingUpdates, updateBusy,
      mergeExtUpdate, refresh, refreshExtGui,
      setExtDetailMeta, setExtInstalled, setExtInstalledUnreadable, setExtUpdates, setExtVersions, setUpdateBusy,
      extToggleNotice, setExtToggleNotice,
    });

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-6">
      {dialogNode}
      {/* 扩展包详情弹窗在 ext-detail-dialog.tsx 里（B4-2 拆出来的，只搬位置）；它要用到的东西在这里一次传进去。 */}
      {renderExtDetailDialog({ extDetailMeta, setExtDetailMeta, tr })}
      <PluginComposeDialog open={composeOpen} onOpenChange={setComposeOpen} onCreated={refresh} />
      <PluginHybridWizard open={hybridOpen} onOpenChange={setHybridOpen} onCreated={refresh} presetMount={hybridPresetMount} />
      <PluginPipelineWizard open={pipelineOpen} onOpenChange={setPipelineOpen} onCreated={refresh} />
      <PluginThemeWizard open={themeWizardOpen} onOpenChange={setThemeWizardOpen} onCreated={refresh} />
      {/* 3a-1：统一创建入口——四类型卡片分流（agent-tool → agents 向导；
          session-composed → 组合式向导；pipeline/hybrid → 指引卡；describe →
          引导到会话对话创建）。替换原两并列按钮（新建插件/新建组合插件）。 */}
      <PluginCreateEntry
        open={entryOpen}
        onOpenChange={setEntryOpen}
        onChoose={(choice) => {
          switch (choice.kind) {
            case "agent-tool":
              setEditPluginId(null);
              setCreateOpen(true);
              break;
            case "session-composed":
              setComposeOpen(true);
              break;
            case "hybrid-guide":
              // 批次6：业务形态预选挂载（面板→停靠面板/挂件→贴边挂件）。
              setHybridPresetMount(
                choice.face === "panel" ? "dock-panel" : choice.face === "widget" ? "rail-widget" : undefined,
              );
              setHybridOpen(true);
              break;
            case "pipeline-guide":
              setPipelineOpen(true);
              break;
            case "theme-wizard":
              setThemeWizardOpen(true);
              break;
            case "describe":
              // v0.9.7 需求3 C1：真链路——跳会话页预填创作指令（原 alert 死分支）。
              onLaunchDescribe?.(choice.text);
              break;
            default:
              break; // pipeline/hybrid 指引卡在入口组件内消化
          }
        }}
      />
      {detailTarget ? (
        <PluginDetailModal
          plugin={detailTarget satisfies DrawerPluginInfo as DrawerPluginInfo}
          initialTab={detailTab}
          onClose={() => setDetailTarget(null)}
          adaptedAgents={adaptedAgentsOf(detailTarget.id, agents)}
        />
      ) : null}
      <PluginCreateDialog
        open={createOpen || !!editPluginId}
        onOpenChange={(open) => {
          if (!open) setEditPluginId(null);
          setCreateOpen(open);
        }}
        onCreated={refresh}
        editPluginId={editPluginId}
        mcpResolverEnabled={mcpResolverEnabled}
        skillResolverEnabled={skillResolverEnabled}
      />
      {/* v0.10.3 需求17：区块标题行共用件——创建 / 导入 / 重载紧跟标题，不再两端对齐；
          多行标题块（页头描述），操作和标题首行对齐 */}
      <SectionHeaderRow
        align="start"
        heading={
          <div>
            <h2 className="text-lg font-semibold">{tr("plugins.title", "插件中心")}</h2>
            <p className="text-xs text-muted-foreground mt-1">{tr("plugins.desc", "")}</p>
            {/* v0.9.0 需求11/12 终版裁决：页外零 MCP 入口——MCP/skills 等一切能力
                经插件机制统一管控（创建走「新建插件」；四家注入由启停/启动自动同步）。 */}
            <p className="text-2xs text-muted-foreground/70 mt-0.5">
              {tr("plugins.unifiedNote", "MCP、skills、面板等能力统一通过插件机制管理")}
            </p>
          </div>
        }
        actions={
          <>
            <Button
              size="sm"
              onClick={() => {
                setEditPluginId(null);
                setEntryOpen(true);
              }}
            >
              <Plus className="h-4 w-4" />
              <span className="ml-1.5">{tr("plugins.createTitle", "创建插件")}</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleImportExtension()}
              title={tr("plugins.importExtTitle", "导入 .ts 智能体扩展文件（安全摘要确认后复制，默认不启用）")}
            >
              <FileCode2 className="h-4 w-4" />
              <span className="ml-1.5">{tr("plugins.importExt", "导入扩展")}</span>
            </Button>
            <Button variant="outline" size="sm" onClick={handleReload} disabled={loading}>
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              <span className="ml-1.5">{tr("plugins.reload", "重新加载")}</span>
            </Button>
          </>
        }
      />

      {/* v0.9.7 需求3 C2：插件中心二级页签——已安装（原管理面）| 插件市场。 */}
      <div className="flex items-center gap-1.5 border-b border-l1 pb-2">
        <button
          type="button"
          onClick={() => setView("installed")}
          className={cn(
            "rounded-full px-3 py-1 text-xs font-medium transition-colors",
            view === "installed"
              ? "bg-primary text-primary-foreground"
              : "text-muted-foreground hover:bg-hover hover:text-foreground",
          )}
        >
          {tr("market.tabInstalled", "已安装")}
        </button>
        <button
          type="button"
          onClick={() => setView("market")}
          className={cn(
            "rounded-full px-3 py-1 text-xs font-medium transition-colors",
            view === "market"
              ? "bg-primary text-primary-foreground"
              : "text-muted-foreground hover:bg-hover hover:text-foreground",
          )}
        >
          {tr("market.tabMarket", "插件市场")}
          {view !== "market" && marketDot && (
            <span aria-label={tr("market.updatedDot", "目录有更新")} className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-(--state-err) align-middle" />
          )}
        </button>
      </div>

      {view === "market" && (
        <PluginMarketPanel
          onChanged={refresh}
          onLaunchDescribe={onLaunchDescribe}
          onNavigateConfig={onNavigateConfig}
        />
      )}

      {view === "installed" && (<>
      {/* v0.10.3 需求33：内置扩展健康横幅——装完 / 启动核对的断言有没过的才显示，在提示区最上面。 */}
      <BuiltinHealthBanner refreshKey={result} />
      {result && result.manifest_errors.length > 0 && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3">
          <div className="flex items-center gap-2 text-sm font-medium text-(--state-err-ink)">
            <AlertCircle className="h-4 w-4" />
            {tr("env.manifestErrorsTitle", "自定义智能体配置文件加载失败")}
          </div>
          <ul className="mt-2 space-y-1">
            {result.manifest_errors.map(([file, reason]) => (
              <li key={file} className="text-xs font-mono text-(--state-err-ink)/90 break-all">
                {file}: {reason}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 「待确认安装」分区在 pending-installs.tsx 里（B4-2 拆出来的，只搬位置）；它要用到的东西在这里一次传进去。 */}
      {renderPendingInstalls({ pendingInstalls, tr, refresh, alertDialog })}

      {/* 分类页签、三组筛选片和搜索框在 filter-toolbar.tsx 里（B4-2 拆出来的，只搬位置）；它要用到的东西在这里一次传进去。 */}
      {renderFilterToolbar({
        tr, result, extSources, extInstalledUnreadable, extInstalledLoaded, activeTab, switchTab,
        implFilter, setImplFilter, sourceFilter, setSourceFilter, formFilter, setFormFilter, search, setSearch,
      })}

      {/* v0.9.7 需求3 已装页优化二版（2026-11-14 裁决）：更新检查按当前
          tab 范围——仅技能/扩展包 tab 有更新语义；当前 tab 无可更新内容
          （无市场件/无包）不显示检查更新；全部更新仅在检出新版或批量进行
          中出现。 */}
      {/* 更新检查条在 update-bar.tsx 里（B4-2 拆出来的，只搬位置）；它要用到的东西在这里一次传进去。 */}
      {renderUpdateBar({
        tr, alertDialog, activeTab, result, skillLedger, extSources, extGui, skillUpdates, extUpdates,
        batchUpdates, checkingUpdates, refresh, setCheckingUpdates, setSkillUpdates, setExtUpdates,
        setExtVersions, setSkillLedger, setSkillLedgerUnreadable,
      })}

      {/* 卡片网格：自适应列数铺满区域（v0.9.3 需求11，minmax 卡宽 ~230px）；
          批次2：叠加实现维度过滤；需求14 M4（G8）：搜索非空时跨分类展示
          全库命中（tab 失效、实现筛选叠加、专属区块隐藏）。 */}
      <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(230px,1fr))]">
        {/* v0.9.4 需求12：开发日志中心虚拟卡（用户裁决：入口放插件中心核心引擎
            分类，默认关闭手动开启；开关写 settings.json 跨启动保持）。十七轮：
            无形态/实现徽章，筛选激活时隐藏（见 filtersIdle）。 */}
        {/* 二十轮：DevLogCard 已有形态徽章（侧边栏面板）——形态筛选命中
            该值时显示（实现/来源筛选激活仍隐藏：无这两维徽章）。 */}
        {activeTab === "core" && !search.trim() && implFilter === "all" && sourceFilter === "all"
          && (formFilter === "all" || formFilter === "sidebar-panel") && <DevLogCard />}
        {/* 需求11 追加三 A：原生 MCP 服务管理区（jishu 直连条目，键级管
            mcp.json 非 jishu-hub 用户条目；与聚合插件互补）。十七轮：同上
            筛选门控。 */}
        {activeTab === "mcp" && !search.trim() && filtersIdle && <NativeMcpSection />}
{/* 需求7 后续修复轮（用户裁决 2026-11-22）：扩展包检索/空态统一口径——
    「能检索到就显示，检索不到就显示暂无插件」，删除筛选激活/tab 形态的
    特殊分支与专项提示（此前两套条件不一致：扩展 tab+来源筛选时扩展卡
    渲染列表、空态判定却按 !filtersIdle 同时出「暂无插件」——自相矛盾）。
    两源统一过滤：插件网格 + 扩展卡，都空才显示暂无。 */}
        {(() => {
          // 可见插件（网格）：搜索态全库 / tab 态按分类，实现/来源/形态筛选叠加。
          const visiblePlugins = (result?.plugins ?? []).filter((x) =>
            search.trim()
              ? matchesSearch(x) && (implFilter === "all" || implOfCard(x) === implFilter)
                  && (sourceFilter === "all" || sourceOf(x, !!skillLedger[x.id]) === sourceFilter)
                  && (formFilter === "all" || formOf(x) === formFilter)
              : categoryOf(x) === activeTab && (implFilter === "all" || implOfCard(x) === implFilter)
                  && (sourceFilter === "all" || sourceOf(x, !!skillLedger[x.id]) === sourceFilter)
                  && (formFilter === "all" || formOf(x) === formFilter),
          );
          // 可见扩展卡：搜索态参与搜索；扩展包 tab 参与来源筛选（内置=钉版/
          // 市场安装=无钉版——需求4 R3 口径）；实现/形态维无值=不匹配；其他
          // tab 不渲染。
          // 扩展卡来源标签（与卡上徽章同源：内置=钉版/市场安装=无钉版）。
          const extSourceOf = (src: string): SourceValue => {
            const m = src.match(NPM_SOURCE_RE);
            const pkg = m?.[1] ?? src.replace(/^npm:/, "");
            return extPins.some((p) => p.package === pkg) ? "builtin" : "market";
          };
          const extDimsOk = implFilter === "all" && formFilter === "all";
          const visibleExts = search.trim()
            ? (extDimsOk ? extSources.filter((src) => matchesExtSearch(src) && (sourceFilter === "all" || extSourceOf(src) === sourceFilter)) : [])
            : activeTab === "extension" && extDimsOk
              ? extSources.filter((src) => sourceFilter === "all" || extSourceOf(src) === sourceFilter)
              : [];
          // 已装扩展清单读不到的提示：跟扩展卡同一个出场条件，但不看清单长度——
          // 读不到、从没读到过时清单是空的，修前就是这时落了「暂无插件」
          //（二轮评审 P2-1）。读不到时「暂无插件」不下结论：那是「不明」，不是「没有」。
          const extUnreadableShown =
            extInstalledUnreadable && extDimsOk && (!!search.trim() || activeTab === "extension");
          // 已装扩展清单还没读到（插件清单已经到了、那一轮里最慢的读取还没回来）：和上面那条提示同一个出场条件。
          // 这时候搜索和扩展包页签都没法下结论——空着不写「暂无插件」「无匹配插件」，写「正在读取」（v0.10.1 需求1 D9 丙）。
          // 插件清单本身还没到的那一下（下一行）只写「正在读取插件清单…」，不叠两行。
          const extLoadingShown =
            !!result && !extInstalledLoaded && extDimsOk && (!!search.trim() || activeTab === "extension");
          return (
            <>
        {visibleExts.length > 0 && renderExtCards(visibleExts)}
        {extUnreadableShown && renderExtUnreadable({ tr, refresh })}
        {extLoadingShown && renderExtLoading({ tr })}
        {skillLedgerUnreadable && extDimsOk && !search.trim() && activeTab === "skill" && renderSkillUnreadable({ tr, refresh })}
        {visiblePlugins.map((x) => renderCard(x))}
        {/* 插件清单读不到（v0.10.1 评审 P2-1）：说出来、给重试。之前读到过的话卡片是上一次读到的，这条提示照样出。 */}
        {listUnreadable && renderPluginListUnreadable({ tr, refresh })}
        {/* 插件清单本身还没读到（进页面那一下，plugin_list 还没回来）：哪个页签都还没法下结论（同上，D9 丙落地时一并改）。
            读不到的那一下不写这句——上面那条提示接手，页面不能一直像在读。 */}
        {!result && !listUnreadable && (
          /* 需求27 批次03：清单读取期画卡片骨架，不再写「正在读取插件清单…」文字 */
          <div data-plugin-list-loading="" className="col-span-full">
            <SkeletonCards cards={6} />
          </div>
        )}
        {result && visiblePlugins.length === 0 && visibleExts.length === 0 && !extUnreadableShown && !extLoadingShown && (
          <p className="col-span-full py-10 text-center text-sm text-muted-foreground">
            {search.trim()
              ? tr("plugins.searchEmpty", "无匹配插件")
              : result && result.plugins.length === 0
                ? tr("plugins.empty", "无插件")
                : tr("plugins.categoryEmpty", "暂无插件")}
          </p>
        )}
            </>
          );
        })()}
      </div>
      <p className="text-xs text-muted-foreground">
        {tr("plugins.hint", "")}
      </p>
      </>)}

      {/* 声明式面板弹窗在 plugin-panel.tsx 里（B4-2 拆出来的，只搬位置）；它要用到的东西在这里一次传进去。 */}
      {renderPluginPanelDialog({ tr, panel })}
    </div>
  );
}
