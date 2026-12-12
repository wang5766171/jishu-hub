/**
 * 主题向导的主题定义数据（不是界面颜色）：六个预设的强调色种子（PRESETS）、
 * 默认 seed（DEFAULT_SEED）、背景图上压暗的那层罩（backgroundLines）。
 * 这里的颜色字面值是主题定义本身，不是界面配色——守卫的界面颜色检查不查本文件。
 */
import type { ThemeSeed } from "@/features/theme/derive";

export type BgFit = "cover" | "contain" | "repeat";

export const PRESETS: ReadonlyArray<{ key: string; seed: ThemeSeed }> = [
  { key: "forest", seed: { mode: "dark", accent: "#22c55e", tint: 0.4 } },
  { key: "ocean", seed: { mode: "dark", accent: "#3b82f6", tint: 0.5 } },
  { key: "amber", seed: { mode: "dark", accent: "#d97706", tint: 0.3 } },
  { key: "violet", seed: { mode: "dark", accent: "#a855f7", tint: 0.3 } },
  { key: "paper", seed: { mode: "light", accent: "#92400e", tint: 0.3 } },
  { key: "graphite", seed: { mode: "dark", accent: "#8a929b", tint: 0 } },
];

export const DEFAULT_SEED: ThemeSeed = { mode: "dark", accent: "#3b82f6", tint: 0.5 };

/** 有背景图时叠在图上的几行：一层压暗的罩（不透明度越低罩越黑）+ 图本身。imageUrl 是完整的 `url(…)`。 */
export function backgroundLines(imageUrl: string, fit: BgFit, opacity: number): string[] {
  const veil = 1 - opacity;
  return [
    `background-image: linear-gradient(rgba(0,0,0,${veil}), rgba(0,0,0,${veil})), ${imageUrl};`,
    `background-size: ${fit};`,
    `background-position: center;`,
    ...(fit === "repeat" ? ["background-repeat: repeat;"] : []),
  ];
}
