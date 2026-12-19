/**
 * 「发起任务的第一句话」的投影（2026-12-10 第四个测试包反馈第 4 条，用户：「会话发布任务，一开始用户的
 * 消息没有渲染，agent输出到出方案阶段用户消息才出现」）。
 *
 * 那句话是**引擎替人发的**（`send_message_as`，`rust:command_center/lifecycle.rs` 的
 * `open_lead_conversation`）：界面的乐观气泡只认界面发送（`send_message`），引擎发送的直播不带
 * `pendingUserMessage`；主智能体的会话页又要拿到真实会话号才挂载（lead-conversation.tsx 的轮询），
 * 而这一轮的事件按临时键发。结果就是：第一轮里人看不见自己那句话。
 *
 * 做法：发起成功那一刻把那句话记在这里（写点只有 `use-command-center` 的两处发起入口：`startTaskFromConversation`，
 * 与后端 `lead_first_message` 同一条回落规则；`createTask` 在看板表单带了整理好的那句话时也记——v0.10.1「出方案
 * 改成一段」起看板发起和会话发起是同一条路）；主智能体的会话页签（lead-conversation.tsx）把它画在
 * 最上面，直到页面自己读到的消息里出现了这句话（会话消息缓存是页面读盘的唯一入口）——或者第一句根本
 * 没发出去（`talk_failed`）——就把投影摘掉。摘掉之后会话里只剩页面从磁盘读出来的那一份，只出现一次。
 *
 * 与 `command-center-view.ts` 同一种模块级状态的写法：写点集中、消费方用 hook 只读。
 */
import { useSyncExternalStore } from "react";

/** 一条投影 = 那句话 + 这次发起起的直播编号（看板表单那条路没有前端直播，编号是 null）。 */
interface PendingLeadFirstMessage {
  text: string;
  liveId: string | null;
}

const pending = new Map<string, PendingLeadFirstMessage>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 发起成功后记下那句话（与后端 `lead_first_message` 同一条回落：firstMessage 有字用它，否则 goal）。
 *  `liveId`（v0.10.2 需求2 第 3 件）：在会话里发起的那条路，前端按普通发送起了直播——任务的会话栏
 *  挂上来时按它接直播（当前会话切到它、让位也按它查）；看板表单发起没有，不给。 */
export function setPendingLeadFirstMessage(taskId: string, text: string, liveId?: string): void {
  pending.set(taskId, { text, liveId: liveId ?? null });
  emit();
}

/** 投影摘掉（页面读到了它 / 这句没发出去）。本来就没有就什么都不做。 */
export function clearPendingLeadFirstMessage(taskId: string): void {
  if (pending.delete(taskId)) emit();
}

export function getPendingLeadFirstMessage(taskId: string): string | null {
  return pending.get(taskId)?.text ?? null;
}

/** 这条投影带的直播编号（没有 → null；投影摘掉也回到 null）。 */
export function getPendingLeadLiveId(taskId: string): string | null {
  return pending.get(taskId)?.liveId ?? null;
}

export function usePendingLeadFirstMessage(taskId: string): string | null {
  return useSyncExternalStore(
    subscribe,
    () => getPendingLeadFirstMessage(taskId),
    () => null,
  );
}

export function usePendingLeadLiveId(taskId: string): string | null {
  return useSyncExternalStore(
    subscribe,
    () => getPendingLeadLiveId(taskId),
    () => null,
  );
}

/**
 * 发起中的那句话（2026-12-10 真机核对：发起页按回车之后，任务在档案里一出现主区就换成「详情读取中」的骨架，
 * 要等后端把主智能体的会话开起来（量到 8 秒多）详情才到——这一段里发起页已经卸掉，页面上看不到这句话）。
 * 按回车那一刻记下，主区在详情读出来之前一直画着它；任务的详情到了（主智能体的会话页挂上来、
 * 接着画它自己那一份）就摘。建失败也摘，那句话回输入框。
 */
let launching: { text: string; goal: string; taskId: string | null; liveId: string | null } | null = null;

/**
 * 按回车那一刻：记下那句话。`text` 是画出来的那一份（和发给主智能体的整句一致）；`goal` 是人打的那一句
 * （任务号还没回来的时候，主区靠它认「正在看的这个任务就是发起的那个」）；`liveId` 是这一条发起起的直播的
 * 编号（v0.10.2 需求2 第 3 件）——后台起主智能体那一轮要用它，任务的会话栏挂上来也按它接直播。
 */
export function beginLaunch(text: string, goal: string, liveId?: string): void {
  launching = { text, goal, taskId: null, liveId: liveId ?? null };
  emit();
}

/** 后端把任务建出来了：记下任务号（详情读到那一刻才摘）。 */
export function bindLaunchTask(taskId: string): void {
  if (launching === null) return;
  launching = { ...launching, taskId };
  emit();
}

/**
 * 任务还没建出来时标题栏先写的任务名：和后端给任务起名是同一条规则（目标的第一行，超过 40 个字截到
 * 39 个再加省略号），建出来换成任务自己的名字时字不变。
 */
export function launchTitleOf(goal: string): string {
  const first = (goal.split(/\r?\n/)[0] ?? "").trim();
  const chars = Array.from(first);
  return chars.length > 40 ? `${chars.slice(0, 39).join("")}…` : first;
}

/** 摘掉发起中的那句话。本来就没有就什么都不做。 */
export function clearLaunch(): void {
  if (launching === null) return;
  launching = null;
  emit();
}

/** 主区用：发起中的那句话、人打的那一句、它属于哪个任务（任务号还没回来是 null）、这一次发起起的直播的编号。 */
export function getLaunching(): { text: string; goal: string; taskId: string | null; liveId: string | null } | null {
  return launching;
}

export function useLaunching(): { text: string; goal: string; taskId: string | null; liveId: string | null } | null {
  return useSyncExternalStore(subscribe, () => launching, () => null);
}

/** 测试复位。 */
export function resetLeadFirstMessageForTests(): void {
  pending.clear();
  launching = null;
  emit();
}
