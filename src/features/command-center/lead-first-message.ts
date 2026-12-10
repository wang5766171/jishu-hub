/**
 * 「发起任务的第一句话」的投影（2026-12-10 第四个测试包反馈第 4 条，用户：「会话发布任务，一开始用户的
 * 消息没有渲染，agent输出到出方案阶段用户消息才出现」）。
 *
 * 那句话是**引擎替人发的**（`send_message_as`，`rust:command_center/lifecycle.rs` 的
 * `open_lead_conversation`）：界面的乐观气泡只认界面发送（`send_message`），引擎发送的直播不带
 * `pendingUserMessage`；主智能体的会话页又要拿到真实会话号才挂载（lead-conversation.tsx 的轮询），
 * 而这一轮的事件按临时键发。结果就是：第一轮里人看不见自己那句话。
 *
 * 做法：发起成功那一刻把那句话记在这里（唯一写点是 `use-command-center` 的 `startTaskFromConversation`，
 * 与后端 `lead_first_message` 同一条回落规则）；主智能体的会话页签（lead-conversation.tsx）把它画在
 * 最上面，直到页面自己读到的消息里出现了这句话（会话消息缓存是页面读盘的唯一入口）——或者第一句根本
 * 没发出去（`talk_failed`）——就把投影摘掉。摘掉之后会话里只剩页面从磁盘读出来的那一份，只出现一次。
 *
 * 与 `command-center-view.ts` 同一种模块级状态的写法：写点集中、消费方用 hook 只读。
 */
import { useSyncExternalStore } from "react";

const pending = new Map<string, string>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 发起成功后记下那句话（与后端 `lead_first_message` 同一条回落：firstMessage 有字用它，否则 goal）。 */
export function setPendingLeadFirstMessage(taskId: string, text: string): void {
  pending.set(taskId, text);
  emit();
}

/** 投影摘掉（页面读到了它 / 这句没发出去）。本来就没有就什么都不做。 */
export function clearPendingLeadFirstMessage(taskId: string): void {
  if (pending.delete(taskId)) emit();
}

export function getPendingLeadFirstMessage(taskId: string): string | null {
  return pending.get(taskId) ?? null;
}

export function usePendingLeadFirstMessage(taskId: string): string | null {
  return useSyncExternalStore(
    subscribe,
    () => getPendingLeadFirstMessage(taskId),
    () => null,
  );
}

/** 测试复位。 */
export function resetLeadFirstMessageForTests(): void {
  pending.clear();
  emit();
}
