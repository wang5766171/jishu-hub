/**
 * 聚合会话怎么画（纯计算，v0.10.1 需求6 H8 / H10 / H11）。
 *
 * 会话页仍然只有一个消息视图：这里算出「画哪些消息、在哪一行上方画什么」，交给 `MessageView` 的
 * `rowHeader` / `trailing`。于是搜索、轮次导航、滚动都还是原来那一套，跨所有分段。
 *
 * - 一家智能体那一段是一个组。当前智能体的段展开；其它家的默认折叠（E32）：折叠的段不画消息，
 *   只在**下一段的第一条消息上方**留一条组头；
 * - 搜索时全部分段都进来（搜索跨所有段，E43）；
 * - 切换说明卡（H11）：每次切换后你发的第一条消息上方一张——后端告诉前端「那次内部提示词挂在
 *   这一段的第几条用户消息上」，这里换算成整份列表里的下标。
 */
import type { Message } from "@/types";
import { currentSegment, type HandoffSegment, type HandoffSession, type SegmentMessages } from "./types";

export interface HandoffViewInput {
  handoff: HandoffSession;
  /** 已经结束的分段各自的消息（后端按需取；还没到就是空数组）。 */
  earlier: SegmentMessages[];
  /** 当前一段的消息：会话页照常读出来的那一份。切回来的那一段 = 原生会话从 start_index 起。 */
  current: Message[];
  /** 展开着的分段（按 index）。 */
  expanded: ReadonlySet<number>;
  /** 搜索中：全部分段都进来。 */
  searching: boolean;
}

/** 要画在某一行上方的东西。 */
export type HandoffInsert =
  /**
   * 一段智能体的组头（折叠的 / 展开的）。`error` 非空 = 这一段读不出来（D3）：
   * 组头照画、提示跟在组头上，不让那一组凭空消失。
   */
  | { before: number; kind: "group"; segment: HandoffSegment; collapsed: boolean; error?: string }
  /** 智能体切换说明卡。 */
  | { before: number; kind: "card"; segment: HandoffSegment };

export interface HandoffRange {
  segment: HandoffSegment;
  /** [start, end)，在整份列表里的下标。 */
  start: number;
  end: number;
}

export interface HandoffView {
  /** 画出来的消息：展开的分段 + 当前一段（折叠的不在里头；搜索时全都在）。 */
  messages: Message[];
  /** 行前要画的东西，按 before 升序；同一个位置先组头、后说明卡。 */
  inserts: HandoffInsert[];
  /** 画出来的各分段在 messages 里的范围；折叠的分段不在里头。 */
  ranges: HandoffRange[];
  /** 当前一段的范围（它被折叠了、或没有可画的 → 不在里面）。 */
  currentRange: HandoffRange | null;
}

/** 这条消息算不算「用户说的一句话」（和后端 `session_handoff::model::is_user_message` 同一条规则）。 */
export function isUserText(message: Message): boolean {
  if (message.role !== "user") return false;
  const first = message.content.find((block) => block.type === "text");
  return Boolean(first && first.type === "text" && first.text.trim().length > 0);
}

/** 第 `ordinal` 条用户消息（从 0 数）在列表里的下标；没有 → -1。 */
export function nthUserIndex(messages: Message[], ordinal: number): number {
  let seen = 0;
  for (let i = 0; i < messages.length; i++) {
    if (!isUserText(messages[i])) continue;
    if (seen === ordinal) return i;
    seen += 1;
  }
  return -1;
}

/** 这一段有没有收尾（不是当前一段）。 */
export function isClosed(segment: HandoffSegment): boolean {
  return segment.end_at !== null && segment.end_at !== undefined;
}

/**
 * 算出聚合会话的画法。
 *
 * 折叠的分段不画消息，组头留到**下一段**的第一条消息上方；后面再没有可画的分段时（当前一段
 * 还没有消息）留在整份列表的最后。说明卡只对「已经发出过」的切换画（后端给了挂在第几条用户
 * 消息上才画）；还没发的那一张由会话页画在流式的那条消息上方（见 `use-session-handoff`）。
 */
