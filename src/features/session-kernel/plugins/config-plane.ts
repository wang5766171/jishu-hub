/**
 * 插件配置面（v0.9.3 需求12 P1：配置驱动的插件体系——基座）。
 *
 * 模型：插件 = 挂载实现 × configSchema 声明（参数：类型/默认值/约束）
 * × 用户配置值（~/.jishu-hub/plugins-config.json，Rust plugin_config_* 命令
 * 读写）× 状态（启停/布局——既有）。
 *
 * 运行时：模块级缓存（全量 map）+ `plugins-config-changed` 事件失效重拉 +
 * useSyncExternalStore 订阅——配置保存后**热生效**（组件即时重渲染 / 事件
 * 驱动消费者下次读取新快照）。组件纪律：不出现魔法数字，一律经
 * usePluginConfig（React）/ getPluginConfig（非 React）取值。
 */
import { useMemo, useSyncExternalStore } from "react";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";

// ── 类型系统（扁平值形状，section 仅表单分组）──

export type PluginConfigValue = boolean | number | string;

export interface PluginConfigFieldBase {
  key: string;
  label: string;
  /** 文案走 i18n（内置插件用）：有这个键就显示它，`label` 只作回落。组合件的字段没有键，照旧显示 label。 */
  labelKey?: string;
  description?: string;
  descriptionKey?: string;
}

export type PluginConfigField =
  | (PluginConfigFieldBase & { type: "switch"; default: boolean })
  | (PluginConfigFieldBase & {
      type: "number";
      default: number;
      min?: number;
      max?: number;
      step?: number;
      unit?: string;
      unitKey?: string;
    })
  | (PluginConfigFieldBase & {
      type: "select";
      default: string;
      options: Array<{ value: string; label: string; labelKey?: string }>;
    })
  | (PluginConfigFieldBase & {
      type: "text";
      default: string;
      placeholder?: string;
      maxLength?: number;
    })
  | (PluginConfigFieldBase & { type: "textarea"; default: string; rows?: number })
  | (PluginConfigFieldBase & { type: "shortcut"; default: string })
  | (PluginConfigFieldBase & {
      type: "section";
      label: string;
      labelKey?: string;
      fields: PluginConfigField[];
    });

export type PluginConfigValues = Record<string, PluginConfigValue>;

// ── 存储与订阅 ──

/** 全量缓存：pluginId → 用户显式改过的键值（未改键不在此，走 default）。 */
type AllPluginConfigs = Record<string, PluginConfigValues>;

let cache: AllPluginConfigs | null = null;
let loadPromise: Promise<AllPluginConfigs> | null = null;
// 加载序号：配置又变了一次就 +1——只有最新一次发起的加载才落缓存，更早在途
// 的结果是旧数据。
let loadSeq = 0;
const listeners = new Set<() => void>();
let unlistenStarted = false;

function ensureListening(): void {
  if (unlistenStarted || typeof window === "undefined") return;
  unlistenStarted = true;
  void import("@tauri-apps/api/event")
    .then(({ listen }) =>
      listen<{ pluginId?: string }>("plugins-config-changed", () => {
        // 配置变了（本进程保存 / 跨窗口 / 命令行）：重新拉取。不先清空——旧快照
        // 留到新快照到达一次性替换。评审修复轮 R2 / M-4：修前这里只清缓存、
        // 通知一次、不重拉，已挂载的组件停在默认值，直到有新的订阅碰巧触发加载。
        void startLoad();
      }),
    )
    // 非 Tauri 环境（vitest/jsdom 无 __TAURI_INTERNALS__）listen 同步抛错——
    // 链尾兜底避免 unhandled rejection（loader.ts 同款纪律）。
    .catch(() => undefined);
}

/** 缓存的唯一写入口：快照变了就通知订阅者。useSyncExternalStore 的约定是
 *  「快照可能变了就得通知」——不通知，组件就停在上一次渲染读到的值。 */
function commit(next: AllPluginConfigs): void {
  cache = next;
  for (const fn of listeners) fn();
}

/** 本进程保存后的本地提交。同时作废在途的加载——它读的是保存前的数据，落
 *  地会盖掉这次保存。 */
function commitLocal(next: AllPluginConfigs): void {
  loadSeq += 1;
  commit(next);
}

/** 两份全量配置内容是否相同（值都是布尔 / 数字 / 字符串，比一层键值即可）。 */
function sameConfigs(a: AllPluginConfigs | null, b: AllPluginConfigs): boolean {
  if (!a) return false;
  const ids = Object.keys(a);
  if (ids.length !== Object.keys(b).length) return false;
  return ids.every((id) => {
    const va = a[id];
    const vb = b[id];
    if (va === vb) return true;
    if (!va || !vb) return false;
    const keys = Object.keys(va);
    return keys.length === Object.keys(vb).length && keys.every((k) => va[k] === vb[k]);
  });
}

