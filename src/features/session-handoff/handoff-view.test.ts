/**
 * 聚合会话怎么画（纯计算）——v0.10.1 需求6 H8 / H10 / H11。
 * 对照测试清单 B01-CU-5（按时间顺序拼接、每条带得出是哪个智能体的）和 H8 / H11 的画法。
 */
import { describe, expect, it } from "vitest";
import type { Message } from "@/types";
import {
  groupInsertsByIndex,
  isReturning,
  lastUserBelongsToCurrent,
  nthUserIndex,
  planHandoffView,
  type HandoffView,
} from "./handoff-view";
import type { HandoffSegment, HandoffSession, SegmentMessages } from "./types";

const T0 = 1_767_225_600_000;

const user = (text: string): Message => ({ role: "user", timestamp: T0, content: [{ type: "text", text }] });
const assistant = (text: string): Message => ({ role: "assistant", timestamp: T0, content: [{ type: "text", text }] });

function segment(index: number, agent: string, key: string, extra: Partial<HandoffSegment> = {}): HandoffSegment {
  return {
    index,
    agent_id: agent,
    session_key: key,
    pending: false,
    start_at: T0 + index * 60_000,
    end_at: index < 2 ? T0 + (index + 1) * 60_000 : null,
    start_index: 0,
    end_index: index < 2 ? 2 : null,
    switch_at: index === 0 ? null : T0 + index * 60_000,
    switched_from: index === 0 ? null : "a",
    reason: null,
    handoff_pending: false,
    handoff_text: index === 0 ? null : "接力说明原文",
    record_path: index === 0 ? null : "D:/hub/handoffs/h1-1.md",
    record_chars: index === 0 ? null : 120,
    status: null,
    result_summary: null,
    turns: 1,
    ...extra,
  };
}

function handoff(segments: HandoffSegment[]): HandoffSession {
  return {
    id: "h1",
    project_path: "D:/p",
    project_encoded: "--D--p--",
    title: "登录功能",
    current_agent_id: segments[segments.length - 1].agent_id,
    origin: { kind: "conversation" },
    created_at: T0,
    updated_at: T0,
    segments,
  };
}

const part = (index: number, messages: Message[], ordinal: number | null = null, error: string | null = null): SegmentMessages => ({
  index,
  agent_id: "x",
  messages,
  carried_user_ordinal: ordinal,
  error,
});

const NONE: ReadonlySet<number> = new Set();

describe("nthUserIndex", () => {
  it("数的是用户说的话（有字的）；工具结果型的 user 不算", () => {
    const toolResult: Message = { role: "user", timestamp: null, content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] };
    const blank: Message = { role: "user", timestamp: null, content: [{ type: "text", text: "  " }] };
    const messages = [user("一"), assistant("答"), toolResult, blank, user("二")];
    expect(nthUserIndex(messages, 0)).toBe(0);
    expect(nthUserIndex(messages, 1)).toBe(4);
    expect(nthUserIndex(messages, 2)).toBe(-1);
  });
});

