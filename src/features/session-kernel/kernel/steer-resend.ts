/**
 * v0.10.1 需求9：没有终结者的本地收口。
 *
 * turn_complete(Aborted) 是引导收口（重发）的唯一终结者；但有两类停止路径
 * 这一天终结者**永远不会来**：
 *  - 停止时引擎进程已死（abort_chat 返回 process_found=false，v0.9.8 需求19-D
 *    的本地 drop）；
 *  - onAbort 判定 spawn 期 / 预创建空态并本地 drop（chat-page，p4 实测：
 *    follow-up 预创建的空流被当成 spawn 期 drop，之后三个占位挂 20 秒，
 *    重载即消失）。
 * 修前这两路只 drop 流：引导队列无人对账（steer_queue_cleared 不会来）、
 * 无人重发、无人提交——占位永挂。本函数把队列残留 + 暂存重发收拢，
 * 合并成一条真实消息重发（send_message 会重新拉起引擎处理），并把引导
 * 气泡提交进缓存恰一次（send_message 已把它送达后端，回合终结不再重复提交）。
 */

import { streamStore } from "@/hooks/use-stream-store";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";
import { getCachedSessionMessages, setCachedSessionMessages } from "./session-cache";
import { steerCoordinator, type SteerQueueItem } from "./steer-coordinator";

export interface LocalSteerCloseOptions {
  /** 正在查看的会话键（命中才即时刷新消息列表；后台不越权改视图）。 */
  viewedSession?: string | null;
  /** 会话消息列表的即时刷新（chat-page 的 setSessionMessages；缺省只写缓存，
   * 视图等下一次会话读取）。内核不引页面类型（§8.1）：参数由壳层收窄。 */
  onSessionMessages?: (messages: unknown) => void;
  /** 防伪完成守卫的标记（pendingReplyStartedAtRef）；缺省不设——只有
   * chat-page 持有这张表。 */
  markPendingReply?: (sessionId: string) => void;
}

/**
 * 收口给定会话键（同一对话的各身份键）下的引导：暂存重发（pendingResend）
 * 与队列残留一并取走，合并重发；返回是否发生了重发。
 * 顺序 = 暂存重发在前、队列残留在后（各自保持到达序）；同文多条各占一条，
 * 不按文本去重（队列/暂存互斥、条目身份互异，不存在同一条被收两次）。
 */
export function closeSteerQueueOnLocalDrop(
  keys: Array<string | null | undefined>,
  opts: LocalSteerCloseOptions = {},
): boolean {
  const uniqueKeys = [...new Set(keys.filter((k): k is string => Boolean(k)))];
  if (uniqueKeys.length === 0) return false;
  const items: SteerQueueItem[] = [];
  for (const key of uniqueKeys) {
    items.push(...steerCoordinator.takeResend(key));
    items.push(...steerCoordinator.queueOf(key));
  }
  for (const key of uniqueKeys) {
    steerCoordinator.resetAborted(key);
  }
  if (items.length === 0) return false;

  const finalKey = uniqueKeys[0];
  const aliasId = uniqueKeys.find((k) => k !== finalKey);
  const mergedText = items.map((item) => item.text).join("\n\n");
  const context = items[0].context;
  devLog("steer", "本地终结收口：合并重发引导残留", {
    session: finalKey, items: items.length,
  });

  // 与事件管线 Abort 收口的真实重发同一通道：起一条 committedUserMessage 流
  //（send_message 已把消息送达后端，回合终结不得再提交），引导气泡自己
  // 提交进缓存恰一次。
  streamStore.start(finalKey, null, [], { committedUserMessage: true });
  if (aliasId) streamStore.alias(finalKey, aliasId);
  opts.markPendingReply?.(finalKey);
  const base =
    getCachedSessionMessages(finalKey)
    ?? (aliasId ? getCachedSessionMessages(aliasId) : null)
    ?? [];
  const updated = [...base, {
    role: "user" as const,
    content: [{ type: "text" as const, text: mergedText }],
    timestamp: Date.now(),
  }];
  setCachedSessionMessages(finalKey, updated);
  if (aliasId) setCachedSessionMessages(aliasId, updated);
  if (opts.viewedSession === finalKey || (aliasId && opts.viewedSession === aliasId)) {
    opts.onSessionMessages?.(updated);
  }
  void (async () => {
    try {
      await invokeCommand("send_message", {
        agentId: context.agentId,
        projectPath: context.projectPath,
        sessionId: finalKey,
        message: mergedText,
      });
    } catch (err) {
      console.error("Failed to resend steer guides on local termination:", err);
      streamStore.drop(finalKey);
    }
  })();
  return true;
}
