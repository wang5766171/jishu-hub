/**
 * v0.9.4 需求12：dev 全流程日志总线（日志中心的数据层）。
 *
 * 设计要点：
 * - **生产零开销**：`import.meta.env.DEV` 为 false 时 devLog 内部短路——无缓冲
 *   写入、无订阅通知，调用点零样板（不需要 if (DEV) 包裹）。
 * - **环形缓冲**（默认 3000 条，超出丢最旧）——排查会话流转/时序足够回溯，
 *   不吃内存。
 * - **订阅推送**：日志中心面板实时刷新（带版本号通知）。
 * - 高频事件（text_delta/thinking_delta/tool_use_progress）由调用方自行聚合
 *   或跳过，本层不做节流（保持简单）。
 *
 * 类别约定：pipeline（事件管线）/ store（流式态）/ steer（引导协调器）/
 * ipc（会话命令）/ session（切换/滚动）/ approval（审批交互）/ runtime（后端
 * 运行时桥接——Pi RPC 循环状态迁移/watchdog/命令处置）。
 */

export type DevLogCategory =
  | "pipeline"
  | "store"
  | "steer"
  | "ipc"
  | "session"
  | "approval"
  /** v0.9.4 需求12：插件经底座 ctx.devLog 发出的日志（message 约定以 [插件id] 开头）。 */
  | "plugin"
  /** v0.9.5 需求2 测试期：后端运行时桥接日志（hub-dev-log 事件——Pi RPC
   * 循环状态迁移/命令处置/watchdog；见 attachRuntimeLogBridge）。 */
  | "runtime"
  /** v0.9.5 需求14：能力发现机制——插件装载/遮蔽/冲突/回退/主题激活/资产
   * 加载的触发路径（诊断 agent 是否走到某条通路的关键观测点）。 */
  | "capability"
  /** v0.9.5 需求13 五轮（用户裁决）：能力中心/悬浮窗/胶囊的交互操作——
   * 多轮形态调整的定位依据。 */
  | "panel";

export interface DevLogEntry {
  /** 单调序号（复制与定位用）。 */
  seq: number;
  /** epoch ms。 */
  ts: number;
  category: DevLogCategory;
  message: string;
  data?: unknown;
}

const MAX_ENTRIES = 3000;

const IS_DEV = typeof import.meta !== "undefined" && Boolean(import.meta.env?.DEV);

/**
 * v0.9.4 需求12 测试期（用户：安装包测试更稳定——dev 启动会被代码改动重启）：
 * 运行时强制开关——生产构建同样启用日志中心。后端 settings.json
 * （devLogForced）为持久化权威，启动时水合（见下）。dev 构建恒启用。
 */
let forceEnabled = false;
export function isDevLogForced(): boolean {
  return forceEnabled;
}

/**
 * 日志中心此刻可用不可用（dev 构建恒可用，或强制开启）。开关的订阅与日志条目流分开：
 * 条目流在关闭时零开销、不订阅；开关本身任何构建都可订阅——日志中心做成插件后，
 * 「已启用的会话插件」集合要在开关翻动时重算（v0.10.0 装包后第三轮反馈）。
 */
let flagVersion = 0;
const flagListeners = new Set<() => void>();
function notifyFlag(): void {
  flagVersion += 1;
  for (const l of flagListeners) l();
}
export function devLogAvailable(): boolean {
  return IS_DEV || forceEnabled;
}
export function devLogFlagVersion(): number {
  return flagVersion;
}
export function subscribeDevLogFlag(listener: () => void): () => void {
  flagListeners.add(listener);
  return () => flagListeners.delete(listener);
}

/** 启动时从后端 settings.json 水合（app 挂载早期调用一次）。水合前
 *  isDevLogForced() 返回 false（短暂闪断可接受——localStorage 跨启动
 *  丢失已被后端持久化解决，不再使用 localStorage）。 */
export async function hydrateDevLogForced(): Promise<void> {
  try {
    const { invokeCommand } = await import("@/hooks/use-invoke");
    forceEnabled = await invokeCommand<boolean>("get_dev_log_forced");
  } catch {
    forceEnabled = false;
  }
  version += 1;
  for (const l of listeners) l();
  notifyFlag();
}

