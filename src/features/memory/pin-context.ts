/**
 * 右键钉入需要的「当前会话」上下文（v0.10.0 需求1 §3.5 形态一）。
 *
 * 消息右键菜单是 window 级的 DOM 监听（components/selection-context-menu），拿不到
 * React 树里的会话状态；会话页挂载 / 切换会话时把当前会话号（和「取某一行的可见
 * 文字」的回调）放进这个模块级的小仓库，菜单从这里取。纯内存、不持久化。
 *
 * 整条消息的文字不从 DOM 上扒（工具卡、按钮的文字会混进来）：会话页用
 * rowVisibleText 从消息数据里取「用户看得见的文字」——用户消息与助手消息都复用
 * lib/session-search-text 的既有投影，不另写一套剥离。
 */
import type { Message } from "@/types";
import { buildSessionRows } from "@/features/session-kernel/view-model";
import { markdownVisibleText, userVisibleText } from "@/lib/session-search-text";

/** 取某一行（以行首消息下标标识）的用户可见文字；取不到（如流式中的消息）返回 null。 */
export type RowTextResolver = (messageIndex: number) => string | null;

export interface PinContext {
  /** 当前会话号；null = 没有打开会话。 */
  sessionId: string | null;
  /** 整条消息钉入时取文字用；缺省时菜单只给「复制」不给「钉入整条消息」。 */
  resolveRowText?: RowTextResolver;
}

let context: PinContext = { sessionId: null };

export function setPinContext(next: PinContext | null): void {
  context = next ?? { sessionId: null };
}

export function getPinContext(): PinContext {
  return context;
}

/**
 * 一行（行首消息下标 = 消息行 DOM 上的 data-message-index）的用户可见文字。
 * 行的划分取自统一视图模型（助手组多消息一行、纯工具结果的 user 消息并入前一组）：
 * 用户消息取可见正文，助手消息取 Markdown 渲染后看得见的文字。整行没有文字返回 null。
 */
export function rowVisibleText(messages: Message[], messageIndex: number): string | null {
  if (!Array.isArray(messages) || messageIndex < 0 || messageIndex >= messages.length) return null;
  const row = buildSessionRows(messages).find((candidate) => candidate.messageIndices[0] === messageIndex);
  if (!row) return null;
  const parts: string[] = [];
  for (const index of row.messageIndices) {
    const message = messages[index];
    if (!message) continue;
    for (const block of message.content) {
      if (block.type !== "text" || typeof block.text !== "string") continue;
      const visible = message.role === "user" ? userVisibleText(block.text) : markdownVisibleText(block.text);
      if (visible.trim()) parts.push(visible.trim());
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

/** 来源消息号 = 「会话号 + 消息下标」（后端按它判重，不按内容哈希）。 */
export function buildOriginMessageId(sessionId: string, messageIndex: number): string {
  return `${sessionId}:${messageIndex}`;
}

/** 从来源消息号里取出消息下标（不是这个形状时返回 null）。 */
export function parseOriginMessageIndex(originMessageId: string | null | undefined): number | null {
  if (!originMessageId) return null;
  const separator = originMessageId.lastIndexOf(":");
  if (separator < 0) return null;
  const index = Number.parseInt(originMessageId.slice(separator + 1), 10);
  return Number.isInteger(index) && index >= 0 ? index : null;
}
