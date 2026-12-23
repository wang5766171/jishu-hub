/**
 * 测试替身：记忆与指令体系的后端命令（内存实现，形状与真实命令一致）。
 *
 * 组件测试不满足于「mock 返回一个固定值」——增删改查要走一遍真实语义（判重、
 * 改名同步、两段式删除之后条目真的消失），用例才能在行为被拿掉时变红。这里的
 * 规则照 src-tauri 的 memory_files / memory_settings / session_pinned 抄：
 * 错误以结构化前缀开头、返回字段 snake_case、参数 camelCase。
 *
 * 只被测试引用：不进安装包。respond 是纯函数（抛错表示命令拒绝），由测试用例
 * 包成 invoke 替身（拒绝时转成 rejected promise）。
 */
import type {
  ImportMode,
  ImportPreview,
  ImportResult,
  InstructionVersion,
  InstructionView,
  InjectLogEntry,
  MemoryEntry,
  MemoryFile,
  MemoryHit,
  MemorySettings,
  MemorySettingsView,
  PinnedItem,
  PinListView,
  PinToProjectResult,
} from "../types";

const now = 1_700_000_000_000;

export function makeEntry(file: string, patch: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    file,
    summary: patch.summary ?? `关于${file}的摘要`,
    tags: patch.tags ?? [],
    meta: patch.meta ?? {
      tier: "formal",
      hit_count: 0,
      scope: "global",
      source: "manual",
      origin_session_id: null,
      origin_message_id: null,
      created_at: now,
      updated_at: now,
    },
    size_bytes: patch.size_bytes ?? 128,
    missing_file: patch.missing_file ?? false,
    missing_row: patch.missing_row ?? false,
  };
}

export function makeSettings(patch: Partial<MemorySettings> = {}): MemorySettings {
  return {
    inject_mode: "threshold",
    inject_threshold_percent: 50,
    pinned_budget_tokens: 4000,
    instructions_enabled: true,
    ...patch,
  };
}

export function makePinnedItem(id: string, patch: Partial<PinnedItem> = {}): PinnedItem {
  return {
    id,
    summary: patch.summary ?? `钉住 ${id}`,
    content: patch.content ?? `钉住内容 ${id}`,
    added_at: patch.added_at ?? now,
    origin_message_id: patch.origin_message_id ?? null,
    origin: patch.origin ?? "manual",
  };
}

export function makeInstruction(content = "", history: InstructionVersion[] = []): InstructionView {
  return { content, history };
}

interface Topic {
  entry: MemoryEntry;
  content: string;
}

type Args = Record<string, unknown>;

export interface MemoryBackendState {
  /** key = `${scope}|${projectPath ?? ""}|${file}`。 */
  topics: Map<string, Topic>;
  settingsView: MemorySettingsView;
  instruction: InstructionView;
  /** 会话号 → 钉住清单。 */
  pins: Map<string, PinnedItem[]>;
  /** agent|project|label → 正文（不存在 = 没有这个文件）。 */
  projectInstructions: Map<string, string>;
  instructionFiles: { label: string; file: string; exists: boolean }[];
  /** 会话号 → 按会话存的注入记录（新在前；v0.10.3 需求12）。 */
  injectTrace: Map<string, InjectLogEntry[]>;
  /** hub_plugin_sessions 的返回（设置页解析会话标题 / 跳转用）。 */
  sessionsIndex: HubSessionIndexRow[];
}

/** hub_plugin_sessions 返回行（与后端 snake_case 现形同形）。 */
export interface HubSessionIndexRow {
  id: string;
  title: string;
  agent_id: string | null;
  project_path: string | null;
}

export class MemoryBackend {
  readonly state: MemoryBackendState = {
    topics: new Map(),
    settingsView: { settings: makeSettings(), inject_log: [] },
    instruction: makeInstruction(),
    pins: new Map(),
    projectInstructions: new Map(),
    instructionFiles: [],
    injectTrace: new Map(),
    sessionsIndex: [],
  };

  /** 每次调用的记录（命令名 + 参数），用例里直接断言。 */
  readonly calls: { command: string; args: Args | undefined }[] = [];

