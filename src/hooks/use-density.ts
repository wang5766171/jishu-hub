/**
 * 界面密度（v0.10.1 需求1 D-7；决策清单 E3「密度三档做成几何 token 的倍率」）。
 *
 * 密度是全局外观偏好，不随主题走：三档——紧凑 0.875 / 标准 1 / 宽松 1.125，同一个倍率乘在几何令牌上
 * （控件三档高度 control-h、列表行高 row-h、间距 space），写在根元素的 --density 上。字号与圆角不随密度变
 * （它们不在那几个令牌里）。只有接了几何令牌的地方跟着变——还写着固定高度的地方不动。
 *
 * 存在后端 state.json 的 density 键，重启保持；默认标准，没设置过不写盘。
 * 和字号一样是一个小小的外部仓库（useSyncExternalStore）：根上挂一次负责落到根元素（ThemeProvider 里），
 * 外观页订阅它画三选一。读回来之前落的也是标准——和样式表里的默认值相同，启动不会闪。
 */
import { useEffect, useSyncExternalStore } from "react";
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

let snapshot: DensitySnapshot = { density: DEFAULT_DENSITY, status: "loading", error: null };
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;

function emit(next: Partial<DensitySnapshot>) {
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

/** 根上挂一次（ThemeProvider 里）：读后端那一份，档位一变就写到根元素的 --density 上。 */
export function useDensityPreference(): void {
  const { density } = useDensity();
  useEffect(() => {
    void loadDensity();
  }, []);
  useEffect(() => {
    applyDensity(density);
  }, [density]);
}

/** 测试用：把仓库清回「还没读」的样子。 */
export function resetDensityStoreForTest(): void {
  snapshot = { density: DEFAULT_DENSITY, status: "loading", error: null };
  inFlight = null;
  changeSeq = 0;
  listeners.clear();
}
