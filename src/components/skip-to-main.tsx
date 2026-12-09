/**
 * 「跳到主内容」（v0.10.1 需求1 E-4）：页面上的第一站。键盘从页面开头按 Tab，先停在这枚链接上，
 * 回车直接落到当前页面的主操作上——不用先把标题栏、左栏、会话列表一格格按过去
 *（v0.9.8 实测从页首按到输入框要 52 次）。
 *
 * 落到哪：
 * - 有输入框的页面（会话页、指挥台的「会话」页签）落到输入框——那里就是主操作；
 * - 没有输入框的页面落到主内容那一块（`data-main-region`、页面自己的 main），下一站就是里面的第一个控件。
 *
 * 平时看不见、点不着（不给指针事件），用键盘走到它时才显出来，并且带焦点框。
 */
import { useTranslation } from "react-i18next";

/** 页面上点名的主操作（哪一页自己标 `data-main-action`）。 */
const MAIN_ACTION_SELECTOR = "[data-main-action]";
/** 没点名的：会话页、指挥台「会话」页签里的输入框（输入区那一块的落点标记）——那里就是主操作。 */
const COMPOSER_SELECTOR = "[data-composer-panel] textarea:not([disabled])";
/** 没有输入框时落的那一块区域。 */
const MAIN_REGION_SELECTOR = "[data-main-region], [data-command-center-main] main, main";

/** 现在能不能把焦点放上去：不在收起的块（inert / hidden）里、没被禁用。 */
function isReachable(element: HTMLElement): boolean {
  if (element.hasAttribute("disabled")) return false;
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (node.hasAttribute("inert") || node.hasAttribute("hidden")) return false;
  }
  return true;
}

function firstReachable(selector: string): HTMLElement | null {
  for (const element of document.querySelectorAll<HTMLElement>(selector)) {
    if (isReachable(element)) return element;
  }
  return null;
}

/**
 * 把焦点挪到主内容上：先找点名的主操作，再找输入框，都没有就落到主内容那一块区域。
 * 落到了返回 true；页面上没有可落的地方（比如还没选项目的空态）返回 false。
 */
export function focusMainAction(): boolean {
  const action = firstReachable(MAIN_ACTION_SELECTOR) ?? firstReachable(COMPOSER_SELECTOR);
  if (action) {
    action.focus();
    return true;
  }
  const region = firstReachable(MAIN_REGION_SELECTOR);
  if (!region) return false;
  // 区域自己不是 Tab 的一站：让脚本聚焦得到它，下一站从它里面的第一个控件继续
  if (!region.hasAttribute("tabindex")) region.setAttribute("tabindex", "-1");
  region.focus();
  return true;
}

export function SkipToMainLink() {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      data-skip-to-main=""
      onClick={() => {
        focusMainAction();
      }}
      className="pointer-events-none fixed left-3 top-2 z-[60] rounded-md border border-l2 bg-[image:var(--surface-panel)] px-3 py-2 text-sm text-foreground shadow-prominent opacity-0 transition-fast focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      {t("nav.skipToMain")}
    </button>
  );
}