describe("planHandoffView", () => {
  const earlier = [part(0, [user("帮我做登录页"), assistant("做完了")], 0)];
  const current = [user("继续完成"), assistant("好的")];

  it("B01-CU-5 / H8：别家的段默认折叠——只画当前一段，组头留到当前一段的第一条消息上方", () => {
    const sent = segment(1, "b", "sb", { carried_user_ordinal: 0 });
    const view = planHandoffView({ handoff: handoff([segment(0, "a", "sa"), sent]), earlier, current, expanded: NONE, searching: false });
    expect(view.messages.map((m) => m.content[0])).toEqual(current.map((m) => m.content[0]));
    expect(view.inserts).toEqual([
      { before: 0, kind: "group", segment: segment(0, "a", "sa"), collapsed: true },
      { before: 0, kind: "group", segment: sent, collapsed: false },
      { before: 0, kind: "card", segment: sent },
    ]);
    expect(view.ranges.map((range) => [range.segment.index, range.start, range.end])).toEqual([[1, 0, 2]]);
    expect(view.currentRange?.segment.session_key).toBe("sb");
  });

  it("展开后按时间顺序拼接：前面那家的消息在前、带展开的组头；说明卡在它那一条用户消息上方", () => {
    const sent = segment(1, "b", "sb", { carried_user_ordinal: 0 });
    const view = planHandoffView({ handoff: handoff([segment(0, "a", "sa"), sent]), earlier, current, expanded: new Set([0]), searching: false });
    expect(view.messages.map((m) => m.content[0])).toEqual([user("帮我做登录页").content[0], assistant("做完了").content[0], user("继续完成").content[0], assistant("好的").content[0]]);
    expect(view.inserts.map((insert) => [insert.before, insert.kind, insert.segment.index, insert.kind === "group" ? insert.collapsed : null])).toEqual([
      [0, "group", 0, false],
      [0, "card", 0, null],
      [2, "group", 1, false],
      [2, "card", 1, null],
    ]);
    expect(view.ranges.map((range) => [range.segment.index, range.start, range.end])).toEqual([[0, 0, 2], [1, 2, 4]]);
    expect(view.currentRange).toEqual({ segment: sent, start: 2, end: 4 });
  });

  it("搜索时全部分段都进来（搜索跨所有段，E43）", () => {
    const view = planHandoffView({ handoff: handoff([segment(0, "a", "sa"), segment(1, "b", "sb")]), earlier, current, expanded: NONE, searching: true });
    expect(view.messages).toHaveLength(4);
    expect(view.inserts.filter((insert) => insert.kind === "group" && insert.collapsed)).toEqual([]);
  });

  it("三段连着折叠：组头按先后排在一起，都画在当前一段的第一条消息上方", () => {
    const segments = [segment(0, "a", "sa"), segment(1, "b", "sb", { carried_user_ordinal: 0 }), segment(2, "c", "sc", { carried_user_ordinal: 0 })];
    const parts = [part(0, [user("A 的话"), assistant("A 的回")]), part(1, [user("B 的话"), assistant("B 的回")], 0)];
    const view = planHandoffView({ handoff: handoff(segments), earlier: parts, current, expanded: NONE, searching: false });
    expect(view.messages).toHaveLength(2);
    expect(view.inserts.map((insert) => [insert.before, insert.segment.index, insert.kind, insert.kind === "group" ? insert.collapsed : null])).toEqual([
      [0, 0, "group", true],
      [0, 1, "group", true],
      [0, 2, "group", false],
      [0, 2, "card", null],
    ]);
    // 只展开中间那一段：前后两段之间留着一条折叠头。
    const mixed = planHandoffView({ handoff: handoff(segments), earlier: parts, current, expanded: new Set([1]), searching: false });
    expect(mixed.messages).toHaveLength(4);
    expect(mixed.inserts.map((insert) => [insert.before, insert.segment.index, insert.kind, insert.kind === "group" ? insert.collapsed : null])).toEqual([
      [0, 0, "group", true],
      [0, 1, "group", false],
      [0, 1, "card", null],
      [2, 2, "group", false],
      [2, 2, "card", null],
    ]);
  });

  it("切回去的那一段：当前一段只取原生会话从 start_index 起的部分（前面是它上一段的）", () => {
    const segments = [segment(0, "a", "sa"), segment(1, "b", "sb"), segment(2, "a", "sa", { start_index: 2, switched_from: "b" })];
    const fullNative = [user("帮我做登录页"), assistant("做完了"), user("又找我"), assistant("回来了")];
    const view = planHandoffView({ handoff: handoff(segments), earlier: [part(0, fullNative.slice(0, 2)), part(1, [user("B 的话"), assistant("B 的回")])], current: fullNative, expanded: NONE, searching: false });
    expect(view.messages.map((m) => m.content[0])).toEqual([user("又找我").content[0], assistant("回来了").content[0]]);
    expect(isReturning(segments[2], handoff(segments))).toBe(true);
    expect(isReturning(segments[1], handoff(segments))).toBe(false);
  });

  it("当前一段还没有消息（刚切换）：折叠组头落在整份列表的最后", () => {
    const view = planHandoffView({ handoff: handoff([segment(0, "a", "sa"), segment(1, "b", "pending-k", { pending: true, handoff_pending: true })]), earlier, current: [], expanded: NONE, searching: false });
    expect(view.messages).toEqual([]);
    expect(view.inserts).toEqual([{ before: 0, kind: "group", segment: segment(0, "a", "sa"), collapsed: true }]);
    // 没有消息的段不画组头；说明卡只对「已经发出过」的切换画（handoff_pending 还真、没有挂载位置）。
    expect(view.inserts.some((insert) => insert.segment.index === 1)).toBe(false);
    expect(view.currentRange).toEqual({ segment: segment(1, "b", "pending-k", { pending: true, handoff_pending: true }), start: 0, end: 0 });
  });

  it("还没发过的切换不画说明卡（后端没给挂在第几条）", () => {
    const pending = segment(1, "b", "sb");
    const view = planHandoffView({ handoff: handoff([segment(0, "a", "sa"), pending]), earlier, current, expanded: NONE, searching: false });
    expect(view.inserts.some((insert) => insert.kind === "card" && insert.segment.index === 1)).toBe(false);
    const sent = segment(1, "b", "sb", { carried_user_ordinal: 0 });
    const withCard = planHandoffView({ handoff: handoff([segment(0, "a", "sa"), sent]), earlier, current, expanded: NONE, searching: false });
    expect(withCard.inserts.filter((insert) => insert.kind === "card")).toEqual([{ before: 0, kind: "card", segment: sent }]);
  });

  it("分段消息还没到（后端按需取）：只画当前一段，不画前面几段的组头", () => {
    const view = planHandoffView({ handoff: handoff([segment(0, "a", "sa"), segment(1, "b", "sb")]), earlier: [], current, expanded: new Set([0]), searching: false });
    expect(view.messages).toHaveLength(2);
    expect(view.inserts.map((insert) => insert.segment.index)).toEqual([1]);
  });

  it("读不出来的段也画组头、带上读不到的提示（D3）——不再凭空消失", () => {
    const unreadable: SegmentMessages = { index: 0, agent_id: "a", messages: [], carried_user_ordinal: null, error: "会话文件读不出来：sa" };
    // 展开着的：组头照画（底下没有消息），提示跟在组头上。
    const expandedView = planHandoffView({ handoff: handoff([segment(0, "a", "sa"), segment(1, "b", "sb")]), earlier: [unreadable], current, expanded: new Set([0]), searching: false });
    const group = expandedView.inserts.find((insert) => insert.kind === "group" && insert.segment.index === 0);
    expect(group, "组头要画（修前没有消息的段整组不画）").toBeTruthy();
    expect(group && group.kind === "group" && group.error).toBe("会话文件读不出来：sa");
    // 折叠着的：组头留到下一段头上，提示跟着走。
    const collapsedView = planHandoffView({ handoff: handoff([segment(0, "a", "sa"), segment(1, "b", "sb")]), earlier: [unreadable], current, expanded: NONE, searching: false });
    const folded = collapsedView.inserts.find((insert) => insert.kind === "group" && insert.segment.index === 0);
    expect(folded && folded.kind === "group" && folded.error).toBe("会话文件读不出来：sa");
  });
});

