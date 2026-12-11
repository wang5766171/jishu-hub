/**
 * 插件中心的模型层（v0.10.1 需求1 B4-2：从 plugins-page.tsx 拆出来，只搬位置、不改行为）——
 * 清单的数据形状，分类 / 实现 / 形态 / 来源的判定，徽章词表。都是纯函数和常量，不依赖 React。
 */
import i18n from "@/i18n";
import { CapabilitySet, type AgentStatus } from "@/agents/types";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { isPluginForm, type PluginForm } from "../plugin-wizard-utils";
export interface PluginDescriptor {
  id: string;
  display_name: string;
  /** v0.9.3 需求11：中文说明（Rust 侧 [tool]/[skill] 首句或内置对照表；
   * session 插件走前端 i18n；null = 无来源，用类型兜底文案）。 */
  description?: string | null;
  kind: "builtin" | "manifest" | "tool" | "session";
  version: string | null;
  source_path: string | null;
  core: boolean;
  enabled: boolean;
  /** v0.9.0 需求1：声明了 [mcp] 段（hub 聚合 server 工具来源）。 */
  has_mcp?: boolean;
  /** v0.9.0 需求20：声明了 [skill] 段（skill 分发服务来源）。 */
  has_skill?: boolean;
  /** v0.9.0 需求19 第三轮：声明了 [pi_extension] 段（自适应/深度形态插件）。 */
  has_pi_extension?: boolean;
  /** info.icon 声明值（v0.9.0 需求19：图标注册表渲染，未知键回退 Bot）。 */
  icon?: string;
  /** v0.9.0 需求8：声明式面板（list 只读模板 MVP）。 */
  has_panel?: boolean;
  panel?: {
    title: string;
    items: Array<{ label: string; command: string }>;
  } | null;
  /** v0.9.0 需求1 二期：系统插件（hub 随包分发、幂等重部署）——不可卸载/
   * 编辑（如 mcp-resolver），可禁用。 */
  system?: boolean;
  /** v0.9.3 需求13：组合式插件（manifest 装配；用户创建的可删除）。 */
  composed?: boolean;
  /** v0.9.5 需求1（原需求26）1d：声明了 [[pipeline.stages]]（流水线形态——
   * 插件中心独立「流水线」tab，不混入「会话能力」）。 */
  has_pipeline?: boolean;
  /** 需求14 M4（G10 分类显式化）：清单显式声明的业务分类（A 家族
   * [info].category / 组合家族 [plugin].category）——声明值优先于推断链。 */
  category?: string | null;
  /** v0.9.7 需求3（2026-11-14 标签裁决）：[info].form 形态显式声明
   *（session/sidebar/floating/none）；未声明按挂载位推导兜底。 */
  form?: string | null;
  /** v0.10.1 需求1 B4-1：随包件名字与说明的其它语言（语言代码 → 文字）。
   * 界面语言对得上就用这里的；第三方件和自己建的件没有这个字段。 */
  i18n?: Record<string, { display_name?: string; description?: string }> | null;
}

/** piindex 目录里的一条（名称 / 说明 / npm 包名 / 安装命令 / 详情地址 / 分类）。 */
export interface PiindexMeta {
  name: string;
  description: string;
  npm_package: string | null;
  install_command: string;
  detail_url: string | null;
  category: string;
}

/** 装好了、还没确认的件（plugin_confirm_pending 的一条）：名字、挂载位、所在目录、带的文件、接管说明。 */
/** 扩展包详情弹窗要显示的那一条（piindex 目录里的一条去掉安装命令）。 */
export interface ExtDetailMeta {
  name: string;
  description: string;
  detail_url: string | null;
  category: string;
}

export interface PendingInstall {
  id: string;
  name: string;
  mount: string;
  dir: string;
  assets?: Array<{ name: string; size: number; sha8: string }>;
  takeover?: string | null;
}