  /** 逐个命令的替身：用例可以临时替换某一条（比如让保存失败）。 */
  readonly overrides: Record<string, (args: Args) => unknown> = {};

  /** 指令正文文件是否已经落过盘（决定下一次保存要不要记历史）。 */
  private instructionExisted = false;

  respond(command: string, args?: Args): unknown {
    this.calls.push({ command, args });
    const override = this.overrides[command];
    if (override) return override(args ?? {});
    const route = this[command as keyof this];
    if (typeof route !== "function") throw new Error(`测试替身不认识命令：${command}`);
    return (route as (a: Args) => unknown).call(this, args ?? {});
  }

  lastCall(command: string): Args | undefined {
    for (let i = this.calls.length - 1; i >= 0; i--) {
      if (this.calls[i].command === command) return this.calls[i].args;
    }
    return undefined;
  }

  callCount(command: string): number {
    return this.calls.filter((call) => call.command === command).length;
  }

  // ── 种数据 ──

  seedEntry(file: string, content = `${file} 的正文`, patch: Partial<MemoryEntry> = {}, layer: { scope?: string; projectPath?: string } = {}): MemoryEntry {
    const entry = makeEntry(file, patch);
    this.state.topics.set(this.topicKey(layer.scope ?? "global", layer.projectPath, file), { entry, content });
    return entry;
  }

  seedStale(file: string, layer: { scope?: string; projectPath?: string } = {}): MemoryEntry {
    const entry = makeEntry(file, { missing_file: true });
    this.state.topics.set(this.topicKey(layer.scope ?? "global", layer.projectPath, file), { entry, content: "" });
    return entry;
  }

  seedPins(sessionId: string, items: PinnedItem[]): void {
    this.state.pins.set(sessionId, items.map((item) => ({ ...item })));
  }

  /** 按会话存的注入记录（新在前；与后端 memory-inject-trace.json 同语义）。 */
  seedTrace(sessionId: string, entries: InjectLogEntry[]): void {
    this.state.injectTrace.set(sessionId, entries.map((entry) => ({ ...entry })));
  }

  /** hub 会话索引（设置页「注入记录」表解析会话标题 / 跳转用）。 */
  seedSessionsIndex(rows: HubSessionIndexRow[]): void {
    this.state.sessionsIndex = rows.map((row) => ({ ...row }));
  }

  /** 记忆页「项目记忆」分区：各项目各有几条（只数主题文件；按 seeded 的项目层条目数）。 */
  memory_project_counts(args: Args): Array<{ path: string; count: number }> {
    const paths = (args.projectPaths as string[] | undefined) ?? [];
    return paths.map((path) => ({
      path,
      count: [...this.state.topics.keys()].filter((key) => key.startsWith(`project|${path}|`)).length,
    }));
  }

  private topicKey(scope: string, projectPath: string | undefined, file: string): string {
    return `${scope}|${projectPath ?? ""}|${file}`;
  }

  private layerOf(args: Args): { scope: string; projectPath?: string } {
    return { scope: String(args.scope ?? "global"), projectPath: typeof args.projectPath === "string" ? args.projectPath : undefined };
  }

  private normalizeName(name: string): string {
    return name.trim().endsWith(".md") ? name.trim() : `${name.trim()}.md`;
  }

  private listLayer(args: Args): Topic[] {
    const layer = this.layerOf(args);
    const out: Topic[] = [];
    for (const [key, topic] of this.state.topics) {
      const [scope, projectPath] = key.split("|");
      if (scope === layer.scope && projectPath === (layer.projectPath ?? "")) out.push(topic);
    }
    return out.sort((a, b) => a.entry.file.localeCompare(b.entry.file));
  }

  private pinView(sessionId: string, extra: Partial<PinListView> = {}): PinListView {
    const items = this.state.pins.get(sessionId) ?? [];
    const approx_tokens = items.reduce((sum, item) => sum + this.estimateTokens(item.content), 0);
    const budget_tokens = this.state.settingsView.settings.pinned_budget_tokens;
    return { items: items.map((item) => ({ ...item })), count: items.length, approx_tokens, budget_tokens, over_budget: approx_tokens > budget_tokens, ...extra };
  }

