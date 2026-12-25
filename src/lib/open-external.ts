/**
 * 外站链接的落点（v0.10.3 需求29 批次02）：交系统默认浏览器打开。
 *
 * 应用内不再承载任何外站——批次01 的 Tauri 子 webview 承载在真机上把主窗口
 * 拖死（切会话消息不加载、会话列表花屏、整窗卡死关不掉，根因与参考结论见
 * 需求29 批次02 的 02）：拦截链（lib/external-link）拦下外站 http(s) 后，处理
 * 函数把地址交给 `open_url` 命令（Rust 侧 `commands/settings.rs`，`open::that`
 * 走系统默认应用；非 http(s) 一律拒绝——这是 IPC 面，不信前端传什么开什么）。
 * 与标题栏 / 帮助页等处的「用默认浏览器打开」同一颗语义，全应用唯一口径。
 * 拒绝（非 http(s) / 调用失败）静默吞掉：链接点击是一次性的用户动作，弹错误
 * 浮层反而打断；「主窗口不被导航走」是拦截链守住的不变式，与这条通路无关。
 */
import { invokeCommand } from "@/hooks/use-invoke";

/** 在系统默认浏览器里打开这个外站地址（应用内不承载任何外站）。 */
export function openExternalInBrowser(url: string): void {
  invokeCommand("open_url", { url }).catch(() => undefined);
}
