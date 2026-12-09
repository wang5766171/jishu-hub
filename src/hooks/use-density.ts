/**
 * 界面密度（v0.10.1 需求1 D-7；决策清单 E3「密度三档做成几何 token 的倍率」）。
 *
 * 密度是全局外观偏好，不随主题走：三档——紧凑 0.875 / 标准 1 / 宽松 1.125，同一个倍率乘在几何令牌上
 * （控件三档高度 control-h、列表行高 row-h、间距 space），写在根元素的 --density 上。字号与圆角不随密度变
 * （它们不在那几个令牌里）。只有接了几何令牌的地方跟着变——还写着固定高度的地方不动。
 *
 * 存在后端 state.json 的 density 键，重启保持；默认标准，没设置过不写盘。
 * 和字号一样是一个小小的外部仓库（useSyncExternalStore）：根上挂一次负责落到根元素（ThemeProvider 里），
 * 外观页订阅它画三选一。
 *
 * 启动不跳（v0.10.1 评审 ⑦）：和主题一个做法——本地留一份快照（localStorage），一上来就按快照落下去，
 * 而且在画第一帧之前（布局效果）。快照只是显示层的缓存，不是权威：后端那一份读回来以后端为准，快照跟着改。
 * 以前没有快照，存着「紧凑 / 宽松」的人每次启动先按标准画，等后端读回来整个界面重排一次。
 */
import { useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import { invokeCommand } from "@/hooks/use-invoke";
import { userFacingError } from "@/lib/user-facing-error";

export type DensityLevel = "compact" | "standard" | "comfortable";

export const DENSITY_LEVELS: readonly DensityLevel[] = ["compact", "standard", "comfortable"];

/** 每一档的倍率。 */
export const DENSITY_FACTOR: Record<DensityLevel, number> = { compact: 0.875, standard: 1, comfortable: 1.125 };

export const DEFAULT_DENSITY: DensityLevel = "standard";

/** 后端命令名与参数名以后端 src-tauri/src/commands/settings.rs 为准（守卫 src/hooks/use-density.test.tsx 两头对）。 */
const LOAD_COMMAND = "load_density";
const SAVE_COMMAND = "save_density";

/** 本地快照的键：只存上一次显示的档位，给下一次启动的第一帧用。 */
const STORAGE_KEY = "jishu-hub-density";

export function isDensityLevel(value: unknown): value is DensityLevel {
  return typeof value === "string" && (DENSITY_LEVELS as readonly string[]).includes(value);
}

export interface DensitySnapshot {
  density: DensityLevel;
  /** 后端那一份读回来了没有：读回来之前外观页画占位，不画成一个确定的档位。 */
  status: "loading" | "ready" | "error";
  /** 最近一次没存上 / 没读出来的原因（给人看的那一句）。 */
  error: string | null;
}

/** 启动快照：上次显示的档位；没有、读不出来、认不出都当没有（按默认画）。只认档位的身份。 */
function readSnapshot(): DensityLevel {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return isDensityLevel(stored) ? stored : DEFAULT_DENSITY;
  } catch {
    return DEFAULT_DENSITY;
  }
}

function writeSnapshot(density: DensityLevel): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, density);
  } catch {
    // 存不进去（存储被禁用）：这一次还生效，下次启动回到默认
  }
}

const initial = (): DensitySnapshot => ({ density: readSnapshot(), status: "loading", error: null });

let snapshot: DensitySnapshot = initial();
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;

function emit(next: Partial<DensitySnapshot>) {
  const previous = snapshot.density;
  snapshot = { ...snapshot, ...next };
  // 档位一换就更新快照（无论是人选的、还是后端读回来的）：快照永远是「现在显示的档位」，
  // 下一次启动的第一帧照它画。读失败不改档位，也就不动快照
  if (snapshot.density !== previous) writeSnapshot(snapshot.density);
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getSnapshot = () => snapshot;

function applyDensity(density: DensityLevel) {
  document.documentElement.style.setProperty("--density", String(DENSITY_FACTOR[density]));
}

/** 读后端那一份。谁先用谁触发；读着的时候重复调用共用同一次，读到了以后不再重复读（没读到才允许再试）。 */
export function loadDensity(): Promise<void> {
  if (inFlight) return inFlight;
  inFlight = invokeCommand<unknown>(LOAD_COMMAND)
    .then((stored) => {
      // 认不出的值按没设置过处理
      emit({ density: isDensityLevel(stored) ? stored : DEFAULT_DENSITY, status: "ready", error: null });
    })
    .catch((err) => {
      inFlight = null;
      emit({ status: "error", error: userFacingError(err) });
    });
  return inFlight;
}

/** 连着换了两档时，前一次没存上不该把后一次冲掉：只认最后一次。 */
let changeSeq = 0;

/** 换一档。先按新的画，存下来了就以存下来的值为准；没存上就退回去，把原因留在外观页显示。 */
export async function changeDensity(next: DensityLevel): Promise<void> {
  const seq = ++changeSeq;
  const previous = snapshot.density;
  emit({ density: next, error: null });
  try {
    const stored = await invokeCommand<unknown>(SAVE_COMMAND, { density: next });
    if (seq === changeSeq) emit({ density: isDensityLevel(stored) ? stored : next, status: "ready" });
  } catch (err) {
    if (seq === changeSeq) emit({ density: previous, error: userFacingError(err) });
    throw err;
  }
}

export function useDensity(): DensitySnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * 根上挂一次（ThemeProvider 里）：读后端那一份，档位一变就写到根元素的 --density 上。
 * 落在布局效果里：画第一帧之前就落下去。一上来按本地快照，后端那一份读回来以后端为准。
 */
export function useDensityPreference(): void {
  const { density } = useDensity();
  useEffect(() => {
    void loadDensity();
  }, []);
  useLayoutEffect(() => {
    applyDensity(density);
  }, [density]);
}

/**
 * 测试用：把仓库清回「还没读」的样子。给了 `stored` 就按它当本地快照重新启动（原样的字符串），
 * 不给就把快照清掉——模拟「第一次用」和「上一次用过」两种启动。
 */
export function resetDensityStoreForTest(stored?: string | null): void {
  inFlight = null;
  changeSeq = 0;
  listeners.clear();
  try {
    if (stored === undefined || stored === null) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, stored);
  } catch {
    // 存储不可用：没什么可清的
  }
  snapshot = initial();
}