export function planHandoffView(input: HandoffViewInput): HandoffView {
  const { handoff, earlier, current, expanded, searching } = input;
  const messages: Message[] = [];
  const inserts: HandoffInsert[] = [];
  const ranges: HandoffRange[] = [];
  let currentRange: HandoffRange | null = null;
  /** 折叠着的分段：组头等下一段的第一条消息（读不出来的段把原因一起带着，D3）。 */
  let pending: { segment: HandoffSegment; error?: string }[] = [];

  const flushPending = (before: number) => {
    for (const { segment, error } of pending) {
      inserts.push({ before, kind: "group", segment, collapsed: true, error });
    }
    pending = [];
  };
  const flushPendingAtEnd = () => {
    flushPending(messages.length);
  };

  for (const part of earlier) {
    const segment = handoff.segments[part.index];
    if (!segment) continue;
    const show = searching || expanded.has(part.index);
    if (!show) {
      pending.push({ segment, error: part.error ?? undefined });
      continue;
    }
    flushPending(messages.length);
    const start = messages.length;
    // 没有消息的段不画组头（画了就是一条底下什么都没有的标题）——读不出来的段例外：
    // 组头照画、提示跟在组头上（D3），不让那一组凭空消失。
    if (part.messages.length > 0 || part.error) {
      inserts.push({ before: start, kind: "group", segment, collapsed: false, error: part.error ?? undefined });
    }
    messages.push(...part.messages);
    ranges.push({ segment, start, end: messages.length });
    if (part.carried_user_ordinal !== null && part.carried_user_ordinal !== undefined) {
      const at = nthUserIndex(part.messages, part.carried_user_ordinal);
      if (at >= 0) {
        inserts.push({ before: start + at, kind: "card", segment });
      }
    }
  }

  const last = currentSegment(handoff);
  if (last) {
    const own = last.start_index > 0 ? current.slice(last.start_index) : current;
    // 当前一段永远展开：折叠着的组头画在它的第一条消息上方；它还没有消息就画在最后（由会话页接在
    // 列表后面——这个位置没有行，`rowHeader` 调不到）。
    flushPending(messages.length);
    const start = messages.length;
    if (own.length > 0) {
      inserts.push({ before: start, kind: "group", segment: last, collapsed: false });
    }
    messages.push(...own);
    currentRange = { segment: last, start, end: messages.length };
    ranges.push(currentRange);
    if (last.carried_user_ordinal !== null && last.carried_user_ordinal !== undefined) {
      const at = nthUserIndex(own, last.carried_user_ordinal);
      if (at >= 0) {
        inserts.push({ before: start + at, kind: "card", segment: last });
      }
    }
  } else {
    flushPendingAtEnd();
  }
  // 同一个位置：先组头、后说明卡（稳定排序，保持折叠组头的先后）。
  inserts.sort((a, b) => a.before - b.before || rank(a) - rank(b));
  return { messages, inserts, ranges, currentRange };
}

function rank(insert: HandoffInsert): number {
  return insert.kind === "group" ? 0 : 1;
}

/** 最后一条用户消息在不在当前一段里（只有当前一段的最后一条用户消息可以编辑重发）。 */
export function lastUserBelongsToCurrent(view: HandoffView): boolean {
  if (!view.currentRange) return false;
  for (let i = view.messages.length - 1; i >= view.currentRange.start; i--) {
    if (isUserText(view.messages[i])) return true;
  }
  return false;
}

/** 下标 → 这个位置上要画的东西（组头在前、说明卡在后）。 */
export function groupInsertsByIndex(inserts: HandoffInsert[]): Map<number, HandoffInsert[]> {
  const byIndex = new Map<number, HandoffInsert[]>();
  for (const insert of inserts) {
    const list = byIndex.get(insert.before);
    if (list) list.push(insert);
    else byIndex.set(insert.before, [insert]);
  }
  return byIndex;
}

/** 这一段是不是「切回去」的那一段（同一家智能体在聚合会话里出现过更早的一段）。 */
export function isReturning(segment: HandoffSegment, handoff: HandoffSession): boolean {
  return handoff.segments.some((other) => other.index < segment.index && other.agent_id === segment.agent_id);
}

/** 分段记忆（哪些段展开着）在浏览器本地存储里的键：纯显示层状态，丢了最多回到默认折叠。 */
const EXPANDED_KEY = "jishu-hub.handoff.expanded";

export function loadExpanded(): Record<string, number[]> {
  try {
    const raw = localStorage.getItem(EXPANDED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, number[]> = {};
    for (const [id, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(list)) {
        out[id] = list.filter((n): n is number => typeof n === "number" && Number.isFinite(n));
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveExpanded(all: Record<string, number[]>): void {
  try {
    localStorage.setItem(EXPANDED_KEY, JSON.stringify(all));
  } catch {
    // 存不下就算了：只是记不住开合，下次回到默认折叠。
  }
}