  /** 与后端同一个估算：中日韩字符 1 字 ≈ 1 token，其余 4 字符 ≈ 1 token。 */
  private estimateTokens(text: string): number {
    let cjk = 0;
    let other = 0;
    for (const ch of text) {
      if (/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/.test(ch)) cjk += 1;
      else other += 1;
    }
    return cjk + Math.ceil(other / 4);
  }

  // ── 记忆文件 ──

  memory_check(args: Args): { added_rows: string[]; stale_rows: string[]; ok: boolean } {
    const added_rows: string[] = [];
    const stale_rows: string[] = [];
    for (const topic of this.listLayer(args)) {
      if (topic.entry.missing_file) {
        stale_rows.push(topic.entry.file);
      } else if (topic.entry.missing_row) {
        topic.entry.missing_row = false;
        added_rows.push(topic.entry.file);
      }
    }
    return { added_rows, stale_rows, ok: stale_rows.length === 0 };
  }

  memory_list(args: Args): MemoryEntry[] {
    return this.listLayer(args).map((topic) => ({ ...topic.entry, tags: [...topic.entry.tags] }));
  }

  memory_read(args: Args): MemoryFile {
    const layer = this.layerOf(args);
    const topic = this.state.topics.get(this.topicKey(layer.scope, layer.projectPath, String(args.file)));
    if (!topic || topic.entry.missing_file) throw new Error(`MEMO_NOT_FOUND: 记忆文件不存在：${String(args.file)}`);
    return { entry: { ...topic.entry, tags: [...topic.entry.tags] }, content: topic.content };
  }

  memory_add(args: Args): MemoryEntry {
    const layer = this.layerOf(args);
    const name = this.normalizeName(String(args.file ?? ""));
    if (name === ".md") throw new Error("MEMO_INVALID_NAME: 文件名不能为空");
    if (name === "overview.md" || name === "instructions.md") throw new Error(`MEMO_INVALID_NAME: ${name} 是保留名`);
    const key = this.topicKey(layer.scope, layer.projectPath, name);
    const existing = this.state.topics.get(key);
    if (existing && !existing.entry.missing_file && !args.force) {
      throw new Error(`MEMO_EXISTS: 记忆文件已存在：${name}（--force 覆盖）`);
    }
    const content = String(args.content ?? "").trim();
    if (!content) throw new Error("摘要不能为空：请填写一句话内容，或提供可提取首行的正文");
    const summary = String(args.summary ?? "").trim() || content.split("\n")[0].slice(0, 120);
    const entry: MemoryEntry = {
      file: name,
      summary,
      tags: Array.isArray(args.tags) ? [...(args.tags as string[])] : [],
      meta: {
        tier: "formal",
        hit_count: 0,
        scope: layer.scope,
        source: String(args.source ?? "manual"),
        origin_session_id: null,
        origin_message_id: null,
        created_at: now,
        updated_at: now,
      },
      size_bytes: content.length,
      missing_file: false,
      missing_row: false,
    };
    this.state.topics.set(key, { entry, content });
    return { ...entry, tags: [...entry.tags] };
  }

  memory_update(args: Args): MemoryEntry {
    const layer = this.layerOf(args);
    const oldName = String(args.file);
    const topic = this.state.topics.get(this.topicKey(layer.scope, layer.projectPath, oldName));
    if (!topic || topic.entry.missing_file) throw new Error(`MEMO_NOT_FOUND: 记忆文件不存在：${oldName}`);
    const newName = args.newFile !== undefined ? this.normalizeName(String(args.newFile)) : oldName;
    if (newName !== oldName && this.state.topics.has(this.topicKey(layer.scope, layer.projectPath, newName))) {
      throw new Error(`MEMO_EXISTS: 记忆文件已存在：${newName}`);
    }
    if (args.summary !== undefined && !String(args.summary).trim()) throw new Error("摘要不能为空");
    if (args.content !== undefined && !String(args.content).trim()) throw new Error("内容不能为空");
    if (args.summary !== undefined) topic.entry.summary = String(args.summary).trim();
    if (args.tags !== undefined) topic.entry.tags = [...(args.tags as string[])];
    if (args.content !== undefined) {
      topic.content = String(args.content);
      topic.entry.size_bytes = topic.content.length;
    }
    topic.entry.meta.updated_at = now + 1;
    if (newName !== oldName) {
      this.state.topics.delete(this.topicKey(layer.scope, layer.projectPath, oldName));
      topic.entry.file = newName;
      this.state.topics.set(this.topicKey(layer.scope, layer.projectPath, newName), topic);
    }
    return { ...topic.entry, tags: [...topic.entry.tags] };
  }

