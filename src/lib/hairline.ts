/**
 * hairline 描边宽度（v0.10.1 需求1 A1-2）。
 *
 * 目标是 0.5 个设备像素的线；不足 1 个设备像素时抬到 1 个设备像素——
 * 否则在 150% 缩放的 Windows 上整条线会消失。结果写进根元素上的
 * `--hairline-width`，描边统一用 `border-width: var(--hairline-width)` 消费。
 * 屏幕缩放（挪到另一台不同缩放的显示器）变化时自动重算。
 */

/** 100% → 1px；125% → 0.8px；150% → 0.667px；200% → 0.5px（都恰好是 1 个或 0.5*dpr 个设备像素）。 */
export function hairlineWidth(devicePixelRatio: number): number {
  if (!Number.isFinite(devicePixelRatio) || devicePixelRatio <= 0) return 1;
  const px = Math.max(1, Math.floor(0.5 * devicePixelRatio)) / devicePixelRatio;
  return Number(px.toFixed(4));
}

/** 写到目标元素上，返回取消订阅函数。 */
export function installHairline(target: HTMLElement = document.documentElement): () => void {
  let query: MediaQueryList | null = null;

  const apply = () => {
    target.style.setProperty("--hairline-width", `${hairlineWidth(window.devicePixelRatio)}px`);
  };
  const onChange = () => {
    teardown();
    listen();
    apply();
  };
  const listen = () => {
    query = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    query.addEventListener("change", onChange);
  };
  const teardown = () => {
    query?.removeEventListener("change", onChange);
    query = null;
  };

  listen();
  apply();
  return teardown;
}
