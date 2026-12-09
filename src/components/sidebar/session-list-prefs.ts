/**
 * 会话列表的两份本机清单（v0.10.1 需求1 E-2）：哪些会话置顶、哪些分区收起了。
 *
 * 都记在本机浏览器存储里、不同步——和项目标签的固定（use-project-tabs）是同一类：界面上的偏好，
 * 丢了最多回到默认（列表还是那份列表）。两个键都是新的，不碰已有的键。
 * 读的时候形状不对当没有；存不进去（存储被禁用）就只在这一次有效，不影响用。
 * 悬浮窗口和主窗口共用同一份存储：一边改了，另一边跟着换。
 *
 * 这里只有「记不记得」，怎么分组在 session-groups.ts，怎么画在 session-list-sections.tsx。
 */
import { useCallback, useSyncExternalStore } from "react";
import type { SessionListGroupKey } from "./session-groups";

/** 置顶的会话号（先后 = 置顶的先后）。 */
const PINS_KEY = "jishu-hub.session-list.pinned.v1";
/** 收起来的分区（置顶 / 今天 / 昨天 / 本周 / 更早）。 */
const FOLDED_KEY = "jishu-hub.session-list.folded-groups.v1";

const GROUP_KEYS: readonly string[] = ["pinned", "today", "yesterday", "week", "earlier"];

/** 从存储里读一份字符串清单：没有、读不出来、不是字符串组成的数组，都当空。 */
function readList(storageKey: string): string[] {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item !== "");
  } catch {
    return [];
  }
}

/**
 * 一份「字符串清单」的本机存储。模块里一份、组件订阅它重画（同 session-unread 的写法）。
 * `accept`：不认识的条目丢掉（空串一律不算；分区名以后改了，旧存的也不算数）。
 */
function createListStore(storageKey: string, accept: (item: string) => boolean = () => true) {
  const usable = (item: string) => item !== "" && accept(item);
  let items: string[] = readList(storageKey).filter(usable);
  let snapshot: ReadonlySet<string> = new Set(items);
  const listeners = new Set<() => void>();

  const commit = (next: string[]) => {
    if (next.length === items.length && next.every((item, index) => item === items[index])) return;
    items = next;
    snapshot = new Set(items);
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(items));
    } catch {
      // 存不进去：这一次还生效，下次打开回到原样
    }
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // 一个订阅者出错不牵连别的
      }
    }
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const getSnapshot = () => snapshot;

  // 别的窗口改了这份清单（悬浮窗口和主窗口共用存储）：跟着换。清空存储（key 为 null）也当清空。
  if (typeof window !== "undefined") {
    window.addEventListener("storage", (event) => {
      if (event.key !== storageKey && event.key !== null) return;
      commit(readList(storageKey).filter(usable));
    });
  }

  return {
    /** 现在的清单（只读）。 */
    items: () => items,
    /** 现在这份清单的集合（每次换过都是新的一份，订阅的组件靠它知道变了）。 */
    snapshot: () => snapshot,
    /** 整份换掉（去掉重复和不认识的）。 */
    set: (next: readonly string[]) => commit([...new Set(next.filter(usable))]),
    useItems: (): ReadonlySet<string> => useSyncExternalStore(subscribe, getSnapshot, getSnapshot),
  };
}

const pins = createListStore(PINS_KEY);
const folds = createListStore(FOLDED_KEY, (key) => GROUP_KEYS.includes(key));

// ── 置顶 ──

/** 这条会话置顶了没有。 */
export function isSessionPinned(sessionId: string): boolean {
  return pins.snapshot().has(sessionId);
}

/** 置顶的会话号，先后 = 置顶的先后。 */
export function pinnedSessionIds(): readonly string[] {
  return pins.items();
}

/** 整份换掉置顶清单。 */
export function setPinnedSessions(sessionIds: readonly string[]): void {
  pins.set(sessionIds);
}

/** 置顶 / 取消置顶这一条（后置顶的排在清单后面）。 */
export function toggleSessionPin(sessionId: string): void {
  if (isSessionPinned(sessionId)) {
    pins.set(pins.items().filter((id) => id !== sessionId));
  } else {
    pins.set([...pins.items(), sessionId]);
  }
}

/** 置顶清单；一变组件就重画。 */
export function useSessionPins(): ReadonlySet<string> {
  return pins.useItems();
}

/** 把某一个分区展开（本来就开着就不动）。不用经过钩子也能调：会话挪进一个收着的分区时用它。 */
export function unfoldSessionGroup(key: SessionListGroupKey): void {
  if (folds.snapshot().has(key)) folds.set(folds.items().filter((item) => item !== key));
}

/** 分区的开合：哪些收起了、怎么收 / 展开。 */
export function useSessionGroupFold() {
  const folded = folds.useItems();
  const setGroupFolded = useCallback((key: SessionListGroupKey, isFolded: boolean) => {
    const now = folds.items();
    if (isFolded) {
      if (now.includes(key)) return;
      folds.set([...now, key]);
    } else {
      unfoldSessionGroup(key);
    }
  }, []);
  const toggleGroup = useCallback((key: SessionListGroupKey) => {
    setGroupFolded(key, !folds.snapshot().has(key));
  }, [setGroupFolded]);
  return { folded, isFolded: (key: SessionListGroupKey) => folded.has(key), setGroupFolded, toggleGroup };
}
