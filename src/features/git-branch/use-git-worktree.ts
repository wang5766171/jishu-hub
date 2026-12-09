/**
 * v0.10.1 需求2：git 浮层「Worktree」一栏的数据层。
 *
 * - 结果按（项目，智能体，会话）在模块级共享：同一个会话的几个标签看到同一份。
 * - 什么时候重新问：首次挂载、换了会话或智能体、浮层打开、打开开关或停用并清理之后。
 * - 没有项目目录、或没有智能体时不问（徽标本来就不画，这一栏也不画）。
 * - 读失败按「还没有答案」处理，原因给浮层；不替它猜「在不在工作树里」——徽标等有了答案再画，
 *   不然工作树里的会话会先闪一下主目录的分支。
 */
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { fetchGitWorktreeInfo } from "./api";
import type { GitWorktreeInfo } from "./types";

type Status = "loading" | "ready" | "error";

interface Entry {
  status: Status;
  /** 后端回 null（不是 git 项目 / 这家智能体不支持）也是「有答案」。 */
  info: GitWorktreeInfo | null;
  error: string | null;
}

const LOADING_ENTRY: Entry = { status: "loading", info: null, error: null };
const cache = new Map<string, Entry>();
const listeners = new Set<() => void>();
const inflight = new Map<string, Promise<void>>();

/** 后端给的东西像不像这一栏的答案。 */
function isGitWorktreeInfo(value: unknown): value is GitWorktreeInfo {
  if (!value || typeof value !== "object") return false;
  const info = value as Partial<GitWorktreeInfo>;
  return "active" in info && "pending" in info;
}

function storeKey(projectPath: string, agentId: string, sessionId: string | null): string {
  return `${projectPath}|${agentId}|${sessionId ?? ""}`;
}

function emit(): void {
  for (const fn of listeners) fn();
}

function setEntry(key: string, entry: Entry): void {
  cache.set(key, entry);
  emit();
}

/** 问一次这一栏的样子；同一个（项目，智能体，会话）同时只跑一个请求。 */
export function refreshGitWorktree(projectPath: string, agentId: string, sessionId: string | null): Promise<void> {
  const key = storeKey(projectPath, agentId, sessionId);
  const running = inflight.get(key);
  if (running) return running;
  const task = fetchGitWorktreeInfo(projectPath, agentId, sessionId)
    .then((info) => {
      setEntry(key, {
        status: "ready",
        info: isGitWorktreeInfo(info) ? info : null,
        error: null,
      });
    })
    .catch((error: unknown) => {
      setEntry(key, {
        status: "error",
        info: null,
        error: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, task);
  return task;
}

/** 测试口：清空共享结果。 */
export function resetGitWorktreeStoreForTest(): void {
  cache.clear();
  listeners.clear();
  inflight.clear();
}

export interface GitWorktreeState {
  /** 问过了（有答案，或者问失败了）。没问之前是 false：徽标等它。 */
  ready: boolean;
  /** 这一栏的答案；不是 git 项目 / 这家智能体不支持 / 还没问出来 → null（不画这一栏）。 */
  info: GitWorktreeInfo | null;
  /** 最近一次问失败的原因（问成功后清空）。 */
  readError: string | null;
  refresh: () => Promise<void>;
}

/**
 * `sessionId`：新对话传 null（或临时号）——那一栏给它的是开关；已有的会话传它的会话号。
 */
export function useGitWorktree(
  projectPath: string | null,
  agentId: string | null,
  sessionId: string | null,
): GitWorktreeState {
  const scoped = Boolean(projectPath && agentId);
  const key = projectPath && agentId ? storeKey(projectPath, agentId, sessionId) : null;
  const subscribe = useCallback((fn: () => void) => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);
  const getSnapshot = useCallback(
    () => (key ? (cache.get(key) ?? LOADING_ENTRY) : LOADING_ENTRY),
    [key],
  );
  const entry = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const refresh = useCallback(async () => {
    if (projectPath && agentId) await refreshGitWorktree(projectPath, agentId, sessionId);
  }, [projectPath, agentId, sessionId]);

  // 首次挂载 / 换了会话或智能体：还没有答案、或问失败过 → 问
  useEffect(() => {
    if (!scoped) return;
    void refresh();
  }, [scoped, refresh]);

  // 没有项目目录或智能体：本来就不问，当有答案（空）
  if (!scoped) {
    return { ready: true, info: null, readError: null, refresh };
  }
  return {
    ready: entry.status !== "loading",
    info: entry.info,
    readError: entry.status === "error" ? entry.error : null,
    refresh,
  };
}
