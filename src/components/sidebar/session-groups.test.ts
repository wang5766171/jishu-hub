/**
 * 会话列表的日期分区（v0.10.1 需求1 E-2）：今天 / 昨天 / 本周 / 更早怎么分，置顶怎么排。
 * 纯函数，时间由用例给定（不看机器现在的时钟）。
 */
import { describe, expect, it } from "vitest";
import {
  SESSION_DATE_BUCKETS,
  SESSION_GROUP_LABEL_KEY,
  groupKeyOf,
  groupSessions,
  sessionDateBucket,
  startOfWeek,
} from "./session-groups";

/** 本地时间的某一刻。 */
const at = (year: number, month: number, day: number, hour = 12, minute = 0) =>
  new Date(year, month - 1, day, hour, minute, 0).getTime();

/** 2026-12-09 是周三。 */
const NOW = at(2026, 12, 9, 15, 0);
const WEDNESAY = new Date(NOW);

const session = (id: string, lastActive: string | null = null, startedAt: string | null = null) => ({
  id,
  last_active: lastActive,
  started_at: startedAt,
});

describe("日期分区：今天 / 昨天 / 本周 / 更早（本地日历天，一周从周一起算）", () => {
  it("今天：本地 0 点以后都算，包括比现在还往后的（时钟对不上时也有处放）", () => {
    expect(sessionDateBucket(session("a", new Date(at(2026, 12, 9, 0, 0)).toISOString()), NOW)).toBe("today");
    expect(sessionDateBucket(session("a", new Date(NOW - 60_000).toISOString()), NOW)).toBe("today");
    expect(sessionDateBucket(session("a", new Date(NOW + 3_600_000).toISOString()), NOW)).toBe("today");
  });

  it("昨天：昨天 0 点到今天 0 点", () => {
    expect(sessionDateBucket(session("a", new Date(at(2026, 12, 8, 0, 0)).toISOString()), NOW)).toBe("yesterday");
    expect(sessionDateBucket(session("a", new Date(at(2026, 12, 8, 23, 59)).toISOString()), NOW)).toBe("yesterday");
  });

  it("本周：本周一 0 点到昨天 0 点", () => {
    expect(sessionDateBucket(session("a", new Date(at(2026, 12, 7, 0, 0)).toISOString()), NOW)).toBe("week");
    expect(sessionDateBucket(session("a", new Date(at(2026, 12, 7, 9, 30)).toISOString()), NOW)).toBe("week");
  });

  it("更早：上周日及以前；没有时间、时间读不出来的也放这里", () => {
    expect(sessionDateBucket(session("a", new Date(at(2026, 12, 6, 23, 59)).toISOString()), NOW)).toBe("earlier");
    expect(sessionDateBucket(session("a", new Date(at(2026, 1, 1)).toISOString()), NOW)).toBe("earlier");
    expect(sessionDateBucket(session("a"), NOW)).toBe("earlier");
    expect(sessionDateBucket(session("a", "不是时间"), NOW)).toBe("earlier");
  });

  it("没有最后活跃时看开始时间", () => {
    expect(sessionDateBucket(session("a", null, new Date(at(2026, 12, 9, 8, 0)).toISOString()), NOW)).toBe("today");
    expect(sessionDateBucket(session("a", "", new Date(at(2026, 12, 8, 8, 0)).toISOString()), NOW)).toBe("yesterday");
  });

  it("周一：「昨天」是上周日，照旧算昨天；再往前就是更早——本周一组这时不会有东西", () => {
    const monday = at(2026, 12, 7, 10, 0);
    expect(new Date(monday).getDay()).toBe(1);
    expect(sessionDateBucket(session("sun", new Date(at(2026, 12, 6, 20, 0)).toISOString()), monday)).toBe("yesterday");
    expect(sessionDateBucket(session("sat", new Date(at(2026, 12, 5, 20, 0)).toISOString()), monday)).toBe("earlier");
  });

  it("周二：昨天（周一）照旧算昨天；周日的归更早", () => {
    const tuesday = at(2026, 12, 8, 10, 0);
    expect(new Date(tuesday).getDay()).toBe(2);
    expect(sessionDateBucket(session("mon", new Date(at(2026, 12, 7, 20, 0)).toISOString()), tuesday)).toBe("yesterday");
    expect(sessionDateBucket(session("sun", new Date(at(2026, 12, 6, 20, 0)).toISOString()), tuesday)).toBe("earlier");
  });

  it("一周从周一起算：七天的任意一天，本周一 0 点都对", () => {
    // 2026-12-07 周一 … 2026-12-13 周日
    for (let day = 7; day <= 13; day += 1) {
      expect(startOfWeek(new Date(at(2026, 12, day, 23, 0)))).toBe(at(2026, 12, 7, 0, 0));
    }
    // 下周一：换到下一周
    expect(startOfWeek(new Date(at(2026, 12, 14, 0, 0)))).toBe(at(2026, 12, 14, 0, 0));
    // 跨月：2027-03-01 是周一
    expect(startOfWeek(new Date(at(2027, 3, 3)))).toBe(at(2027, 3, 1, 0, 0));
  });

  it("四个日期分区的先后、每个分区的标题键（置顶在最前、已归档在最后）", () => {
    expect(SESSION_DATE_BUCKETS).toEqual(["today", "yesterday", "week", "earlier"]);
    expect(Object.keys(SESSION_GROUP_LABEL_KEY)).toEqual(["pinned", "today", "yesterday", "week", "earlier", "archived"]);
  });
});

