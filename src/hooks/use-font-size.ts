/**
 * 全局字号偏好（v0.10.1 需求1 D-6：字号迁出主题；设计 §3.7.4「主题 / 字号 / 背景三件事解耦」）。
 *
 * 字号不进主题契约：主题可以分享、换主题不该顺带改字号，字号是这台机器上的个人偏好。以前主题向导里有
 * 一个「字号」页签往主题样式表里写 `font-size`——只在那个主题生效时起作用，正文（读 --font-size-prose）
 * 又完全不动；现在它迁出来，成了独立的一份全局偏好：界面字号（根元素字号，rem 跟着走）和会话内容字号
 * （消息正文）各四档。主题向导的字号页签随之删掉。
 *
 * 存在后端 state.json（v0.4.1 起就有的 font_size_base / font_size_prose 两个键和一对命令，直接复用）。
 * 档位的名字换了一套（standard / large / xlarge / huge）：v0.9.6 之前的老档位（s / m / l / xl）没人再写、
 * 也多年不生效了，认出来也不套用——否则升级那一刻字体会突然变大，而当时还没有地方能改回去。
 *
 * 是一个小小的外部仓库（useSyncExternalStore）：根上挂一次负责落到根元素（ThemeProvider 里），
 * 「排版」设置页订阅它画选项，不用再套一层 Provider。
 *
 * 启动不跳（v0.10.1 评审 ⑦）：和主题一个做法——本地留一份快照（localStorage），一上来就按快照落下去，
 * 而且在画第一帧之前（布局效果）。快照只是显示层的缓存，不是权威：后端那一份读回来以后端为准，快照跟着改。
 * 以前没有快照，存着「大 / 特大」的人每次启动先按标准画，等后端读回来整个界面重排一次。
 */
import { useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import { invokeCommand } from "@/hooks/use-invoke";
import { userFacingError } from "@/lib/user-facing-error";

export type FontLevel = "standard" | "large" | "xlarge" | "huge";

export const FONT_LEVELS: readonly FontLevel[] = ["standard", "large", "xlarge", "huge"];

/** 界面字号 = 根元素字号（rem 跟着走）。标准档就是样式表里的默认值（--font-size-base: 15px）。 */
const BASE_PX: Record<FontLevel, number> = { standard: 15, large: 16, xlarge: 18, huge: 20 };
/** 会话内容字号 = 消息正文（--font-size-prose）。标准档同样是样式表里的默认值。 */
const PROSE_PX: Record<FontLevel, number> = { standard: 14, large: 16, xlarge: 18, huge: 20 };

export const DEFAULT_FONT_LEVEL: FontLevel = "standard";

/** 本地快照的键：只存上一次显示的两个档位，给下一次启动的第一帧用。 */
const STORAGE_KEY = "jishu-hub-font-size";

export function isFontLevel(value: unknown): value is FontLevel {
  return typeof value === "string" && (FONT_LEVELS as readonly string[]).includes(value);
}

/** 某一档折成多少像素（「排版」页的选项上写给用户看）。 */
export function fontPixels(level: FontLevel, role: "base" | "prose"): number {
  return (role === "base" ? BASE_PX : PROSE_PX)[level];
}

export interface FontSizeSnapshot {
  base: FontLevel;
  prose: FontLevel;
  /** 后端那一份读回来了没有：读回来之前「排版」页画占位，不画成一个确定的档位。 */
  status: "loading" | "ready" | "error";
  /** 最近一次没存上 / 没读出来的原因（给人看的那一句）。 */
  error: string | null;
}

type Levels = Pick<FontSizeSnapshot, "base" | "prose">;

/** 启动快照：上次显示的两个档位；没有、读不出来、形状不对、认不出的档位都当标准。只认档位的身份。 */
function readSnapshot(): Levels {
  const fallback: Levels = { base: DEFAULT_FONT_LEVEL, prose: DEFAULT_FONT_LEVEL };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return fallback;
    const { base, prose } = parsed as Partial<Levels>;
    return { base: isFontLevel(base) ? base : DEFAULT_FONT_LEVEL, prose: isFontLevel(prose) ? prose : DEFAULT_FONT_LEVEL };
  } catch {
    return fallback;
  }
}

