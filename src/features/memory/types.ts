/**
 * 记忆与指令体系（v0.10.0 需求1）——前端类型。
 *
 * 形状逐字段对应后端序列化结果（跨端字段一律 snake_case）：
 * - 记忆条目 / 层：memory_files.rs（MemoryEntry / MemoryMeta / MemoryFile / MemoryHit / CheckReport）
 * - 机制设置 / 注入记录 / 指令版本：memory_settings.rs
 * - 会话钉住：session_pinned.rs（PinnedItem / PinAddResult）
 *
 * 这里只放「后端返回 / 接收的数据形状」。页面内部的草稿、选中态等 UI 状态不属于契约，
 * 放在各自模块里。
 */

/** 记忆层：全局（跨项目）或项目（随项目目录走）。 */
export type MemoryScope = "global" | "project";

/** 详情文件 frontmatter 的已知字段。 */
export interface MemoryMeta {
  /** 分级：v0.10.0 全部为 formal，其余取值留给后续的自动沉淀。 */
  tier: string;
  hit_count: number;
  scope: MemoryScope | string;
  /** 创建通道：manual | agent | cli | conversation_upgrade。 */
  source: string;
  origin_session_id?: string | null;
  origin_message_id?: string | null;
  created_at: number;
  updated_at: number;
}

/**
 * 列表条目 = 概览行 ∪ 主题文件的合并视图。
 * missing_file：有行无文件（失效条目）；missing_row：有文件无行（对账时自动补行）。
 */
export interface MemoryEntry {
  file: string;
  summary: string;
  tags: string[];
  meta: MemoryMeta;
  size_bytes: number;
  missing_file: boolean;
  missing_row: boolean;
}

/** memory_read 的返回：条目 + 正文（不含 frontmatter）。 */
export interface MemoryFile {
  entry: MemoryEntry;
  content: string;
}

/** 检索命中：条目 + 首个命中行片段。 */
export interface MemoryHit {
  entry: MemoryEntry;
  snippet: string;
}

/** 对账报告：added_rows 是本次自动补了概览行的文件；stale_rows 是有行无文件的失效行。 */
export interface MemoryCheckReport {
  added_rows: string[];
  stale_rows: string[];
  ok: boolean;
}

/** 注入时机取值。 */
export type InjectMode = "first_only" | "threshold";

export interface MemorySettings {
  inject_mode: InjectMode | string;
  /** 10–70（百分比）。 */
  inject_threshold_percent: number;
  pinned_budget_tokens: number;
  instructions_enabled: boolean;
}

/** 注入时机：首轮 / 水位过线 / 压缩后 / 新项目加入后补充（主会话的记忆集合，批次03）。 */
export type InjectTiming = "first" | "threshold" | "post_compaction" | "incremental";

export interface InjectLogEntry {
  /** epoch ms。 */
  at: number;
  session_id: string;
  agent_id: string;
  timing: InjectTiming | string;
  /** 注入时的上下文水位；智能体没有用量数据时为 null。 */
  water_percent: number | null;
  /** usage = 有水位数据；unavailable = 水位源不可用。 */
  water_source: "usage" | "unavailable" | string;
  block_chars: number;
  /** 块内记忆条目，形如「全局 · 文件名 · 摘要」。 */
  entries: string[];
  instructions_chars: number;
  pinned_count: number;
  /** 注入时的项目根路径（v0.10.3 需求12）；旧记录没有这个字段为 null。 */
  project_path: string | null;
  /** 记忆的项目层实际取自哪个项目（v0.10.3 需求12 批次02）：主会话跑在分派者目录、按任务的项目取，
   *  与 project_path 不同时才有；普通会话与旧记录没有（缺省 / null）。 */
  memory_project_path?: string | null;
  /** 这一笔记忆引导块带了的全部项目层（批次03）：主会话首轮 / 过线 / 压缩后 = 全集合，新项目加入后 = 新加入的
   *  几个；普通会话与旧记录没有（缺省 / 空数组）。 */
  memory_projects?: string[];
  /** 带法（批次03）：`full` = 全集合、`incremental` = 只补新加入的项目；普通会话与旧记录没有（缺省 / null）。 */
  memory_mode?: string | null;
}

