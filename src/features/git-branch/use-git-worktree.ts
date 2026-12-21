/**
 * v0.10.1 需求2：git 浮层「Worktree」一栏的数据层。
 *
 * - 结果按（项目，智能体，会话）在模块级共享：同一个会话的几个标签看到同一份。
 * - 什么时候重新问：首次挂载、换了会话或智能体、浮层打开、打开开关或停用并清理之后。
 * - 没有项目目录、或没有智能体时不问（徽标本来就不画，这一栏也不画）。
 * - 读失败按「还没有答案」处理，原因给浮层；不替它猜「在不在工作树里」——徽标等有了答案再画，
 *   不然工作树里的会话会先闪一下主目录的分支。
 * - 两种「再问一次」（v0.10.2 需求16 批次02）：普通的重问（浮层打开、挂载）照旧「同一个同时只问一次」；
 *   改动之后的那一次（切换 / 新建 / 拉取 / 开关 / 进入 / 清理 / 停用之后，[`rereadGitWorktree`]）不跟已经在
 *   路上的那一次共用——它读的是改动之前的样子（并上去，徽标就停在旧分支）。在途的那次回来之后接着再读一次，
 *   调用方拿到的是补读那一次；在途那次的结果已知是旧的，不写。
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
/** 在途期间又要过重读的键：在途的回来之后接着再读一次。 */
const again = new Set<string>();
/** 等补读的调用方：补读链走完时落定。 */
const trailing = new Map<string, { promise: Promise<void>; resolve: () => void }>();

/** 后端给的东西像不像这一栏的答案。 */
function isGitWorktreeInfo(value: unknown): value is GitWorktreeInfo {
  if (!value || typeof value !== "object") return false;
  const info = value as Partial<GitWorktreeInfo>;
  return "mode" in info && "trees" in info;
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

/** 起一次读；它回来时只有在途期间没人又要过，结果才写进去（要过的话补读会写更新的）。 */
function startRead(key: string, projectPath: string, agentId: string, sessionId: string | null): void {
  const writable = () => !again.has(key);
  const task: Promise<void> = fetchGitWorktreeInfo(projectPath, agentId, sessionId)
    .then((info) => {
      if (writable()) {
        setEntry(key, {
          status: "ready",
          info: isGitWorktreeInfo(info) ? info : null,
          error: null,
        });
      }
    })
    .catch((error: unknown) => {
      if (writable()) {
        setEntry(key, {
          status: "error",
          info: null,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })
    .finally(() => {
      if (inflight.get(key) === task) inflight.delete(key);
      if (again.delete(key)) {
        startRead(key, projectPath, agentId, sessionId);
      } else {
        const wait = trailing.get(key);
        trailing.delete(key);
        wait?.resolve();
      }
    });
  inflight.set(key, task);
}

/** 问一次这一栏的样子；同一个（项目，智能体，会话）同时只跑一个请求。 */
export function refreshGitWorktree(projectPath: string, agentId: string, sessionId: string | null): Promise<void> {
  const key = storeKey(projectPath, agentId, sessionId);
  const running = inflight.get(key);
  if (running) return running;
  startRead(key, projectPath, agentId, sessionId);
  return inflight.get(key) ?? Promise.resolve();
}

/**
 * 改动之后的那一次重问。已经有请求在路上时不并到它身上（它读的是改动之前的样子）——记一笔，在途的回来
 * 之后接着再读一次；返回的 Promise 等这一次补读，调用方拿到的一定是改动之后的。
 */
export function rereadGitWorktree(projectPath: string, agentId: string, sessionId: string | null): Promise<void> {
  const key = storeKey(projectPath, agentId, sessionId);
  if (!inflight.has(key)) return refreshGitWorktree(projectPath, agentId, sessionId);
  again.add(key);
  let wait = trailing.get(key);
  if (!wait) {
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    wait = { promise, resolve };
    trailing.set(key, wait);
  }
  return wait.promise;
}

/** 测试口：清空共享结果。 */
export function resetGitWorktreeStoreForTest(): void {
  cache.clear();
  listeners.clear();
  inflight.clear();
  again.clear();
  trailing.clear();
}

export interface GitWorktreeState {
  /** 问过了（有答案，或者问失败了）。没问之前是 false：徽标等它。 */
  ready: boolean;
  /** 这一栏的答案；不是 git 项目 / 这家智能体不支持 / 还没问出来 → null（不画这一栏）。 */
  info: GitWorktreeInfo | null;
  /** 最近一次问失败的原因（问成功后清空）。 */
  readError: string | null;
  /** 普通的重问（同一个同时只问一次）。 */
  refresh: () => Promise<void>;
  /** 改动之后的那一次（不跟已经在路上的那一次共用）。 */
  reread: () => Promise<void>;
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
  const reread = useCallback(async () => {
    if (projectPath && agentId) await rereadGitWorktree(projectPath, agentId, sessionId);
  }, [projectPath, agentId, sessionId]);

  // 首次挂载 / 换了会话或智能体：还没有答案、或问失败过 → 问
  useEffect(() => {
    if (!scoped) return;
    void refresh();
  }, [scoped, refresh]);

  // 没有项目目录或智能体：本来就不问，当有答案（空）
  if (!scoped) {
    return { ready: true, info: null, readError: null, refresh, reread };
  }
  return {
    ready: entry.status !== "loading",
    info: entry.info,
    readError: entry.status === "error" ? entry.error : null,
    refresh,
    reread,
  };
}