function writeSnapshot(levels: Levels): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ base: levels.base, prose: levels.prose }));
  } catch {
    // 存不进去（存储被禁用）：这一次还生效，下次启动回到默认
  }
}

const sameLevels = (a: Levels, b: Levels) => a.base === b.base && a.prose === b.prose;

/** 启动：一上来按本地快照画（后端那一份还没读回来）。模块第一次加载和测试里的「重新启动」走的是同一条。 */
function boot(): FontSizeSnapshot {
  return { ...readSnapshot(), status: "loading", error: null };
}

let snapshot: FontSizeSnapshot = boot();
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;

function emit(next: Partial<FontSizeSnapshot>) {
  const previous = snapshot;
  snapshot = { ...snapshot, ...next };
  // 档位一换就更新快照（无论是人选的、还是后端读回来的）：快照永远是「现在显示的档位」，
  // 下一次启动的第一帧照它画。读失败不改档位，也就不动快照
  if (!sameLevels(previous, snapshot)) writeSnapshot(snapshot);
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getSnapshot = () => snapshot;

/** 把两个档位落到根元素上。 */
function applyFontSize(base: FontLevel, prose: FontLevel) {
  const root = document.documentElement;
  root.style.fontSize = `${BASE_PX[base]}px`;
  root.style.setProperty("--font-size-prose", `${PROSE_PX[prose]}px`);
}

/** 读后端那一份。谁先用谁触发；读着的时候重复调用共用同一次，读到了以后不再重复读（没读到才允许再试）。 */
export function loadFontSizes(): Promise<void> {
  if (inFlight) return inFlight;
  inFlight = invokeCommand<[unknown, unknown]>("load_font_sizes")
    .then(([base, prose]) => {
      // 认不出的档位（包括老的那一套 s / m / l / xl）按没设置过处理，不套用
      emit({
        base: isFontLevel(base) ? base : DEFAULT_FONT_LEVEL,
        prose: isFontLevel(prose) ? prose : DEFAULT_FONT_LEVEL,
        status: "ready",
        error: null,
      });
    })
    .catch((err) => {
      inFlight = null;
      emit({ status: "error", error: userFacingError(err) });
    });
  return inFlight;
}

/** 连着换了两档时，前一次没存上不该把后一次冲掉：只认最后一次。 */
let changeSeq = 0;

/** 换一档。先按新的画，存下来了就以存下来的值为准；没存上就退回去，把原因留给「排版」页显示。 */
export async function changeFontSize(role: "base" | "prose", next: FontLevel): Promise<void> {
  const seq = ++changeSeq;
  const previous = { ...snapshot };
  emit({ [role]: next, error: null } as Partial<FontSizeSnapshot>);
  try {
    await invokeCommand("save_font_sizes", { fontSizeBase: snapshot.base, fontSizeProse: snapshot.prose });
    if (seq === changeSeq) emit({ status: "ready" });
  } catch (err) {
    if (seq === changeSeq) emit({ ...previous, error: userFacingError(err) });
    throw err;
  }
}

export function useFontSizes(): FontSizeSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * 根上挂一次（ThemeProvider 里）：读后端那一份，档位一变就落到根元素上。
 * 落在布局效果里：画第一帧之前就落下去。一上来按本地快照，后端那一份读回来以后端为准。
 */
export function useFontSizePreference(): void {
  const { base, prose } = useFontSizes();
  useEffect(() => {
    void loadFontSizes();
  }, []);
  useLayoutEffect(() => {
    applyFontSize(base, prose);
  }, [base, prose]);
}

/**
 * 测试用：把仓库清回「还没读」的样子。给了 `stored` 就按它当本地快照重新启动（原样的字符串），
 * 不给就把快照清掉——模拟「第一次用」和「上一次用过」两种启动。
 */
export function resetFontSizeStoreForTest(stored?: string | null): void {
  inFlight = null;
  changeSeq = 0;
  listeners.clear();
  try {
    if (stored === undefined || stored === null) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, stored);
  } catch {
    // 存储不可用：没什么可清的
  }
  snapshot = boot();
}
