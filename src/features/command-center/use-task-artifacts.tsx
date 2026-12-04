/**
 * 产物页签的数据（v0.10.0 公司实测反馈轮第 13 条）：进产物模式 / 换任务时立刻读一次；任务有新进展
 * （时间线条数变了）自动重读——事件一个接一个来时只跟最后一次；「刷新」按钮再读一次。
 *
 * 读的是「每个步骤会话里的工具调用」，算成产物列表在 `task-artifacts.ts`（规则只有会话页产物中心
 * 那一份）。换任务时上一次的结果不留给新任务。
 *
 * 一份读取两处用（`TaskArtifactsProvider`）：看板上的产物区，和右侧栏里的产物中心（会话页那一个面板，
 * 用户 2026-12-04：「应该将会话的产物中心引进来进行使用，不要单独实现」）。
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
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

const NO_ARTIFACTS: TaskArtifactsState = { groups: [], loading: false, error: null, reload: () => {} };

/**
 * `active`：现在有没有地方看得到这批产物（看板上的产物区、右侧栏里的产物中心）。看不到就不读——
 * 读一次要把每个步骤的会话都过一遍，而时间线每多一条都会重读；「会话」页签里两样都不显示。
 * 不读的时候上一次的结果留着，等再看得到时重读。
 */
export function useTaskArtifacts(detail: TaskDetail | null, active = true): TaskArtifactsState {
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
    if (!taskId || !active) return;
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
      // 请求还在路上就关掉了 / 换任务了：下面的 finally 不会走到「读完了」那一支，这里把「在读」收掉。
      setLoading(false);
    };
  }, [taskId, tick, nonce, active]);

  const groups = useMemo(
    () => (detail && result && result.taskId === detail.task.id ? groupArtifacts(detail, result.calls) : []),
    [detail, result],
  );
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { groups, loading: loading && (result === null || result.taskId !== taskId), error, reload };
}

const TaskArtifactsContext = createContext<TaskArtifactsState>(NO_ARTIFACTS);

/** 当前任务的产物读一次，给下面所有地方用（看板的产物区、右侧栏里的产物中心）。`active` 见 [`useTaskArtifacts`]。 */
export function TaskArtifactsProvider({
  detail,
  active = true,
  children,
}: {
  detail: TaskDetail | null;
  active?: boolean;
  children: ReactNode;
}) {
  const value = useTaskArtifacts(detail, active);
  return <TaskArtifactsContext.Provider value={value}>{children}</TaskArtifactsContext.Provider>;
}

export function useTaskArtifactsContext(): TaskArtifactsState {
  return useContext(TaskArtifactsContext);
}

/** 看板上这批产物归谁的记号（产物中心按它分开记预览和标签：换任务 = 换了一批产物）。 */
export function taskArtifactOwner(taskId: string): string {
  return `task:${taskId}`;
}

/** 右侧栏里的产物中心该列的文件：这个任务所有步骤的产物摊平（同一个文件只留一个，按产出先后）。 */
export function taskArtifactFiles(groups: ArtifactBatch[]): string[] {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const group of groups) {
    for (const entry of group.steps) {
      for (const file of entry.files) {
        const key = file.file.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        files.push(file.file);
      }
    }
  }
  return files;
}
