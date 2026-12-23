export interface Project {
  name: string;
  path: string;
  encoded_name: string;
  session_count: number;
  last_active: string | null;
  has_claude_md: boolean;
  agent_ids?: string[];
  initialized: boolean;
  /** 是不是默认空间（后端按路径判）。预置的名字跟着界面语言走，靠的是它。 */
  is_default_workspace?: boolean;
}

export interface ProjectMeta {
  custom_name?: string;
  tags?: string[];
  notes?: string;
}

export interface Message {
  role: string;
  content: ContentBlock[];
  timestamp: number | null;
  /** v0.9.8 需求2：pending 未落盘并入的「未送达」标记（后端 dedupe 合并置位）。 */
  unsent?: boolean | null;
  /** 这条助手回复是哪个渠道、哪个模型写的（引擎记在会话文件的助手条目上；直播收口时前端照流里记下的补）。
   *  只有助手消息有；合成的消息（分隔线这类）和别家智能体的会话没有。会话头右上角只读的模型名读最后一条带它的。 */
  provider?: string | null;
  model?: string | null;
  /** 这条消息是谁落进来的（v0.10.3 需求2 前半）：`hub` = hub 替人落在主会话里的（任务简报、
   *  停下转告）。气泡角标据此画「机枢」，不让机枢落的话看起来像人自己打的（01 核查 3）。 */
  origin?: string | null;
}

/** 一条回复用的渠道和模型（事件 `reply_model` 和会话消息上的字段同名）。 */
export interface ReplyModel {
  provider: string;
  model: string;
}

export interface ConversationInteractionOption {
  optionId: string;
  label: string;
  description?: string | null;
}

/** Transport that surfaced an interaction (mirrors Rust `InteractionTransport`). */
export type InteractionTransport =
  | "unspecified"
  | "pi_rpc"
  | "acp_preferred"
  | "codex_app_server"
  | "cli"
  | "embedded";

/** Protocol channel / origin of an interaction (mirrors Rust `InteractionOrigin`).
 *  Determines whether the answer can be written back mid-turn. */
export type InteractionOrigin =
  | "text"
  | "extension_ui"
  | "acp_elicitation"
  | "codex_tool_request_user_input"
  | "codex_mcp_approval"
  | "codex_approval";

/** Forward-looking write-back hint embedded in an interaction event. Advisory
 *  only — the authoritative decision is `InteractionResponseDto.delivery`. */
export type InteractionDeliveryHint = "follow_up" | "mid_turn";

/** Authoritative delivery outcome returned by `respond_chat_interaction`.
 *  - `mid_turn`: answer was injected into the running turn (interleave it).
 *  - `follow_up`: answer became a new user message (render normally). */
export type InteractionDelivery = "mid_turn" | "follow_up";

/** DTO returned by the `respond_chat_interaction` Tauri command. */
export interface InteractionResponseDto {
  delivery: InteractionDelivery;
}

/** Native correlation scope carried with an interaction so the backend can
 *  locate the exact pending server request to write back. Opaque to the
 *  frontend — preserved verbatim from the event and echoed back on submit. */
export interface InteractionCorrelation {
  agent_id?: string | null;
  session_id?: string | null;
  thread_id?: string | null;
  turn_id?: string | null;
  server_request_id?: string | null;
  jsonrpc_id?: unknown | null;
  request_kind?: string | null;
}

export interface ConversationInteractionRequest {
  requestId: string;
  prompt: string;
  options: ConversationInteractionOption[];
  allowMultiple: boolean;
  allowCustomText: boolean;
  required: boolean;
  transport?: InteractionTransport;
  origin?: InteractionOrigin;
  deliveryHint?: InteractionDeliveryHint;
  correlation?: InteractionCorrelation | null;
}

export interface ConversationInteractionSubmission {
  requestId: string;
  selectedOptionIds: string[];
  customText: string;
}

export type ContentBlock =
  | { type: "text"; text: string; frozen?: boolean; tool_ids?: string[] }
  | { type: "tool_use"; id: string; name: string; input: unknown; view?: ToolView }
  | { type: "tool_result"; tool_use_id: string; content: unknown; is_error?: boolean; details?: unknown }
  | { type: "thinking"; thinking: string; frozen?: boolean }
  | {
      type: "interaction";
      request_id?: string;
      prompt: string;
      options?: Array<{ option_id: string; label: string; description?: string | null }>;
      answer: string;
      selected_options?: string[];
      origin?: string;
    }
  | { type: "phase_divider"; phase: string; title: string }
  | { type: "notice"; notice: SessionNotice };

