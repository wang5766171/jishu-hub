/**
 * 会话头右上角只读的模型名读哪一个值（公司体验反馈第 2 条的更正：显示的是**正在回答的模型**）。
 *
 * - 回合进行中：读流上记的——引擎在每条助手消息开始时报的渠道 / 模型（事件 `reply_model`）；
 * - 空闲：读这个会话最后一条带模型的助手回复（直播收口时从流上写进去的，或从会话文件读出来的）；
 * - 这个会话还一条回复都没有（新会话）：读输入框模型菜单此刻选的——那正是下一条回复会用的。
 *
 * 所以在输入框里换了模型但还没发出去，名字不变；发了、这一轮开始回答了才换。
 */
import { useEffect, useState } from "react";
import type { Message, ReplyModel } from "@/types";
import { useSessionStream } from "@/hooks/use-stream-store";
import { getCachedSessionMessages, onCachedSessionMessages } from "@/features/session-kernel/kernel/session-cache";

/** 消息里最后一条带模型的助手回复用的模型；一条都没有（新会话、别家智能体的会话）就是 null。 */
export function lastReplyModel(messages: readonly Message[]): ReplyModel | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role === "assistant" && message.model) {
      return { provider: message.provider ?? "", model: message.model };
    }
  }
  return null;
}

/**
 * 这个模型在界面上的叫法：清单里有就叫清单上的名字（「智谱 AI · glm-5.3-flash」，和输入框的菜单一字不差）；
 * 清单里没有（后来删掉的模型）就只写模型名。`labelFor` 找不到时原样回传值，靠这个认。
 */
export function replyModelLabel(model: ReplyModel | null, labelFor: (value: string) => string): string | null {
  if (!model) return null;
  const value = `${model.provider}/${model.model}`;
  const label = labelFor(value);
  return label === value ? model.model : label;
}

/** 这个会话此刻正在回答 / 最近回答用的模型（见文件头）。 */
export function useReplyModel(sessionId: string | null | undefined): ReplyModel | null {
  const live = useSessionStream(sessionId)?.replyModel ?? null;
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!sessionId) return;
    return onCachedSessionMessages((key) => {
      if (key === sessionId) setTick((tick) => tick + 1);
    });
  }, [sessionId]);
  if (live) return live;
  return lastReplyModel(sessionId ? getCachedSessionMessages(sessionId) ?? [] : []);
}
