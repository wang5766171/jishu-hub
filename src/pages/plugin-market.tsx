/**
 * v0.9.7 需求3 C2：插件市场面板（三源一套交互）。
 *
 * - 精选：curated.json（19 件 required「系统内置」+ 可选件可装可卸）+ 场景筛选。
 * - 扩展生态：pi npm 扩展包目录（钉版 5 包；启停与安装走同一执行面）。
 * - 技能市场：腾讯 SkillHub（场景分组/搜索/分页；安装前安全确认——
 *   来源/版本/发布者认证/是否需要密钥；装后各智能体立即可用）。
 * - 已装判定：三份台账（plugin_list / skillhub_installed / 扩展包注册串）归一成一个
 *   已装集，三个页签的 load() 都刷新——卡片、套装弹层、推荐区、安装队列同源。
 *   读不到时已装态不明：卡片 / 弹层行给「状态未知」、不出安装入口（二轮评审 P2-6）。
 * - 文案不暴露内部引擎代号：三源页签名为 精选/扩展生态/技能市场。
 *
 * 评审 P2-12 处置说明（不拆分，第三轮评审更新口径）：九轮「已安装统一
 * 页」抽出后，已装/批量更新状态机（extUpdates/skillUpdates/
 * checkingUpdates/updateBusy/batchUpdates/extInstalled/extVersions 等）
 * 已全部迁往 plugins-page.tsx——本组件仅剩市场三源装载（installedLedgers/
 * piindex/busyIds）与 load/onChanged 回调。文件规模与拆分处置仍随
 * chat-page 拆分方向后续评估。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { listen } from "@tauri-apps/api/event";
import { invokeCommand } from "@/hooks/use-invoke";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { PLUGIN_SCENES } from "@/lib/plugin-scenes";
import { ArrowDownToLine, Bot, Check, CircleDashed, Download, ExternalLink, Info, Loader2, Minus, Package, RefreshCw, Search, X, ShieldCheck, Sparkles, Star, Trash2 } from "lucide-react";
import { SkeletonCards, SkeletonLines } from "@/components/ui/skeleton-blocks";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { GuideKind } from "@/components/market/install-guide-card";
import { buildGuiAdaptDraft } from "@/components/market/gui-adapt-draft";
import { userFacingError } from "@/lib/user-facing-error";
// v0.10.1 需求5：装备推荐——共享执行器 + 「项目标签 / 场景」匹配 + 目录；装后引导卡走全局出口。
import {
  fetchEquipConfig,
  fetchEquipmentTags,
  fetchProjectProfile,
  fetchWorkspaceScene,
  noteSeen,
  type CatalogEntry,
  type EquipmentTagRow,
} from "@/features/equipment/api";
import { buildCatalog, fold, isGeneralCurated, rankCandidates, termHits } from "@/features/equipment/match";
import { showGuideForRefs, showInstallGuide } from "@/features/equipment/guide-card";
import { EquipBasisNote, equipBasisText, formatScaleNumber } from "@/features/equipment/stars";
import { kindNameOf, useEquipmentRunner, type RunStatus } from "@/features/equipment/runner";
// v0.9.8 评审修复轮 R2（R2-6 / R2-7）：已装集单源 + 安装单出口。
import {
  buildInstalledRefs,
  fetchInstalledLedgers,
  isInstalledRef,
  packageKeyOf,
  piRefOf,
  sameInstalledLedgers,
  type InstalledLedgers,
} from "@/features/equipment/installed";
import { askConflictDialog, extensionDisplayName, installRef, type PiConflictView } from "@/features/equipment/install";
import { InstallProgressLine } from "@/features/equipment/install-progress-line";
import { setMarketOpen } from "@/lib/market-update-signal";
// v0.10.3 需求9 (D1-b)：关着的扩展包不再给「安装」，只给「去插件中心打开」。
import { openPluginCenterExtension } from "@/lib/plugin-center-nav";
import { stopKindOf } from "./plugin-market-updates";

interface MarketEntry {
  id: string;
  kind: string;
  title: string;
  description: string;
  category: string;
  scenes: string[];
  required: boolean;
  /** v0.9.8 需求4：装后引导卡示例 prompt（curated 可选，serde skip None）。 */
  usage_hint?: string;
  /** 能力标签（精选搜索按它匹配）。 */
  tags?: string[];
}

/** v0.9.8 需求5：场景套装（curated.json bundles 段，Rust market_list_bundles）。 */
interface MarketBundle {
  id: string;
  scene: string;
  title: string;
  description: string;
  items: Array<{ ref: string; required: boolean }>;
}

interface PiPackageEntry {
  plugin_id: string;
  name: string;
  source: string;
  version: string;
  description: string;
  installed: boolean;
  /** 是否内置 pi 扩展包（后端按 PI_PACKAGE_PLUGIN_MAP 全集判）——内置的不可卸载。 */
  builtin: boolean;
}

interface SkillhubEntry {
  slug: string;
  name: string;
  description: string;
  category: string;
  /** 总下载量（口径小字显示它；排序分 score 不再对外显示）。 */
  downloads: number | null;
  score: unknown;
  /** 市场自己的分类（subCategories 的中文名，去重、最多 8 个）——货架标签存它。 */
  sub_categories?: string[];
  version: string;
  requires_api_key: boolean;
  publisher_verified: boolean;
  publisher_name: string;
}

interface SkillhubListResult {
  entries: SkillhubEntry[];
  total: number;
  page: number;
  page_size: number;
}

type MarketSource = "curated" | "extensions" | "skills";

/** 需求7 修1a：扩展生态在线库条目（npm pi-package 检索）。 */
interface PiOnlinePackage {
  name: string;
  version: string;
  description: string;
  publisher: string;
  date: string;
  /** 需求15：来源标注的 i18n key（现搜兜底 / 直查镜像的每条标注，确认67）。 */
  source_note?: string;
}

/** 需求3 补充（2026-11-13）：Pi Index 在线目录条目（piindex.dev——
 * awesome-pi 清单）与更新状态形态。评审 #13 修复：字段名与后端 serde
 * snake_case 冻结形态对齐（跨端统一，camelCase 曾致整卡 undefined）。 */
interface PiindexEntry {
  name: string;
  description: string;
  npm_package: string | null;
  github_url: string | null;
  /** 完整安装命令原文（npm:/git: 源卡都有；安装按钮取命令尾段作源）。 */
  install_command: string;
  category: string;
  kind_label: string;
  detail_url: string | null;
  stars: number | null;
  weekly_downloads: number | null;
  /** 周下载量涨跌（「▼30%」/「▲1%」；部分卡缺）。 */
  download_trend: string | null;
  search_text: string;
}

/** 需求15 方案 A：停用台账条目（pi_extension_overrides_list）。 */
interface PiOverrideEntryView {
  source: string;
  builtin: boolean;
  display: string;
  replaced_by: string;
}

/** 需求15：清单状态（后端 registry_list_status，snake_case——契约锚定见
 *  cross-boundary-contract.test.ts）。from_fallback = 这次是靠本机兕底拿
 *  到的（顶上写「清单可能不是最新」）；days_stale ≥ 7 写「清单 N 天没更新」。 */
interface RegistryListStatusView {
  source: string;
  from_fallback: boolean;
  generated_at: string | null;
  days_stale: number | null;
  fetched_at: string | null;
}

/** 需求15：完整包名直查镜像的结果（hit 的卡进 online 列表；miss 存后端给的
 *  提示文案——「这不是 pi 扩展」/「npm 上没有这个包」）。 */
interface PackageLookupState {
  state: "hit" | "miss";
  name: string;
  message?: string;
}

/** 需求4 D4-8b：扩展统一登记簿条目（extension_registry_list，snake_case）。 */
interface ExtGuiEntryView {
  source: string;
  pkg_key: string;
  display: string;
  builtin: boolean;
  state: string;
  replaced_by: string | null;
  gui_verdict: string;
  verdict_note: string | null;
  adapters: Array<{ plugin_id: string; enabled: boolean; cascade_disabled: boolean }>;
}

/** 已装源串与 piindex 条目匹配（npm 源按包名前缀；git 源归一 https
 * 前缀后比对安装命令尾段）——已装卡说明/查看来源的元数据来源。 */
