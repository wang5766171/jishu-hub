/**
 * panel-activation —— 面板激活性（ctx.openPanel 命令的落点，v0.9.2 测试期）。
 *
 * 命令链：插件调 ctx.openPanel(pluginId) → 本 store 记录请求 → 宿主层
 * （SessionPanelLayer，布局唯一所有者）订阅并按插件声明的形态生效：
 * dock-panel → 悬浮展开 / sidebar-panel → 侧栏顶开；单选互斥。
 * 插件不直接触碰布局状态——「布局归宿主，插件不越权」。
 *
 * v0.10.3 需求13 批次04：target="sidebar"——双挂载插件（待办：悬浮卡片 +
 * 子代理过程侧栏）默认激活 dock 挂载，显式指定才开侧栏挂载（照产物中心
 * 开文件预览的路）；关闭对称（target="sidebar" 只收侧栏，不动悬浮卡片）。
 */
import { useSyncExternalStore } from "react";

export type PanelActivationTarget = "sidebar";

export interface PanelActivation {
  pluginId: string;
  /** 激活落点（v0.10.3 需求13 批次04）：双挂载插件显式指定侧栏挂载（缺省按插件形态路由）。 */
  target?: PanelActivationTarget;
  /** 自增序号：同一插件重复请求（如连续 preview_html 刷新）也驱动消费。 */
  seq: number;
}

let activation: PanelActivation | null = null;
let seq = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

export function requestPanelActivation(pluginId: string, target?: PanelActivationTarget): void {
  seq += 1;
  activation = { pluginId, target, seq };
  emit();
}

/** 收起当前面板（openPanel 的对称命令；插件如产物中心关闭最后一个标签时
 * 收起整个侧栏）。target="sidebar"（v0.10.3 需求13 批次04）只收右侧栏、
 * 不动悬浮面板（待办过程侧栏的「回到待办」：悬浮卡片是落点）。 */
export function requestPanelClose(target?: PanelActivationTarget): void {
  seq += 1;
  activation = { pluginId: "__close__", target, seq };
  emit();
}

function getPanelActivation(): PanelActivation | null {
  return activation;
}

/** 需求7 修复（侧栏粘滞 BUG）：消费激活请求。activation 是全局单例且原本
 * 永不过期——宿主层（SessionPanelLayer）因分支切换卸载-重挂时，effect
 * 首跑会用陈旧请求重放（用户已手动收起的面板被再次打开——tab 切换的
 * selectedSession 空窗即触发窗口）。改为一次性语义：生效即清空。 */
export function consumePanelActivation(): void {
  if (activation === null) return;
  activation = null;
  emit();
}

export function usePanelActivation(): PanelActivation | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getPanelActivation,
  );
}