export interface PluginListResult {
  plugins: PluginDescriptor[];
  manifest_errors: [string, string][];
}

/** 需求4 D4-8b：扩展统一登记簿视图（契约=Rust extension_registry_list，
 * snake_case）。 */
interface ExtGuiAdapter {
  plugin_id: string;
  enabled: boolean;
  cascade_disabled: boolean;
}
export interface ExtGuiEntry {
  source: string;
  pkg_key: string;
  display: string;
  builtin: boolean;
  state: string;
  replaced_by: string | null;
  gui_verdict: string;
  verdict_note: string | null;
  adapters: ExtGuiAdapter[];
}
export interface ExtGuiDep {
  pkg_key: string;
  display: string;
  state: string;
}

/** 需求19 第二轮：管理页分类。v0.9.7 需求3（2026-11-14 用户裁决）分类重整
 * 为**五类**：核心引擎/技能/MCP/扩展包/自定义与外观——智能体与系统能力
 * 归核心引擎；CLI 工具（代码开发+配置的混合场景）与自建智能体归自定义；
 * **兜底规则：无法明确归为技能、MCP、扩展包的插件一律归自定义**。
 * 旧八类声明值（存量清单 [info].category）经 LEGACY_CATEGORY_MAP 归一。 */
export type PluginCategory = "core" | "skill" | "mcp" | "extension" | "custom";

/** 旧八类声明值 → 五类归一（存量清单兼容）。 */
const LEGACY_CATEGORY_MAP: Record<string, PluginCategory> = {
  core: "core",
  skill: "skill",
  mcp: "mcp",
  custom: "custom",
  appearance: "custom",
  cli: "custom",
  agent: "custom",
  session: "custom",
};

/** 需求14 M4-5（06 §5.3 △ 兑现）：呈现位徽标——会话插件卡片右上挂载位小
 *  图标组（title 中文呈现位），「装完即知在哪用」。 */


/** npm 源串解析正则（`npm:<pkg>[@<ver>]`，非贪婪取包名）——pkgOfSource
 * 与扩展卡渲染共用（第三轮评审修复：消除同文件双拷贝）。 */
export const NPM_SOURCE_RE = /^npm:(.+?)@(.+)$/;

const CATEGORY_VALUES: ReadonlySet<string> = new Set([
  "core", "skill", "mcp", "extension", "custom",
]);

/** v0.10.0 需求6-B：关闭前要弹风险确认的插件 id（说明文案见 plugins.disableRisk.*）。 */
export const RISKY_PLUGIN_IDS: ReadonlySet<string> = new Set([
  "hub-ext.tool-approval",
  "hub-ext.batch-guard",
  "mcp-resolver",
  "skill-resolver",
  "hub-ext.plugin-invoke",
  "hub-ext.session-context",
]);

/** 五类口径归类（2026-11-14 用户裁决，见 00-原始需求「已安装统一页与分类
 * 重整」）：显式声明优先（五类直用/旧八类归一）→ 系统能力（内置智能体/
 * 核心引擎/系统插件/内置会话能力）归核心引擎 → 技能/MCP 按声明段 →
 * 其余（CLI/面板/流水线/自建智能体/自建会话能力）兜底自定义。 */