function installedSourceMatchesPiindex(src: string, entry: PiindexEntry): boolean {
  if (entry.npm_package) {
    const prefix = "npm:" + entry.npm_package;
    if (src === prefix || src.startsWith(prefix + "@")) return true;
  }
  if (entry.install_command.startsWith("pi install git:")) {
    const cmdSource = entry.install_command.replace(/^pi install /, "");
    const norm = (s: string) => s.replace(/^git:https?:\/\//, "git:");
    return norm(src) === norm(cmdSource);
  }
  return false;
}

/** catalog 源串的包目录名（`npm:pkg@ver` / `npm:@scope/pkg@ver` → pkg）——npm 兜底卡
 *  判「这是不是内置包」用，口径与 Pi Index 卡的 installedSourceMatchesPiindex 一致。 */
function catalogPackageDir(src: string): string {
  const rest = src.replace(/^npm:/, "");
  const at = rest.lastIndexOf("@");
  return at > 0 ? rest.slice(0, at) : rest;
}

/** 需求15：搜索词是否像一个完整 npm 包名（无空白、@scope/name 或 name）——
 *  清单里搜不到的包名直查 npm 国内镜像；带空格 / 中文的关键词不
 *  是包名，不触发直查。 */
const NPM_PKG_NAME_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
export function looksLikePackageName(kw: string): boolean {
  const t = kw.trim();
  return t.length > 1 && !/\s/.test(t) && NPM_PKG_NAME_RE.test(t);
}

const PAGE_SIZE_OPTIONS = [20, 50, 100];

/** 已装集还没读到时用的空集 / 空台账（保持引用稳定）。 */
const NO_REFS: Set<string> = new Set();
const NO_SKILLS: Record<string, string> = {};
/** 不是当前弹层发起的那一轮运行：它的行状态不在当前弹层显示（保持引用稳定）。 */
const NO_STATUSES: RunStatus[] = [];

/** 已装态（二轮评审 P2-6）。
 *  pending = 首次读取还没回来（不下结论）；
 *  known   = 读到了（stale = 这一次刷新失败、留着上一次读到的）；
 *  unknown = 从没读到过——已装态不明，不当成「都没装」。
 *  修前只有一个可空值，null 直接按空集算：台账读不到时卡片与弹层行全部显示
 *  「未安装」并给出安装入口。 */
type InstalledKnowledge =
  | { state: "pending" }
  | { state: "known"; ledgers: InstalledLedgers; stale: boolean }
  | { state: "unknown" };

/** 卡片的已装态：installed / missing 是读到了台账的结论；unknown 是不明。 */
type InstalledCardState = "installed" | "missing" | "unknown";

/** 套装 / 推荐弹层里一行的展示信息。 */
interface BundleItemInfo {
  title: string;
  kindName: string;
  installed: boolean;
  /** 已装态不明（台账读不到）。 */
  unknown: boolean;
  unavailable: boolean;
  stars: number;
  /** 第三方件的口径字段（v0.10.1 需求5 H3：条目旁标口径小字）。 */
  starsBasis?: string;
  starsNote?: string;
  /** 技能市场的总下载量与取值时间（货架行）。 */
  downloads?: number | null;
  downloadsAt?: number | null;
}

/** 已装态不明（台账读不到）：不显示成「未安装」，也不出安装 / 卸载入口。 */
function InstalledUnknownTag({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground" data-installed-unknown="">
      <CircleDashed className="h-3 w-3" />
      {label}
    </span>
  );
}

/** 评审 P1-13 修复②：load 世代号（模块级递增）——await 返回后 runId 不匹配
 * 即丢弃 setState，防 keyword/onlineKw 快慢响应交错覆盖新结果。 */
let marketLoadRunId = 0;

/** 计数缩写（与口径小字同一条数字规则）：≥1万保留 1 位小数以万计，不足显示整数；
 *  英文用 K（不满一百万）/ M（一百万以上）。非有限数显示「-」。 */
export function formatCount(n: number, t: TFunction): string {
  return formatScaleNumber(n, t) ?? "-";
}

/** 周下载涨跌着色与间距：彩色主题红绿区分涨跌（colorful: variant），黑白
 * （亮/暗）主题统一灰不抢焦点；ml-1 与「/周」保持间距。 */
function trendClass(trend: string): string {
  const color = trend.includes("▲")
    ? "text-muted-foreground colorful:text-(--state-ok-ink)"
    : "text-muted-foreground colorful:text-(--state-err-ink)";
  return `ml-1 ${color}`;
}

/** 分页条（在线扩展库客户端分页 / 技能市场服务端分页共用——
 * 页码 + 总数 + 每页条数选择，最大 100）。 */
/** 统一搜索框（十四轮布局+十五轮一键清除）：放大镜左侧、清除按钮右侧
 * （有值时显示，点击清空并触发 onChange("")）。 */
export function MarketSearchBox({
  value,
  onChange,
  placeholder,
  width = "w-48",
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  width?: string;
}) {
  const { t } = useTranslation();
  return (
    <div className="relative">
      <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/60" />
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={`h-7 ${width} rounded-md border border-l2 bg-background pl-7 pr-6 text-xs outline-none placeholder:text-muted-foreground/50 focus:border-primary/50`}
      />
      {value.trim() && (
        <button
          type="button"
          aria-label={t("market.clearSearch", "清除搜索")}
          title={t("market.clearSearch", "清除搜索")}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground/60 hover:bg-hover hover:text-foreground"
          onClick={() => onChange("")}
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </div>
  );
}

function MarketPager({
  page,
  pageCount,
  total,
  pageSize,
  onPage,
  onPageSize,
  disabled,
}: {
  page: number;
  pageCount: number;
  total: number;
  pageSize: number;
  onPage: (p: number) => void;
  onPageSize: (n: number) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="mt-3 flex flex-wrap items-center justify-center gap-3 text-xs text-muted-foreground">
      <Button variant="outline" size="sm" disabled={disabled || page <= 1} onClick={() => onPage(page - 1)}>
        {t("market.prevPage", "上一页")}
      </Button>
      <span>
        {t("market.pageInfo", "第 {{page}} / {{pages}} 页 · 共 {{total}} 项", { page, pages: pageCount, total })}
      </span>
      <Button variant="outline" size="sm" disabled={disabled || page >= pageCount} onClick={() => onPage(page + 1)}>
        {t("market.nextPage", "下一页")}
      </Button>
      <label className="ml-1 inline-flex items-center gap-1">
        {t("market.pageSize", "每页")}
        <select
          value={pageSize}
          onChange={(e) => onPageSize(Number(e.target.value))}
          className="h-7 rounded-md border border-l2 bg-background px-1.5 text-xs outline-none focus:border-primary/50"
        >
          {PAGE_SIZE_OPTIONS.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

/** 「为你推荐」卡上的一句依据：项目标签写对上了哪几个标签，场景回落写场景名。 */
function recommendZoneNote(zone: { basis: "project" | "scene"; tags: string[] }, t: TFunction): string {
  if (zone.basis === "project") {
    return t("market.recommendByProjectTags", {
      defaultValue: "适合这个项目：{{tags}}",
      tags: zone.tags.join("、"),
    });
  }
  const scene = zone.tags[0] ?? "";
  return t("market.recommendByScene", { defaultValue: "按场景：{{scene}}", scene: t(`scenes.${scene}`, scene) });
}

export function PluginMarketPanel({
  onChanged,
  onLaunchDescribe,
}: {
  onChanged?: () => void;
  /** 已装扩展卡的「新增适配」入口——跳会话预填创作指令（App 层
   * pluginCreateLaunch 创建联动链复用，v0.9.7 需求3 资产）。 */
  onLaunchDescribe?: (text: string) => void;
  /** @deprecated v0.10.1 需求5 F1：装后引导卡改走全局出口，「到配置位」的跳转
   *  由应用层登记给卡片宿主，不再从市场页透传。保留声明是为了调用方不用改。 */
  onNavigateConfig?: () => void;
}) {
  const { t } = useTranslation();
  const { confirm: confirmDialog, dialogNode: confirmDialogNode } = useConfirmDialog();
  const [source, setSource] = useState<MarketSource>("curated");
  const [scene, setScene] = useState<string>("all");
  const [keyword, setKeyword] = useState("");
  const [page, setPage] = useState(1);
  // 需求3 六轮：完整分页（在线扩展客户端切片 / 技能市场服务端参数），
  // 每页条数可设（20/50/100）。
  const [extPage, setExtPage] = useState(1);
  const [extPageSize, setExtPageSize] = useState(20);
  const [skillPageSize, setSkillPageSize] = useState(20);

  const [curated, setCurated] = useState<MarketEntry[]>([]);
  // v0.9.8 需求5：套装 curated: 引用解析用全量清单 ref（scene 过滤态下也需全量）。
  const bundleCuratedRef = useRef<MarketEntry[]>([]);
  // v0.9.8 需求5：场景套装（精选源场景筛选区上方横滑卡）。
  const [bundles, setBundles] = useState<MarketBundle[]>([]);
  const [bundleOpen, setBundleOpen] = useState<MarketBundle | null>(null);
  const [bundleChecked, setBundleChecked] = useState<Set<string>>(new Set());
  // 「为你推荐」动态区 + 入门套装横滑共用一个执行器（五修：取消令牌 / 重试保
  // 历史 / 失败原因 / 安全行 / 类型名）。
  const bundleRunner = useEquipmentRunner();
  // v0.10.1 需求5 G1：引导里选的场景在这里派上用场——入门套装卡按它排前。
  const [myScenes, setMyScenes] = useState<string[]>([]);
  useEffect(() => {
    let cancelled = false;
    void invokeCommand<string[] | null>("get_onboarding_scenes")
      .then((scenes) => {
        if (!cancelled) setMyScenes(Array.isArray(scenes) ? scenes : []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  // v0.9.8 评审修复轮 R2（R2-6）：已装集——三份台账存成一份状态，三个页签的
  // load() 都刷新；卡片、套装弹层、推荐区、安装队列、「全部已安装」都从它派生。
  // 修前拆成三个状态、各只在一个页签里刷新：推荐弹层所在的精选页签上，技能
  // 与扩展的台账恒为空，已装的技能被当成没装，再点安装会把技能目录重写。
  // 二轮评审 R3（P2-6）：读不到时是「不明」，不是「都没装」——卡片 / 弹层行
  // 给「状态未知」、不出安装入口；从没读到过与「这一次刷新失败」分开。
  const [installed, setInstalled] = useState<InstalledKnowledge>({ state: "pending" });
  const installedLedgers = installed.state === "known" ? installed.ledgers : null;
  const installedPending = installed.state === "pending";
  const installedUnknown = installed.state === "unknown";
  const installedStale = installed.state === "known" && installed.stale;
  const installedRefs = useMemo(
    () => (installedLedgers ? buildInstalledRefs(installedLedgers) : NO_REFS),
    [installedLedgers],
  );
  /** 卡片的已装态。台账读不到时不下「未安装」的结论。 */
  const installedStateOf = useCallback(
    (ref: string): InstalledCardState =>
      installedUnknown ? "unknown" : isInstalledRef(installedRefs, ref) ? "installed" : "missing",
    [installedUnknown, installedRefs],
  );
  /** 推荐清单（v0.10.1 需求5 M1）：「为你推荐」按最近活跃项目的项目标签来匹配，
   *  命中 1 件就出；没有项目、或项目的标签一件都对不上时按粗场景回落——该场景的
   *  官方件（人在市场里自己挑，不套宁缺毋滥的硬条件）。已装集一变（装完刷新）就
   *  重算。state 只存原始词，整句在渲染时才翻译。 */
  const [recommendZone, setRecommendZone] = useState<{
    basis: "project" | "scene";
    tags: string[];
    items: CatalogEntry[];
  } | null>(null);
  useEffect(() => {
    if (source !== "curated") return;
    let cancelled = false;
    void (async () => {
      const config = await fetchEquipConfig();
      if (cancelled || !config.enabled || !config.market_zone || !installedLedgers) {
        setRecommendZone(null);
        return;
      }
      const [curated, tagRows, lastProject] = await Promise.all([
        invokeCommand<Array<{ id: string; kind: string; title: string; description: string; required: boolean; tags?: string[]; stars?: number }>>(
          "market_list_curated",
          { scene: null },
        ).catch(() => []),
        fetchEquipmentTags(),
        // 市场页没有项目上下文——取最近活跃项目（编码项目名，后端两种写法都认）。
        invokeCommand<string | null>("load_last_project").catch(() => null),
      ]);
      if (cancelled) return;
      const catalog = buildCatalog(curated ?? [], tagRows);
      const officialOnly = !config.third_party;
      // ① 项目标签：命中 1 件就出。
      const profile = lastProject ? await fetchProjectProfile(lastProject) : null;
      if (cancelled) return;
      const projectTags = (profile?.tags ?? []).map((tag) => tag.tag);
      const hits = rankCandidates(catalog, { projectTags, input: "", installedRefs, officialOnly, limit: 6 });
      if (hits.length > 0) {
        const matched = projectTags
          .filter((tag) => hits.some((h) => termHits(fold([...h.entry.tags, h.entry.title, h.entry.description ?? ""].join("\n")), tag)))
          .slice(0, 3);
        setRecommendZone({ basis: "project", tags: matched, items: hits.map((h) => h.entry) });
        return;
      }
      // ② 回落：粗场景——该场景的官方件里没装的。
      const scene = lastProject ? await fetchWorkspaceScene(lastProject).catch(() => null) : null;
      if (cancelled) return;
      const sceneItems = !scene
        ? []
        : catalog.filter(
            (e) => e.ref.startsWith("curated:") && (e.scenes ?? []).includes(scene.scene) && !installedRefs.has(e.ref),
          );
      setRecommendZone(sceneItems.length > 0 ? { basis: "scene", tags: [scene!.scene], items: sceneItems.slice(0, 6) } : null);
    })();
    return () => {
      cancelled = true;
    };
  }, [source, installedLedgers, installedRefs]);
  /** 入门套装卡的顺序（M1）：你的场景排前；装齐的标「已装齐」排后。已装态不明
   *  时不下「装齐」的结论。 */
  const orderedBundles = useMemo(() => {
    const completeOf = (b: MarketBundle) =>
      !installedUnknown && b.items.length > 0 && b.items.every((i) => isInstalledRef(installedRefs, i.ref));
    const rankOf = (b: MarketBundle) => (myScenes.includes(b.scene) ? 0 : 2) + (completeOf(b) ? 1 : 0);
    // 清单读成了别的形状（不是数组）就当没有套装，不让整页挂掉。
    return (Array.isArray(bundles) ? [...bundles] : [])
      .sort((a, b) => rankOf(a) - rankOf(b))
      .map((bundle) => ({ bundle, complete: completeOf(bundle) }));
  }, [bundles, myScenes, installedRefs, installedUnknown]);

  // v0.9.8 需求8 A3：扩展目录慢载兜底——piindex 无缓存且拉取中超过 8s 给
  // 「网络不佳」提示+重试（预拉取就位后仅首装首开会走到这里）。
  const [extSlow, setExtSlow] = useState(false);
  const [extensions, setExtensions] = useState<PiPackageEntry[]>([]);
  const [onlineKw, setOnlineKw] = useState("");
  // 十四轮 UI 统一：精选页签统一搜索框（本地按名称/说明过滤）。
  const [curatedKw, setCuratedKw] = useState("");
  const [online, setOnline] = useState<PiOnlinePackage[] | null>(null);
  // 需求15 方案 A：冲突停用台账（卡上呈现「已停用（被 XX 替代）」——
  // 内置不可删除只显示替代提示；用户停用件可删除）。
  const [piOverrides, setPiOverrides] = useState<PiOverrideEntryView[]>([]);
  // 需求4 D4-8b：扩展统一登记簿（已装卡「界面」行+卸载依赖提示用）。
  const [extGui, setExtGui] = useState<Map<string, ExtGuiEntryView>>(new Map());
  const refreshExtGui = useCallback(() => {
    void invokeCommand<ExtGuiEntryView[]>("extension_registry_list")
      .then((entries) => setExtGui(new Map((entries ?? []).map((e) => [e.pkg_key, e]))))
      .catch(() => setExtGui(new Map()));
  }, []);
  useEffect(() => { refreshExtGui(); }, [refreshExtGui]);
  /** 安装后即时判定（fresh 读登记簿）：已适配→providedBy；判定无需→收起入口。 */
  const guiStateFor = useCallback(async (source: string): Promise<{ providedBy?: string; noneeded?: boolean }> => {
    try {
      const entries = await invokeCommand<ExtGuiEntryView[]>("extension_registry_list");
      const entry = (entries ?? []).find((e) => e.pkg_key === packageKeyOf(source));
      if (!entry) return {};
      if (entry.adapters.length > 0) return { providedBy: entry.adapters[0].plugin_id };
      if (entry.gui_verdict === "noneeded") return { noneeded: true };
      return {};
    } catch {
      return {};
    }
  }, []);
  /** 冲突确认卡的「问」——与执行器 / npm 检索兜底卡走同一个安装出口
   *  （installRef）、同一份文案（评审修复轮 R2 / R2-7）。 */
  const askConflict = useCallback(
    (display: string, conflicts: PiConflictView[]) => askConflictDialog(confirmDialog, t, display, conflicts),
    [confirmDialog, t],
  );
  // 需求3 补充：piindex 检索结果（在线库主源；清单三级回落全空时 npm 兜底）；更新检查。
  const [piindex, setPiindex] = useState<PiindexEntry[] | null>(null);
  // 需求15：清单状态（顶上提示的数据源）与完整包名直查镜像的结果。
  const [registryStatus, setRegistryStatus] = useState<RegistryListStatusView | null>(null);
  const [lookup, setLookup] = useState<PackageLookupState | null>(null);
  // 需求3 四轮：分类过滤 / 重新加载。
  const [extCategory, setExtCategory] = useState<string>("all");
  const [reloading, setReloading] = useState(false);
  const [skills, setSkills] = useState<SkillhubListResult | null>(null);
  /** 技能台账（slug → 版本；技能页签「已安装 vX」）——已装集里技能那一份。 */
  const skillInstalled = useMemo(() => installedLedgers?.skills ?? NO_SKILLS, [installedLedgers]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // v0.9.8 需求9-③：单值互斥 → per-item busy 集合。此前一个技能安装中时
  // 另一项点击被静默丢弃（if (busyId) return）——技能安装与市场安装无资源
  // 冲突，允许并行；同一项重复点击仍幂等拒绝（busyIds.has 同项守卫）。
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());

  // ── 装后引导卡（v0.9.8 需求4 引入；v0.10.1 需求5 F1 改走全局出口）─────────
  // 「装完即散」改为引导卡：装了什么 / 是否需要配置 / 首次怎么用 / GUI 适配
  // 入口（pi 扩展类）。卡片的宿主提到应用层挂一处（features/equipment/guide-card，
  // 与建议条、推荐卡、推荐组合、安装引导同一个出口）；这里只把「装了什么」交给它。
  const mapGuideKind = useCallback((kind: string): GuideKind => {
    if (kind === "pi-package") return "extension";
    if (kind === "composed" || kind === "composed-theme") return "composed";
    return "plugin";
  }, []);
  /** 技能类示例：模板句（需求4 D4-4——不再复用描述首句，与说明文字同文
   * 无信息量；skillhub 元数据暂无示例字段，给可操作的用法句式）。 */
  const firstSentence = useCallback((text: string) => {
    const name = text.split(/[。．!？！?\n]/)[0]?.trim() || text.slice(0, 24) || t("market.skillFallbackName", "该技能");
    return t("market.skillFirstUse", {
      defaultValue: "在会话里说：使用「{{name}}」完成对应任务",
      name,
    });
  }, [t]);

  // 评审 P1-13 修复①：搜索关键词 300ms 防抖（局部 state + 定时器，卸载清理
  // 由 effect 返回）——不再每击键立即触发 load 发 IPC。
  const [debouncedKeyword, setDebouncedKeyword] = useState(keyword);
  const [debouncedOnlineKw, setDebouncedOnlineKw] = useState(onlineKw);
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedKeyword(keyword), 300);
    return () => clearTimeout(timer);
  }, [keyword]);
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedOnlineKw(onlineKw), 300);
    return () => clearTimeout(timer);
  }, [onlineKw]);

  // 十五轮：分类基准快照——目录全量（首次非搜索加载冻结）。分类 chips
  // 从全量派生，不随搜索结果汇聚变化（搜索只过滤列表，页面不跳动）。
  const fullCatalogRef = useRef<PiindexEntry[] | null>(null);
  const extCategories = useMemo(() => {
    const base = fullCatalogRef.current ?? piindex ?? [];
    const set = new Set<string>();
    for (const e of base) {
      for (const c of e.category.split("/")) {
        const t = c.trim();
        if (t) set.add(t);
      }
    }
    return ["all", ...[...set].sort((a, b) => a.localeCompare(b, "zh"))];
  }, [piindex]);
  const filteredPiindex = useMemo(() => {
    if (!piindex) return null;
    const base =
      extCategory === "all"
        ? piindex
        : piindex.filter((e) => e.category.split("/").some((c) => c.trim() === extCategory));
    // 需求15：列表默认按周下载量从多到少——上游清单已排好，这里
    // 兜一道稳排序：转换/回落链任何一环乱了也不破坏口径；无下载量的排最后。
    return [...base].sort((a, b) => (b.weekly_downloads ?? -1) - (a.weekly_downloads ?? -1));
  }, [piindex, extCategory]);
  // 客户端分页（在线库全量 ~170 条）：过滤结果切片，页码/过滤变化自动对齐。
  const extTotal = filteredPiindex?.length ?? 0;
  const extPageCount = Math.max(1, Math.ceil(extTotal / extPageSize));
  useEffect(() => {
    if (extPage > extPageCount) setExtPage(1);
  }, [extPage, extPageCount]);
  const pagedPiindex = useMemo(
    () => (filteredPiindex ?? []).slice((extPage - 1) * extPageSize, extPage * extPageSize),
    [filteredPiindex, extPage, extPageSize],
  );

  const load = useCallback(async () => {
    // 评审 P1-13 修复②：仅最新一次 load 允许落地 setState。
    const runId = ++marketLoadRunId;
    setLoading(true);
    setError(null);
    try {
      // curated 为内嵌数据（廉价）——三源共用（扩展生态的 required 判定也读它）。
      const sceneArg = scene === "all" ? null : scene;
      const curatedEntries = await invokeCommand<MarketEntry[]>("market_list_curated", {
        scene: source === "curated" ? sceneArg : null,
      });
      if (runId !== marketLoadRunId) return;
      setCurated(curatedEntries ?? []);
      // v0.9.8 需求5：套装清单（内嵌廉价，每次 load 同步刷新；curated: 引用
      // 的展示名解析用全量 entries——scene 过滤态下也要能解析，故独立拉全量）。
      // 评审修复轮 R2（R2-6）：三源已装集三个页签都刷新——不挂在某个页签的
      // 分支里（修前技能 / 扩展两份台账只在各自页签才读）。
      const [bundleList, allCurated, ledgers] = await Promise.all([
        invokeCommand<MarketBundle[]>("market_list_bundles").catch(() => [] as MarketBundle[]),
        invokeCommand<MarketEntry[]>("market_list_curated", { scene: null }),
        fetchInstalledLedgers(),
      ]);
      if (runId !== marketLoadRunId) return;
      setBundles(bundleList ?? []);
      bundleCuratedRef.current = allCurated ?? [];
      // 读到了：内容没变不换引用（依赖它的推荐区不重算）。读不到：有上一次读到
      // 的就留着并标出（stale），从没读到过就是「不明」——两种都不当成「都没装」。
      setInstalled((prev) => {
        if (!ledgers) {
          return prev.state === "known" ? { state: "known", ledgers: prev.ledgers, stale: true } : { state: "unknown" };
        }
        const kept = prev.state === "known" && sameInstalledLedgers(prev.ledgers, ledgers) ? prev.ledgers : ledgers;
        return { state: "known", ledgers: kept, stale: false };
      });
      if (source === "extensions") {
        const entries = await invokeCommand<PiPackageEntry[]>("pi_package_catalog");
        if (runId !== marketLoadRunId) return;
        setExtensions(entries ?? []);
        // 需求15 方案 A：冲突停用台账（安装/卸载后 load() 刷新即同步）。
        const overrides = await invokeCommand<PiOverrideEntryView[]>("pi_extension_overrides_list").catch(() => []);
        if (runId !== marketLoadRunId) return;
        setPiOverrides(overrides ?? []);
        const kw = debouncedOnlineKw.trim();
        // v0.10.3 需求15：在线库主源换自有清单源 jishu-registry（Gitee →
        // GitHub → 本机三级回落，后端内部处理）；清单取不到才退 npm 国内
        // 镜像现搜（每条标来源）。直查镜像：完整包名清单里搜不到时。
        const lookupPackage = async (name: string) => {
          const entry = await invokeCommand<PiindexEntry>("pi_package_lookup", { package: name }).catch((e) => {
            if (runId === marketLoadRunId) setLookup({ state: "miss", name, message: userFacingError(e) });
            return null;
          });
          if (runId !== marketLoadRunId) return;
          if (entry) {
            setLookup({ state: "hit", name });
            setPiindex(null);
            setOnline([
              {
                name: entry.name,
                version: "",
                description: entry.description,
                publisher: "",
                date: "",
                source_note: "market.lookupFromMirror",
              },
            ]);
          }
        };
        try {
          const results = await invokeCommand<PiindexEntry[]>("piindex_search", {
            keyword: kw || null,
          });
          if (runId !== marketLoadRunId) return;
          setPiindex(results ?? []);
          // 全量目录快照冻结（分类基准，不随搜索变化）。
          if (!kw) fullCatalogRef.current = results ?? [];
          setOnline(null);
          setLookup(null);
          // 完整包名清单里搜不到 → 直查 npm 国内镜像：是 pi 扩展就出卡，
          // 不是后端返回提示文案（确认67）。
          if (kw && (results ?? []).length === 0 && looksLikePackageName(kw)) {
            await lookupPackage(kw);
          }
        } catch {
          if (runId !== marketLoadRunId) return;
          setPiindex(null);
          if (kw && looksLikePackageName(kw)) {
            // 清单三级回落全空：包名形态直接查镜像（不出关键词现搜列表）。
            setOnline(null);
            setLookup(null);
            await lookupPackage(kw);
          } else {
            setLookup(null);
            try {
              const results = await invokeCommand<PiOnlinePackage[]>("pi_package_search", {
                keyword: kw || null,
              });
              if (runId !== marketLoadRunId) return;
              // 现搜来的结果每条标明来源（确认67）。
              setOnline((results ?? []).map((p) => ({ ...p, source_note: "market.searchedFromNpm" })));
            } catch (e) {
              if (runId !== marketLoadRunId) return;
              setError(userFacingError(e));
            }
          }
        }
        // 清单状态（顶上提示的数据源）：本次是不是本机兕底、数据多少天没变。
        const status = await invokeCommand<RegistryListStatusView>("registry_list_status").catch(() => null);
        if (runId !== marketLoadRunId) return;
        setRegistryStatus(status);
      } else if (source === "skills") {
        const kw = debouncedKeyword.trim() || null;
        const result = await invokeCommand<SkillhubListResult>("skillhub_list", {
          scene: sceneArg,
          keyword: kw,
          page,
          pageSize: skillPageSize,
        });
        if (runId !== marketLoadRunId) return;
        setSkills(result);
      }
    } catch (e) {
      if (runId !== marketLoadRunId) return;
      setError(userFacingError(e));
    } finally {
      if (runId === marketLoadRunId) setLoading(false);
    }
  }, [source, scene, debouncedKeyword, page, debouncedOnlineKw, skillPageSize]);

  useEffect(() => {
    void load();
  }, [load]);

  /** 最新的 load()：弹层关掉后在途的那一轮落定时要刷新清单——那时用户可能已经
   *  换了页签 / 搜索词，不能用发起安装时闭包里的那一个。 */
  const loadRef = useRef(load);
  loadRef.current = load;

  // v0.9.8 需求8 A2 → D8-1 改造：预拉取通知（piindex-updated）不再自动
  // reload 打断浏览——页顶横幅提示「市场目录已更新 · 查看」，点查看才刷新；
  // 红点信号（人在别页）由 market-update-signal 承接，此处置位市场页打开
  // 标记。
  const [catalogUpdated, setCatalogUpdated] = useState(false);
  useEffect(() => {
    setMarketOpen(true);
    return () => setMarketOpen(false);
  }, []);
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void listen("piindex-updated", () => {
      setCatalogUpdated(true);
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // v0.9.8 需求8 A3：扩展目录慢载判定（8s 无数据 → 兜底提示态）。
  // D8-2：npm 兜底已有数据（online）时不算慢载——转圈即撤。
  useEffect(() => {
    if (!(source === "extensions" && loading && piindex === null && online === null)) {
      setExtSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setExtSlow(true), 8000);
    return () => window.clearTimeout(timer);
  }, [source, loading, piindex, online]);

  // 需求3 补充：技能详情（skillhub_detail 拉取，弹窗展示）。
  const [skillDetailOpen, setSkillDetailOpen] = useState(false);
  const [skillDetail, setSkillDetail] = useState<SkillhubEntry | null>(null);
  const [extDetailEntry, setExtDetailEntry] = useState<PiindexEntry | null>(null);
  const [skillDetailLoading, setSkillDetailLoading] = useState(false);
  const openSkillDetail = useCallback(async (slug: string) => {
    setSkillDetailOpen(true);
    setSkillDetailLoading(true);
    try {
      const detail = await invokeCommand<SkillhubEntry>("skillhub_detail", { slug });
      setSkillDetail(detail);
      // v0.10.1 需求5 H3「见过即入库」：打开过详情的技能进货架——之后新对话的
      // 建议条与首条消息的候选目录在本地就匹配得到它。标签存市场自己的分类
      //（subCategories 的中文名），下载量如实入库（取不到就不传，不拿评分顶替）。
      const score = Number(detail.score);
      const downloads = typeof detail.downloads === "number" && Number.isFinite(detail.downloads) ? detail.downloads : undefined;
      void noteSeen({
        ref: `skillhub:${slug}`,
        title: detail.name,
        description: detail.description,
        tags: detail.sub_categories,
        downloads,
        stars: 3,
        starsBasis: Number.isFinite(score) && score > 0 ? "skillhub-score" : "signals",
        starsNote: Number.isFinite(score) && score > 0 ? String(score) : "",
      });
    } catch (e) {
      setActionError(userFacingError(e));
      setSkillDetailOpen(false);
    } finally {
      setSkillDetailLoading(false);
    }
  }, []);

  /** 打开扩展详情（v0.10.1 需求5 H3：打开过详情的扩展也进货架；标签存市场分类，按「/」拆开）。 */
  const openExtDetail = useCallback((entry: PiindexEntry) => {
    setExtDetailEntry(entry);
    const source = entry.npm_package || entry.install_command.replace(/^pi install\s+/, "").trim();
    if (!source) return;
    const weekly = entry.weekly_downloads;
    const stars = entry.stars;
    void noteSeen({
      // ref 用归一后的写法（npm 去版本、git 去协议）——与已装集、hub 侧同一个写法。
      ref: piRefOf(source),
      title: entry.name,
      description: entry.description,
      tags: entry.category.split("/").map((c) => c.trim()).filter(Boolean),
      stars: 3,
      starsBasis: weekly != null ? "weekly-downloads" : stars != null ? "github-stars" : "signals",
      starsNote: weekly != null ? String(weekly) : stars != null ? String(stars) : "",
    });
  }, []);

  const act = useCallback(
    async (id: string, action: "install" | "uninstall", confirm?: () => Promise<boolean>) => {
      if (busyIds.has(id)) return;
      if (confirm) {
        const ok = await confirm();
        if (!ok) return;
      }
      setActionError(null);
      setBusyIds((prev) => new Set(prev).add(id));
      try {
        if (action === "install") {
          // 精选 / 扩展目录卡片的安装也走统一出口（二轮评审 P2-2b）：执行前以
          // 执行时刻的台账再判一次已装（已装的技能件再装会整目录重写）、带安装
          // 链信息；撞名如实回报——修前直接调 market_install，两样都没有。
          const result = await installRef(`curated:${id}`, undefined, askConflict);
          if (result.kind === "declined") {
            await load();
            return;
          }
          // 装后引导卡（精选源）——curated 条目即卡数据源；走全局出口（v0.10.1
          // 需求5 F1）。执行时已装的不算这次装的，不出卡。
          const entry = curated.find((c) => c.id === id);
          if (entry && result.kind === "installed") {
            showInstallGuide([
              {
                title: entry.title,
                kind: mapGuideKind(entry.kind),
                description: entry.description,
                usageHint: entry.usage_hint,
              },
            ]);
          }
        } else {
          await invokeCommand<string>("market_uninstall", { pluginId: id });
        }
        onChanged?.();
        await load();
      } catch (e) {
        setActionError(userFacingError(e));
      } finally {
        setBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    },
    [askConflict, busyIds, curated, load, mapGuideKind, onChanged],
  );

  const installSkill = useCallback(
    async (entry: SkillhubEntry) => {
      const ok = await confirmDialog({
        title: t("market.skillConfirmTitle", { defaultValue: "安装技能：{{name}}", name: entry.name }),
        description: [
          `${t("market.skillSource", "来源")}：SkillHub（${entry.slug}）`,
          `${t("market.skillVersion", "版本")}：${entry.version || "latest"}`,
          `${t("market.skillPublisher", "发布者")}：${entry.publisher_name || "-"}${entry.publisher_verified ? " ✅" : ""}`,
          `${t("market.skillApiKey", "需要 API Key")}：${entry.requires_api_key ? t("common.yes", "是") : t("common.no", "否")}`,
          t("market.skillRiskNote", "技能为第三方提示词文件包，安装后智能体可读取执行；已校验包含 SKILL.md 且拒绝路径穿越。"),
        ].join("\n"),
        confirmText: t("market.install", "安装"),
      });
      if (!ok) return;
      if (busyIds.has(entry.slug)) return;
      setActionError(null);
      setBusyIds((prev) => new Set(prev).add(entry.slug));
      try {
        // 与套装 / 推荐卡 / 建议条同一个安装出口：执行时再判一次已装——台账可能
        // 比卡片旧，已装的技能再装一次会把技能目录整目录重写。
        const result = await installRef(`skillhub:${entry.slug}`, undefined, askConflict);
        // 装后引导卡（技能源）——描述首句为建议 prompt；requires_api_key 给一键
        // 到配置位。走全局出口（v0.10.1 需求5 F1）。
        if (result.kind === "installed") {
          showInstallGuide([
            {
              title: entry.name,
              kind: "skill",
              description: entry.description,
              requiresApiKey: entry.requires_api_key,
              usageHint: entry.description ? firstSentence(entry.description) : undefined,
            },
          ]);
        }
        await load();
      } catch (e) {
        setActionError(userFacingError(e));
      } finally {
        setBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(entry.slug);
          return next;
        });
      }
    },
    [askConflict, busyIds, confirmDialog, firstSentence, load, t],
  );

  const uninstallSkill = useCallback(
    async (slug: string) => {
      if (busyIds.has(slug)) return;
      setActionError(null);
      setBusyIds((prev) => new Set(prev).add(slug));
      try {
        await invokeCommand<string>("skillhub_uninstall", { slug });
        await load();
      } catch (e) {
        setActionError(userFacingError(e));
      } finally {
        setBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(slug);
          return next;
        });
      }
    },
    [busyIds, load],
  );

  // ── v0.9.8 需求5（合并版）：套装/推荐条目解析 ─────────────────────────
  // 执行器抽离至 useEquipmentRunner（五修：取消令牌/重试保历史/失败原因/
  // 安全行/类型名）；此处仅条目解析。
  /** curated:/skillhub:/pi: 引用 → 展示条目（curated: 未命中 = 清单漂移
   * 不可用；skillhub/pi 下架在安装期以失败态呈现——单项失败不打断整批）。
   *  五修⑤：类型名精确（kindNameOf 单源）+ skillhub 友好名（标签库 title）。
   *  已装判定三源同一个集合（评审修复轮 R2 / R2-6：修前各前缀各看一个状态，
   *  pi: 条目写死未装）。台账读不到时是「不明」（unknown）：行显示「状态未知」，
   *  不进安装队列（二轮评审 P2-6：修前按空集算，显示未安装、可勾可装）。 */
  const equipTagsRef = useRef<EquipmentTagRow[]>([]);
  useEffect(() => {
    void fetchEquipmentTags().then((rows) => {
      equipTagsRef.current = rows;
    });
  }, []);
  const resolveBundleItem = useCallback(
    (ref: string): BundleItemInfo => {
      const known = !installedUnknown;
      const isInstalled = known && isInstalledRef(installedRefs, ref);
      const state = { installed: isInstalled, unknown: !known };
      const shelf = equipTagsRef.current.find((r) => r.ref === ref);
      // 货架行上的口径字段；没有行时是默认三星、没有依据、没有下载量。
      const shelfStars = {
        stars: shelf?.stars ?? 3,
        starsBasis: shelf?.stars_basis,
        starsNote: shelf?.stars_note,
        downloads: shelf?.downloads ?? null,
        downloadsAt: shelf?.downloads_at ?? null,
      };
      if (ref.startsWith("curated:")) {
        const id = ref.slice("curated:".length);
        const e = bundleCuratedRef.current.find((c) => c.id === id);
        if (!e) return { title: ref, kindName: "-", ...state, unavailable: true, stars: 3 };
        return {
          title: e.title,
          kindName: kindNameOf(ref, (e as { kind?: string }).kind, t),
          ...state,
          unavailable: false,
          stars: (e as { stars?: number }).stars ?? 3,
        };
      }
      if (ref.startsWith("skillhub:")) {
        const slug = ref.slice("skillhub:".length);
        // 五修⑤：skillhub 条目友好名——标签库 title（无则回退 slug）。
        return {
          title: shelf?.title || slug,
          kindName: kindNameOf(ref, undefined, t),
          ...state,
          unavailable: false,
          ...shelfStars,
        };
      }
      if (ref.startsWith("pi:")) {
        const source = ref.slice("pi:".length);
        return {
          title: shelf?.title || source,
          kindName: kindNameOf(ref, undefined, t),
          ...state,
          unavailable: false,
          ...shelfStars,
        };
      }
      return { title: ref, kindName: "-", installed: false, unknown: false, unavailable: true, stars: 3 };
    },
    [installedUnknown, installedRefs, t],
  );

  /** 当前这一轮运行是哪个弹层发起的（套装 id）。弹层关掉后运行还在途时，用户
   *  可能打开的是别的套装——那一轮的行状态与汇总不属于这里。 */
  const bundleRunOwnerRef = useRef<string | null>(null);
  /** 弹层里显示的那一轮的行状态：只有「当前弹层就是发起它的那一个」才显示。
   *  执行器忙不忙是另一回事（bundleRunner.running 全局一份），见页脚。 */
  const runShown = bundleOpen !== null && bundleRunOwnerRef.current === bundleOpen.id;
  const shownStatuses = runShown ? bundleRunner.statuses : NO_STATUSES;

  /** 这次要点装的行：必备或勾选、未装、可用、已装态明确，且本轮还没落定——
   *  已成功的不重复装，失败的走「重试失败项」；「未安装」的行（取消剩余项、
   *  撞名时取消）留在这里，可以再点安装。 */
  const bundleTargets = useMemo(() => {
    if (!bundleOpen) return [];
    const settled = new Set(
      shownStatuses.filter((s) => s.state === "ok" || s.state === "fail").map((s) => s.ref),
    );
    return bundleOpen.items
      .filter((i) => (i.required || bundleChecked.has(i.ref)) && !settled.has(i.ref))
      .filter((i) => {
        const info = resolveBundleItem(i.ref);
        return !info.installed && !info.unavailable && !info.unknown;
      });
  }, [bundleOpen, bundleChecked, shownStatuses, resolveBundleItem]);

  /** 弹层启动安装（执行器完成后刷新清单——与旧执行器行为一致）。运行未落定
   *  不接受新一轮（执行器自己也会拦）。 */
  const startBundleRun = useCallback(() => {
    if (!bundleOpen || bundleRunner.running || bundleTargets.length === 0) return;
    bundleRunOwnerRef.current = bundleOpen.id;
    bundleRunner.setOnDone((finalStatuses) => {
      onChanged?.();
      // 最新的 load()：弹层关掉后在途的那一轮落定时，用户可能已经换了页签。
      void loadRef.current();
      bundleRunner.setOnDone(null);
      // v0.10.1 需求5 F1：装完有下文——装成的几件出一张汇总引导卡（与其他
      // 入口同一个出口）。一件都没装成就不出。
      const installed = finalStatuses.filter((s) => s.state === "ok");
      if (installed.length > 0) {
        void showGuideForRefs(installed.map((s) => ({ ref: s.ref, title: resolveBundleItem(s.ref).title })));
      }
    });
    // 市场侧安装统一记 via=market-zone（入门套装/动态推荐同面）。
    bundleRunner.run(bundleTargets.map((i) => ({ ref: i.ref, meta: { via: "market-zone" } })));
  }, [bundleOpen, bundleRunner, bundleTargets, onChanged, resolveBundleItem]);

  // 二轮评审 P1-1：弹层开合与运行落定解耦。
  // 修前运行期间不让关（Esc / 遮罩 / × 都被忽略）：点「取消剩余项」只作废后面
  // 的项，在途那一件落定前弹层关不掉；后端安装子进程没有期限，网络挂起时用户
  // 被困在模态弹层里。
  // 现在：关 = 结束这次使用——剩余项不再发起（等同取消），在途那一件任其落定
  //（结果照样落、onDone 照样刷新清单）。关的时候不 reset（reset 会丢掉在途结果、
  // 收尾回调也不触发），落定后由下面的收尾清掉。
  const closeBundle = () => {
    const wasRunning = bundleRunner.running;
    if (wasRunning) bundleRunner.cancel();
    setBundleOpen(null);
    if (!wasRunning) bundleRunner.reset();
  };
  const resetBundleRun = bundleRunner.reset;
  const bundleRunning = bundleRunner.running;
  const bundleStatuses = bundleRunner.statuses;
  /** 在途的那一轮落定后，结果没人看了（弹层关着，或开着的是别的套装）→ 清掉，
   *  下次打开是全新一轮。弹层开着且就是发起它的那一个 → 结果留给用户看。 */
  useEffect(() => {
    if (bundleRunning || bundleStatuses.length === 0) return;
    if (bundleOpen === null || bundleRunOwnerRef.current !== bundleOpen.id) resetBundleRun();
  }, [bundleRunning, bundleStatuses, bundleOpen, resetBundleRun]);
  /** 再打开的还是发起那一轮的套装、且那一轮在途：接着看它（进行中如实显示、
   *  勾选保持原样）；其余情况打开是全新一轮的勾选。 */
  const resumesRun = (id: string) => bundleRunner.running && bundleRunOwnerRef.current === id;

  /** 已装态的提示（页签级，独立于清单长度）：读不到 / 这次刷新失败 + 重试。
   *  弹层是模态的，盖住页面的提示——弹层里已装态不明时自己也要说一声。 */
  const renderInstalledNotice = (where: "page" | "dialog") =>
    installedUnknown || installedStale ? (
      <div
        role="status"
        data-installed-notice={where}
        className="flex flex-wrap items-center gap-2 rounded-md border border-l3 bg-fill px-3 py-2 text-xs text-foreground"
      >
        <span className="flex-1">
          {installedUnknown
            ? t("market.installedUnreadable", "暂时无法判断哪些插件已安装")
            : t("market.installedStale", "没能刷新已安装清单，显示的是上一次的结果")}
        </span>
        <Button size="sm" variant="outline" className="h-6 px-2 text-2xs" onClick={() => void load()}>
          {t("market.retry", "重试")}
        </Button>
      </div>
    ) : null;

  const sceneTabs = useMemo(
    () => [{ id: "all", label: t("market.sceneAll", "全部") }, ...PLUGIN_SCENES.map((s) => ({ id: s.id, label: t(s.nameKey) }))],
    [t],
  );

  const sources: Array<{ key: MarketSource; icon: typeof Sparkles; label: string }> = [
    { key: "curated", icon: Sparkles, label: t("market.sourceCurated", "精选") },
    { key: "extensions", icon: Package, label: t("market.sourceExtensions", "扩展生态") },
    { key: "skills", icon: Bot, label: t("market.sourceSkills", "技能市场") },
  ];

  return (
    <div className="flex flex-col gap-3">
      {/* 三源页签 + 场景筛选（精选/技能市场有效） */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-l1 pb-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {sources.map((s) => (
            <button
              key={s.key}
              type="button"
              onClick={() => {
                setSource(s.key);
                setPage(1);
              }}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors",
                source === s.key
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-hover hover:text-foreground",
              )}
            >
              <s.icon className="h-3 w-3" />
              {s.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          {source === "extensions" && (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-2xs"
              disabled={reloading}
              onClick={() =>
                void (async () => {
                  setReloading(true);
                  setActionError(null);
                  try {
                    const fresh = await invokeCommand<PiindexEntry[]>("piindex_refresh");
                    setPiindex(fresh ?? []);
                  } catch (e) {
                    setActionError(userFacingError(e));
                  } finally {
                    setReloading(false);
                  }
                })()
              }
            >
              {reloading ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
              <span className="ml-0.5">{t("market.updateList", "更新清单")}</span>
            </Button>
          )}
          <Button variant="outline" size="sm" title={t("config.refresh")} aria-label={t("config.refresh")} onClick={() => void load()} disabled={loading}>
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
          </Button>
        </div>
      </div>

      {/* 市场推荐区（v0.10.1 需求5 M1 / G1）：「为你推荐」按最近活跃项目的项目标签
          匹配，命中 1 件就出（没有项目、或标签一件都对不上时按场景回落）；其后是
          入门套装卡——你的场景排前，装齐的标「已装齐」排后。入门套装卡是市场内容，
          不受推荐开关影响（代定项 E24）。 */}
      {source === "curated" && (recommendZone || orderedBundles.length > 0) && (
        <div className="flex items-stretch gap-2 overflow-x-auto pb-0.5" data-bundle-row="">
          <span className="shrink-0 self-center text-2xs text-muted-foreground">
            {t("market.bundleSection", "插件推荐")}
          </span>
          {recommendZone && (
            <button
              type="button"
              data-bundle-card="dynamic"
              data-bundle-basis={recommendZone.basis}
              onClick={() => {
                setBundleOpen({
                  id: "bundle-dynamic",
                  scene: "custom",
                  title: t("market.recommendForYou", "为你推荐"),
                  description: recommendZoneNote(recommendZone, t),
                  items: recommendZone.items.map((e) => ({ ref: e.ref, required: false })),
                });
                // 自适应推荐卡默认全勾（为项目挑的、且都是未装件；微调是减法）。
                // 它发起的那一轮还在途时接着看它：勾选保持原样。
                if (!resumesRun("bundle-dynamic")) setBundleChecked(new Set(recommendZone.items.map((e) => e.ref)));
              }}
              className="shrink-0 rounded-lg border border-primary/60 bg-primary/10 px-3 py-1.5 text-left transition-colors"
            >
              <div className="text-xs font-medium text-foreground">
                {t("market.recommendForYou", "为你推荐")}
                <span className="ml-1 text-2xs font-normal text-muted-foreground">
                  {recommendZone.items.length} {t("market.bundleItems", { defaultValue: "{{n}} 项", n: "" })}
                </span>
              </div>
              <div className="max-w-64 truncate text-2xs text-muted-foreground">
                {recommendZoneNote(recommendZone, t)}
              </div>
            </button>
          )}
          {orderedBundles.map(({ bundle: b, complete }) => (
            <button
              key={b.id}
              type="button"
              data-bundle-card={b.scene}
              data-bundle-complete={complete ? "" : undefined}
              onClick={() => {
                setBundleOpen(b);
                // 入门套装默认勾必备（粗场景兜底；细分由自适应推荐承担）。
                // 它发起的那一轮还在途时接着看它：勾选保持原样。
                if (!resumesRun(b.id)) setBundleChecked(new Set(b.items.filter((i) => i.required).map((i) => i.ref)));
              }}
              className={cn(
                "shrink-0 rounded-lg border px-3 py-1.5 text-left transition-colors",
                scene === b.scene
                  ? "border-primary/60 bg-primary/10"
                  : "border-l2 hover:border-primary/40",
                complete && "opacity-60",
              )}
            >
              <div className="text-xs font-medium text-foreground">
                {b.title}
                {complete && (
                  <span className="ml-1.5 text-2xs font-normal text-muted-foreground">
                    {t("market.bundleComplete", "已装齐")}
                  </span>
                )}
              </div>
              <div className="text-2xs text-muted-foreground">
                {t("market.bundleItems", { defaultValue: "{{n}} 项", n: b.items.length })} · {b.description}
              </div>
            </button>
          ))}
        </div>
      )}


      {/* 工具行（十四轮 UI 统一，业界通行布局：筛选 chips 在左、搜索框恒
          最右、结构各页签恒定）：场景筛选（精选/技能）或分类筛选（扩展）；
          搜索三源统一——精选本地过滤 / 扩展在线库过滤 / 技能市场检索。 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1 text-2xs">
          {source !== "extensions"
            ? sceneTabs.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => {
                    setScene(s.id);
                    setPage(1);
                  }}
                  className={cn(
                    "rounded-full border px-2 py-0.5 transition-colors",
                    scene === s.id
                      ? "border-primary/60 bg-primary/10 text-primary-ink"
                      : "border-l2 text-muted-foreground hover:border-primary/40",
                  )}
                >
                  {s.label}
                </button>
              ))
            : extCategories.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => {
                    setExtCategory(c);
                    setExtPage(1);
                  }}
                  className={cn(
                    "rounded-full border px-2 py-0.5 transition-colors",
                    extCategory === c
                      ? "border-primary/60 bg-primary/10 text-primary-ink"
                      : "border-l2 text-muted-foreground hover:border-primary/40",
                  )}
                >
                  {c === "all" ? t("market.sceneAll", "全部") : c}
                </button>
              ))}
        </div>
        <MarketSearchBox
          value={source === "skills" ? keyword : source === "extensions" ? onlineKw : curatedKw}
          onChange={(v) => {
            if (source === "skills") {
              setKeyword(v);
              setPage(1);
            } else if (source === "extensions") {
              setOnlineKw(v);
              setExtPage(1);
            } else {
              setCuratedKw(v);
            }
          }}
          placeholder={t("market.searchUnified", "搜索…")}
        />
      </div>

      {actionError && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-xs text-(--state-err-ink)">
          {actionError}
        </div>
      )}

      {/* 已装态的提示：独立于清单长度——台账读不到时每张卡片都是「状态未知」，
          这里说明原因并给重试（二轮评审 P2-6）。 */}
      {renderInstalledNotice("page")}

      {/* 需求15：清单状态条（扩展生态页签）——本次靠本机兕底拿到的写「可能
          不是最新」；清单数据 ≥7 天没同步写「N 天没更新」（定时任务挂了）。 */}
      {source === "extensions" && registryStatus?.from_fallback && (
        <div
                    data-registry-notice="fallback"
          className="flex items-center gap-2 rounded-md border border-l3 bg-fill px-3 py-2 text-xs text-foreground"
        >
          {t("market.listMaybeStale", "清单可能不是最新")}
        </div>
      )}
      {source === "extensions" &&
        registryStatus?.days_stale != null &&
        registryStatus.days_stale >= 7 && (
          <div
                        data-registry-notice="stale"
            className="flex items-center gap-2 rounded-md border border-l3 bg-fill px-3 py-2 text-xs text-foreground"
          >
            {t("market.listStaleDays", "清单 {{days}} 天没更新了", { days: registryStatus.days_stale })}
          </div>
        )}

      {/* v0.9.8 需求8 D8-1：后台拉到新目录的页内横幅（替代自动 reload 打断
          浏览）——点查看刷新列表；× 关闭不刷新（下次事件再提示）。 */}
      {catalogUpdated && (
        <div className="flex items-center gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-xs text-foreground">
          <span className="flex-1">{t("market.catalogUpdated", "市场目录已更新")}</span>
          <Button
            size="sm"
            variant="outline"
            className="h-6 px-2 text-2xs"
            onClick={() => {
              setCatalogUpdated(false);
              // 更新的是扩展在线库的目录：在扩展生态页签就地刷新；在别的页签
              // 点「查看」= 切过去看新目录（页签切换自己的 load() 会拉目录）。
              // 修前一律只重载当前页签——在精选 / 技能页签点了没有任何变化。
              if (source === "extensions") {
                void load();
              } else {
                setSource("extensions");
                setPage(1);
              }
            }}
          >
            {t("market.catalogUpdatedView", "查看")}
          </Button>
          <button
            type="button"
            aria-label={t("market.catalogUpdatedDismiss", "关闭")}
            className="rounded p-1 text-muted-foreground hover:bg-hover hover:text-foreground"
            onClick={() => setCatalogUpdated(false)}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs text-(--state-err-ink)">
          {source === "skills" ? t("market.skillNetworkError", "技能市场暂时不可用（网络）") : error}
          <Button variant="outline" size="sm" className="ml-3 h-6 px-2 text-2xs" onClick={() => void load()}>
            {t("market.retry", "重试")}
          </Button>
        </div>
      )}

      {/* 精选。已装态首次读取还没回来时画卡片骨架（需求27 批次03：不再空着等），读到后原位替换成卡片。 */}
      {source === "curated" && !error && installedPending && <SkeletonCards cards={6} />}
      {source === "curated" && !error && !installedPending && (
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(240px,1fr))]">
          {curated
            .filter((e) => {
              const q = curatedKw.trim().toLowerCase();
              // v0.10.1 需求5 H1：标签补成了「说出口的话」，搜索也按标签匹配。
              return !q || [e.title, e.description, e.id, ...(e.tags ?? [])].join(" ").toLowerCase().includes(q);
            })
            .map((entry) => {
            const state = installedStateOf(`curated:${entry.id}`);
            return (
              <div
                key={entry.id}
                className="flex flex-col gap-1.5 rounded-lg border border-l2 bg-background p-3"
                data-market-card={`curated:${entry.id}`}
                data-installed-state={state}
              >
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{entry.title}</span>
                  {entry.required && (
                    <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-2xs text-muted-foreground">
                      {t("market.requiredBadge", "系统内置")}
                    </Badge>
                  )}
                </div>
                <p className="line-clamp-2 text-2xs leading-relaxed text-muted-foreground" title={entry.description}>
                  {entry.description}
                </p>
                <div className="mt-auto flex items-center gap-1 pt-1">
                  {entry.scenes.length > 0 && (
                    <span className="text-2xs text-muted-foreground/70">
                      {entry.scenes.map((s) => t(`scenes.${s}`, s)).join(" · ")}
                    </span>
                  )}
                  {/* v0.10.1 需求5 H2：没指定场景的非必需件按「通用」进所有场景（主题不标）。 */}
                  {entry.scenes.length === 0 && isGeneralCurated(entry) && (
                    <span className="text-2xs text-muted-foreground/70" data-market-general="">
                      {t("scenes.general", "通用")}
                    </span>
                  )}
                  <span className="flex-1" />
                  {/* 台账读不到：不给「未安装」的结论，也不出安装 / 卸载入口。 */}
                  {state === "unknown" ? (
                    <InstalledUnknownTag label={t("market.installedUnknown", "状态未知")} />
                  ) : entry.required ? (
                    state === "installed" ? (
                      <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
                        <Check className="h-3 w-3" />
                        {t("market.installed", "已安装")}
                      </span>
                    ) : null
                  ) : state === "installed" ? (
                    <>
                      <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
                        <Check className="h-3 w-3" />
                        {t("market.installed", "已安装")}
                      </span>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 text-(--state-err-ink) hover:text-(--state-err-ink)"
                        disabled={busyIds.has(entry.id)}
                        aria-label={t("market.uninstall", "卸载")}
                        title={t("market.uninstall", "卸载")}
                        onClick={() => void act(entry.id, "uninstall")}
                      >
                        {busyIds.has(entry.id) ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      className="h-6 px-2 text-2xs"
                      disabled={busyIds.has(entry.id)}
                      onClick={() => void act(entry.id, "install")}
                    >
                      {busyIds.has(entry.id) ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Download className="h-3 w-3" />
                      )}
                      <span className="ml-0.5">{t("market.install", "安装")}</span>
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
          {(curatedKw.trim()
            ? curated.filter((e) => {
                const q = curatedKw.trim().toLowerCase();
                return [e.title, e.description, e.id, ...(e.tags ?? [])].join(' ').toLowerCase().includes(q);
              }).length === 0
            : curated.length === 0) &&
            !loading && (
            <p className="col-span-full py-8 text-center text-sm text-muted-foreground">
              {t("market.curatedEmpty", "该场景暂无精选条目")}
            </p>
          )}
        </div>
      )}

      {/* 扩展生态 */}
      {source === "extensions" && !error && (
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(260px,1fr))]">
          {extensions.map((pkg) => {
            const state = installedStateOf(`curated:${pkg.plugin_id}`);
            const required = state === "installed" && curated.find((c) => c.id === pkg.plugin_id)?.required;
            // v0.10.0 用户装包反馈收口：内置 pi 扩展包（后端按 PI_PACKAGE_PLUGIN_MAP
            // 全集判，含非 required 的 pi-lens）不可卸载——目录卡此前按 curated 的
            // required 判，pi-lens 漏了过去，出的「卸载」还真能卸掉。
            const builtin = state === "installed" && !!pkg.builtin;
            return (
              <div
                key={pkg.plugin_id}
                className="flex flex-col gap-1.5 rounded-lg border border-l2 bg-background p-3"
                data-market-card={`curated:${pkg.plugin_id}`}
                data-installed-state={state}
              >
                <div className="flex items-center gap-2">
                  <Package className="h-4 w-4 shrink-0 text-primary-ink/70" />
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium" title={pkg.name}>
                    {pkg.name}
                  </span>
                  <span className="shrink-0 font-mono text-2xs text-muted-foreground/70">v{pkg.version}</span>
                </div>
                <p className="line-clamp-2 text-2xs leading-relaxed text-muted-foreground">{pkg.description}</p>
                <div className="mt-auto flex items-center gap-1 pt-1">
                  <span className="flex-1" />
                  {state === "unknown" ? (
                    <InstalledUnknownTag label={t("market.installedUnknown", "状态未知")} />
                  ) : builtin || required ? (
                    <Badge variant="outline" className="px-1.5 py-0 text-2xs text-muted-foreground">
                      {t("market.requiredBadge", "系统内置")}
                    </Badge>
                  ) : state === "installed" ? (
                    <>
                      <span className="text-2xs text-muted-foreground">{t("market.installed", "已安装")}</span>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 text-(--state-err-ink) hover:text-(--state-err-ink)"
                        disabled={busyIds.has(pkg.plugin_id)}
                        aria-label={t("market.uninstall", "卸载")}
                        title={t("market.uninstall", "卸载")}
                        onClick={() => void act(pkg.plugin_id, "uninstall")}
                      >
                        {busyIds.has(pkg.plugin_id) ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      className="h-6 px-2 text-2xs"
                      disabled={busyIds.has(pkg.plugin_id)}
                      onClick={() => void act(pkg.plugin_id, "install")}
                    >
                      {busyIds.has(pkg.plugin_id) ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
                      <span className="ml-0.5">{t("market.install", "安装")}</span>
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

          {/* 需求15：完整包名直查镜像不是 pi 扩展（或 npm 上没有）的提示。 */}
          {source === "extensions" && !error && lookup?.state === "miss" && lookup.message && (
            <div
                            data-lookup-miss=""
              className="rounded-md border border-l3 bg-fill px-3 py-2 text-xs text-foreground"
            >
              {lookup.message}
            </div>
          )}

          {/* v0.9.8 需求8 A3：扩展目录慢载兜底（无缓存+拉取中：先加载中态，
          8s 后转「网络不佳」+重试；预拉取就位后仅首装首开可见）。
          D8-2：npm 兜底已有数据（online）时整块撤下——修前兜底出列表但
          转圈永挂；重试钮 8s 提示出现即允许点击（修前等 20s 超时+兜底
          全程约 40s 才可点）。 */}
      {source === "extensions" && !error && piindex === null && online === null && (
        <div className="flex flex-col items-center gap-2 py-10 text-xs text-muted-foreground" data-ext-loading="">
          {extSlow ? (
            <>
              <span>{t("market.extSlow", "网络不佳，目录加载较慢——可稍后重试")}</span>
              <Button size="sm" variant="outline" disabled={loading && !extSlow} onClick={() => void load()}>
                <RefreshCw className="h-3.5 w-3.5" />
                <span className="ml-1">{t("market.retry", "重试")}</span>
              </Button>
            </>
          ) : (
            /* 需求27 批次03：目录读取期画卡片骨架（对齐目录卡形状），不再画转圈与「目录加载中…」文字；
                慢网 8s 后仍转上面的可行动兑底（文字 + 重试钮）——那是告知不是加载指示。 */
            <SkeletonCards cards={6} className="w-full" gridClass="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(260px,1fr))]" />
          )}
        </div>
      )}

      {/* 扩展生态 · 在线库（需求3 补充：Pi Index 主源，npm 兜底） */}
      {source === "extensions" && !error && (piindex || online) && (
        <div>
          {/* 小节标题（工具行统一承载分类筛选与搜索——十四轮 UI 统一）。 */}
          <div className="mb-2 text-xs font-medium text-muted-foreground">
            {piindex
              ? t("market.onlineLibPiindex", "在线扩展库")
              : t("market.onlineLib", "在线扩展库")}
          </div>
          {/* Pi Index 目录卡片（主源；npm/git 源都可装——git 卡安装命令尾段即源） */}
          {piindex && (
            <>
              <div className="grid gap-2.5 [grid-template-columns:repeat(auto-fill,minmax(300px,1fr))]">
                {pagedPiindex.map((entry) => {
                  // 安装源：npm 卡 npm:<pkg>；git 卡取安装命令尾段（git:github.com/…）。
                  const source = entry.npm_package
                    ? "npm:" + entry.npm_package
                    : entry.install_command.replace(/^pi install /, "");
                  // 已装判定走统一已装集（注册串带版本 / git 源带 https 前缀都归一）。
                  // 台账读不到时是「不明」：不给「未安装」的结论，也不出安装入口。
                  const state = installedStateOf(`pi:${source}`);
                  const installed = state === "installed";
                  // 评审需求16：系统内置判定——catalog 命中即内置（对齐后端
                  // guard_uninstall_target 的 PI_PACKAGE_PLUGIN_MAP 全集口径；
                  // 修复轮回归收口：此前按「curated required」判，pi-lens 非
                  // required 却在内置集，会出现点了必报错的卸载钮）。
                  const builtin = installed && extensions.some(
                    (pkg) => installedSourceMatchesPiindex(pkg.source, entry),
                  );
                  // 需求15 方案 A：冲突停用态——本卡未注册但台账有（被某个
                  // 已装扩展顶掉）→ 显示「已停用（被 XX 替代）」；内置项不可
                  // 删除（只读提示），用户项可删除（复用卸载链，含台账清理）。
                  const pkgDirOf = (src: string) => {
                    const rest = src.replace(/^npm:/, "");
                    const at = rest.lastIndexOf("@");
                    return at > 0 ? rest.slice(0, at) : rest;
                  };
                  const overrideEntry = state === "missing" && entry.npm_package
                    ? piOverrides.find((o) => pkgDirOf(o.source) === entry.npm_package)
                    : undefined;
                  return (
                    <div
                      key={entry.name + (entry.github_url ?? "")}
                      className="flex flex-col gap-1.5 rounded-lg border border-l2 bg-background p-3"
                      data-market-card={`pi:${source}`}
                      data-installed-state={state}
                    >
                      <div className="flex items-center gap-2">
                        <Package className="h-4 w-4 shrink-0 text-primary-ink/70" />
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium" title={entry.name}>{entry.name}</span>
                        <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-2xs text-muted-foreground">{entry.category}</span>
                      </div>
                      <p className="line-clamp-2 text-2xs leading-relaxed text-muted-foreground" title={entry.description}>{entry.description || "-"}</p>
                      <div className="mt-auto flex items-center gap-1 pt-1 text-2xs text-muted-foreground/70">
                        {/* 评审 P1-11 修复：悬浮提示直出中文改 t()。 */}
                        {entry.stars != null && (
                          <span className="inline-flex items-center gap-0.5" title={t("market.githubStars", "GitHub Star 数")}>
                            <Star className="h-3 w-3" />
                            {entry.stars}
                          </span>
                        )}
                        {entry.weekly_downloads != null && (
                          <span
                            className="inline-flex items-center gap-0.5"
                            title={t("market.npmWeeklyDownloads", "npm 每周下载量")}
                            // 测试锚点（集中测试 P-R3-1）：e2e 从这个节点读周下载量，不再拿卡片
                            // 整段 textContent 正则——描述结尾的句点会被并进数字（「49万」读成「.49万」）。
                            data-market-weekly=""
                          >
                            <ArrowDownToLine className="h-3 w-3" />
                            {formatCount(entry.weekly_downloads, t)}{t("market.perWeek", "/周")}
                            {entry.download_trend && <span className={trendClass(entry.download_trend)}>{entry.download_trend}</span>}
                          </span>
                        )}
                        <span className="flex-1" />
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-6 px-1.5 text-2xs text-muted-foreground"
                          aria-label={t("market.detail", "详情")}
                          title={t("market.detail", "详情")}
                          onClick={() => openExtDetail(entry)}
                        >
                          <Info className="h-3 w-3" />
                        </Button>

                        {/* 需求15 方案 A：冲突停用态呈现（内置/用户一致——说明被谁
                            替代；卸载替代者时自动恢复，此处只读）。
                            2026-11-27 公司连接中断修复：replaced_by 以 runtime: 开头的是
                            「装载失败自动停用」（无替代者），换一套文案。 */}
                        {overrideEntry &&
                          (() => {
                            // v0.10.0 需求6 补修：没有替代者的停用是用户在插件中心关掉的，
                            // 换一套说明（原因的判定见 stopKindOf）。
                            const stopKind = stopKindOf(overrideEntry.replaced_by);
                            const badge =
                              stopKind === "runtime"
                                ? t("market.runtimeDisableBadge", "已停用·装载失败自动停用")
                                : stopKind === "manual"
                                  ? t("market.manualDisableBadge", "已停用")
                                  : t("market.overrideBadge", {
                                      defaultValue: "已停用·被 {{name}} 替代",
                                      name: pkgDirOf(overrideEntry.replaced_by),
                                    });
                            const hint =
                              stopKind === "runtime"
                                ? t("market.runtimeDisableHint", "已停用：该扩展装载失败，已自动停用（更新或修复后可在详情中重新启用）")
                                : stopKind === "manual"
                                  ? t("market.manualDisableHint", "已停用：已在插件中心关掉，可在那里重新打开")
                                  : t("market.overrideHint", {
                                      defaultValue: "已停用：被 {{name}} 替代（卸载该扩展时自动恢复）",
                                      name: pkgDirOf(overrideEntry.replaced_by),
                                    });
                            return (
                              <span className="max-w-32 truncate text-2xs text-(--state-warn-ink)/90" title={hint}>
                                {badge}
                              </span>
                            );
                          })()}
                        {state === "installed" && (
                          <>
                            {/* 需求4 D4-8b：已装态界面行（登记簿驱动）+ D4-6
                                持久入口（新增适配；与引导卡同一预填链）。 */}
                            {(() => {
                              const entry = extGui.get(packageKeyOf(source));
                              if (!entry || entry.state === "disabled") return null;
                              const launch = () =>
                                onLaunchDescribe?.(
                                  buildGuiAdaptDraft(t, { title: entry.display, packageName: packageKeyOf(source) }),
                                );
                              return (
                                <span className="flex items-center gap-1 text-2xs text-muted-foreground/80">
                                  <span>{t("market.extGuiLabel", "界面")}</span>
                                  {entry.adapters.length > 0 ? (
                                    <>
                                      <span className="max-w-[160px] truncate underline decoration-dotted" title={entry.adapters.map((a) => a.plugin_id).join(t("common.listSeparator", "、"))}>
                                        {entry.adapters.map((a) => a.plugin_id).join(t("common.listSeparator", "、"))}
                                      </span>
                                      <Button variant="outline" size="sm" className="h-4 px-1.5 text-2xs" onClick={launch}>
                                        {t("market.addAdaptAction", "新增适配")}
                                      </Button>
                                    </>
                                  ) : entry.gui_verdict === "noneeded" || entry.gui_verdict === "session" ? (
                                    <span className="flex items-center gap-1" title={entry.verdict_note ?? undefined}>
                                      {entry.gui_verdict === "session"
                                        ? t("market.extGuiSession", "会话内呈现")
                                        : t("market.extGuiNotNeeded", "后台能力（无独立界面）")}
                                      <button
                                        type="button"
                                        className="underline decoration-dotted underline-offset-2 hover:text-foreground"
                                        onClick={() => {
                                          void invokeCommand("extension_gui_verdict_set", {
                                            pkgKey: entry.pkg_key,
                                            verdict: "pending",
                                          })
                                            .catch(() => null)
                                            .then(() => refreshExtGui());
                                        }}
                                      >
                                        {t("market.extGuiReset", "重新判定")}
                                      </button>
                                    </span>
                                  ) : (
                                    <Button variant="outline" size="sm" className="h-4 px-1.5 text-2xs" onClick={launch}>
                                      {t("market.adaptAction", "适配")}
                                    </Button>
                                  )}
                                </span>
                              );
                            })()}
                            <span className="text-muted-foreground">{t("market.installed")}</span>
                            {/* 评审需求16：在线生态卡已装项补卸载（系统内置除外
                                ——source 构造与安装同源 npm:/git:）。 */}
                            {!builtin && (
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-6 w-6 text-(--state-err-ink) hover:text-(--state-err-ink)"
                                disabled={busyIds.has(source)}
                                aria-label={t("market.uninstall", "卸载")}
                                title={t("market.uninstall", "卸载")}
                                onClick={() =>
                                  void (async () => {
                                    // 需求4 D4-8b：卸载双向提示——扩展被适配件
                                    // 使用时先确认（界面将停用）。
                                    const entry = extGui.get(packageKeyOf(source));
                                    if (entry && entry.adapters.length > 0) {
                                      const ok = await confirmDialog({
                                        title: t("market.uninstall", "卸载"),
                                        description:
                                          t("market.uninstallExtDepsWarn", {
                                            defaultValue: "该扩展被 {{n}} 个界面插件使用：{{names}}——卸载后这些界面将停用",
                                            n: entry.adapters.length,
                                            names: entry.adapters.map((a) => a.plugin_id).join(t("common.listSeparator", "、")),
                                          }),
                                        confirmText: t("market.uninstall", "卸载"),
                                        variant: "destructive",
                                      });
                                      if (!ok) return;
                                    }
                                    setActionError(null);
                                    setBusyIds((prev) => new Set(prev).add(source));
                                    try {
                                      await invokeCommand<string>("pi_package_uninstall_online", { source });
                                      await load();
                                      await refreshExtGui();
                                      onChanged?.();
                                    } catch (e) {
                                      setActionError(userFacingError(e));
                                    } finally {
                                      setBusyIds((prev) => { const next = new Set(prev); next.delete(source); return next; });
                                    }
                                  })()
                                }
                              >
                                {busyIds.has(source) ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
                              </Button>
                            )}
                          </>
                        )}
                        {/* v0.10.3 需求9 (D1-b)：登记簿里关着的包不再给「安装」——安装入口
                            不绕过启停开关（修前点了会被后端悄悄注册回去：市场说已装、插件
                            中心说关着）。只给「去插件中心打开」，跳到插件中心「已安装 →
                            扩展包」那张卡。其它安装入口（会话推荐卡等）由后端停用闸拒绝。 */}
                        {overrideEntry && (
                          <Button
                            size="sm"
                            className="h-6 px-2 text-2xs"
                            onClick={() => openPluginCenterExtension(pkgDirOf(overrideEntry.source))}
                          >
                            <span className="ml-0.5">{t("market.openInPluginCenter", "去插件中心打开")}</span>
                          </Button>
                        )}
                        {state === "unknown" ? (
                          <InstalledUnknownTag label={t("market.installedUnknown", "状态未知")} />
                        ) : state === "missing" && !overrideEntry && (
                          <Button
                            size="sm"
                            className="h-6 px-2 text-2xs"
                            disabled={busyIds.has(source)}
                            onClick={() =>
                              void (async () => {
                                setActionError(null);
                                setBusyIds((prev) => new Set(prev).add(source));
                                try {
                                  // 安装走 pi 包管理器（npm/git 装载 + settings.json
                                  // 注册一步完成，装完 hub 提示启用）。安装与结果判读
                                  // 都经 installRef——与套装弹层 / 会话推荐卡 / npm
                                  // 检索兜底卡同一个出口（需求15 方案 A：工具名冲突时
                                  // 后端回滚并返回待确认，这里弹确认卡，用户选择继续
                                  //（停用对手并安装）或取消（保持未装））。
                                  const result = await installRef(`pi:${source}`, undefined, askConflict);
                                  if (result.kind === "declined") {
                                    await load();
                                    return;
                                  }
                                  // 装后引导卡（扩展源）——GUI 适配入口；走全局出口
                                  // （v0.10.1 需求5 F1）。
                                  const gs = await guiStateFor(source);
                                  const stopped = result.kind === "installed"
                                    ? result.stopped.join(t("common.listSeparator", "、"))
                                    : "";
                                  showInstallGuide([{
                                    title: extensionDisplayName(source),
                                    kind: "extension",
                                    description:
                                      t("market.guideExtensionDesc", "具备后台能力，装后经 GUI 适配生成界面插件") +
                                      (stopped
                                        ? `\n${t("market.conflictStopped", { defaultValue: "已停用：{{items}}（卸载本扩展时自动恢复）", items: stopped })}`
                                        : ""),
                                    packageName: source,
                                    guiAdaptable: !gs.providedBy && !gs.noneeded,
                                    providedBy: gs.providedBy,
                                  }]);
                                  refreshExtGui();
                                  await load();
                                  onChanged?.();
                                } catch (e) {
                                  setActionError(userFacingError(e));
                                } finally {
                                  setBusyIds((prev) => { const next = new Set(prev); next.delete(source); return next; });
                                }
                              })()
                            }
                          >
                            {busyIds.has(source) ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
                            <span className="ml-0.5">{busyIds.has(source) ? t("equip.installing", "安装中") : t("market.install", "安装")}</span>
                          </Button>
                        )}
                      </div>
                      {/* 需求14：装中显示「安装中·已用时·走到哪一步」；挂在模块级在途状态上，离开再回仍在（验收 4）。 */}
                      <InstallProgressLine ref={`pi:${source}`} />
                    </div>
                  );
                })}
                {extTotal === 0 && (
                  <p className="col-span-full py-6 text-center text-xs text-muted-foreground">
                    {t("market.onlineEmpty", "没有匹配的扩展包")}
                  </p>
                )}
              </div>
              {extTotal > 0 && (
                <MarketPager
                  page={extPage}
                  pageCount={extPageCount}
                  total={extTotal}
                  pageSize={extPageSize}
                  onPage={setExtPage}
                  onPageSize={(n) => {
                    setExtPageSize(n);
                    setExtPage(1);
                  }}
                />
              )}
            </>
          )}
          {/* npm 检索兜底卡片（piindex 不可达时 online 非空才渲染） */}
          {online && (
          <div className="grid gap-2.5 [grid-template-columns:repeat(auto-fill,minmax(300px,1fr))]">
            {online.slice(0, 12).map((pkg) => {
              const state = installedStateOf(`pi:npm:${pkg.name}`);
              // 评审需求16 同款口径（v0.10.0 用户第三轮装包反馈补到这里）：npm 兜底卡里
              // 内置包也不出「卸载」——后端本来就会拒绝（系统内置/必装扩展不可卸载），
              // 出一个点了只报错的按钮，还和已装页、Pi Index 卡两边的口径都不一样。
              const builtin =
                state === "installed" && extensions.some((e) => catalogPackageDir(e.source) === pkg.name);
              return (
                <div
                  key={pkg.name}
                  className="flex flex-col gap-1.5 rounded-lg border border-l2 bg-background p-3"
                  data-market-card={`pi:npm:${pkg.name}`}
                  data-installed-state={state}
                >
                  <div className="flex items-center gap-2">
                    <Package className="h-4 w-4 shrink-0 text-primary-ink/70" />
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium" title={pkg.name}>
                      {pkg.name}
                    </span>
                    {pkg.version && (
                      <span className="shrink-0 font-mono text-2xs text-muted-foreground/70">v{pkg.version}</span>
                    )}
                  </div>
                  <p className="line-clamp-2 text-2xs leading-relaxed text-muted-foreground" title={pkg.description}>
                    {pkg.description || "-"}
                  </p>
                  <div className="mt-auto flex items-center gap-1 pt-1 text-2xs text-muted-foreground/70">
                    {/* 需求15：现搜兜底 / 直查镜像的每条来源标注（确认67）。 */}
                    {pkg.source_note && (
                      <span data-source-note="" className="shrink-0 rounded bg-muted px-1 py-0.5">
                        {t(pkg.source_note)}
                      </span>
                    )}
                    {pkg.publisher && <span>@{pkg.publisher}</span>}
                    {pkg.date && <span>{pkg.date}</span>}
                    <span className="flex-1" />
                    {state === "unknown" ? (
                      <InstalledUnknownTag label={t("market.installedUnknown", "状态未知")} />
                    ) : state === "installed" ? (
                      <>
                        <span className="text-muted-foreground">{t("market.installed")}</span>
                        {/* 内置包不出「卸载」：要彻底不装载去插件中心关掉它（开关），要回到
                            内置版本用「卸载更新」——两边口径与已装页一致（见上面的 builtin）。 */}
                        {!builtin && (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6 text-(--state-err-ink) hover:text-(--state-err-ink)"
                            disabled={busyIds.has(pkg.name)}
                            aria-label={t("market.uninstall", "卸载")}
                            title={t("market.uninstall", "卸载")}
                            onClick={() =>
                              void (async () => {
                                setActionError(null);
                                setBusyIds((prev) => new Set(prev).add(pkg.name));
                                try {
                                  await invokeCommand<string>("pi_package_uninstall_online", { source: "npm:" + pkg.name });
                                  await load();
                                } catch (e) {
                                  setActionError(userFacingError(e));
                                } finally {
                                  setBusyIds((prev) => { const next = new Set(prev); next.delete(pkg.name); return next; });
                                }
                              })()
                            }
                          >
                            <Trash2 className="h-3 w-3" />
                          </Button>
                        )}
                      </>
                    ) : (
                      <Button
                        size="sm"
                        className="h-6 px-2 text-2xs"
                        disabled={busyIds.has(pkg.name)}
                        onClick={() =>
                          void (async () => {
                            setActionError(null);
                            setBusyIds((prev) => new Set(prev).add(pkg.name));
                            try {
                              const source = "npm:" + pkg.name + "@" + pkg.version;
                              // 需求15 D15-1：兜底路径同样消费安装结果——撞名弹确认卡，
                              // 取消则保持未装、不出装后引导卡（修前丢弃返回值直接
                              // 报装成）。与在线库主路径、执行器同一个出口。
                              const result = await installRef(`pi:${source}`, undefined, askConflict);
                              if (result.kind === "declined") {
                                await load();
                                return;
                              }
                              // 装后引导卡（扩展检索源）——GUI 适配入口（D4-8b：已适配
                              // 重装态改示 providedBy）；走全局出口（v0.10.1 需求5 F1）。
                              const gs = await guiStateFor(source);
                              showInstallGuide([{
                                title: pkg.name,
                                kind: "extension",
                                description: pkg.description || t("market.guideExtensionDesc", "具备后台能力，装后经 GUI 适配生成界面插件"),
                                packageName: source,
                                guiAdaptable: !gs.providedBy && !gs.noneeded,
                                providedBy: gs.providedBy,
                              }]);
                              refreshExtGui();
                              await load();
                            } catch (e) {
                              setActionError(userFacingError(e));
                            } finally {
                              setBusyIds((prev) => { const next = new Set(prev); next.delete(pkg.name); return next; });
                            }
                          })()
                        }
                      >
                        {busyIds.has(pkg.name) ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
                        <span className="ml-0.5">{busyIds.has(pkg.name) ? t("equip.installing", "安装中") : t("market.install", "安装")}</span>
                      </Button>
                    )}
                  </div>
                  {/* 需求14：兜底卡同一份进度显示。 */}
                  <InstallProgressLine ref={`pi:npm:${pkg.name}@${pkg.version}`} />
                </div>
              );
            })}
            {online.length === 0 && (
              <p className="col-span-full py-6 text-center text-xs text-muted-foreground">
                {t("market.onlineEmpty", "没有匹配的扩展包")}
              </p>
            )}
          </div>
          )}
        </div>
      )}

      {/* 技能市场 */}
      {source === "skills" && !error && (
        <>
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(260px,1fr))]">
            {(skills?.entries ?? []).map((skill) => {
              const state = installedStateOf(`skillhub:${skill.slug}`);
              const installedVersion = state === "installed" ? skillInstalled[skill.slug] : undefined;
              return (
                <div
                  key={skill.slug}
                  className="flex flex-col gap-1.5 rounded-lg border border-l2 bg-background p-3"
                  data-market-card={`skillhub:${skill.slug}`}
                  data-installed-state={state}
                >
                  <div className="flex items-center gap-2">
                    <Bot className="h-4 w-4 shrink-0 text-primary-ink/70" />
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium" title={skill.name}>
                      {skill.name}
                    </span>
                    {skill.publisher_verified && (
                      <span title={t("market.verified", "认证发布者")}>
                        <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-(--state-ok-ink)" />
                      </span>
                    )}
                  </div>
                  <p className="line-clamp-2 text-2xs leading-relaxed text-muted-foreground" title={skill.description}>
                    {skill.description}
                  </p>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted-foreground/80">
                    <span className="font-mono">{skill.slug}</span>
                    {skill.version && <span>v{skill.version}</span>}
                    {typeof skill.downloads === "number" && (
                      <span className="inline-flex items-center gap-0.5" title={String(skill.downloads)}>
                        <ArrowDownToLine className="h-3 w-3" />
                        {equipBasisText({ ref: `skillhub:${skill.slug}`, stars_basis: "skillhub-score", downloads: skill.downloads }, t)}
                      </span>
                    )}
                    {skill.requires_api_key && (
                      <span className="text-(--state-warn-ink)">{t("market.needsApiKey", "需要 API Key")}</span>
                    )}
                  </div>
                  <div className="mt-auto flex items-center gap-1 pt-1">
                    <span className="flex-1" />
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-1.5 text-2xs text-muted-foreground"
                      onClick={() => void openSkillDetail(skill.slug)}
                      aria-label={t("market.detail", "详情")}
                      title={t("market.detail", "详情")}
                    >
                      <Info className="h-3 w-3" />
                    </Button>
                    {state === "unknown" ? (
                      <InstalledUnknownTag label={t("market.installedUnknown", "状态未知")} />
                    ) : state === "installed" ? (
                      <>
                        <span className="text-2xs text-muted-foreground">
                          {t("market.installed")}
                          {installedVersion ? ` v${installedVersion}` : ""}
                        </span>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-6 w-6 text-(--state-err-ink) hover:text-(--state-err-ink)"
                          disabled={busyIds.has(skill.slug)}
                          aria-label={t("market.uninstall", "卸载")}
                          title={t("market.uninstall", "卸载")}
                          onClick={() => void uninstallSkill(skill.slug)}
                        >
                          {busyIds.has(skill.slug) ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="sm"
                        className="h-6 px-2 text-2xs"
                        disabled={busyIds.has(skill.slug)}
                        onClick={() => void installSkill(skill)}
                      >
                        {busyIds.has(skill.slug) ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
                        <span className="ml-0.5">{t("market.install", "安装")}</span>
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          {/* 分页（服务端分页 + 每页条数） */}
          <MarketPager
            page={skills?.page ?? 1}
            pageCount={Math.max(1, Math.ceil((skills?.total ?? 0) / skillPageSize))}
            total={skills?.total ?? 0}
            pageSize={skillPageSize}
            onPage={setPage}
            onPageSize={(n) => {
              setSkillPageSize(n);
              setPage(1);
            }}
            disabled={loading}
          />
        </>
      )}
      {/* 扩展详情弹窗（叹号入口——说明+查看来源）。 */}
      <Dialog open={!!extDetailEntry} onOpenChange={(open) => !open && setExtDetailEntry(null)}>
        <DialogContent className="max-w-md">
          {extDetailEntry ? (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-start gap-2">
                  <Package className="mt-0.5 h-4 w-4 shrink-0 text-primary-ink/70" />
                  {/* 包名可能很长（@scope/pkg）——允许换行显示全名，不截断。 */}
                  <span className="min-w-0 break-all">{extDetailEntry.name}</span>
                </DialogTitle>
              </DialogHeader>
              <div className="space-y-3 text-sm">
                <p className="leading-relaxed text-muted-foreground">{extDetailEntry.description || "-"}</p>
                <div className="flex flex-wrap gap-1.5 text-2xs">
                  {extDetailEntry.kind_label && (
                    <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground">{extDetailEntry.kind_label}</span>
                  )}
                  {extDetailEntry.category && (
                    <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground">{extDetailEntry.category}</span>
                  )}
                  {extDetailEntry.stars != null && (
                    <span className="inline-flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5">
                      <Star className="h-3 w-3" />
                      {extDetailEntry.stars}
                    </span>
                  )}
                  {extDetailEntry.weekly_downloads != null && (
                    <span className="inline-flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5" data-market-weekly="">
                      <ArrowDownToLine className="h-3 w-3" />
                      {formatCount(extDetailEntry.weekly_downloads, t)}{t("market.perWeek", "/周")}
                      {extDetailEntry.download_trend && (
                        <span className={trendClass(extDetailEntry.download_trend)}>{extDetailEntry.download_trend}</span>
                      )}
                    </span>
                  )}
                </div>
                {(extDetailEntry.detail_url || extDetailEntry.github_url) && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() =>
                      void invokeCommand("open_url", {
                        // 查看来源优先 piindex（详情页/站内检索），目录缺卡才落 GitHub。
                        url: extDetailEntry.detail_url ?? extDetailEntry.github_url,
                      })
                    }
                  >
                    <ExternalLink className="h-3 w-3" />
                    <span className="ml-1">{t("market.viewSource", "查看来源")}</span>
                  </Button>
                )}
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* 技能详情（需求3 补充） */}
      <Dialog open={skillDetailOpen} onOpenChange={setSkillDetailOpen}>
        <DialogContent className="max-w-md">
          {skillDetailLoading || !skillDetail ? (
            /* 需求27 批次03：详情读取期画行骨架，不再画转圈 */
            <div className="flex flex-col gap-2 py-4" data-skill-detail-loading="">
              <SkeletonLines lines={2} widths={["w-1/2", "w-1/3"]} />
              <SkeletonLines lines={3} widths={["w-full", "w-full", "w-2/3"]} />
            </div>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2">
                  <Bot className="h-4 w-4 text-primary-ink/70" />
                  {skillDetail.name}
                  <span className="font-mono text-xs text-muted-foreground">v{skillDetail.version}</span>
                </DialogTitle>
              </DialogHeader>
              <div className="space-y-3 text-sm">
                <p className="leading-relaxed text-muted-foreground">{skillDetail.description || "-"}</p>
                <div className="flex flex-wrap gap-1.5 text-2xs">
                  {skillDetail.category && (
                    <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground">{skillDetail.category}</span>
                  )}
                  {skillDetail.publisher_verified && (
                    <span className="rounded bg-fill px-1.5 py-0.5 text-(--state-ok-ink)">{t("market.publisherVerified", "发布者已验证")}</span>
                  )}
                  {skillDetail.requires_api_key && (
                    <span className="rounded bg-fill px-1.5 py-0.5 text-(--state-warn-ink)">{t("onboarding.needsKey", "需要 API Key")}</span>
                  )}
                </div>
                {skillDetail.publisher_name && (
                  <div className="text-xs text-muted-foreground/70">
                    {t("market.publisher", "发布者")}：{skillDetail.publisher_name}
                  </div>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => void invokeCommand("open_url", { url: `https://skillhub.cn/skills/${skillDetail.slug}` })}
                >
                  <ExternalLink className="h-3 w-3" />
                  <span className="ml-1">{t("market.viewSource", "查看来源")}</span>
                </Button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* 技能安装确认弹窗（useConfirmDialog 契约：须渲染 dialogNode，否则
          confirm() 永不落定——点击安装无反应的根因）。 */}
      {confirmDialogNode}
      {/* 执行器的撞名确认卡（扩展工具与已装能力重叠时弹出）——与上面同一个
          确认组件、同一份文案（评审修复轮 R2 / R2-7）。 */}
      {bundleRunner.conflictDialogNode}

      {/* v0.9.8 需求5（合并版）：套装/推荐详情弹层（勾选微调 + 共享执行器
          串行安装 + 汇总/重试/取消——五修全量生效）。 */}
      <Dialog
        open={bundleOpen !== null}
        onOpenChange={(o) => {
          // 打开只经套装卡 / 推荐卡的点击（setBundleOpen），这里只管关。
          // v0.9.8 评审修复轮 R1-7：运行结果属于弹层的**这一次打开**——关闭即
          // 结束本轮（结果清空）。此前结果一直留着：装完一个套装关掉再打开任何
          // 套装，页脚停在上次的汇总、没有安装入口，「重试失败项」重试的还是
          // 上一个套装的东西。
          // 二轮评审 P1-1：运行没落定时也让关——见 closeBundle。
          if (!o) closeBundle();
        }}
      >
        <DialogContent className="max-w-md" data-bundle-dialog="">
          <DialogHeader>
            <DialogTitle>{bundleOpen?.title}</DialogTitle>
          </DialogHeader>
          <p className="-mt-1 text-xs text-muted-foreground">{bundleOpen?.description}</p>
          {/* 五修④：含技能项时的安全说明行（与单品安装披露口径对齐）。 */}
          {bundleOpen?.items.some((i) => i.ref.startsWith("skillhub:")) && (
            <p className="text-2xs text-muted-foreground/80">
              {t("equip.skillSafetyNote", "技能项将安装到本地技能目录，安装时会校验完整性与路径安全")}
            </p>
          )}
          {/* 已装态不明（台账读不到）：弹层盖住了页面的提示，这里也要说。 */}
          {installedUnknown && renderInstalledNotice("dialog")}
          {/* 别的套装发起的那一轮还在途：这一批等它落定才能装。 */}
          {bundleRunning && !runShown && (
            <p className="text-2xs text-muted-foreground" data-bundle-busy-another="">
              {t("market.bundleBusyAnother", "还有别的安装正在进行，完成后才能安装这一批")}
            </p>
          )}
          <div className="flex max-h-72 flex-col gap-1.5 overflow-y-auto">
            {bundleOpen?.items.map((item) => {
              const info = resolveBundleItem(item.ref);
              const st = shownStatuses.find((s) => s.ref === item.ref);
              const runState = st?.state;
              const checked = bundleChecked.has(item.ref);
              return (
                <label
                  key={item.ref}
                  data-bundle-item={item.ref}
                  data-run-state={runState}
                  className={cn(
                    "flex items-center gap-2 rounded-lg border px-2.5 py-2",
                    // 需求15-F6：已装项与不可用项同权重化——勾选框虽 disabled
                    // 但形态与未装一致，用户会困惑「已装为何还能勾」。
                    info.unavailable || info.installed
                      ? "border-l1 opacity-55"
                      : "border-l2",
                  )}
                >
                  <input
                    type="checkbox"
                    className="h-3.5 w-3.5 accent-primary"
                    // 已装态不明的行不显示成勾着的（修前必备项恒显示为勾）。
                    checked={(item.required || checked) && !info.unknown}
                    disabled={
                      item.required || info.unavailable || info.installed || info.unknown ||
                      runState === "running" || runState === "confirm"
                    }
                    onChange={(e) =>
                      setBundleChecked((prev) => {
                        const next = new Set(prev);
                        if (e.target.checked) next.add(item.ref);
                        else next.delete(item.ref);
                        return next;
                      })
                    }
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-xs text-foreground">{info.title}</span>
                      <EquipBasisNote
                        entry={{
                          ref: item.ref,
                          stars_basis: info.starsBasis,
                          stars_note: info.starsNote,
                          downloads: info.downloads,
                          downloads_at: info.downloadsAt,
                        }}
                        t={t}
                      />
                    </span>
                    <span className="text-2xs text-muted-foreground">
                      {info.kindName}
                      {item.required ? ` · ${t("market.bundleRequired", "必备")}` : ""}
                      {info.installed ? ` · ${t("market.installed", "已安装")}` : ""}
                      {info.unknown ? ` · ${t("market.installedUnknown", "状态未知")}` : ""}
                      {info.unavailable ? ` · ${t("market.bundleUnavailable", "不可用")}` : ""}
                      {/* 未安装：取消剩余项时没轮到，或撞名确认时取消——不是失败。 */}
                      {runState === "skipped" ? ` · ${t("market.bundleSkipped", "未安装")}` : ""}
                    </span>
                    {runState === "confirm" && (
                      <span className="mt-0.5 block text-2xs text-(--state-warn-ink)">
                        {t("market.bundleConfirm", "需确认")}
                      </span>
                    )}
                    {/* 五修③：失败原因可见（行内展开，前 200 字符）。 */}
                    {runState === "fail" && st?.error && (
                      <span className="mt-0.5 block max-h-16 overflow-y-auto break-all font-mono text-2xs text-(--state-err-ink)/80">
                        {st.error.slice(0, 200)}
                      </span>
                    )}
                  </span>
                  {runState === "running" && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary-ink" />}
                  {runState === "confirm" && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-(--state-warn-ink)" />}
                  {runState === "ok" && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--icon-success)]" />}
                  {runState === "fail" && <X className="h-3.5 w-3.5 shrink-0 text-(--state-err-ink)" />}
                  {runState === "skipped" && <Minus className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
                </label>
              );
            })}
          </div>
          {(() => {
            const statuses = shownStatuses;
            const okCount = statuses.filter((s) => s.state === "ok").length;
            const failed = statuses.filter((s) => s.state === "fail");
            const skipped = statuses.filter((s) => s.state === "skipped");
            // 落定：跑过一轮且当前没有在途安装（取消后在途项落定后才算）。
            const settled = statuses.length > 0 && !bundleRunning;
            // 需求15-F7：全部已装时给终态文案，不再是「可点却逐项跳过」的模糊态。
            const allInstalled =
              !!bundleOpen &&
              bundleOpen.items.length > 0 &&
              bundleOpen.items.every((i) => resolveBundleItem(i.ref).installed);
            return (
              <div className="flex items-center justify-between gap-2">
                {settled ? (
                  <span className="text-xs text-muted-foreground">
                    {skipped.length > 0
                      ? t("market.bundleDoneSkipped", {
                          defaultValue: "安装完成：成功 {{ok}} 项、失败 {{fail}} 项、未安装 {{skip}} 项",
                          ok: okCount,
                          fail: failed.length,
                          skip: skipped.length,
                        })
                      : t("market.bundleDone", {
                          defaultValue: "安装完成：成功 {{ok}} 项、失败 {{fail}} 项",
                          ok: okCount,
                          fail: failed.length,
                        })}
                  </span>
                ) : (
                  <span />
                )}
                <span className="flex items-center gap-1.5">
                  {/* 运行未落定：不接受新一轮（执行器自己也会拦）。弹层关了再打开
                      别的套装时，这一轮的行状态与「取消」都不属于这里。 */}
                  {bundleRunning ? (
                    runShown && statuses.some((s) => s.state === "pending") ? (
                      /* 五修①：真取消——剩余项不再发起，进行中单项任其完成。只在
                          还有没轮到的行时才出现（关掉再打开时剩余项已经取消过了）。 */
                      <Button size="sm" variant="outline" className="h-7 px-2 text-2xs" onClick={() => bundleRunner.cancel()}>
                        {t("equip.cancelRemaining", "取消剩余项")}
                      </Button>
                    ) : null
                  ) : (
                    <>
                      {/* 五修②：重试保历史（成功 ✓ 保留，仅失败项重置）。 */}
                      {failed.length > 0 && (
                        <Button size="sm" className="h-6 px-2 text-2xs" onClick={() => bundleRunner.retryFailed()}>
                          {t("market.bundleRetryFailed", "重试失败项")}
                        </Button>
                      )}
                      {/* 还能装的选中项（首轮，或上一轮留下「未安装」的行）→ 安装入口。
                          已装态不明时不出「安装选中项」（连不可点的也不出）：哪些能装
                          现在说不准，弹层里给的是原因与重试。 */}
                      {bundleTargets.length > 0 ? (
                        <Button size="sm" onClick={startBundleRun}>
                          <Download className="h-3.5 w-3.5" />
                          <span className="ml-1">{t("market.bundleInstall", "安装选中项")}</span>
                        </Button>
                      ) : !settled && !installedUnknown ? (
                        <Button size="sm" disabled>
                          <Download className="h-3.5 w-3.5" />
                          <span className="ml-1">
                            {allInstalled ? t("market.bundleAllInstalled", "全部已安装") : t("market.bundleInstall", "安装选中项")}
                          </span>
                        </Button>
                      ) : null}
                    </>
                  )}
                </span>
              </div>
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* 装后引导卡的宿主在应用层（features/equipment/guide-card 的 InstallGuideHost）：
          v0.10.1 需求5 F1 起市场页只把「装了什么」交给全局出口，这里不再挂卡。 */}
    </div>
  );
}
