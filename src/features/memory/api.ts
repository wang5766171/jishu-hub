/**
 * 记忆与指令体系——后端命令封装（v0.10.0 需求1）。
 *
 * 一个函数对应一个 Tauri 命令，函数名与命令名一一对应（memory_list → memoryList）。
 * 前端不直接 invoke（超时、错误包装、日志埋点都集中在封装层），统一经 invokeCommand；命令参数在线上
 * 用 camelCase，返回对象的字段是 snake_case（见 types.ts）。
 *
 * 错误约定（结构化错误前缀）：需要页面分支判断的错误以稳定前缀开头，其后是
 * 人话文案。本模块只负责「把前缀认出来」，文案照原样交给页面显示：
 * - MEMO_EXISTS / MEMO_NOT_FOUND / MEMO_INVALID_NAME / MEMO_IO（记忆文件层）
 * - PIN_DUPLICATE / PIN_EMPTY / PIN_TRANSIENT（会话钉住）
 */
import { invokeCommand } from "@/hooks/use-invoke";
import type {
  ImportMode,
  ImportPreview,
  ImportPreviewRow,
  ImportResult,
  InjectLogEntry,
  InstructionView,
  LayerArgs,
  MemoryCheckReport,
  MemoryCounts,
  MemoryEntry,
  MemoryFile,
  MemoryHead,
  MemoryHit,
  MemorySettings,
  MemorySettingsView,
  PinnedOrigin,
  ProjectMemoryCount,
  PinAddResult,
  PinListView,
  PinToProjectResult,
  ProjectInstructionFile,
} from "./types";

/**
 * 合并模式下「保留现有」的键。后端按**文件名**比对（导出包里只有全局层）；
 * 条目若带了非全局的层（早期约定的 "层/文件" 形态），按 "层/文件" 给。
 */
export function keepExistingKey(row: Pick<ImportPreviewRow, "scope" | "file">): string {
  const scope = typeof row.scope === "string" ? row.scope : "global";
  return scope === "global" ? row.file : `${scope}/${row.file}`;
}

/** 把未知异常转成可显示的文本（Tauri 命令拒绝时通常是字符串）。 */
export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** 错误是否以某个结构化前缀开头（如 "MEMO_EXISTS:"）。 */
export function hasErrorPrefix(err: unknown, prefix: string): boolean {
  return errorText(err).trimStart().startsWith(prefix);
}

/** 去掉结构化前缀后的人话文案（没有前缀则原样返回）。 */
export function errorReason(err: unknown, ...prefixes: string[]): string {
  let text = errorText(err).trimStart();
  for (const prefix of prefixes) {
    if (text.startsWith(prefix)) {
      text = text.slice(prefix.length);
      break;
    }
  }
  return text.replace(/^[:：\s]+/, "").trim();
}

/** 层参数：项目层带 projectPath，全局层不带（后端要求层二选一，不能两个都给）。 */
function layerArgs({ scope, projectPath }: LayerArgs): Record<string, unknown> {
  return scope === "project" ? { scope, projectPath: projectPath ?? "" } : { scope };
}

// ── 记忆文件（全局 / 项目两层同一组命令） ──

export async function memoryList(layer: LayerArgs): Promise<MemoryEntry[]> {
  const rows = await invokeCommand<MemoryEntry[]>("memory_list", layerArgs(layer));
  return Array.isArray(rows) ? rows : [];
}

/** 问一批项目各有几条记忆（只数主题文件；记忆页「项目记忆」分区用）。 */
export async function memoryProjectCounts(paths: string[]): Promise<ProjectMemoryCount[]> {
  const rows = await invokeCommand<ProjectMemoryCount[]>("memory_project_counts", { projectPaths: paths });
  return Array.isArray(rows) ? rows : [];
}

export async function memoryRead(layer: LayerArgs, file: string): Promise<MemoryFile> {
  return invokeCommand<MemoryFile>("memory_read", { ...layerArgs(layer), file });
}

