/**
 * 跨智能体会话共享（v0.10.1 需求6）——跨端类型。
 *
 * 字段一律 snake_case，和后端 `src-tauri/src/session_handoff/model.rs`、`service.rs` 的结构体逐字段对应
 * （`session-handoff-contract.test.ts` 读源码对账）。后端新增的可选字段要标成可选，别让旧数据对不上。
 */
import type { Message } from "@/types";

/** 聚合会话的来源：普通会话，或任务的某一步。 */
export type HandoffOrigin =
  | { kind: "conversation" }
  | { kind: "step"; task_id: string; step_id: string };

/** 一家智能体在这段对话里连续做的一段。 */
export interface HandoffSegment {
  /** 从 0 数，按先后。 */
  index: number;
  agent_id: string;
  /** 这一段的原生会话号；`pending` 为真时是临时键（真实会话号还没出来）。 */
  session_key: string;
  /** 这一段还没有原生会话号（还没发出过消息）。 */
  pending: boolean;
  /** unix 毫秒。 */
  start_at: number;
  /** 当前一段没有结束时间。 */
  end_at: number | null;
  /** 这一段覆盖它原生会话消息列表的 [start_index, end_index)。 */
  start_index: number;
  /** 当前一段为空（到末尾）。 */
  end_index: number | null;
  /** 切到这一段的时刻；第一段为空。 */
  switch_at: number | null;
  /** 从哪家智能体切过来；第一段为空。 */
  switched_from: string | null;
  reason: string | null;
  /** 这一段的第一条**发出的**消息后面要附那段内部提示词（还没发）。 */
  handoff_pending: boolean;
  /** 那段内部提示词的原文（说明卡点开看的就是它；里面带着接手之前各段原会话记录的路径）。 */
  handoff_text: string | null;
  /** **这一版之前**切换时 hub 另抄的那份全文记录（D16 乙之后不再写）：新分段都是空，旧档案里的分段还有值。 */
  record_path: string | null;
  record_chars: number | null;
  /** 步骤来源：这一段怎么收场的（步骤状态的落库名）；普通会话为空。 */
  status: string | null;
  result_summary: string | null;
  /** 读的时候才算：那段内部提示词挂在这一段的第几条用户消息上（从 0 数）；没有 → 空。 */
  carried_user_ordinal?: number | null;
  /** 读的时候才算：这一段有几轮。 */
  turns?: number | null;
}

/** 聚合会话：同一段对话里几家智能体各自的原生会话，按先后串起来。 */
export interface HandoffSession {
  id: string;
  project_path: string;
  project_encoded: string;
  /** 列表里、会话头上显示的标题（标题一个）。 */
  title: string;
  /** 聚合会话最后在用的那家智能体：列表里列在它名下。 */
  current_agent_id: string;
  origin: HandoffOrigin;
  created_at: number;
  updated_at: number;
  segments: HandoffSegment[];
}

/** 已经结束的分段各自的消息（后端按需取）。 */
export interface SegmentMessages {
  index: number;
  agent_id: string;
  messages: Message[];
  carried_user_ordinal: number | null;
  /** 这一段读不出来时的原因（D3：组头上要有一句提示，不能静默不画）；读得出来 → 空。 */
  error: string | null;
}

/** 当前一段（最后一段）。 */
export function currentSegment(handoff: HandoffSession): HandoffSegment | null {
  const last = handoff.segments[handoff.segments.length - 1];
  return last ?? null;
}