/** v0.10.1 需求1 D11 甲：会话里的一行「花费 / 损失」提示（后端 SessionNotice 的镜像）。
 *  字段按类取用：缓存未命中带 tokens / cost / idle_ms / model_changed；保温花费带 cost（和引擎给的
 *  注解 note）；压缩花费带 tokens / cost；推理丢失带 provider / tokens / noun / reasons。 */
export type NoticeKind = "cache_miss" | "cache_warming" | "compaction_cost" | "reasoning_drop";
export interface SessionNotice {
  kind: NoticeKind;
  /** 缓存未命中：重新计费的 token 数；压缩花费：计费的 token 数；推理丢失：丢了几块。 */
  tokens?: number;
  /** 美元（引擎按模型价目报的数）。 */
  cost?: number;
  /** 缓存未命中：离上一条请求多久（毫秒）。 */
  idle_ms?: number;
  /** 缓存未命中：这一条是不是换了模型。 */
  model_changed?: boolean;
  /** 推理丢失：提供商的名字（引擎的叫法）。 */
  provider?: string;
  /** 推理丢失：丢的是什么——[单数, 复数]，引擎给的英文词。 */
  noun?: [string, string];
  /** 保温花费：引擎给这次保温的注解。 */
  note?: string;
  /** 推理丢失：原因，引擎给的原文。 */
  reasons?: string[];
}

export interface Session {
  id: string;
  path: string;
  messages: Message[];
  started_at: string | null;
  display_name?: string;
  last_active: string | null;
  project_path?: string;
  /** 归档了没有（v0.10.1 需求11）：会话清单每条带回，缺省当没归档。只是清单上的一个标记，数据不动。 */
  archived?: boolean;
}

export interface SessionSearchResult {
  sessionId: string;
  matchCount: number;
  previewText: string;
  firstMatchIndex: number;
}

export interface PermissionsConfig {
  allow: string[] | null;
  deny: string[] | null;
  defaultMode: string | null;
  additionalDirectories: string[] | null;
}

export interface McpServerConfig {
  command: string | null;
  args: string[] | null;
  env: Record<string, unknown> | null;
  cwd: string | null;
  type: string | null;
  url: string | null;
  /** HTTP headers for url-based MCP servers. Supports ${ENV_VAR} interpolation. */
  headers: Record<string, string> | null;
}

export interface HookAction {
  type: string;
  command: string | null;
  timeout: number | null;
}

export interface HookMatcher {
  matcher: string | null;
  hooks: HookAction[];
}

export interface SandboxConfig {
  enabled: boolean | null;
  allowCommand: string[] | null;
  denyCommand: string[] | null;
  allowPath: string[] | null;
  denyPath: string[] | null;
  network: string | null;
  profile: string | null;
}

export interface ContextCompactionConfig {
  threshold: number | null;
  method: string | null;
}

export interface ClaudeConfig {
  model: string | null;
  env: Record<string, string> | null;
  enabledPlugins: Record<string, boolean> | null;
  skipDangerousModePermissionPrompt: boolean | null;
  permissions: PermissionsConfig | null;
  mcpServers: Record<string, McpServerConfig> | null;
  apiProvider: string | null;
  /** 推理力度（v0.7.4 需求4 B1：codex 专用，其余 agent 为 null）。 */
  reasoningEffort: string | null;
  /** 自定义模型供应商（v0.7.4 R12：opencode 的 provider 段；其余 agent 为 null）。 */
  customProviders: Record<string, Record<string, unknown>> | null;
  /** codex 顶层 model_provider（v0.7.5 需求7：直连=null / 中转=provider id）。 */
  modelProvider?: string | null;
  /** codex [model_providers.*]（name/base_url/wire_api/env_key，原生键名）。 */
  modelProviders?: Record<string, Record<string, unknown>> | null;
  smallModel: string | null;
  largeModel: string | null;
  allowedTools: string[] | null;
  disallowedTools: string[] | null;
  hooks: Record<string, HookMatcher[]> | null;
  sandbox: SandboxConfig | null;
  verbose: boolean | null;
  maxTurns: number | null;
  contextCompaction: ContextCompactionConfig | null;
}

