/**
 * 把样式表里的时长写法换成毫秒（v0.10.1 需求1 B2-1 补，2026-12-08）。
 *
 * 正式构建会压缩样式：`100ms` 被写成 `.1s`、`300ms` 写成 `.3s`。拿 parseFloat 直接读会得到 0.1 / 0.3——
 * 侧栏折叠的两个计时器因此立刻就响（内容淡出和宽度滑动同时开始、图标栏 40 毫秒就出来），开发实例的样式
 * 不压缩，那里却一切正常。凡是「从计算样式里读一个时长、再交给 setTimeout」的地方都走这里。
 */
const CSS_TIME = /^\s*\+?(\d*\.?\d+)(ms|s)\s*$/i;

/** `100ms` / `.1s` / `0.3s` → 100 / 100 / 300；不是时长（空的、没有单位、带 calc()、别的单位）返回 null。 */
export function cssTimeToMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const m = CSS_TIME.exec(value);
  if (!m) return null;
  const n = parseFloat(m[1]);
  // 秒换成毫秒之后取到微秒，免得 0.1 × 1000 这类乘法带出长长的一串小数
  return Math.round((m[2].toLowerCase() === "s" ? n * 1000 : n) * 1000) / 1000;
}
