/**
 * 某一步的执行历史（v0.10.1 需求6 H12）：换人重做过才有——就是这一步的聚合会话，每一段是一次执行
 * （谁、起止、怎么收场的、产出摘要；只增不改）。没换过人的步骤没有，这里回 null。
 *
 * 后端按步骤号查一次 SQLite；步骤状态变了（`version` 变了）再问一次。结果按步骤号记在内存里，
 * 同一步在步骤卡、方案卡片、任务弹窗里同时出现时只问一次。
 */
import { useEffect, useState } from "react";
import { getStepHandoff } from "./api";
import type { HandoffSession } from "./types";

const cache = new Map<string, HandoffSession | null>();
const inflight = new Map<string, Promise<HandoffSession | null>>();

function fetchStep(stepId: string): Promise<HandoffSession | null> {
  const pending = inflight.get(stepId);
  if (pending) return pending;
  const request = getStepHandoff(stepId)
    .then((found) => {
      cache.set(stepId, found);
      return found;
    })
    .catch(() => null)
    .finally(() => {
      inflight.delete(stepId);
    });
  inflight.set(stepId, request);
  return request;
}

/** 刚换过执行者：把记着的那一份作废，下一次挂载重问。 */
export function forgetStepHandoff(stepId: string): void {
  cache.delete(stepId);
}

export function useStepHandoff(
  stepId: string,
  version?: string | number | null,
): HandoffSession | null {
  const [state, setState] = useState<HandoffSession | null>(() => cache.get(stepId) ?? null);
  useEffect(() => {
    let cancelled = false;
    void fetchStep(stepId).then((found) => {
      if (cancelled) return;
      setState((previous) => (previous === found ? previous : found));
    });
    return () => {
      cancelled = true;
    };
    // version：步骤状态变了就重问（见文件头）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stepId, version]);
  return state;
}

/** 这一步第几次执行（= 聚合会话里的分段数）；没换过人 → 1。 */
export function attemptCount(handoff: HandoffSession | null): number {
  return handoff && handoff.segments.length > 1 ? handoff.segments.length : 1;
}

/** 没换过人时不显示「第几次」之类的东西（行为和以前完全一样，E44）。 */
export function hasExecutionHistory(handoff: HandoffSession | null): boolean {
  return Boolean(handoff && handoff.segments.length > 1);
}