export async function setDevLogForced(v: boolean): Promise<void> {
  forceEnabled = v;
  version += 1;
  for (const l of listeners) l();
  notifyFlag();
  try {
    const { invokeCommand } = await import("@/hooks/use-invoke");
    await invokeCommand("set_dev_log_forced", { enabled: v });
  } catch (e) {
    console.warn("[dev-log] 持久化开关失败（内存态仍生效）:", e);
  }
}

function enabled(): boolean {
  return devLogAvailable();
}

let entries: DevLogEntry[] = [];
let nextSeq = 1;
let t0 = 0;
let version = 0;
const listeners = new Set<() => void>();

export function devLog(category: DevLogCategory, message: string, data?: unknown): void {
  if (!enabled()) return;
  const ts = Date.now();
  if (t0 === 0) t0 = ts;
  entries.push({ seq: nextSeq++, ts, category, message, data });
  if (entries.length > MAX_ENTRIES) {
    entries = entries.slice(-MAX_ENTRIES);
  }
  version += 1;
  for (const l of listeners) l();
}

/** 快照（最新在末尾）。 */
export function getDevLogs(): readonly DevLogEntry[] {
  return entries;
}

export function devLogVersion(): number {
  return version;
}

export function subscribeDevLogs(listener: () => void): () => void {
  if (!enabled()) return () => {};
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// ── 需求15：全局挂载——CDP/自动化测试在生产包直接读取（免开面板）──
// window.__jishuDevLogs = { get(), version(), enabled() }
// CDP 用法：Runtime.evaluate("window.__jishuDevLogs.get().filter(e => e.category === 'capability')")
if (typeof window !== "undefined") {
  const g = window as unknown as { __jishuDevLogs?: object };
  g.__jishuDevLogs = {
    get: () => entries.map((e) => ({ seq: e.seq, ts: e.ts, category: e.category, message: e.message, data: e.data })),
    version: () => version,
    enabled: () => enabled(),
  };
}

/** v0.9.5 需求2 测试期（会话 01a0d868 复盘）：订阅后端 `hub-dev-log` 事件 →
 *  [runtime] 类别入环形缓冲。此前 Pi RPC 循环的状态迁移/watchdog/命令处置
 *  只落终端/日志文件，日志中心无后端视角，「prompt 到达时循环处于什么状态」
 *  「看门狗是否触发」等关键事实只能靠代码推测。app.tsx 挂载时调用一次；
 *  非 Tauri 环境（vitest）动态导入失败静默跳过。返回反订阅函数。 */
export async function attachRuntimeLogBridge(): Promise<() => void> {
  try {
    const { listen } = await import("@tauri-apps/api/event");
    return await listen<{
      level: string;
      message: string;
      session: string;
      data?: unknown;
    }>("hub-dev-log", (event) => {
      const p = event.payload;
      if (!p?.message) return;
      const data =
        p.data && typeof p.data === "object" && !Array.isArray(p.data)
          ? (p.data as Record<string, unknown>)
          : {};
      devLog("runtime", p.message, { level: p.level, session: p.session, ...data });
    });
  } catch {
    return () => {};
  }
}

export function clearDevLogs(): void {
  entries = [];
  version += 1;
  for (const l of listeners) l();
}

/** 格式化为可复制文本（用户粘贴给 agent 排查用）。 */
export function formatDevLogs(filter?: readonly DevLogCategory[]): string {
  const t0Local = entries[0]?.ts ?? 0;
  const lines = entries
    .filter((e) => !filter || filter.length === 0 || filter.includes(e.category))
    .map((e) => {
      const rel = `+${String(e.ts - t0Local).padStart(6, " ")}ms`;
      const data = e.data === undefined ? "" : " " + safeJson(e.data);
      return `#${e.seq} [${rel}] [${e.category}] ${e.message}${data}`;
    });
  return lines.join("\n");
}

function safeJson(v: unknown): string {
  try {
    const s = JSON.stringify(v);
    return s !== undefined && s.length > 400 ? s.slice(0, 400) + "…(" + s.length + ")" : (s ?? "");
  } catch {
    return String(v);
  }
}
