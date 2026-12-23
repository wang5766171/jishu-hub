/**
 * 让指定的行按真实高度参与布局后再量（v0.9.8 需求23 引入；v0.10.3 需求8
 * 自 message-view.tsx 迁出共用——导航条跳转的定位也走同一套量法：按占位值
 * 量出的落点，等路径行排版完就偏）。
 *
 * 消息行用了 content-visibility: auto——浏览器还没决定渲染的行不排版，高度是占位值
 * （contain-intrinsic-size 的 auto 200px），渲染后才变成真实高度。刚补进列表的行，
 * 在布局副作用里量的就是占位高度：按它补的滚动位置，等浏览器把行渲染出来就偏了
 * （开发实例实测偏 88 像素）。这里先强制排版再量；量完恢复，浏览器会记住这次量到的
 * 真实尺寸，之后跳过排版时用的也是真实高度。
 */
export function withRenderedRows<T>(rowEls: HTMLElement[], measure: () => T): T {
  // 记下原来的行内值再改：量完要还原成原值（置空会把 content-visibility: auto 删掉，
  // 这一行此后不再被浏览器跳过排版）
  const previous = rowEls.map((el) => el.style.getPropertyValue("content-visibility"));
  for (const el of rowEls) el.style.setProperty("content-visibility", "visible");
  try {
    return measure();
  } finally {
    rowEls.forEach((el, i) => {
      if (previous[i]) el.style.setProperty("content-visibility", previous[i]);
      else el.style.removeProperty("content-visibility");
    });
  }
}