  memory_delete(args: Args): void {
    const layer = this.layerOf(args);
    const key = this.topicKey(layer.scope, layer.projectPath, String(args.file));
    if (!this.state.topics.delete(key)) throw new Error(`MEMO_NOT_FOUND: 记忆文件不存在：${String(args.file)}`);
  }

  memory_search(args: Args): MemoryHit[] {
    const keyword = String(args.keyword ?? "").toLowerCase();
    return this.listLayer(args)
      .filter((topic) => !topic.entry.missing_file && topic.content.toLowerCase().includes(keyword))
      .map((topic) => ({ entry: { ...topic.entry }, snippet: topic.content.slice(0, 160) }));
  }

  // ── 机制设置 / 注入记录 ──

  memory_settings_get(): MemorySettingsView {
    return { settings: { ...this.state.settingsView.settings }, inject_log: this.state.settingsView.inject_log.map((r) => ({ ...r })) };
  }

  memory_settings_set(args: Args): MemorySettings {
    const next = { ...(args.settings as MemorySettings) };
    if (next.inject_mode !== "first_only" && next.inject_mode !== "threshold") {
      throw new Error("注入时机取值非法");
    }
    if (next.inject_threshold_percent < 10 || next.inject_threshold_percent > 70) {
      throw new Error(`注入阈值须在 10–70 之间，当前为 ${next.inject_threshold_percent}`);
    }
    this.state.settingsView.settings = next;
    return { ...next };
  }

  /** 按会话查注入记录（新在前）。 */
  memory_inject_trace_get(args: Args): InjectLogEntry[] {
    const sessionId = typeof args.sessionId === "string" ? args.sessionId : "";
    return (this.state.injectTrace.get(sessionId) ?? []).map((entry) => ({ ...entry }));
  }

  /** 跨项目会话索引（设置页解析「哪个会话」用；与后端同形 snake_case）。 */
  hub_plugin_sessions(): HubSessionIndexRow[] {
    return this.state.sessionsIndex.map((row) => ({ ...row }));
  }

  // ── 个性化指令 ──

  memory_instruction_get(): InstructionView {
    return { content: this.state.instruction.content, history: this.state.instruction.history.map((v) => ({ ...v })) };
  }

  memory_instruction_save(args: Args): InstructionView {
    const content = String(args.content ?? "").trimEnd();
    const current = this.state.instruction;
    // 与后端同语义：正文文件已存在且内容有变，才把被替换的旧版压进历史。
    if (this.instructionExisted && current.content !== content) {
      current.history = [{ saved_at: now, content: current.content, chars: current.content.length }, ...current.history].slice(0, 5);
    }
    current.content = content;
    this.instructionExisted = true;
    return { content, history: current.history.map((v) => ({ ...v })) };
  }

  memory_instruction_restore(args: Args): InstructionView {
    const index = Number(args.index);
    const history = this.state.instruction.history;
    if (!Number.isInteger(index) || index < 0 || index >= history.length) throw new Error(`没有第 ${index + 1} 版历史（现有 ${history.length} 版）`);
    const target = history[index];
    this.state.instruction.history = [
      { saved_at: now, content: this.state.instruction.content, chars: this.state.instruction.content.length },
      ...history.filter((_, i) => i !== index),
    ].slice(0, 5);
    this.state.instruction.content = target.content;
    return this.memory_instruction_get();
  }

  // ── 导入 / 导出 ──

  memory_export(args: Args): string {
    return String(args.path);
  }

