/**
 * v0.9.8 需求23 / 评审修复轮 R2（S-11）：把会话列表里某一个会话的消息换成
 * 给定的一份。
 *
 * 侧栏搜索与摘要读的是列表；列表只在读取时从磁盘读一次（此后只有新会话
 * 第一轮结束才重读）。回合结束时把列表里这一项换成正文那一份，列表里的
 * 消息才跟得上对话。
 *
 * 从 chat-page 内联的更新函数里抽出（此前埋在页面里没有单测）：
 *  - 列表里没有这个会话（新会话的第一轮：重读列表后才加进来）→ 不动，
 *    返回原列表；
 *  - 有 → 只换这一项，其余项保持原引用。
 *
 * v0.10.2 需求10（会话列表局部刷新，第一层）：可选参数 `touchLastActive`。
 * 回合结束收口传 true：这一项除换 messages 外，把最后活跃时间补成现在——
 * 这一行（分组、行尾时间）跟着动，不重读整张清单。不传（新会话重读后同步
 * 消息的那一路）保持原值：磁盘读回的 mtime 本来就是刚刚的，不覆盖。
 * 本地补的时刻与引擎落盘 mtime 一致（pi 的消息事件同步 appendFileSync，
 * 用户消息发出即落盘）；秒级差由下次整表重读对齐。
 */
import type { Message, Session } from "@/types";

export function replaceSessionMessages(
  sessions: Session[] | null,
  sessionId: string,
  messages: Message[],
  options?: { touchLastActive?: boolean },
): Session[] | null {
  if (!sessions?.some((session) => session.id === sessionId)) return sessions;
  const touch = options?.touchLastActive ? { last_active: new Date().toISOString() } : null;
  return sessions.map((session) =>
    session.id === sessionId ? { ...session, messages, ...(touch ?? {}) } : session,
  );
}