describe("lastUserBelongsToCurrent / groupInsertsByIndex", () => {
  const segments = [segment(0, "a", "sa"), segment(1, "b", "sb")];
  const earlier = [part(0, [user("旧的一句"), assistant("旧的回")])];

  it("当前一段没有用户的话时，最后一条用户消息在折叠 / 展开的别家段里：不能编辑重发", () => {
    const view: HandoffView = planHandoffView({ handoff: handoff(segments), earlier, current: [], expanded: new Set([0]), searching: false });
    expect(lastUserBelongsToCurrent(view)).toBe(false);
  });

  it("当前一段里有用户的话：可以编辑重发", () => {
    const view = planHandoffView({ handoff: handoff(segments), earlier, current: [user("新的一句"), assistant("新的回")], expanded: NONE, searching: false });
    expect(lastUserBelongsToCurrent(view)).toBe(true);
  });

  it("下标 → 那个位置上要画的东西", () => {
    const s0 = segment(0, "a", "sa");
    const s1 = segment(1, "b", "sb", { carried_user_ordinal: 0 });
    const view = planHandoffView({ handoff: handoff([s0, s1]), earlier, current: [user("新的一句")], expanded: NONE, searching: false });
    const byIndex = groupInsertsByIndex(view.inserts);
    expect(byIndex.get(0)?.map((insert) => insert.kind)).toEqual(["group", "group", "card"]);
    expect(byIndex.get(7)).toBeUndefined();
  });
});