  /** 与后端同形：预览行不带层（导出包里只有全局层），另给冲突条数。 */
  memory_import_preview(_args: Args): ImportPreview {
    const conflict = this.state.topics.has(this.topicKey("global", undefined, "用户画像.md"));
    return {
      files: [
        { file: "用户画像.md", summary: "Java 后端开发者", conflict },
        { file: "新记忆.md", summary: "导入包带来的新条目", conflict: false },
      ],
      conflicts: conflict ? 1 : 0,
      has_settings: true,
      has_instructions: true,
    };
  }

  memory_import_apply(args: Args): ImportResult {
    const mode = String(args.mode) as ImportMode;
    // 与后端同语义：keepExisting 里是**文件名**，按文件名比对（带层前缀的键不认）。
    const keep = new Set(((args.keepExisting as string[] | undefined) ?? []).map((name) => name.trim()));
    let imported = 0;
    let skipped = 0;
    for (const row of this.memory_import_preview({}).files) {
      if (mode === "merge" && row.conflict && keep.has(row.file)) {
        skipped += 1;
        continue;
      }
      this.seedEntry(row.file, `${row.file} 导入正文`, { summary: row.summary });
      imported += 1;
    }
    return { imported, skipped };
  }

  // ── 会话钉住 ──

  memory_pin_list(args: Args): PinListView {
    const sessionId = String(args.sessionId ?? "");
    if (sessionId.startsWith("pending-") || sessionId.startsWith("new_session_")) {
      return { items: [], count: 0, approx_tokens: 0, budget_tokens: this.state.settingsView.settings.pinned_budget_tokens, over_budget: false };
    }
    return this.pinView(sessionId);
  }

  memory_pin_add(args: Args): PinListView & { item: PinnedItem; single_over_limit: boolean } {
    const sessionId = String(args.sessionId ?? "");
    if (sessionId.startsWith("pending-") || sessionId.startsWith("new_session_")) {
      throw new Error(`PIN_TRANSIENT: 会话号尚未解析（${sessionId}），暂不能钉入`);
    }
    const content = String(args.content ?? "").trim();
    if (!content) throw new Error("PIN_EMPTY: 钉入内容不能为空");
    const items = this.state.pins.get(sessionId) ?? [];
    const originMessageId = typeof args.originMessageId === "string" && args.originMessageId !== "" ? args.originMessageId : null;
    const duplicated = items.some((item) => (originMessageId !== null && item.origin_message_id === originMessageId) || item.content === content);
    if (duplicated) throw new Error("PIN_DUPLICATE: 这条内容已在对话记忆中");
    const item = makePinnedItem(`pin-${items.length + 1}`, {
      summary: String(args.summary ?? "").trim() || content.split("\n")[0].slice(0, 60),
      content,
      origin: String(args.origin ?? "manual"),
      origin_message_id: originMessageId,
    });
    this.state.pins.set(sessionId, [...items, item]);
    return { ...this.pinView(sessionId), item, single_over_limit: this.estimateTokens(content) > 8000 };
  }

  memory_pin_update(args: Args): PinListView & { item: PinnedItem; single_over_limit: boolean } {
    const sessionId = String(args.sessionId ?? "");
    const items = this.state.pins.get(sessionId) ?? [];
    const item = items.find((candidate) => candidate.id === String(args.id));
    if (!item) throw new Error("找不到这条钉住内容");
    if (args.content !== undefined) {
      const content = String(args.content).trim();
      if (!content) throw new Error("PIN_EMPTY: 钉入内容不能为空");
      if (items.some((other) => other !== item && other.content === content)) throw new Error("PIN_DUPLICATE: 这条内容已在对话记忆中");
      item.content = content;
    }
    if (args.summary !== undefined) item.summary = String(args.summary).trim() || item.content.split("\n")[0].slice(0, 60);
    this.state.pins.set(sessionId, [...items]);
    return { ...this.pinView(sessionId), item: { ...item }, single_over_limit: this.estimateTokens(item.content) > 8000 };
  }

