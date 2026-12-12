// 「哪些用户消息看得见」——回放正文与侧栏搜索共用的同一条规则。
//
// 放在 chat-core（不放在页面层）：搜索域（use-message-search.ts）与页面层都要读它，
// features/ 不能反过来引用页面层（二轮评审 R3 域 1 的 P2-7）。

import type { Message } from "@/types";

/**
 * 过滤界面上不该显示的用户消息：文本内容为空的 user 消息（纯系统注入残留）。
 *
 * 旧任务流程（conductor，v0.10.0 已随任务实现清除）注入的 [JISHU-TASK: 方法论消息
 * 曾在这里整条隐藏——该兼容分支已按「不做历史兼容」的版本级裁决移除（与 v0.9.5
 * 用户裁决把 [JISHU-PROMT] 配对块 / 旧 <jishu-task-*> 标签的兼容剥离整体移除同一
 * 口径）：旧会话回放露出旧标记属预期。规则与后端聚合会话那份
 * （src-tauri/src/session_handoff/read.rs）同义，靠共享样例对账。
 */
export function filterInvisibleUserMessages(messages: Message[]): Message[] {
  return messages.filter((message) => {
    if (message.role !== "user") return true;
    const hasVisibleContent = message.content.some((block) => {
      if (block.type === "text") return block.text.trim().length > 0;
      return true; // 非文本块（interaction/tool 等）保留
    });
    return hasVisibleContent;
  });
}
