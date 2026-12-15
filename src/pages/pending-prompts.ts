/**
 * 页面卸掉再回来时，把引擎还在等着的提问 / 审批放回页面的队列。
 *
 * 等回答的卡原先只活在页面自己的 state 里（事件到了才入队）。人切到别的页面——页面整个卸掉——再回来，
 * 队列没了，可引擎还在等那一个回答：会话一直显示处理中，消息里只剩一张只读的「（未回答）」卡，谁也答不了。
 * 后端把发往页面的提问 / 审批记在登记簿里（`chat_pending_prompts`），页面打开一个会话时问一次，照直播那条路
 * 把它们画回成活卡。
 */
import type { NormalizedEvent } from "@/types";
import { interactionRequestFromEvent } from "@/lib/conversation-interaction";
import type { PendingChatApproval, PendingChatInteraction } from "@/pages/chat-page-utils";

/** 后端登记簿里的一条：和当初发给页面的事件同一个形状。 */
export interface RestoredPrompt {
  agent_id: string;
  session_id: string;
  event: NormalizedEvent;
}

/**
 * 把后端答的挂着的请求并进页面的两个队列。同一个请求号已经在队列里的不动——页面在场上时直播的事件
 * 先到过（刚切回这个会话、登记簿里那一条和事件是同一条），以队列里已有的为准。
 */
export function mergeRestoredPrompts(
  restored: readonly RestoredPrompt[] | null | undefined,
  current: { interactions: readonly PendingChatInteraction[]; approvals: readonly PendingChatApproval[] },
): { interactions: PendingChatInteraction[]; approvals: PendingChatApproval[] } {
  const interactions = [...current.interactions];
  const approvals = [...current.approvals];
  for (const item of restored ?? []) {
    const event = item?.event as NormalizedEvent | undefined;
    if (!event || !item.session_id) continue;
    if (event.kind === "interaction_request") {
      const request = interactionRequestFromEvent(event);
      const exists = interactions.some(
        (pending) => pending.sessionId === item.session_id && pending.request.requestId === request.requestId,
      );
      if (!exists) {
        interactions.push({ agentId: item.agent_id, sessionId: item.session_id, request });
      }
    } else if (event.kind === "approval_request") {
      const exists = approvals.some(
        (pending) => pending.sessionId === item.session_id && pending.requestId === event.request_id,
      );
      if (!exists) {
        approvals.push({
          sessionId: item.session_id,
          requestId: event.request_id,
          approvalKind: event.approval_kind,
          payload: event.payload,
        });
      }
    }
  }
  return { interactions, approvals };
}