  memory_pin_remove(args: Args): PinListView {
    const sessionId = String(args.sessionId ?? "");
    const items = this.state.pins.get(sessionId) ?? [];
    const next = items.filter((item) => item.id !== String(args.id));
    if (next.length === items.length) throw new Error("找不到这条钉住内容");
    this.state.pins.set(sessionId, next);
    return this.pinView(sessionId);
  }

  memory_pin_to_project(args: Args): PinToProjectResult {
    const sessionId = String(args.sessionId ?? "");
    const items = this.state.pins.get(sessionId) ?? [];
    const item = items.find((candidate) => candidate.id === String(args.id));
    if (!item) throw new Error("找不到这条钉住内容");
    const projectPath = String(args.projectPath ?? "");
    const fileName = `${item.summary.replace(/[\\/:*?"<>|.]/g, "").slice(0, 20) || "钉住内容"}.md`;
    // 直接调方法而不是 respond：这条落盘不是页面发起的，不记进调用记录。
    const memory = this.memory_add({ scope: "project", projectPath, file: fileName, summary: item.summary, tags: [], content: item.content, source: "conversation_upgrade", force: false });
    this.state.pins.set(sessionId, items.filter((candidate) => candidate.id !== item.id));
    return { pinned: this.pinView(sessionId), memory };
  }

  // ── 会话头徽标 ──

  memory_counts(args: Args): { global: number; project: number } {
    const projectPath = typeof args.projectPath === "string" ? args.projectPath : undefined;
    const live = (topics: Topic[]) => topics.filter((topic) => !topic.entry.missing_file).length;
    return { global: live(this.listLayer({ scope: "global" })), project: projectPath ? live(this.listLayer({ scope: "project", projectPath })) : 0 };
  }

  /** 与后端同形：嵌套的 { scope, entry }（不是把 scope 平铺进条目里）。 */
  memory_heads(args: Args): { scope: string; entry: MemoryEntry }[] {
    const projectPath = typeof args.projectPath === "string" ? args.projectPath : undefined;
    const limit = Number(args.limit ?? 5);
    const heads = [
      ...this.listLayer({ scope: "global" }).map((topic) => ({ scope: "global", entry: topic.entry })),
      ...this.listLayer({ scope: "project", projectPath }).map((topic) => ({ scope: "project", entry: topic.entry })),
    ].filter((head) => !head.entry.missing_file);
    return heads.slice(0, limit).map((head) => ({ scope: head.scope, entry: { ...head.entry, tags: [...head.entry.tags] } }));
  }

  // ── 项目指令 ──

  /** 与后端同形：{ label, file, exists }——路径字段叫 file，不叫 path。 */
  project_instruction_list(args: Args): { label: string; file: string; exists: boolean }[] {
    const key = `${String(args.agentId)}|${String(args.projectPath)}`;
    return this.state.instructionFiles.map((file) => ({
      label: file.label,
      file: file.file,
      exists: this.state.projectInstructions.has(`${key}|${file.label}`),
    }));
  }

  project_instruction_read(args: Args): string {
    return this.state.projectInstructions.get(`${String(args.agentId)}|${String(args.projectPath)}|${String(args.label)}`) ?? "";
  }

  project_instruction_write(args: Args): void {
    const key = `${String(args.agentId)}|${String(args.projectPath)}|${String(args.label)}`;
    const existed = this.state.projectInstructions.has(key);
    this.state.projectInstructions.set(key, String(args.content ?? ""));
    if (!existed) {
      const label = String(args.label);
      if (!this.state.instructionFiles.some((file) => file.label === label)) {
        this.state.instructionFiles.push({ label, file: `${String(args.projectPath)}/${label}`, exists: true });
      }
    }
  }
}

/** 注入记录的测试数据。 */
export function makeInjectLog(patch: Partial<InjectLogEntry> = {}): InjectLogEntry {
  return {
    at: now,
    session_id: "session-a",
    agent_id: "jishu",
    timing: "first",
    water_percent: null,
    water_source: "unavailable",
    block_chars: 320,
    entries: ["全局 · 用户画像.md · Java 后端开发者"],
    instructions_chars: 62,
    pinned_count: 0,
    project_path: null,
    ...patch,
  };
}
