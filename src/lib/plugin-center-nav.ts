/**
 * plugin-center-nav —— 跳到插件中心并定位到某张卡（v0.10.0 一页纸批注第 5 条）。
 *
 * 背景：用户要求「任务指挥台看板增加设置按钮，点击之后跳转到插件中心进行设置」。指挥台的
 * 设置现在就是插件中心「核心引擎」里「任务指挥台」卡的配置面（`command-center-plugin.ts`），
 * 所以入口要做的是：切到管理页「插件中心」→ 切到这张卡所在的分类 → （可选）直接打开它的
 * 「设置」。页面状态在顶层、分类页签是 PluginsPage 自己的 useState，外部进不来——沿用
 * `app-nav` 的事件 + 留存请求的做法：发送方 dispatch，PluginsPage 挂载时消费。
 */

import { openManagePage } from "./app-nav";

export interface PluginCenterTarget {
  /** 插件 id（卡片上的 `data-plugin-card`）。 */
  id: string;
  /** 直达哪里：`settings` = 打开这张卡的详情弹窗并落在「设置」页；不填 = 只定位、高亮。 */
  open?: "settings";
}

const OPEN_EVENT = "jishu:plugin-center-open";

/** 最近一次请求：事件派发时 PluginsPage 多半还没挂载（刚从别的页面切过来），挂载后取走补办。 */
let pending: PluginCenterTarget | null = null;

/** 跳到插件中心并定位到某张卡。 */
export function openPluginCenter(target: PluginCenterTarget): void {
  pending = target;
  openManagePage("plugins");
  window.dispatchEvent(new CustomEvent<PluginCenterTarget>(OPEN_EVENT, { detail: target }));
}

/** PluginsPage 挂载时取走还没办的请求（无则 null；一次性消费）。 */
export function takePendingPluginCenterTarget(): PluginCenterTarget | null {
  const target = pending;
  pending = null;
  return target;
}

/** 订阅请求（PluginsPage 已挂载时走这条）。返回退订函数。 */
export function onPluginCenterOpen(handler: (target: PluginCenterTarget) => void): () => void {
  const listener = (e: Event) => {
    const target = (e as CustomEvent<PluginCenterTarget>).detail;
    if (!target?.id) return;
    // 当场送到了：留存的那一份就不再待办，清掉——不然下次页面重新挂载（从别的页面切回来）会把
    // 这件已经办过的事再办一遍（和 `app-nav` 同一条规矩）。
    pending = null;
    handler(target);
  };
  window.addEventListener(OPEN_EVENT, listener);
  return () => window.removeEventListener(OPEN_EVENT, listener);
}
