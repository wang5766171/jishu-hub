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

/** 「正在执行」清单里的一项：task = 指挥台里执行中的步骤；session = 有回合在跑的会话。 */
export interface RunningItem {
  kind: "task" | "session";
  title: string;
  detail: string;
}

/** 退出确认弹窗发来的内容。 */
export interface QuitConfirmRequest {
  token: string;
  items: RunningItem[];
  /**
   * 清单里有任务步骤、且指挥台「重启后自动重试」开着（v0.10.0 一页纸批注第 7 条）：这些步骤下次
   * 启动会自动重新执行，弹窗按这个说。老后端不带这个字段 = 按原来的说法。
   */
  stepsAutoResume?: boolean;
}

/** 用户选了「仍然退出」：带上后端给的一次性令牌。 */
export function confirmQuit(token: string): Promise<void> {
  return invokeCommand<void>("confirm_quit", { token });
}

/** 用户选了「继续等待」：这次退出请求作废。 */
export function cancelQuit(token: string): Promise<void> {
  return invokeCommand<void>("cancel_quit", { token });
}