export async function memoryAdd(layer: LayerArgs, input: {
  file: string;
  summary: string;
  tags: string[];
  content: string;
  source: "manual" | "conversation_upgrade";
  force: boolean;
}): Promise<MemoryEntry> {
  return invokeCommand<MemoryEntry>("memory_add", { ...layerArgs(layer), ...input });
}

/** 只传有改动的字段；newFile = 改名（文件与概览行同一事务）。 */
export async function memoryUpdate(layer: LayerArgs, file: string, patch: {
  summary?: string;
  tags?: string[];
  content?: string;
  newFile?: string;
}): Promise<MemoryEntry> {
  return invokeCommand<MemoryEntry>("memory_update", { ...layerArgs(layer), file, ...patch });
}

export async function memoryDelete(layer: LayerArgs, file: string): Promise<void> {
  await invokeCommand<void>("memory_delete", { ...layerArgs(layer), file });
}

export async function memorySearch(layer: LayerArgs, keyword: string): Promise<MemoryHit[]> {
  const hits = await invokeCommand<MemoryHit[]>("memory_search", { ...layerArgs(layer), keyword });
  return Array.isArray(hits) ? hits : [];
}

export async function memoryCheck(layer: LayerArgs): Promise<MemoryCheckReport> {
  return invokeCommand<MemoryCheckReport>("memory_check", layerArgs(layer));
}

// ── 机制设置 / 注入记录 ──

export async function memorySettingsGet(): Promise<MemorySettingsView> {
  return invokeCommand<MemorySettingsView>("memory_settings_get");
}

/** 越界取值由后端拒绝（不夹取），页面负责显示原因。settings 对象与 get 的返回同形状。 */
export async function memorySettingsSet(settings: MemorySettings): Promise<MemorySettings> {
  return invokeCommand<MemorySettings>("memory_settings_set", { settings });
}

/** 按会话查注入记录（v0.10.3 需求12，面板「记忆追踪」块的数据源）：新在前。 */
export async function memoryInjectTraceGet(sessionId: string): Promise<InjectLogEntry[]> {
  const rows = await invokeCommand<InjectLogEntry[]>("memory_inject_trace_get", { sessionId });
  return Array.isArray(rows) ? rows : [];
}

// ── 个性化指令 ──

export async function memoryInstructionGet(): Promise<InstructionView> {
  return invokeCommand<InstructionView>("memory_instruction_get");
}

export async function memoryInstructionSave(content: string): Promise<InstructionView> {
  return invokeCommand<InstructionView>("memory_instruction_save", { content });
}

/** 回滚到历史第 index 版（0 = 最近一版）。 */
export async function memoryInstructionRestore(index: number): Promise<InstructionView> {
  return invokeCommand<InstructionView>("memory_instruction_restore", { index });
}

// ── 导入 / 导出（只有全局层有：导出包 = 全局记忆目录 + 指令 + 机制设置） ──

export async function memoryExport(path: string): Promise<string> {
  return invokeCommand<string>("memory_export", { path });
}

export async function memoryImportPreview(path: string): Promise<ImportPreview> {
  return invokeCommand<ImportPreview>("memory_import_preview", { path });
}

/**
 * keepExisting：合并模式下这些冲突条目保留本机现有的一份。键是**文件名**
 * （后端按文件名比对；导出包里只有全局层）。不在列表里的冲突条目用导入包里的。
 */
export async function memoryImportApply(
  path: string,
  mode: ImportMode,
  keepExisting: string[],
): Promise<ImportResult> {
  return invokeCommand<ImportResult>("memory_import_apply", { path, mode, keepExisting });
}

// ── 会话钉住（对话记忆） ──

export async function memoryPinList(sessionId: string): Promise<PinListView> {
  return invokeCommand<PinListView>("memory_pin_list", { sessionId });
}

