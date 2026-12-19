/**
 * v0.9.8 评审修复轮 R2（S 域，S-11）：会话列表里某一个会话的消息替换。
 * 对应 tests/S-用例清单 S11-U1。
 */
import { describe, expect, it } from "vitest";

import type { Message, Session } from "@/types";
import { replaceSessionMessages } from "./session-list-sync";

const msg = (text: string): Message => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });

function session(id: string, messages: Message[]): Session {
  return { id, path: `/p/${id}`, messages, started_at: null, display_name: id, last_active: null };
}

describe("评审修复轮 R2：列表里这一个会话的消息换成给定的一份", () => {
  it("S11-U1 列表里有这个会话：只换它，其余项保持原引用", () => {
    const a = session("a", [msg("a1")]);
    const b = session("b", [msg("b1")]);
    const c = session("c", []);
    const fresh = [msg("b1"), msg("b2")];

    const next = replaceSessionMessages([a, b, c], "b", fresh);

    expect(next).toHaveLength(3);
    expect(next?.[0]).toBe(a);
    expect(next?.[2]).toBe(c);
    expect(next?.[1]).not.toBe(b);
    expect(next?.[1]?.messages).toBe(fresh);
    // 原列表不被改动
    expect(b.messages).toEqual([msg("b1")]);
  });

  it("列表里没有这个会话：返回原列表（新会话要等重读列表后才加进来）", () => {
    const list = [session("a", [])];
    expect(replaceSessionMessages(list, "not-yet", [msg("x")])).toBe(list);
  });

  it("列表还没加载（null）：仍是 null", () => {
    expect(replaceSessionMessages(null, "a", [])).toBeNull();
  });
});

describe("v0.10.2 需求10：回合结束把这一行的最后活跃时间补成现在（touch）", () => {
  const old = "2026-01-01T00:00:00.000Z";
  const stale: Session = {
    id: "s-old",
    path: "/p/s-old",
    messages: [],
    started_at: old,
    display_name: "老会话",
    last_active: old,
  };

  it("touch：换了消息的这一项同时把 last_active 补到现在（不重读整张清单，行要跟着动）", () => {
    const before = Date.now();
    const next = replaceSessionMessages([stale], "s-old", [msg("新消息")], { touchLastActive: true });
    const touched = next?.[0];
    expect(touched?.messages).toHaveLength(1);
    expect(touched?.last_active).not.toBeNull();
    expect(new Date(touched?.last_active ?? "").getTime()).toBeGreaterThanOrEqual(before);
  });

  it("不 touch（新会话重读后同步消息）：last_active 保持磁盘上读回来的值不动", () => {
    const next = replaceSessionMessages([stale], "s-old", [msg("新消息")]);
    expect(next?.[0]?.last_active).toBe(old);
  });

  it("touch 只动目标项：其余项保持原引用与原时间", () => {
    const other = session("s-other", []);
    const next = replaceSessionMessages([stale, other], "s-old", [], { touchLastActive: true });
    expect(next?.[1]).toBe(other);
    expect(next?.[1]?.last_active).toBeNull();
  });
});
