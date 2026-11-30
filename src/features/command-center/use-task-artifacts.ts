/**
 * 产物页签的数据（v0.10.0 公司实测反馈轮第 13 条）：进产物模式 / 换任务时立刻读一次；任务有新进展
 * （时间线条数变了）自动重读——事件一个接一个来时只跟最后一次；「刷新」按钮再读一次。
 *
 * 读的是「每个步骤会话里的工具调用」，算成产物列表在 `task-artifacts.ts`（规则只有会话页产物中心
 * 那一份）。换任务时上一次的结果不留给新任务。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCommandCenterArtifacts } from "./api";
import { groupArtifacts, type ArtifactBatch } from "./task-artifacts";
import type { StepToolCalls, TaskDetail } from "./types";

/** 事件连着来时隔多久再读（毫秒）。 */
export const RELOAD_DELAY_MS = 800;

export interface TaskArtifactsState {
  groups: ArtifactBatch[];
  /** 这个任务还没读到过的时候（之后的重读不打扰）。 */
  loading: boolean;
  error: string | null;
  reload: () => void;
}

export function useTaskArtifacts(detail: TaskDetail | null): TaskArtifactsState {
  const taskId = detail?.task.id ?? null;
  const tick = detail?.events.length ?? 0;
  const [result, setResult] = useState<{ taskId: string; calls: StepToolCalls[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const seqRef = useRef(0);
  // 上一次读的是哪个任务：换了任务（含刚进来）立刻读，同一个任务的重读才等事件落定。
  const lastTaskRef = useRef<string | null>(null);

  useEffect(() => {
    if (!taskId) {
      setResult(null);
      return;
    }
    let cancelled = false;
    const seq = ++seqRef.current;
    const delay = lastTaskRef.current === taskId ? RELOAD_DELAY_MS : 0;
    lastTaskRef.current = taskId;
    setLoading(true);
    const timer = window.setTimeout(() => {
      getCommandCenterArtifacts(taskId)
        .then((calls) => {
          if (cancelled || seq !== seqRef.current) return;
          setResult({ taskId, calls });
          setError(null);
        })
        .catch((e) => {
          if (cancelled || seq !== seqRef.current) return;
          setError(String(e));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [taskId, tick, nonce]);

  const groups = useMemo(
    () => (detail && result && result.taskId === detail.task.id ? groupArtifacts(detail, result.calls) : []),
    [detail, result],
  );
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { groups, loading: loading && (result === null || result.taskId !== taskId), error, reload };
}