export function categoryOf(p: PluginDescriptor): PluginCategory {
  if (p.category && CATEGORY_VALUES.has(p.category)) return p.category as PluginCategory;
  // 旧「session」声明值按内置性分流（内置会话能力=系统能力归核心引擎，
  // 自建会话能力归自定义）；其余旧值静态归一。
  if (p.category && p.category !== "session" && LEGACY_CATEGORY_MAP[p.category]) {
    return LEGACY_CATEGORY_MAP[p.category];
  }
  // 核心引擎归属边界（用户裁决 2026-11-14 三轮）：声明 core 件（解析器/
  // 任务件/指南）+ 内置智能体（builtin）+ 内置会话核心功能（implKind=
  // builtin 的 session 件）。系统闸门件（包治理/预览治理等 system 标记
  // 件）**不**因此进核心引擎——按兜底规则留自定义（归属只增加智能体，
  // 其他不变）。
  if (p.kind === "builtin" || p.core) return "core";
  // 十八轮：session 件核心引擎归属直查 descriptor（TS 内置组件
  // source=builtin 归核心引擎，三轮裁决口径不变）——原经 implKindOf
  // 中转在新实现下成环（implKindOf 判核心引擎卡又调 categoryOf）。
  if (p.kind === "session") {
    const d = listSessionPlugins().find((x) => x.id === p.id);
    return d?.source === "builtin" ? "core" : "custom";
  }
  if (p.kind === "tool") {
    if (p.has_mcp) return "mcp";
    if (p.has_skill) return "skill";
    // CLI/面板/pi_extension/流水线——代码开发+配置的混合场景，归自定义。
    return "custom";
  }
  // 自建 manifest 智能体（用户让 hub 做的）属自定义。
  return "custom";
}

/** v0.9.5 需求1 GUI 改造 批次2：实现维度（双维度 X 轴）——业务 tab 之外的第二
 * 视角（怎么造的/能不能改）。会话插件看描述符（engine 装配标记 implKind；
 * source=builtin → 内置🔒只读）；非会话插件 core/system → 内置，
 * 其余（tool/manifest 声明式清单）→ 配置。十七轮⑥：市场安装件加值
 * 「市场安装」（市场台账在册——其构建方式对用户无意义，与内置件「内置」
 * 同口径，判定见 implOfCard）。 */
export type ImplKind = "config" | "code" | "combo";

export function implKindOf(p: PluginDescriptor): ImplKind | null {
  // 十八轮裁决（2026-11-15）：实现回归纯语义——配置实现/混合实现（涉及
  // 代码即混合：@file: 组件 / [pi_extension] 扩展部署 / 流水线+渲染臂）；
  // 「内置/市场安装」移来源维度（sourceOf），十七轮④⑥的实现值作废。
  // 核心引擎卡（引擎本体）无实现方式语义——不标徽章不参与实现筛选
  //（十轮先例：无该维度留空不硬凑）。
  if (categoryOf(p) === "core") return null;
  if (p.kind === "session") {
    const d = listSessionPlugins().find((x) => x.id === p.id);
    if (!d) return "config";
    // descriptor.implKind 客观标记构成（code=@file 组件）——展示口径按
    // 十八轮「涉及代码即混合」归 combo（engine 标记保持，消费侧映射）。
    if (d.implKind === "code" || d.implKind === "combo") return "combo";
    return "config";
  }
  // tool 家族：部署 [pi_extension] 扩展 ts（带代码文件）→ 混合实现；
  // MCP/Skill/CLI 声明清单（纯配置）→ 配置实现。
  if (p.has_pi_extension) return "combo";
  return "config";
}

/** 十八轮裁决（2026-11-15）：身份维度瘦身——原四值中内置插件/市场安装/
 * 自建三值是来源语义，迁至 SOURCE_BADGE/sourceOf；身份仅保留「核心引擎」
 * 专属徽章（核心引擎 tab 成员）。inMarketLedger 参数保留签名兼容，判定
 * 已由 sourceOf 承担。 */
export function identityOf(
  p: PluginDescriptor,
  _inMarketLedger: boolean,
): "core" | "custom" {
  if (categoryOf(p) === "core") return "core";
  return "custom";
}

/** 身份徽章（十八轮瘦身）：仅核心引擎专属值——其余原值归 SOURCE_BADGE。 */
export const IDENTITY_BADGE: Record<"core", { key: string; fallback: string; cls: string }> = {
  core: { key: "plugins.identityCore", fallback: "核心引擎", cls: "border-primary/40 bg-primary/10 text-primary-ink" },
};

