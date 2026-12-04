/**
 * 只在直播期间存在的阶段分隔线（v0.10.0 需求2 装包后第七轮反馈第 2 条，用户：「一开始分配阶段用户啥也
 * 看不到，应该在会话页面直接流式输出」）。
 *
 * 出方案的轮次一开头，后端先发一条阶段分隔线「正在出方案…」：分派者不出思考、不调工具时，直播区靠它
 * 起流、有一行在动。它不是消息内容，也**不进直播的内容数组**——那个数组的下标被「人在回合里补的话」
 * 「交互插入点」引用着，多一块就全偏一位；流状态上单列一个直播提示（`liveDivider`），直播区画它，
 * 回合一结束随流撤掉，刷新重读磁盘也不会有它。别的分隔线（上下文压缩、失败）是消息内容，照旧。
 */

/** 出方案轮次开头那条分隔线的阶段名。与 Rust `command_center/talk.rs` 的 `PLAN_TURN_PHASE` 是同一个字
 *  （`cross-boundary-contract.test.ts` 钉住）。 */
export const PLAN_TURN_DIVIDER_PHASE = "task_plan";

/** 这条分隔线是不是「只在直播期间存在」的那一种（按阶段名认）。 */
export function isLiveOnlyDividerPhase(phase: string | undefined): boolean {
  return phase === PLAN_TURN_DIVIDER_PHASE;
}
