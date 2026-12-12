/**
 * 会话列表的「已归档」分区（v0.10.1 需求11）：归档了的收在最后，不看置没置顶、什么时候活跃。
 * 纯函数，在 groupSessions 上量。
 */
import { describe, expect, it } from "vitest";
import { SESSION_GROUP_LABEL_KEY, groupKeyOf, groupSessions } from "./session-groups";

/** 2026-12-12（周六）本地中午。 */
const NOW = new Date(2026, 11, 12, 12, 0, 0).getTime();
/** `daysAgo` 天前、`hour` 点。 */
const at = (daysAgo: number, hour: number) => new Date(2026, 11, 12 - daysAgo, hour).toISOString();

const session = (id: string, lastActive: string, archived = false) => ({ id, last_active: lastActive, archived });

describe("已归档分区——需求11", () => {
  it("归档了的收在最后的「已归档」里：不看置没置顶、什么时候活跃；其余的分区照旧", () => {
    const sessions = [
      session("old-archived", at(30, 9), true),
      session("today", at(0, 9)),
      session("pinned-archived", at(0, 8), true),
      session("pinned", at(3, 9)),
      session("yesterday", at(1, 9)),
    ];
    const groups = groupSessions(sessions, (id) => id.startsWith("pinned"), NOW);
    expect(groups.map((group) => group.key)).toEqual(["pinned", "today", "yesterday", "archived"]);
    // 组里照传进来的先后
    expect(groups.find((group) => group.key === "archived")?.sessions.map((item) => item.id)).toEqual(["old-archived", "pinned-archived"]);
    expect(groups.find((group) => group.key === "pinned")?.sessions.map((item) => item.id)).toEqual(["pinned"]);
  });

  it("没有归档的会话就没有这一组；取消归档（archived 没有了）回到原来的组", () => {
    const plain = groupSessions([session("pinned", at(3, 9)), session("today", at(0, 9))], (id) => id === "pinned", NOW);
    expect(plain.map((group) => group.key)).toEqual(["pinned", "today"]);
    // 置顶的会话归档了进「已归档」；取消归档回到「置顶」
    const archived = groupSessions([session("pinned", at(3, 9), true)], (id) => id === "pinned", NOW);
    expect(archived.map((group) => group.key)).toEqual(["archived"]);
    expect(groupKeyOf(plain, "pinned")).toBe("pinned");
    expect(groupKeyOf(archived, "pinned")).toBe("archived");
  });

  it("这一组的标题键是 sessions.groupArchived", () => {
    expect(SESSION_GROUP_LABEL_KEY.archived).toBe("sessions.groupArchived");
  });
});