/**
 * 会话插件卡片上的名字与说明各用哪个翻译键（v0.10.1 需求1 A2-3）。描述符上写了的键优先——
 * 内置件的名字键不全在 `sessionPlugins.*` 下面（对话记忆在 memory.*、指挥台的几张在 commandCenter.*）。
 * 以前一律拿 id 拼，拼不出来的 9 张在英文界面下名字和说明都是中文。
 * 描述符没给键的（人自己写的组合插件）仍按 id 拼一个去试；说明的兜底也先取描述符上写的。
 */
export function sessionTextKeysOf(p: PluginDescriptor): { name: string; description: string; fallbackDescription: string } {
  const d = p.kind === "session" ? listSessionPlugins().find((x) => x.id === p.id) : undefined;
  const derived = `sessionPlugins.${p.id.replace("session.", "")}`;
  return {
    name: d?.displayNameKey || `${derived}.name`,
    description: d?.descriptionKey || `${derived}.description`,
    fallbackDescription: d?.descriptionFallback || p.description || p.display_name,
  };
}

/**
 * 随包件在当前界面语言下的名字与说明（v0.10.1 需求1 B4-1）。后端清单里带 `i18n` 的件按语言取：
 * 先找完全一样的语言代码（en-US），再找同一种语言的（en）；都没有就用清单原来的字。
 * 会话插件的文字走前端翻译表（上面的 sessionTextKeysOf），不在这里。
 */
export function localizedPluginText(p: PluginDescriptor): { displayName?: string; description?: string } {
  const language = (i18n.language ?? "").toLowerCase();
  const hit = p.i18n?.[language] ?? p.i18n?.[language.split("-")[0]];
  return { displayName: hit?.display_name || undefined, description: hit?.description || undefined };
}

/**
 * 一件插件在界面上的名字（卡片、弹窗标题、依赖提示里都用它，叫法一致）：会话插件走翻译表；
 * 其余先取随包件当前语言的文字，没有就用清单原来的字。
 */
export function pluginDisplayName(p: PluginDescriptor, t: (key: string) => string): string {
  if (p.kind === "session") {
    const key = sessionTextKeysOf(p).name;
    return t(key) === key ? p.display_name : t(key);
  }
  return localizedPluginText(p).displayName ?? p.display_name;
}

/** 形态九类 + 主题/无 UI 两兜底（v0.9.7 需求3 十六轮用户裁决：**形态 =
 * 九类挂载位粒度**，十/十一轮的五值合并口径作废——标题栏动作、输入框尾
 * 挂件等是独立形态，不得并入「会话」「悬浮窗」大桶）。枚举单一真源见
 * plugin-wizard-utils（与后端 PLUGIN_FORM_VALUES 同集）。 */
export type FormValue = PluginForm;

/** hub 随包件形态基表（存量已物化副本不走 resources 重部署——非必需件
 * 已物化不覆盖，此处一处真源覆盖全部已装副本；新创建件由显式 form 声明）。
 * 会话内渲染卡/清单 = block-renderer；纯工具/技能/解析器底座 = none。 */
const HUB_FORMS: Record<string, FormValue> = {
  "html-preview": "block-renderer", // 会话内 HTML 预览
  "interactive-qa": "block-renderer", // 交互问答卡
  "pi-todo": "block-renderer", // 待办清单（pi 会话内渲染）
  "jishu-subagent": "none",
  "pi-lens": "none",
  "pi-web-access": "none",
  "jishu-cli-guide": "none",
  "mcp-create-tool": "none",
  "skill-create-tool": "none",
  "mcp-resolver": "none",
  "skill-resolver": "none",
};

/** 形态判定链：显式 [info].form/[plugin].form 声明（九类+两兜底；旧五值
 * 声明不入新集，走后续推导自动升级为挂载位粒度）→ hub 随包件基表 →
 * 外观类声明（category=appearance）→ 会话插件挂载位推导 → 无 UI 呈现。 */
