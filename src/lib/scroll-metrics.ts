/**
 * 经典滚动条在这个环境里占多宽（v0.10.1 需求1 B2-3 补）。
 *
 * 结果写进根元素上的 `--classic-scrollbar-w`：Windows 上是样式表给滚动条的 6px；系统或浏览器用悬浮滚动条时是 0。
 * 消息区和输入区靠它对齐——消息列在滚动容器里面（可用宽度要扣掉滚动条），输入区在外面（不用扣），
 * 两边各按「70%」算最大宽度时差着「滚动条宽 × 70%」：经典滚动条 6px 时差 4.2px，消息一多就量得出来。
 * 现在：滚动容器常留着这条滚动条的位置（`scrollbar-gutter: stable`），输入区外壳右边让出同样的宽度
 * （`mr-[var(--classic-scrollbar-w,0px)]`）——两边算宽度的底数一样，滚不滚动都同宽。
 */
export function classicScrollbarWidth(): number {
  const probe = document.createElement("div");
  probe.style.cssText =
    "position:fixed;top:-100px;left:-100px;width:100px;height:100px;overflow-y:scroll;visibility:hidden;pointer-events:none";
  document.body.appendChild(probe);
  const width = probe.offsetWidth - probe.clientWidth;
  probe.remove();
  return width;
}

/** 写到目标元素上。量不了（没有布局引擎的环境，比如单测里的 jsdom）就是 0，等于不让位。 */
export function installScrollMetrics(target: HTMLElement = document.documentElement): void {
  target.style.setProperty("--classic-scrollbar-w", `${classicScrollbarWidth()}px`);
}
