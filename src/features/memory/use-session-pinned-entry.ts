/**
 * 会话页接入「钉入」的挂点（v0.10.0 需求1）。
 *
 * chat-page.tsx 是超线文件（DEVELOP_READ §14.3）：这次新增的成组状态与副作用落在这个
 * 钩子里，页面只拿结果去渲染——钉住页面的开合、右键钉入要用的会话上下文。
 *
 * 右键菜单是 window 级 DOM 监听、不在 React 树里，只能从 pin-context 这个模块级
 * 小仓库取当前会话号；「取某一行的可见文字」的回调经 ref 读最新消息，不随每条
 * 消息重挂。
 */
import { useCallback, useEffect, useState, type RefObject } from "react";
import type { Message } from "@/types";
import { rowVisibleText, setPinContext } from "./pin-context";
import { usePinnedPageOpenRequest } from "./pin-events";

export function useSessionPinnedEntry(
  selectedSession: string | null,
  /** selectedSession 是否是新会话占位（此时还没有真实会话号，钉入无处可落）。 */
  isNewSession: boolean,
  messagesRef: RefObject<Message[]>,
) {
  const activeSessionId = selectedSession !== null && !isNewSession ? selectedSession : null;
  const [pinnedPageOpen, setPinnedPageOpen] = useState(false);

  // 换会话即收起钉住页面。
  useEffect(() => {
    setPinnedPageOpen(false);
  }, [selectedSession]);

  useEffect(() => {
    setPinContext({
      sessionId: activeSessionId,
      resolveRowText: (messageIndex) => rowVisibleText(messagesRef.current, messageIndex),
    });
  }, [activeSessionId, messagesRef]);

  // 会话页卸载（切到管理页）后右键菜单不会再出现在消息区：上下文一并清掉。
  useEffect(() => () => setPinContext(null), []);

  const openPinnedPage = useCallback(() => setPinnedPageOpen(true), []);
  const closePinnedPage = useCallback(() => setPinnedPageOpen(false), []);
  // 悬浮窗里的「管理钉住内容」（v0.10.0 公司实测反馈轮第 3 条）：经模块级请求打开钉住页面。
  const openRequest = usePinnedPageOpenRequest();
  useEffect(() => {
    if (openRequest > 0) setPinnedPageOpen(true);
  }, [openRequest]);

  return { pinnedPageOpen, openPinnedPage, closePinnedPage, activeSessionId };
}