export interface ConfigTemplate {
  id: string;
  name: string;
  description: string;
  config: unknown;
  /** 应用前需补填（adapter 在 config_templates() 中声明，后端 serde 默认 false） */
  requires_fill?: boolean;
  /** 模型库写入声明（v0.7.5 需求6）：存在 = 应用时还需经 set_models_config
   * 合并写入渠道/模型；providers 空骨架 = 由用户在补填弹窗选服务商预设组装。 */
  model_store_patch?: { providers?: Record<string, unknown> } | null;
}

export interface Preset {
  id: string;
  name: string;
  description?: string;
  config: unknown;
  createdAt: string;
}

export interface BackupEntry {
  name: string;
  path: string;
  timestamp: string | null;
}

/** 顶级页面：会话页 / 管理页 / 任务指挥台（v0.10.0 需求2：与项目、常规会话并列的顶级区域）。 */
export type Page = "chat" | "manage" | "command";

/** 智能体设置子页（v0.7.4 需求2 R4/R5：侧边栏「智能体设置」分组下的独立页面）。 */
export type AgentConfigSection =
  | "models"
  | "behavior"
  | "templates"
  | "backups"
  | "advanced";

/** 管理页的页签 id。怎么分组见 pages/settings-tabs.ts（v0.10.1 需求1 E-1）；id 只增不改，深链靠它落页。 */
export type ManageTab =
  | "projects"
  | "plugins"
  | "appearance"
  | "recommend"
  | "agent-models"
  | "agent-behavior"
  | "agent-templates"
  | "agent-backups"
  | "agent-advanced"
  /** v0.10.0 需求1：管理页「记忆与指令」分组下的两个子页。 */
  | "memory-instruction"
  | "memory-evolve"
  | "commands"
  | "env"
  /** v0.10.1 需求1 E-1：字号从主题向导迁出来单独一页（D-6），和外观、窗口同在「外观与排版」组。 */
  | "typography"
  /** v0.10.1 需求1 E-1：「关闭窗口时」从外观页提出来，和外观平级的一页。 */
  | "window"
  /** v0.10.1 需求1 E-4：快捷键清单页（只列不改）。 */
  | "shortcuts";

export interface CustomCommand {
  id: string;
  name: string;
  command: string;
  agentId?: string | null;
  projectPath: string | null;
}

export interface AgentCommandPreset {
  name: string;
  command: string;
}

export interface ProjectPermissions {
  defaultMode: string | null;
  allow: string[] | null;
  deny: string[] | null;
}

export interface HookCommand {
  type: string;
  command: string;
}

export interface HookEntry {
  matcher: string | null;
  hooks: HookCommand[];
}

export interface ProjectSettings {
  permissions: ProjectPermissions | null;
  hooks: Record<string, HookEntry[]> | null;
  env: Record<string, string> | null;
  model: string | null;
  /** 默认思考档位（jishu 项目配置 defaultThinkingLevel；其余 agent 忽略）。 */
  thinkingLevel?: string | null;
  /** 上下文压缩（jishu 项目配置 compaction；其余 agent 忽略。v0.8.0 需求9：
   *  阈值按窗口百分比，默认 90%；保留近期 token 为压缩执行参数，默认 20000）。 */
  compaction?: {
    enabled?: boolean | null;
    thresholdPercent?: number | null;
    keepRecentTokens?: number | null;
  } | null;
}

export interface ProjectMergeInfo {
  [primary: string]: string[];
}

export interface ChatSession {
  agent_id: string;
  session_id: string;
  process_id: number;
}

export interface StreamChunk {
  session_id: string;
  event_type: string;
  data: NormalizedEvent;
}

export interface AgentStreamChunk extends StreamChunk {
  agent_id: string;
}

/**
 * The `agent-event` Tauri payload is emitted as either a single chunk or an
 * array of chunks. Extracted as a named type because Babel's TS parser mishandles
 * the `AgentStreamChunk[]` array shorthand inside a `listen<...>()` type-argument
 * list (it breaks the Vite dev build); a named identifier parses cleanly.
 */
export type AgentEventPayload = AgentStreamChunk[] | AgentStreamChunk;