/** memory_settings_get / memory_settings_set 的返回。 */
export interface MemorySettingsView {
  settings: MemorySettings;
  /** 新在前，最多 20 条。 */
  inject_log: InjectLogEntry[];
}

/** 一版指令正文。 */
export interface InstructionVersion {
  saved_at: number;
  content: string;
  chars: number;
}

/** memory_instruction_get / save / restore 的返回。history 新在前，最多 5 版。 */
export interface InstructionView {
  content: string;
  history: InstructionVersion[];
}

/** 钉住内容的来源：选中文字 / 整条消息 / 钉住页面手动添加。 */
export type PinnedOrigin = "selection" | "message" | "manual";

/** 一条钉住内容（会话级，生命周期跟会话走）。 */
/** 一个项目的记忆条数（只数主题文件；记忆页「项目记忆」分区的项目清单用）。 */
export interface ProjectMemoryCount {
  path: string;
  count: number;
}

export interface PinnedItem {
  id: string;
  summary: string;
  content: string;
  /** epoch ms。 */
  added_at: number;
  /** 来源消息号（会话号 + 消息下标）；手动添加为 null。 */
  origin_message_id?: string | null;
  origin: PinnedOrigin | string;
}

/** memory_pin_list 的返回。 */
export interface PinListView {
  items: PinnedItem[];
  count: number;
  approx_tokens: number;
  budget_tokens: number;
  over_budget: boolean;
}

/** memory_pin_add / memory_pin_update 的返回。 */
export interface PinAddResult {
  item: PinnedItem;
  count: number;
  approx_tokens: number;
  over_budget: boolean;
  /** 这一条本身超过单条上限（页面提示拆分）。 */
  single_over_limit: boolean;
}

/** memory_pin_to_project 的返回：更新后的钉住清单 + 新建的项目记忆。 */
export interface PinToProjectResult {
  pinned: PinListView;
  memory: MemoryEntry;
}

/** memory_counts 的返回。 */
export interface MemoryCounts {
  global: number;
  project: number;
}

/**
 * 会话头部下拉用的一条摘要：记忆条目 + 所在层（嵌套形态 = 后端现形
 * `MemoryHead { scope, entry }`）。早期约定是扁平形态，api 层两种都归一到这里。
 */
export interface MemoryHead {
  scope: MemoryScope | string;
  entry: MemoryEntry;
}

export type ImportMode = "overwrite" | "merge";

export interface ImportPreviewRow {
  /** 所在层。导出包里只有全局层，后端现形不带这个字段（缺省按全局层显示）。 */
  scope?: MemoryScope | string;
  file: string;
  summary: string;
  /** 与本机同一层同名文件冲突。 */
  conflict: boolean;
}

/** memory_import_preview 的返回。 */
export interface ImportPreview {
  files: ImportPreviewRow[];
  /** 冲突条数（后端现形带；可缺省，页面按 files 里的 conflict 自己数）。 */
  conflicts?: number;
  has_settings: boolean;
  has_instructions: boolean;
}

/** memory_import_apply 的返回。 */
export interface ImportResult {
  imported: number;
  skipped: number;
}

/**
 * 项目指令文件清单里的一项（路径由后端按智能体决定，页面只按清单渲染）。
 * 后端现形是 { label, file, exists }（file = 相对项目根的路径）；path 是早期约定的
 * 同义字段——两种都认，读取统一走 instructionFilePath。
 */
export interface ProjectInstructionFile {
  label: string;
  file?: string;
  path?: string;
  exists: boolean;
}

/** 指令文件的路径（兼容 file / path 两种字段名）。 */
export function instructionFilePath(file: ProjectInstructionFile): string {
  return file.path ?? file.file ?? "";
}

/** 一层的定位参数：项目层带 projectPath，全局层不带。 */
export interface LayerArgs {
  scope: MemoryScope;
  projectPath?: string;
}
