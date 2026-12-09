/**
 * 插件中心「已安装」里的筛选工具行（v0.10.1 需求1 B4-2：从 PluginsPage 拆出来，只搬位置、不改行为）。
 * 上面一行是分类页签（带计数），下面一行是三组筛选片（实现 / 来源 / 形态）和跨分类搜索框。
 * 原来是页面 JSX 里的两段；它要用到的页面状态和设置函数从这里显式传进去（deps）。
 */
import { cn } from "@/lib/utils";
import { MarketSearchBox } from "../plugin-market";
import { PLUGIN_FORM_VALUES } from "../plugin-wizard-utils";
import {
  categoryOf,
  FORM_BADGE,
  IMPL_BADGE,
  PLUGIN_CATEGORIES,
  SOURCE_BADGE,
  type FormValue,
  type ImplKind,
  type PluginCategory,
  type PluginListResult,
  type SourceValue,
} from "./model";

/** 筛选工具行要用到的页面状态和设置函数。 */
export interface FilterToolbarDeps {
  tr: (key: string, fallback: string) => string;
  result: PluginListResult | null;
  extSources: string[];
  /** 已装扩展清单读不到、也从没读到过时，扩展包页签的计数写「–」而不是 0。 */
  extInstalledUnreadable: boolean;
  /** 已装扩展清单读到过没有：还没读到时扩展包页签的计数同样写「–」（v0.10.1 需求1 D9 丙）。 */
  extInstalledLoaded: boolean;
  activeTab: PluginCategory;
  switchTab: (key: PluginCategory) => void;
  implFilter: ImplKind | "all";
  setImplFilter: (v: ImplKind | "all") => void;
  sourceFilter: SourceValue | "all";
  setSourceFilter: (v: SourceValue | "all") => void;
  formFilter: FormValue | "all";
  setFormFilter: (v: FormValue | "all") => void;
  search: string;
  setSearch: (v: string) => void;
}

export function renderFilterToolbar(deps: FilterToolbarDeps) {
  const {
    tr, result, extSources, extInstalledUnreadable, extInstalledLoaded, activeTab, switchTab,
    implFilter, setImplFilter, sourceFilter, setSourceFilter, formFilter, setFormFilter, search, setSearch,
  } = deps;
  return (
    <>
      {/* v0.9.3 需求11：分类横向 tab（胶囊形态）——业务 tab（Y 轴：在哪用）
          × 实现筛选（X 轴：怎么造）双视角（批次2）+ 需求14 搜索框（G8）。 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-l1 pb-3">
        <div className="flex flex-wrap items-center gap-1.5">
        {PLUGIN_CATEGORIES.map((cat) => {
          const items = cat.key === "extension"
            ? extSources
            : (result?.plugins ?? []).filter((x) => categoryOf(x) === cat.key);
          // 这个页签的清单读到了没有：扩展包看已装扩展清单（那一轮里最慢的读取），其余四个看插件清单本身
          const notYetRead = cat.key === "extension" ? !extInstalledLoaded : !result;
          const active = activeTab === cat.key;
          return (
            <button
              key={cat.key}
              type="button"
              onClick={() => switchTab(cat.key)}
              aria-pressed={active}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors",
                // 选中态是中性的（E53 → E96）：A1 第二步有意留下的主色实底，刷到这个面时换成「选中底 + 正文字色」
                active
                  ? "bg-active text-foreground"
                  : "text-muted-foreground hover:bg-hover hover:text-foreground",
              )}
            >
              {tr(cat.labelKey, cat.fallback)}
              {/* 读不到、或还没读到：计数是「不明」，写「–」不写 0（读不到：二轮评审 P2-1；还没读到：v0.10.1 需求1 D9 丙）。
                  读到了清单是空的，那才是真的一件都没有，显示 0。 */}
              <span data-tab-count={cat.key} className={cn("text-2xs tabular-nums", active ? "opacity-80" : "opacity-50")}>
                {cat.key === "extension" && items.length === 0 && extInstalledUnreadable
                  ? "–"
                  : notYetRead
                    ? "–"
                    : items.length}
              </span>
            </button>
          );
        })}
        </div>
      </div>

      {/* 工具行（十四轮 UI 统一）：筛选 chips 在左、搜索框恒最右（跨分类
          搜索——非空时网格展示全库命中，忽略 tab）。 */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        {/* 筛选维度分组（十二轮样式优化；十七轮小组不折行；十八轮四组：
            实现（配置/混合——code 无产出件不放 chip，内置/市场安装移来源组）
            → 来源（内置/自建/市场安装，新增组排实现后）→ 形态（九类+两兜底）。 */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-2xs">
          <div className="flex items-center gap-1.5">
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-medium text-muted-foreground">
              {tr("plugins.implFilterLabel", "实现")}
            </span>
            <div className="flex items-center gap-1">
              {(["all", "config", "combo"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setImplFilter(k)}
                  aria-pressed={implFilter === k}
                  className={cn(
                    "shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 transition-colors",
                    implFilter === k
                      ? "border-l4 bg-active text-foreground"
                      : "border-l2 text-muted-foreground hover:text-foreground",
                  )}
                >
                  {k === "all" ? tr("plugins.implAll", "全部") : tr(IMPL_BADGE[k].key, IMPL_BADGE[k].fallback)}
                </button>
              ))}
            </div>
          </div>
          <div className="h-3.5 w-px bg-border/70" />
          {/* 十八轮新增：来源筛选（内置/自建/市场安装）——排在实现后面。 */}
          <div className="flex items-center gap-1.5">
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-medium text-muted-foreground">
              {tr("plugins.sourceFilterLabel", "来源")}
            </span>
            <div className="flex items-center gap-1">
              {(["all", "builtin", "custom", "market"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setSourceFilter(k)}
                  aria-pressed={sourceFilter === k}
                  className={cn(
                    "shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 transition-colors",
                    sourceFilter === k
                      ? "border-l4 bg-active text-foreground"
                      : "border-l2 text-muted-foreground hover:text-foreground",
                  )}
                >
                  {k === "all" ? tr("plugins.sourceAll", "全部") : tr(SOURCE_BADGE[k].key, SOURCE_BADGE[k].fallback)}
                </button>
              ))}
            </div>
          </div>
          <div className="h-3.5 w-px bg-border/70" />
          <div className="flex items-center gap-1.5">
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-medium text-muted-foreground">
              {tr("plugins.formFilterLabel", "形态")}
            </span>
            <div className="flex items-center gap-1">
              {(["all", ...PLUGIN_FORM_VALUES] as Array<"all" | FormValue>).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setFormFilter(k)}
                  aria-pressed={formFilter === k}
                  className={cn(
                    "shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 transition-colors",
                    formFilter === k
                      ? "border-l4 bg-active text-foreground"
                      : "border-l2 text-muted-foreground hover:text-foreground",
                  )}
                >
                  {k === "all" ? tr("plugins.formAll", "全部") : tr(FORM_BADGE[k].key, FORM_BADGE[k].fallback)}
                </button>
              ))}
            </div>
          </div>
        </div>
        {/* 搜索框：工具行恒最右（十四轮统一；十五轮一键清除）。 */}
        <MarketSearchBox
          value={search}
          onChange={setSearch}
          placeholder={tr("plugins.searchPlaceholder", "搜索 id/名称/描述/语言…")}
        />
      </div>
    </>
  );
}
