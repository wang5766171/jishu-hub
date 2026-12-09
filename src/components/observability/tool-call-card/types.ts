/**
 * 工具调用的状态。定义在会话内核的视图模型层（行 / 轮次语义的权威在那儿，DEVELOP_READ §8.4）：内核里的轮组
 * 视图也要用它，定义在页面目录的话内核就得反向去引页面层。这里再导出一次，工具卡这一族照旧从 ./types 取。
 */
import type { ToolStatus } from "@/features/session-kernel/view-model/tool-status";
export type { ToolStatus };
export type ToolKind =
  | "file_read"
  | "file_write"
  | "file_edit"
  | "file_delete"
  | "shell_exec"
  | "search"
  | "web"
  | "think"
  | "subtask"
  | "other";

export interface ToolCall {
  /** v0.8.0 需求2 Phase 1：事件/持久化块携带的渲染意图（优先于名称分类）。 */
  view?: import("@/types").ToolView;
  id: string;
  toolName: string;
  kind: ToolKind;
  status: ToolStatus;
  input: Record<string, unknown>;
  output?: string;
  /** 需求4 F3（2026-11-21 用户裁决做）：pi 工具结果的结构化 details
   *（如 web_fetch 的 title/published/wordCount 元数据）——tool-output 挂载
   * 渲染器的 payload 透传字段（直播与回放双路可得；无 details 工具不携带）。 */
  details?: Record<string, unknown>;
  error?: string;
  /** v0.9.8 需求9-①：曾失败、经重试成功的调用（直播=AutoRetryStatus 翻转，
   * 回放=同消息内同名工具存在后置成功结果的启发式）——状态归 success +
   * 徽标加「已重试」，错误输出保留可展开。 */
  retriedSuccess?: boolean;
  startedAt?: number;
  endedAt?: number;
  /** v0.9.4 需求8：运行中最新输出快照（长时 bash 类工具的流式中间输出，
   * 展开「后台执行中」区可见；完成后由 output 接替）。 */
  partialOutput?: string;
}

/** v0.9.0 需求4：分类唯一权威在 Rust tool_view.rs（v2）——事件/持久化块
 * 携带渲染意图 view；view 缺失（v1 之前的旧块）按 other 渲染（版本级
 * 「无旧数据兼容」裁决，名称分类 fallback classifyToolName 已删除）。 */
const VALID_KINDS: ReadonlySet<string> = new Set([
  "file_read", "file_write", "file_edit", "file_delete",
  "shell_exec", "search", "web", "think", "subtask", "other",
]);

export function resolveToolKind(_name: string, view?: import("@/types").ToolView): ToolKind {
  const kind = view?.kind;
  // wire 来源的 kind 不可全信（旧版本/异常数据）——非法值回退 other。
  if (typeof kind === "string" && VALID_KINDS.has(kind)) return kind as ToolKind;
  return "other";
}