/** 最近一次加载失败的原因（null = 没失败过，或者之后的加载成功了）。设置表单据此不摆出来。 */
let loadError: string | null = null;

const plainError = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** 发起一次加载：结果到达即落缓存并通知（首载完成、失效重拉完成都走这里）。内容没变不通知。
 *  读失败：别的消费者照旧按「没有用户配置」用（走默认值），但把原因记下来——设置表单看到它就不摆出来：
 *  这时表单上只有默认值，存一次会把该插件其余已存项写回默认。 */
function startLoad(): Promise<AllPluginConfigs> {
  const seq = ++loadSeq;
  const p: Promise<AllPluginConfigs> = invokeCommand<AllPluginConfigs>("plugin_config_get_all")
    .then((result) => ({ data: (result ?? {}) as AllPluginConfigs, error: null as string | null }))
    .catch((err) => {
      devLog("plugin", "plugin_config_get_all failed, using defaults:", err);
      return { data: {} as AllPluginConfigs, error: plainError(err) };
    })
    .then(({ data, error }) => {
      if (loadPromise === p) loadPromise = null;
      if (seq === loadSeq) {
        const changed = !sameConfigs(cache, data) || error !== loadError;
        loadError = error;
        if (changed) commit(data);
      }
      return data;
    });
  loadPromise = p;
  return p;
}

async function loadAll(): Promise<AllPluginConfigs> {
  ensureListening();
  if (cache) return cache;
  return loadPromise ?? startLoad();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  void loadAll();
  return () => listeners.delete(cb);
}

function snapshot(): AllPluginConfigs {
  return cache ?? EMPTY;
}
const EMPTY: AllPluginConfigs = {};

/** 拉取/合并插件配置（defaults ⨯ 用户值）；空 schema 直接回 defaults。数字项读进来就收成合法的值
 *  （[`normalizeNumber`]）：以前存进去的 10.5、越界的数，表单里直接显示收正后的，不会再存一遍坏的。 */
export function mergeConfig(
  schema: PluginConfigField[],
  user: PluginConfigValues | undefined,
): PluginConfigValues {
  const out: PluginConfigValues = {};
  const flat = flattenSchema(schema);
  for (const field of flat) {
    const value = user?.[field.key];
    if (value === undefined) out[field.key] = field.default;
    else if (field.type === "number" && typeof value === "number") out[field.key] = normalizeNumber(field, value);
    else out[field.key] = value;
  }
  return out;
}

/** section 展平（值形状扁平，分组仅表单语义）。 */
export function flattenSchema(schema: PluginConfigField[]): Array<Exclude<PluginConfigField, { type: "section" }>> {
  const out: Array<Exclude<PluginConfigField, { type: "section" }>> = [];
  for (const field of schema) {
    if (field.type === "section") {
      out.push(...flattenSchema(field.fields));
    } else {
      out.push(field);
    }
  }
  return out;
}

