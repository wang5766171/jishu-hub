/**
 * 会话列表的归组（v0.10.1 需求1 E-2）——纯函数，不碰界面。
 *
 * 列表分成「置顶」和四个日期组：置顶在前，其余按「最后活跃」落到 今天 / 昨天 / 本周 / 更早。
 * 各组里面的先后照旧（传进来的顺序，平时就是最近活跃在前）——这里只分组、不重排。
 * 搜索的时候不分组（调用方自己走平铺的那一条路）。
 *
 * 日期按本地日历天算，一周从周一起算：
 * - 今天：本地 0 点以后（时间戳比现在还往后的也算今天，时钟对不上时不至于没处放）；
 * - 昨天：昨天 0 点到今天 0 点；
 * - 本周：本周一 0 点到昨天 0 点（周一、周二这两天没有可以落进来的会话，这一组不出现）；
 * - 更早：再往前的；没有时间、时间读不出来的也放这里。
 */

export type SessionDateBucket = "today" | "yesterday" | "week" | "earlier";

/** 四个日期组的先后。 */
export const SESSION_DATE_BUCKETS: readonly SessionDateBucket[] = ["today", "yesterday", "week", "earlier"];

/** 分区（置顶 + 四个日期组）的标识。 */
export type SessionListGroupKey = "pinned" | SessionDateBucket;

/** 归组只看这几样。 */
export interface GroupableSession {
  id: string;
  last_active?: string | null;
  started_at?: string | null;
}

export interface SessionListGroup<T> {
  key: SessionListGroupKey;
  sessions: T[];
}

/** 每个分区的标题走哪个翻译键。 */
export const SESSION_GROUP_LABEL_KEY: Record<SessionListGroupKey, string> = {
  pinned: "sessions.pinnedGroup",
  today: "sessions.groupToday",
  yesterday: "sessions.groupYesterday",
  week: "sessions.groupThisWeek",
  earlier: "sessions.groupEarlier",
};

/** 本地某一天 0 点的时间戳。`dayOffset`：往前（负数）或往后数几天，按日历天算。 */
function localMidnight(day: Date, dayOffset = 0): number {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + dayOffset).getTime();
}

/** 这一周周一 0 点的时间戳（本地时间）。 */
export function startOfWeek(day: Date): number {
  // getDay()：周日 = 0；换成「周一 = 0 … 周日 = 6」
  const daysSinceMonday = (day.getDay() + 6) % 7;
  return localMidnight(day, -daysSinceMonday);
}

/** 这条会话按「最后活跃」属于哪个日期组（没有最后活跃就看开始时间）。 */
export function sessionDateBucket(
  session: GroupableSession,
  now: number = Date.now(),
): SessionDateBucket {
  const raw = session.last_active || session.started_at;
  if (!raw) return "earlier";
  const time = new Date(raw).getTime();
  if (!Number.isFinite(time)) return "earlier";
  const today = new Date(now);
  if (time >= localMidnight(today)) return "today";
  if (time >= localMidnight(today, -1)) return "yesterday";
  if (time >= startOfWeek(today)) return "week";
  return "earlier";
}

/**
 * 把一份会话清单分成「置顶」和日期组：置顶在最前，其余按日期；空着的组不出现。
 * 各组里面保持传进来的先后。
 */
export function groupSessions<T extends GroupableSession>(
  sessions: readonly T[],
  isPinned: (id: string) => boolean,
  now: number = Date.now(),
): SessionListGroup<T>[] {
  const pinned: T[] = [];
  const byBucket: Record<SessionDateBucket, T[]> = { today: [], yesterday: [], week: [], earlier: [] };
  for (const session of sessions) {
    if (isPinned(session.id)) {
      pinned.push(session);
    } else {
      byBucket[sessionDateBucket(session, now)].push(session);
    }
  }
  const groups: SessionListGroup<T>[] = [];
  if (pinned.length > 0) groups.push({ key: "pinned", sessions: pinned });
  for (const bucket of SESSION_DATE_BUCKETS) {
    if (byBucket[bucket].length > 0) groups.push({ key: bucket, sessions: byBucket[bucket] });
  }
  return groups;
}

/** 一份分好的区里，这条会话在哪一个；不在任何一个里（比如那一组是空的）返回 null。 */
export function groupKeyOf<T extends GroupableSession>(
  groups: readonly SessionListGroup<T>[],
  sessionId: string,
): SessionListGroupKey | null {
  for (const group of groups) {
    if (group.sessions.some((session) => session.id === sessionId)) return group.key;
  }
  return null;
}
