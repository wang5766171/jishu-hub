/**
 * 「需要你处理」的角标（v0.10.3 需求2 后半）——右侧栏「需要你处理」面板去掉后，
 * 有等你的事时角标亮、点进去直接落到那个任务的主会话；条数从任务详情算
 * （[`deriveAttentionItems`]，与原来面板的清单同一份算法）。
 */
import { useCommandCenter } from "./use-command-center";
import { deriveAttentionItems } from "./attention-items";

/** 当前选中的任务有几件要处理的事（0 = 没选任务或没有）。角标据此亮 / 灭。 */
export function useAttentionCount(): number {
  const cc = useCommandCenter();
  const detail = cc.detail;
  if (!detail) return 0;
  return deriveAttentionItems(detail, Date.now()).length;
}