export function formOf(p: PluginDescriptor): FormValue {
  // 二十轮：纯菜单件（[menu] 声明且无 UI 挂载）归「菜单入口」形态。
  // 二十二轮修正：带面板挂载的菜单件（点击开独立面板）以挂载形态为准
  //（它长什么样是面板，菜单只是入口）——menu 优先级让位挂载推导。
  if (p.kind === "session") {
    const d = listSessionPlugins().find((x) => x.id === p.id);
    if (d?.menu && !d.mounts.some((m) => m.kind !== "event-hook")) return "menu";
  }
  if (isPluginForm(p.form)) return p.form;
  if (HUB_FORMS[p.id]) return HUB_FORMS[p.id];
  if (p.category === "appearance") return "theme";
  if (p.kind === "session") {
    const mounts = [
      ...new Set(listSessionPlugins().find((x) => x.id === p.id)?.mounts.map((m) => m.kind) ?? []),
    ];
    // 多挂载位取**最有信息量**的形态——event-hook（无 UI）常与真实 UI 挂载
    // 并存（产物中心 = event-hook + sidebar-panel），首个命中会被无 UI 截胡。
    const ui = mounts.filter((m) => m !== "event-hook");
    return ui[0] ?? mounts[0] ?? "none";
  }
  return "none";
}

/** 形态徽章（九类挂载位 + 主题外观 + 无 UI 呈现，十六轮全量口径）。 */
export const FORM_BADGE: Record<FormValue, { key: string; fallback: string }> = {
  "block-renderer": { key: "plugins.formBlockRenderer", fallback: "会话内渲染" },
  "tool-result-renderer": { key: "plugins.formToolResult", fallback: "工具结果渲染" },
  "header-action": { key: "plugins.formHeaderAction", fallback: "标题栏动作" },
  "sidebar-panel": { key: "plugins.formSidebarPanel", fallback: "侧边栏面板" },
  "dock-panel": { key: "plugins.formDockPanel", fallback: "停靠面板" },
  "rail-widget": { key: "plugins.formRailWidget", fallback: "贴边挂件" },
  "composer-trailing": { key: "plugins.formComposerTrailing", fallback: "输入框尾挂件" },
  "app-overlay": { key: "plugins.formAppOverlay", fallback: "应用浮层" },
  "event-hook": { key: "plugins.formEventHook", fallback: "事件钩子" },
  menu: { key: "plugins.formMenu", fallback: "菜单入口" },
  theme: { key: "plugins.formTheme", fallback: "主题外观" },
  none: { key: "plugins.formNone", fallback: "无 UI 呈现" },
};

/** 实现徽标（十八轮裁决：纯实现语义——绿配置/紫代码/橙混合；code 值
 * 保留枚举但当前无产出件（@file 组件按「涉及代码即混合」归 combo），
 * 筛选 chips 只列有徽章的值（一一对应）。 */
export const IMPL_BADGE: Record<ImplKind, { key: string; fallback: string; cls: string }> = {
  config: { key: "plugins.implConfig", fallback: "配置实现", cls: "border-emerald-500/40 text-emerald-600" },
  code: { key: "plugins.implCode", fallback: "代码实现", cls: "border-fuchsia-500/40 text-fuchsia-600" },
  combo: { key: "plugins.implCombo", fallback: "混合实现", cls: "border-amber-500/40 text-amber-600" },
};

/** 来源（十八轮裁决 2026-11-15：内置/自建/市场安装从实现摘出独立成维——
 * 「这种属于来源」；原身份徽章三值迁移至此，核心引擎徽章单独保留）。
 * 来源筛选排在实现后面。 */
export type SourceValue = "builtin" | "custom" | "market";
export const SOURCE_BADGE: Record<SourceValue, { key: string; fallback: string; cls: string }> = {
  builtin: { key: "plugins.identityBuiltin", fallback: "内置", cls: "border-l2 text-muted-foreground" },
  custom: { key: "plugins.identityCustom", fallback: "自建", cls: "border-emerald-500/40 text-emerald-600" },
  market: { key: "plugins.identityMarket", fallback: "市场安装", cls: "border-primary/40 text-primary-ink" },
};