export async function memoryPinAdd(sessionId: string, input: {
  summary?: string;
  content: string;
  originMessageId?: string;
  origin: PinnedOrigin;
}): Promise<PinAddResult> {
  return invokeCommand<PinAddResult>("memory_pin_add", { sessionId, ...input });
}

export async function memoryPinUpdate(
  sessionId: string,
  id: string,
  patch: { summary?: string; content?: string },
): Promise<PinAddResult> {
  return invokeCommand<PinAddResult>("memory_pin_update", { sessionId, id, ...patch });
}

export async function memoryPinRemove(sessionId: string, id: string): Promise<PinListView> {
  return invokeCommand<PinListView>("memory_pin_remove", { sessionId, id });
}

export async function memoryPinToProject(
  sessionId: string,
  id: string,
  projectPath: string,
): Promise<PinToProjectResult> {
  return invokeCommand<PinToProjectResult>("memory_pin_to_project", { sessionId, id, projectPath });
}

// ── 会话头部徽标 ──

/** 可选的项目路径：没有项目时不带这个键（后端按「只有全局层」处理）。 */
function optionalProjectPath(projectPath: string | null | undefined): Record<string, string> {
  return projectPath ? { projectPath } : {};
}

export async function memoryCounts(projectPath?: string | null): Promise<MemoryCounts> {
  return invokeCommand<MemoryCounts>("memory_counts", optionalProjectPath(projectPath));
}

/**
 * 后端现形是嵌套的 `{ scope, entry }`；早期约定是扁平的（条目字段 + scope）。
 * 两种都归一成嵌套形态，页面只认一种。
 */
function normalizeHead(raw: unknown): MemoryHead {
  const value = (raw ?? {}) as Record<string, unknown>;
  const scope = typeof value.scope === "string" ? value.scope : "global";
  if (value.entry && typeof value.entry === "object") {
    return { scope, entry: value.entry as MemoryEntry };
  }
  const { scope: _scope, ...entry } = value;
  return { scope, entry: entry as unknown as MemoryEntry };
}

export async function memoryHeads(projectPath: string | null | undefined, limit: number): Promise<MemoryHead[]> {
  const raw = await invokeCommand<unknown[]>("memory_heads", { ...optionalProjectPath(projectPath), limit });
  return (Array.isArray(raw) ? raw : []).map(normalizeHead);
}

// ── 项目指令（文件路径由后端按智能体决定，页面只按清单渲染） ──

export async function projectInstructionList(agentId: string, projectPath: string): Promise<ProjectInstructionFile[]> {
  const files = await invokeCommand<ProjectInstructionFile[]>("project_instruction_list", { agentId, projectPath });
  return Array.isArray(files) ? files : [];
}

export async function projectInstructionRead(agentId: string, projectPath: string, label: string): Promise<string> {
  return invokeCommand<string>("project_instruction_read", { agentId, projectPath, label });
}

/** 文件不存在时后端创建它。 */
export async function projectInstructionWrite(agentId: string, projectPath: string, label: string, content: string): Promise<void> {
  await invokeCommand<void>("project_instruction_write", { agentId, projectPath, label, content });
}

// ── 导入 / 导出的路径选择 ──

/** 选导出位置；用户取消时返回 null。非 Tauri 环境（测试）下由调用方替身本函数。 */
export async function pickExportPath(defaultPath: string): Promise<string | null> {
  const { save } = await import("@tauri-apps/plugin-dialog");
  const path = await save({ defaultPath, filters: [{ name: "ZIP", extensions: ["zip"] }] });
  return typeof path === "string" ? path : null;
}

/** 选导入包；用户取消时返回 null。 */
export async function pickImportPath(): Promise<string | null> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const path = await open({ multiple: false, directory: false, filters: [{ name: "ZIP", extensions: ["zip"] }] });
  return typeof path === "string" ? path : null;
}