describe("分组：置顶在前，其余按日期；各组里面照原来的先后", () => {
  const iso = (time: number) => new Date(time).toISOString();
  // 传进来的先后故意和日期不一致：验「只分组、不重排」
  const list = [
    session("old-1", iso(at(2026, 1, 2))),
    session("today-1", iso(at(2026, 12, 9, 9))),
    session("yesterday-1", iso(at(2026, 12, 8, 9))),
    session("week-1", iso(at(2026, 12, 7, 9))),
    session("today-2", iso(at(2026, 12, 9, 10))),
    session("no-time"),
    session("yesterday-2", iso(at(2026, 12, 8, 20))),
  ];

  it("顺序是 置顶 / 今天 / 昨天 / 本周 / 更早，组里保持传进来的先后", () => {
    const groups = groupSessions(list, () => false, NOW);
    expect(groups.map((group) => group.key)).toEqual(["today", "yesterday", "week", "earlier"]);
    expect(groups[0].sessions.map((s) => s.id)).toEqual(["today-1", "today-2"]);
    expect(groups[1].sessions.map((s) => s.id)).toEqual(["yesterday-1", "yesterday-2"]);
    expect(groups[2].sessions.map((s) => s.id)).toEqual(["week-1"]);
    expect(groups[3].sessions.map((s) => s.id)).toEqual(["old-1", "no-time"]);
  });

  it("置顶的拿出来放最前面（区里照原先后），日期组里不再有它们", () => {
    const groups = groupSessions(list, (id) => id === "yesterday-2" || id === "today-1", NOW);
    expect(groups.map((group) => group.key)).toEqual(["pinned", "today", "yesterday", "week", "earlier"]);
    expect(groups[0].sessions.map((s) => s.id)).toEqual(["today-1", "yesterday-2"]);
    expect(groups[1].sessions.map((s) => s.id)).toEqual(["today-2"]);
    expect(groups[2].sessions.map((s) => s.id)).toEqual(["yesterday-1"]);
  });

  it("空的组不出现；一个会话都没有就是空", () => {
    expect(groupSessions([session("only")], () => false, NOW).map((group) => group.key)).toEqual(["earlier"]);
    expect(groupSessions([], () => true, NOW)).toEqual([]);
  });

  it("groupKeyOf：这条会话在哪一组；不在任何一组返回 null", () => {
    const groups = groupSessions(list, (id) => id === "today-1", NOW);
    expect(groupKeyOf(groups, "today-1")).toBe("pinned");
    expect(groupKeyOf(groups, "week-1")).toBe("week");
    expect(groupKeyOf(groups, "不存在的")).toBeNull();
  });

  it("不改传进来的数组", () => {
    const copy = [...list];
    groupSessions(list, (id) => id === "old-1", NOW);
    expect(list).toEqual(copy);
    expect(WEDNESAY.getDay()).toBe(3);
  });
});
