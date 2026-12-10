/**
 * 引导消息的投影/插入点纯逻辑（需求9 抽出——此前三处各抄一份，语义漂移）。
 *
 * - `sanitizeSteerSplits`：流内引导注入点（steerSplits）的合法性过滤。
 *   事件管线提交（event-pipeline）、停止本地提交（chat-page onAbort）、
 *   直播渲染（streaming-message）三处共用，防双标。
 * - `steerPlaceholderItems`：待发送引导区的占位投影（队列的派生，
 *   SteerCoordinator 单一真源）。
 */

import type { SteerCoordinator, SteerQueueItem } from "./steer-coordinator";

/**
 * 注入点合法性过滤：去重、升序，只留落在内容范围内的下标。
 * 下标 0 = 引导在第一条内容之前送达（发出消息后紧接着点引导）；
 * 下标 === contentLength = 引导在当前内容**末尾**之后送达（v0.10.1 需求9：
 * pi 在消息边界注入——思考/正文一条消息刚结束、下一条还没开始时
 * steer_injected 已到。此刻的注入点是合法的：随后到达的内容都排在引导
 * 之后。旧过滤 `idx < contentLength` 把它连同引导一起丢掉——直播里
 * 引导隐身到下一块内容到达（#8 思考时不显示的窗口），这一轮就此结束/
 * 停止时提交里也没有这条引导（#6 消失）。注入点只会 ≤ 当时、≤ 现在的
 * content.length（内容单调增长、注入点按到达序递增），越界仍丢弃。
 */
export function sanitizeSteerSplits(splits: number[], contentLength: number): number[] {
  return Array.from(new Set(splits))
    .filter((idx) => idx === 0 || (idx > 0 && idx <= contentLength))
    .sort((a, b) => a - b);
}

/** chat-page 占位投影的输入快照（SessionStreamState 的相关字段）。 */
export interface SteerPlaceholderStreamSnapshot {
  resolvedId?: string | null;
  steerTexts?: readonly string[];
}

/**
 * 待发送引导区的占位列表（数据面；呈现样式在 chat-page）。
 *
 * v0.10.1 需求9：不再按「已注入数」（steerTexts.length）切片。注入即消费
 * （steer_injected 到达时 consumeInjected 已把该条从队列删掉），队列里
 * 剩下的都是**还没注入**的条目，切片会把它们也藏掉——p2 实测注入引导甲
 * 后引导乙的占位当场消失（「两条只显示一条」的显示面根因）。
 *
 * 键选取：队列登记在界面当时的会话键下；会话 id 解析后队列已随
 * moveKey 搬到真实 id——界面键下没有队列而流已带 resolvedId 时读真实 id。
 */
export function steerPlaceholderItems(
  coordinator: Pick<SteerCoordinator, "queueOf" | "isEmpty">,
  selectedSession: string | null | undefined,
  currentStream: SteerPlaceholderStreamSnapshot | null | undefined,
): readonly SteerQueueItem[] {
  if (!selectedSession || selectedSession === "new") return [];
  const queueKey =
    coordinator.isEmpty(selectedSession) && currentStream?.resolvedId
      ? currentStream.resolvedId
      : selectedSession;
  return coordinator.queueOf(queueKey);
}
