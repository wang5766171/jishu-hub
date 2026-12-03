/**
 * 全局兜底错误处理器（v0.10.0 收口批 D 项 UI 走查 P0）：只带副作用的模块，在 `main.tsx` 里排第一个 import。
 *
 * ES 模块按书写顺序求值，排第一才能先于其余全部代码（`./app` 的整个导入图）装好——应用模块在顶层求值期
 * 抛错也有人接。装在 `main.tsx` 正文里就晚了：正文要等全部 import 求值完才执行，那之前抛的错还是白屏、
 * 没标题栏、没恢复入口。本模块自己的依赖只有 i18n 和错误抑制窗口，顶层没有会抛的东西。
 */
import { isSuppressed } from "@/lib/error-suppression";
import { installFatalErrorHandlers } from "@/lib/fatal-error-page";

// v0.9.1 需求4：ResizeObserver 回环提示是浏览器对「帧内仍有待送达通知」的
// 良性报告（通知下一帧照常送达，非异常）——尺寸观察类组件（chat-input 高度
// 等比伸缩等）在窗口快速缩放/最大化时可能触发一次，不应炸掉整页错误视图。
const isBenignResizeObserverLoop = (msg: unknown): boolean =>
  typeof msg === "string" && msg.includes("ResizeObserver loop");

// ── 全局错误处理器的层级设计（用户裁决：全局处理器是兜底，优先级低于
//    具体子系统处理器）──
//
// 具体子系统（混合插件运行时等）在注入外部脚本期间"认领"错误——打开抑制
// 窗口 → 全局处理器看到窗口开着就跳过（具体处理器已优雅处理：插件跳过/
// 控制台 warn/ErrorBoundary 拦截）→ 窗口关闭后全局处理器恢复兜底。
// 这不是过滤特定模式（脆弱），而是尊重具体处理器的优先权。

installFatalErrorHandlers(window, { isSuppressed, isBenign: isBenignResizeObserverLoop });
