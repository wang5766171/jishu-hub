/**
 * 会话页接入「记忆被写入 → 自动打开对话记忆悬浮窗」（v0.10.0 公司实测反馈轮第 3 条）。
 *
 * 认写入的是 `memory-writes.ts`：消息流里新出现「写记忆成功」的工具调用就登记并请求打开
 * 悬浮窗；右键钉入 / 在钉住页面里手动加一条也算（`notifyPinsChanged(…, "add")`）。
 * 只扫上次扫到之后的消息：重读旧消息不会把老写入再报一遍；换会话从头算。
 * chat-page.tsx 是超线文件，成组的状态与副作用落在这里，页面只拿结果。
 */
import { useEffect, useRef, type RefObject } from "react";
import { requestPanelActivation } from "@/features/session-kernel/shell/panel-activation";
import { DIALOG_MEMORY_PLUGIN_ID } from "@/features/session-kernel/plugins/builtin/dialog-memory";
import type { Message } from "@/types";
import {
  clearMemoryWrites, findMemoryWrites, recordMemoryWrites, recordPinAdded,
} from "./memory-writes";
import { lastAddedPinId, usePinAddedCount } from "./pin-events";

export function useDialogMemoryWrites(
  sessionId: string | null,
  /** 最新消息（ref，不随每条消息重挂）；tick 变了才扫。 */
  messagesRef: RefObject<Message[]>,
  tick: number,
): void {
  const scannedRef = useRef<{ sessionId: string | null; index: number }>({ sessionId: null, index: 0 });
  const seenRef = useRef<Set<string>>(new Set());
  const pinAdded = usePinAddedCount(sessionId);

  // 换会话：上一个会话的「刚写入」不跟过来。
  useEffect(() => {
    clearMemoryWrites(sessionId);
    scannedRef.current = { sessionId, index: 0 };
    seenRef.current = new Set();
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    const messages = messagesRef.current ?? [];
    const from = scannedRef.current.sessionId === sessionId ? scannedRef.current.index : 0;
    const { writes, scannedTo } = findMemoryWrites(messages, from);
    scannedRef.current = { sessionId, index: scannedTo };
    const fresh = writes.filter((write) => !seenRef.current.has(write.key));
    if (fresh.length === 0) return;
    for (const write of fresh) seenRef.current.add(write.key);
    recordMemoryWrites(sessionId, fresh);
    requestPanelActivation(DIALOG_MEMORY_PLUGIN_ID);
    // tick 在依赖里只为触发扫描。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, tick]);

  // 右键钉入 / 手动加一条：悬浮窗弹开、那条标「刚钉入」。
  useEffect(() => {
    if (!sessionId || pinAdded === 0) return;
    recordPinAdded(sessionId, lastAddedPinId());
    requestPanelActivation(DIALOG_MEMORY_PLUGIN_ID);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinAdded]);
}
