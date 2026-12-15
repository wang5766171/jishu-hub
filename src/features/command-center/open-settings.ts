/**
 * 「指挥台设置」的入口（v0.10.0 一页纸批注第 5 条，用户：「任务指挥台这些可配置项都放到插件中心
 * （需要增加一个核心引擎的内置插件）」「任务指挥台看板增加设置按钮，点击之后跳转到插件中心进行设置」）。
 *
 * 设置只有一处：插件中心「核心引擎」里「任务指挥台」卡的配置面。入口只有标题栏任务条最右边那一枚齿轮
 * （`task-bar.tsx`，和「看板 / 会话」切换在同一个框里，进了指挥台就一直在）——切到插件中心、定位到那张卡、
 * 直接打开它的「设置」。
 * 左栏里不放这一枚：标题栏左区有一枚系统「设置」齿轮，两处挨着的齿轮分不清各管什么。
 */

import { COMMAND_CENTER_PLUGIN_ID } from "@/features/session-kernel/plugins/builtin/command-center-plugin";
import { openPluginCenter } from "@/lib/plugin-center-nav";

export function openCommandCenterSettings(): void {
  openPluginCenter({ id: COMMAND_CENTER_PLUGIN_ID, open: "settings" });
}
