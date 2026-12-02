/**
 * v0.10.0 需求7：关闭窗口 / 托盘 / 退出的后端调用。命令名与参数名（camelCase）以后端
 * `src-tauri/src/commands/window_lifecycle.rs` 为准。
 */
import { invokeCommand } from "@/hooks/use-invoke";

/** 关闭窗口时的行为：ask = 每次问；tray = 最小化到托盘；quit = 直接退出。 */
export type CloseBehavior = "ask" | "tray" | "quit";

export function getCloseBehavior(): Promise<CloseBehavior> {
  return invokeCommand<CloseBehavior>("window_close_behavior_get");
}

export function setCloseBehavior(behavior: CloseBehavior): Promise<CloseBehavior> {
  return invokeCommand<CloseBehavior>("window_close_behavior_set", { behavior });
}

/** 首次关闭弹窗里的选择；`remember` = 记住，以后不再问。 */
export function resolveCloseRequest(choice: "tray" | "quit", remember: boolean): Promise<void> {
  return invokeCommand<void>("resolve_close_request", { choice, remember });
}