/** 类型化取值（值形状宽松，消费侧按需收窄；非法/缺失回 default）。 */
export function cfgNum(values: PluginConfigValues, key: string, fallback: number): number {
  const v = values[key];
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

export function cfgBool(values: PluginConfigValues, key: string, fallback: boolean): boolean {
  const v = values[key];
  return typeof v === "boolean" ? v : fallback;
}

/** React 组件消费：配置热生效（保存 → 重渲染）。值对象按「这个插件的已存值」记：别处的配置变了、
 *  或组件自己重渲染，这里给回同一个对象（放进 effect 依赖里不会每次渲染都触发）。 */
export function usePluginConfig(
  pluginId: string,
  schema: PluginConfigField[],
): { values: PluginConfigValues; ready: boolean; error: string | null } {
  const all = useSyncExternalStore(subscribe, snapshot);
  const user = all[pluginId];
  const values = useMemo(() => mergeConfig(schema, user), [schema, user]);
  // `error`：最近一次读取失败的原因（null = 没失败）。失败了 `ready` 照样是 true（值按默认值给别的消费者用）。
  return { values, ready: cache != null, error: loadError };
}

/** 测试口：直写配置缓存（vitest 语境无 Tauri 后端）。pluginId 可指定
 *  写入键（端到端验证某插件真实 id 的配置消费——desktop-notify 门控等）。 */
export function setPluginConfigForTest(user: PluginConfigValues, pluginId = "__test_plugin__"): void {
  cache = { __test__: user } as AllPluginConfigs;
  cache[pluginId] = user;
}

/** 测试口：清空缓存与在途加载（同一文件内多用例之间隔离模块态）。 */
export function __resetConfigCacheForTest(): void {
  cache = null;
  loadPromise = null;
  loadError = null;
  loadSeq += 1;
}

/** 非 React 消费者（event-hook 等）同步快照——缓存未就绪时回 defaults。 */
export function getPluginConfig(pluginId: string, schema: PluginConfigField[]): PluginConfigValues {
  return mergeConfig(schema, cache?.[pluginId]);
}

export type NumberField = Extract<PluginConfigField, { type: "number" }>;

/**
 * 数字项的取值收回合法的样子：先收回范围，再落到步进上——整数项（step 1 或没写）落到整数，带 step 的
 * 落在 step 的整倍数上（和 +/− 按钮走的一样）。存、读两头都过它：后端只按范围判断，指挥台那边对不是
 * 整数的值整项拒收、回落默认——与其存进去被悄悄换掉，不如在界面上就显示存得下去的那个数。
 * 不是有限的数 → 回默认值。
 */
export function normalizeNumber(field: NumberField, value: number): number {
  if (!Number.isFinite(value)) return field.default;
  const clamp = (n: number) => Math.min(field.max ?? Infinity, Math.max(field.min ?? -Infinity, n));
  const step = field.step ?? 1;
  if (!(step > 0)) return clamp(value);
  const anchor = field.min ?? 0;
  // 以范围下限为起点数步进；结果按 10 位小数收一遍，去掉 0.1 + 0.2 那类浮点尾数。
  return clamp(Number((anchor + Math.round((clamp(value) - anchor) / step) * step).toFixed(10)));
}

/** 校验 + 只留与 default 的差异键（存储语义：显式改动才落盘）。数字项的值先经 [`normalizeNumber`]。 */
export function diffAgainstDefaults(
  schema: PluginConfigField[],
  values: PluginConfigValues,
): PluginConfigValues {
  const diff: PluginConfigValues = {};
  for (const field of flattenSchema(schema)) {
    const value = values[field.key];
    if (value === undefined) continue;
    if (field.type === "number") {
      // 不是有限的数（NaN / 空）→ 收不成合法值 → 不存。
      const fixed = normalizeNumber(field, typeof value === "number" ? value : Number(value));
      if (!Number.isFinite(typeof value === "number" ? value : Number(value))) continue;
      if (fixed !== field.default) diff[field.key] = fixed;
      continue;
    }
    if (value !== field.default) diff[field.key] = value;
  }
  return diff;
}

/** 保存（组内全量 diff 替换）+ 本进程缓存即时更新（热生效）。 */
export async function setPluginConfig(
  pluginId: string,
  schema: PluginConfigField[],
  values: PluginConfigValues,
): Promise<void> {
  const diff = diffAgainstDefaults(schema, values);
  // 缓存未就绪（首次加载完成前用户保存）：先等全量配置就绪——本地提交要合在
  // 完整快照上，否则缓存里只剩这一个插件，行为键也保不住
  //（setPluginBehavior 同款处理，三轮评审 C23）。
  if (!cache) await loadAll();
  // 批次3：行为键（ui.*）与 schema 值同槽全量替换——保存 schema 时保留既有
  // 行为键（否则详情页「保存」会清掉使用行为设置）。
  const prevUi = uiKeysOf(cache?.[pluginId]);
  const merged = { ...prevUi, ...diff };
  await invokeCommand("plugin_config_set", { pluginId, values: merged });
  // Rust 侧随后会广播 plugins-config-changed（触发重拉）；本进程先更新缓存让
  // UI 即时反馈。重拉回来的内容相同时不再通知（双路径收敛一致）。
  commitLocal(cache ? { ...cache, [pluginId]: merged } : { [pluginId]: merged });
}

// ── 使用行为键（v0.9.5 需求1 GUI 改造 批次3/4：管理面设置 → 会话区归置）──
//
// 双维度设计的「使用行为段」：管理面设置 tab 下半段写入，会话区挂载层
// （session-panel-layer / dock-layout）读取。键名 ui.* 前缀与插件自身
// configSchema 键隔离（setPluginConfig 保存时保留 ui.*，见上）。

export interface PluginBehaviorConfig {
  /** 默认归所覆盖（面板类）：未设置 = 跟随插件声明槽位。（ui.home
   * 的实现态：三值含悬浮左右缘，更贴 dock-layout 槽位语义） */
  defaultSlot?: "left" | "right" | "sidebar";
  /** 自动展开策略（面板类）：install-once（默认，装完展示一次）/
   * every-session（每新会话自动打开）/ never。 */
  autoOpen?: "install-once" | "every-session" | "never";
  /** 贴边侧位（rail 挂件）：未设置 = defaultSide/布局记忆。（06 ui.side） */
  side?: "left" | "right";
  /** 显隐（composer 挂件）：false = 隐藏呈现但插件仍启用。（06 ui.visible） */
  visible?: boolean;
  /** 执行前确认（header-action 动作）。（06 ui.confirm） */
  confirm?: boolean;
  /** 全局快捷键（调度位/动作位）：如 "ctrl+shift+t"，行为键优先于描述符
   * shortcut 声明。（06 shortcut） */
  shortcut?: string;
}

function uiKeysOf(user: PluginConfigValues | undefined): PluginConfigValues {
  const out: PluginConfigValues = {};
  for (const [k, v] of Object.entries(user ?? {})) {
    if (k.startsWith("ui.") && v !== undefined) out[k] = v;
  }
  return out;
}

/** 同步读行为键（缓存未就绪回空——跟随插件默认）。 */
export function getPluginBehavior(pluginId: string): PluginBehaviorConfig {
  return behaviorFromValues(cache?.[pluginId]);
}

function behaviorFromValues(user: PluginConfigValues | undefined): PluginBehaviorConfig {
  if (!user) return {};
  const out: PluginBehaviorConfig = {};
  if (user["ui.slot"] === "left" || user["ui.slot"] === "right" || user["ui.slot"] === "sidebar") {
    out.defaultSlot = user["ui.slot"];
  }
  if (user["ui.autoOpen"] === "install-once" || user["ui.autoOpen"] === "every-session" || user["ui.autoOpen"] === "never") {
    out.autoOpen = user["ui.autoOpen"];
  }
  // 贴边/显隐/确认/快捷键四个行为键，逐一校验后收窄。
  if (user["ui.side"] === "left" || user["ui.side"] === "right") out.side = user["ui.side"];
  if (typeof user["ui.visible"] === "boolean") out.visible = user["ui.visible"];
  if (user["ui.confirm"] === true) out.confirm = true;
  if (typeof user["ui.shortcut"] === "string" && /^[a-z+]{2,24}$/.test(user["ui.shortcut"])) {
    out.shortcut = user["ui.shortcut"];
  }
  return out;
}

/** 批次4：会话区挂载层消费——全部插件行为键快照（保存 → 热重渲染）。
 *  仅含有行为键的插件（稀疏 map）。 */
export function useAllPluginBehaviors(): Record<string, PluginBehaviorConfig> {
  const all = useSyncExternalStore(subscribe, snapshot);
  return useMemo(() => {
    const out: Record<string, PluginBehaviorConfig> = {};
    for (const [id, values] of Object.entries(all)) {
      const b = behaviorFromValues(values);
      if (
        b.defaultSlot || b.autoOpen || b.side ||
        b.visible === false || b.confirm || b.shortcut
      ) out[id] = b;
    }
    return out;
    // all 引用变化（缓存重建）即重算。
  }, [all]);
}

/** 写行为键（仅覆盖 ui.*，保留插件自身配置值；选即存即热生效）。
 * 三轮评审 C23：缓存未就绪（cache=null，配置首次加载完成前用户保存行为键）
 * 时不得空合并——修前 kept 取空集，写入会抹掉该插件全部 schema 配置值；
 * 此时先等全量配置就绪再合并。 */
export async function setPluginBehavior(
  pluginId: string,
  behavior: PluginBehaviorConfig,
): Promise<void> {
  let snapshot = cache;
  if (!snapshot) {
    snapshot = await loadAll();
  }
  const kept = Object.fromEntries(
    Object.entries(snapshot[pluginId] ?? {}).filter(([k]) => !k.startsWith("ui.")),
  );
  const ui: PluginConfigValues = {};
  if (behavior.defaultSlot) ui["ui.slot"] = behavior.defaultSlot;
  if (behavior.autoOpen && behavior.autoOpen !== "install-once") ui["ui.autoOpen"] = behavior.autoOpen;
  // 差异性完善：四新键（非默认态才落盘——存储即差异语义）。
  if (behavior.side) ui["ui.side"] = behavior.side;
  if (behavior.visible === false) ui["ui.visible"] = false;
  if (behavior.confirm === true) ui["ui.confirm"] = true;
  if (behavior.shortcut) ui["ui.shortcut"] = behavior.shortcut;
  const merged = { ...kept, ...ui };
  await invokeCommand("plugin_config_set", { pluginId, values: merged });
  commitLocal(cache ? { ...cache, [pluginId]: merged } : { [pluginId]: merged });
}
