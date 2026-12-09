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
 * 「排版」设置页订阅它画选项，不用再套一层 Provider。读回来之前按默认值画——默认值和样式表里的
 * 默认值相同（15px / 14px），所以启动不会闪。
 */
import { useEffect, useSyncExternalStore } from "react";
import { invokeCommand } from "@/hooks/use-invoke";
import { userFacingError } from "@/lib/user-facing-error";

export type FontLevel = "standard" | "large" | "xlarge" | "huge";

export const FONT_LEVELS: readonly FontLevel[] = ["standard", "large", "xlarge", "huge"];

/** 界面字号 = 根元素字号（rem 跟着走）。标准档就是样式表里的默认值（--font-size-base: 15px）。 */
const BASE_PX: Record<FontLevel, number> = { standard: 15, large: 16, xlarge: 18, huge: 20 };
/** 会话内容字号 = 消息正文（--font-size-prose）。标准档同样是样式表里的默认值。 */
const PROSE_PX: Record<FontLevel, number> = { standard: 14, large: 16, xlarge: 18, huge: 20 };

export const DEFAULT_FONT_LEVEL: FontLevel = "standard";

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

let snapshot: FontSizeSnapshot = { base: DEFAULT_FONT_LEVEL, prose: DEFAULT_FONT_LEVEL, status: "loading", error: null };
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;

function emit(next: Partial<FontSizeSnapshot>) {
  snapshot = { ...snapshot, ...next };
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
 * 读回来之前落的也是默认值——和样式表里的默认值相同，看不出变化。
 */
export function useFontSizePreference(): void {
  const { base, prose } = useFontSizes();
  useEffect(() => {
    void loadFontSizes();
  }, []);
  useEffect(() => {
    applyFontSize(base, prose);
  }, [base, prose]);
}

/** 测试用：把仓库清回「还没读」的样子。 */
export function resetFontSizeStoreForTest(): void {
  snapshot = { base: DEFAULT_FONT_LEVEL, prose: DEFAULT_FONT_LEVEL, status: "loading", error: null };
  inFlight = null;
  changeSeq = 0;
  listeners.clear();
}