export type NormalizedEvent =
  | { kind: "text_delta"; delta: string }
  | { kind: "message"; content: ContentBlock[] }
  | { kind: "tool_use_start"; call_id: string; tool: string; input: unknown; view?: ToolView }
  | { kind: "tool_use_progress"; call_id: string; partial_output: string }
  | { kind: "tool_use_result"; call_id: string; output: unknown; is_error: boolean; details?: unknown }
  | { kind: "thinking"; delta: string }
  | { kind: "approval_request"; request_id: string; approval_kind: string; payload: unknown }
  | {
      kind: "interaction_request";
      request_id: string;
      prompt: string;
      options: Array<{
        option_id: string;
        label: string;
        description?: string | null;
      }>;
      allow_multiple: boolean;
      allow_custom_text: boolean;
      required: boolean;
      /** Transport that surfaced the interaction. Advisory; may be absent on
       *  legacy/persisted events. See `InteractionTransport`. */
      transport?: InteractionTransport;
      /** Protocol channel / origin (business question vs. approval vs. elicitation).
       *  Absent → treated as the generic text channel. */
      origin?: InteractionOrigin;
      /** Forward-looking write-back hint — advisory only. The authoritative
       *  decision is the `delivery` returned by `respond_chat_interaction`. */
      delivery_hint?: InteractionDeliveryHint;
      /** Native correlation scope the backend uses to locate the pending server
       *  request to write back. Opaque to the frontend; passed through as-is. */
      correlation?: InteractionCorrelation | null;
    }
  | { kind: "session_resolved"; session_id: string }
  | { kind: "thinking_level_changed"; level: string }
  /** 这一刻开始回答的模型：引擎在每条助手消息开始时报（第一个字出来之前）。换输入框里的模型不发送，不出这条。 */
  | { kind: "reply_model"; provider: string; model: string }
  | { kind: "steer_injected"; content: string }
  /** v0.10.0 流式消息消失修复（原「需求4」）：一条用户消息进了会话历史（后端在引擎回报落盘时、或把消息交给
   *  引擎时发）。直播区的用户气泡以它为准。 */
  | { kind: "user_message"; content: string }
  | { kind: "turn_complete"; reason: string; usage: unknown | null }
  | { kind: "error"; message: string; recoverable: boolean }
  | { kind: "sub_agent_dispatch"; run_id: string; step_id: string; target_agent: string; sub_run_id?: string; request: unknown }
  | { kind: "sub_agent_event"; run_id: string; step_id: string; sub_event: NormalizedEvent }
  | { kind: "raw"; agent: string; raw: unknown }
  | { kind: "phase_divider"; phase: string; title: string }
  /** v0.10.1 需求1 D11 甲：一行「花费 / 损失」提示——接在流的内容后面（没有正在进行的流时不起流）。 */
  | { kind: "notice"; notice: SessionNotice }
  | { kind: "compaction_status"; active: boolean; reason: string }
  /** v0.9.1 需求14：pi 主轮自动重试状态——active=true 第 attempt/maxAttempts
   * 次重试中（errorMessage 本次失败原因）；active=false 重试结束（success
   * =true 后续成功，false 重试耗尽且 finalError 为最终失败原因）。 */
  | { kind: "auto_retry_status"; active: boolean; attempt: number; max_attempts: number; delay_ms: number; error_message: string; success: boolean; final_error?: string | null }
  /** v0.9.1 需求3 #1：停止时 pi 队列被清空的排队文本（回填输入框）。 */
  | { kind: "steer_queue_cleared"; texts: string[]; follow_up_texts?: string[] };

/** v0.8.0 需求2 Phase 1：渲染意图（Rust tool_view 镜像）——UI 只做
 * 「意图→组件」映射；locations 为归一化层一次提取的位置信息。 */
export interface ViewLocation {
  path: string;
  line?: number;
}

export type ToolViewKind =
  | "file_read" | "file_write" | "file_edit" | "file_delete"
  | "shell_exec" | "search" | "web" | "think" | "subtask" | "other";

export interface ToolView {
  kind: ToolViewKind;
  locations?: ViewLocation[];
}

export interface InputFile {
  data: string;
  filename: string;
  label: string | null;
}

export interface SavedFile {
  path: string;
  label: string;
  index: number;
  batch_id: string;
}
