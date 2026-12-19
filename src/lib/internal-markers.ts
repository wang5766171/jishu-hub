// 内部标记（`<JISHU-…>` 配对块）的前端认法。
//
// 标记对与剥离链的单源在后端（`rust:agent/internal_prompts.rs`）：用户消息发给引擎时后面
// 会追加内部块（任务现状块、记忆引导块等），回放读取时由后端剥掉。前端需要认「这段文字的
// 开头是不是内部标记」的消费点登记在这一个模块里（评审遗留第 11 条）——目前只有指挥台
// 会话页一处（lead-conversation.tsx 认「读回来的那句话后面只剩内部块」）。内部标记改名 /
// 换写法时改后端那一处，形状变了这里跟着改、用例钉着。
//
// 形状按现有标记对归纳：`<` + `JISHU-` + 大写字母与连字符组成的名字 + `>`（带属性的
// `<JISHU-LEAD-TURN …>` 不按内部块认——它整轮不给人看，到不了要认它的地方）。

/** 这段文字是不是以内部标记（`<JISHU-…>`）开头（前面可以有空白）。 */
export function startsWithInternalMarker(text: string): boolean {
  return /^<JISHU-[A-Z-]+>/.test(text.trimStart());
}