/** hub 随包分发但 plugin_list 无 system/core 标记的补充表（实测口径
 * 2026-11-15）——mermaid（组合件物化副本不带 system 标记）与
 * html-preview/interactive-qa（pi_extension 闸门件）。用户裁决：「系统
 * 自带的就叫内置」。新随包件应在此登记或补 system 标记。 */
export const HUB_SHIPPED_EXTRA: ReadonlySet<string> = new Set([
  "session.mermaid-render",
  "html-preview",
  "interactive-qa",
]);

/** 来源判定（十八轮）：市场台账 → 市场安装；系统自带（system/core 标记、
 * 引擎 kind=builtin、session TS 内置组件 source=builtin、随包补充表）
 * → 内置；其余 → 自建。 */
export function sourceOf(p: PluginDescriptor, inMarketLedger: boolean): SourceValue {
  if (inMarketLedger) return "market";
  if (p.kind === "builtin" || p.core || p.system || HUB_SHIPPED_EXTRA.has(p.id)) {
    return "builtin";
  }
  if (p.kind === "session") {
    const d = listSessionPlugins().find((x) => x.id === p.id);
    if (d?.source === "builtin") return "builtin";
  }
  return "custom";
}

/** v0.9.3 需求11：分类改横向 tab（顺序按用户口径，智能体置首）。 */
// v0.9.7 需求3（2026-11-14 用户裁决）：分类五类——核心引擎（含智能体与
// 系统能力）/ 技能 / MCP / 扩展包（pi 生态 npm/git 件）/ 自定义与外观。
export const PLUGIN_CATEGORIES: Array<{ key: PluginCategory; labelKey: string; fallback: string }> = [
  { key: "core", labelKey: "plugins.catCore", fallback: "核心引擎" },
  { key: "skill", labelKey: "plugins.catSkill", fallback: "技能" },
  { key: "mcp", labelKey: "plugins.typeMcp", fallback: "MCP" },
  { key: "extension", labelKey: "plugins.catExtension", fallback: "扩展包" },
  { key: "custom", labelKey: "plugins.catCustomGroup", fallback: "自定义与外观" },
];

/** v0.10.1 需求4 批次04（决策清单 D32，用户：「在适配清单里就走插件逻辑。不在适配清单就走兜底逻辑」）：
 * hub-ext 扩展工具卡
 *  ↔ 引擎能力位的对应表——一张卡对应哪一位只写在这一处。后端真源是
 *  `src-tauri/src/agent/capability.rs`（LEAD_ACTION_TOOL = 1<<37 / STEP_RESULT_TOOL = 1<<39）。 */
const EXT_TOOL_CAPABILITY: Record<string, "LEAD_ACTION_TOOL" | "STEP_RESULT_TOOL"> = {
  "hub-ext.lead-action": "LEAD_ACTION_TOOL",
  "hub-ext.step-result": "STEP_RESULT_TOOL",
};

/** 这张卡「已适配」的智能体显示名清单——从智能体登记信息（`useAgent()` 的
 *  agents[].capabilities）现算，不写死智能体名字：哪家智能体的能力位声明了
 *  对应这一位就列哪家；一家都没有时给空表（详情里整行不出现）。插件开没开
 *  不影响——「已适配」说的是运行时支持，不是开关状态。不在上表的卡也给空表。 */
export function adaptedAgentsOf(
  pluginId: string,
  agents: ReadonlyArray<Pick<AgentStatus, "capabilities" | "display_name">>,
): string[] {
  const flagKey = EXT_TOOL_CAPABILITY[pluginId];
  if (!flagKey) return [];
  return agents.filter((a) => new CapabilitySet(a.capabilities).has(flagKey)).map((a) => a.display_name);
}
