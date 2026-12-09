/**
 * Tab 会依次停在哪里（v0.10.1 需求1 E-4）——只读 DOM，不碰界面。
 *
 * 「目标页首到主操作不超过 10 次 Tab」要在单测里量：jsdom 没有布局，这里按不靠布局也判得出来的那几条算
 * ——文档顺序、inert / hidden 的整块不停、禁用的控件不停、tabindex=-1 的不停（可以按脚本聚焦，但 Tab 不在它上面停）。
 * 靠样式表藏起来的（display: none 一类）这里认不出：真实页面上到底按几次 Tab 由场景包在开发实例上实按来量，
 * 这个数只在单测里做下限（认不出的那些只会让真实次数更少，不会更多）。
 */

const TABBABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "input",
  "select",
  "textarea",
  "button",
  "iframe",
  "audio[controls]",
  "video[controls]",
  "[contenteditable]:not([contenteditable='false'])",
  "[tabindex]",
].join(",");

/** 这一块是不是整块不参与：inert（收起的侧栏那一类）或 hidden。 */
function inSkippedBlock(element: Element): boolean {
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (node.hasAttribute("inert") || node.hasAttribute("hidden")) return true;
  }
  return false;
}

/** 这个元素 Tab 会不会停在它上面（不看布局）。 */
export function isTabStop(element: Element): boolean {
  if (!element.matches(TABBABLE_SELECTOR)) return false;
  if (inSkippedBlock(element)) return false;
  if (element.hasAttribute("disabled")) return false;
  if (element.tagName === "INPUT" && (element as HTMLInputElement).type === "hidden") return false;
  return element.getAttribute("tabindex") !== "-1";
}

/** 从 `root` 这一块的开头起，Tab 依次会停下的元素（文档顺序）。 */
export function tabStops(root: ParentNode = document): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const element of root.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)) {
    if (isTabStop(element)) out.push(element);
  }
  return out;
}

/**
 * 焦点在这一块的开头时，按几次 Tab 停到 `target` 上：它是第几站就是几。
 * `target` 是一块区域（自己不是一站、只能按脚本聚焦）：数它前面有几站，再 +1 = 停到它里面第一个控件上；
 * 里面一个能停的控件都没有时返回 -1。
 */
export function tabPressesTo(target: Element, root: ParentNode = document): number {
  const stops = tabStops(root);
  const own = stops.indexOf(target as HTMLElement);
  if (own >= 0) return own + 1;
  let before = 0;
  for (const stop of stops) {
    // 站是按文档顺序排的：碰到第一块落在它里面的，前面数出来的就是它前面的站数
    if (target.contains(stop)) return before + 1;
    if (target.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_PRECEDING) before += 1;
  }
  return -1;
}
