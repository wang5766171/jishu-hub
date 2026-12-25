/**
 * 外站链接交系统默认浏览器打开（v0.10.3 需求29 批次02 建立唯一口径；批次03 起
 * 是网页面板上「用默认浏览器打开」按钮与错误卡出口的后端通路）。
 *
 * 走 `open_url` 命令（Rust 侧 `commands/settings.rs`，`open::that` 走系统默认应用；
 * 非 http(s) 一律拒绝——这是 IPC 面，不信前端传什么开什么）。与标题栏 / 帮助页等处的
 * 「用默认浏览器打开」同一颗语义，全应用唯一口径。批次03 用户裁决「应用内侧边栏能显示
 * 外站」后，外链默认落点回到右侧栏网页面板（承载重做成独立 WebviewWindow，见
 * components/sidebar/web-panel），本模块是面板上的兑底按钮：面板打不开 / 用户偏好
 * 系统浏览器时从这里走。
 * 拒绝（非 http(s) / 调用失败）静默吞掉：链接点击是一次性的用户动作，弹错误
 * 浮层反而打断；「主窗口不被导航走」是拦截链守住的不变式，与这条通路无关。
 */
import { invokeCommand } from "@/hooks/use-invoke";

/** 在系统默认浏览器里打开这个外站地址（面板上的兑底按钮 / 错误卡出口）。 */
export function openExternalInBrowser(url: string): void {
  invokeCommand("open_url", { url }).catch(() => undefined);
}
