/**
 * v0.10.0 需求5 第 6 条：git 分支徽标的数据层。
 *
 * - 结果按项目路径在模块级共享（同一个项目的几个会话标签看到同一个分支，一边切了另一边跟着变）；
 *   localStorage 不存——分支是仓库的实时状态，存了只会过期。
 * - 什么时候重新问 git：首次挂载、窗口重新获得焦点（限 2 秒一次）、浮层打开、本会话的回合结束
 *   （智能体自己可能切过分支）。
 * - 读失败（超时、git 报错）留着上一次读到的分支继续显示，错误只在浮层里给人看。
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { isAppWindowActive, subscribeWindowActivity } from "@/features/session-kernel/window-activity";
import { createGitBranch, fetchGitBranchInfo, pullGitBranch, switchGitBranch } from "./api";
import type { GitBranchInfo, GitPullResult } from "./types";

type Status = "loading" | "ready" | "none" | "error";

interface Entry {
  status: Status;
  info: GitBranchInfo | null;
  error: string | null;
  loadedAt: number;
}

const EMPTY_ENTRY: Entry = { status: "loading", info: null, error: null, loadedAt: 0 };
const cache = new Map<string, Entry>();
const listeners = new Set<() => void>();
const inflight = new Map<string, Promise<void>>();

/** 窗口重新获得焦点时的最小间隔（切来切去不该每次都起三个 git 进程）。 */
const FOCUS_REFRESH_MIN_INTERVAL_MS = 2000;
/**
 * 本项目里有回合在跑（别的会话、指挥台后台跑的步骤）时的重读间隔：那边的回合结束没有任何通知到这里，
 * 置灰只能靠重读解除。只在忙的期间读，回到 0 就停（收口批二轮评审 P1-5）。
 */
export const BUSY_REFRESH_INTERVAL_MS = 5000;

function emit(): void {
  for (const fn of listeners) fn();
}

function setEntry(projectPath: string, entry: Entry): void {
  cache.set(projectPath, entry);
  emit();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 后端给的东西像不像一次分支读取的结果（不像就按「不是 git 仓库」处理，不让坏数据画到界面上）。 */
function isGitBranchInfo(value: unknown): value is GitBranchInfo {
  if (!value || typeof value !== "object") return false;
  const info = value as Partial<GitBranchInfo>;
  return typeof info.current === "string" && typeof info.detached === "boolean" && Array.isArray(info.branches);
}

/** 读一次当前分支；同一个项目同时只跑一个请求。 */
export function refreshGitBranch(projectPath: string): Promise<void> {
  const running = inflight.get(projectPath);
  if (running) return running;
  const prev = cache.get(projectPath);
  if (!prev?.info) setEntry(projectPath, { status: "loading", info: null, error: null, loadedAt: prev?.loadedAt ?? 0 });
  const task = fetchGitBranchInfo(projectPath)
    .then((info) => {
      if (isGitBranchInfo(info)) setEntry(projectPath, { status: "ready", info, error: null, loadedAt: Date.now() });
      else setEntry(projectPath, { status: "none", info: null, error: null, loadedAt: Date.now() });
    })
    .catch((error: unknown) => {
      setEntry(projectPath, {
        status: "error",
        info: prev?.info ?? null,
        error: messageOf(error),
        loadedAt: Date.now(),
      });
    })
    .finally(() => {
      inflight.delete(projectPath);
    });
  inflight.set(projectPath, task);
  return task;
}

function refreshIfStale(projectPath: string): void {
  const entry = cache.get(projectPath);
  if (!entry || Date.now() - entry.loadedAt >= FOCUS_REFRESH_MIN_INTERVAL_MS) void refreshGitBranch(projectPath);
}

function applyResult(projectPath: string, info: GitBranchInfo): void {
  if (isGitBranchInfo(info)) setEntry(projectPath, { status: "ready", info, error: null, loadedAt: Date.now() });
}

/** 测试口：清空共享结果。 */
export function resetGitBranchStoreForTest(): void {
  cache.clear();
  listeners.clear();
  inflight.clear();
}

export interface GitBranchState {
  /** 是 git 仓库且读到了分支（没读到、不是仓库、还没读出来 → 不画徽标）。 */
  visible: boolean;
  info: GitBranchInfo | null;
  /** 最近一次读失败的原因（读成功后清空）。 */
  readError: string | null;
  switchBranch: (name: string) => Promise<GitBranchInfo>;
  createBranch: (name: string) => Promise<GitBranchInfo>;
  pull: () => Promise<GitPullResult>;
}

export function useGitBranch(projectPath: string | null, turnActive = false): GitBranchState {
  const subscribe = useCallback((fn: () => void) => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);
  const getSnapshot = useCallback(
    () => (projectPath ? (cache.get(projectPath) ?? EMPTY_ENTRY) : EMPTY_ENTRY),
    [projectPath],
  );
  const entry = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // 首次挂载 / 换了项目：没有结果、读失败过 → 读
  useEffect(() => {
    if (!projectPath) return;
    const current = cache.get(projectPath);
    if (!current?.info || current.status === "error") void refreshGitBranch(projectPath);
  }, [projectPath]);

  // 窗口重新获得焦点：用户可能刚在终端 / 别的工具里切过分支
  useEffect(() => {
    if (!projectPath) return;
    return subscribeWindowActivity(() => {
      if (isAppWindowActive()) refreshIfStale(projectPath);
    });
  }, [projectPath]);

  // 本会话回合结束（由进行中变成结束的那一下）：智能体自己可能切过分支，不受上面的间隔限制
  const activeRef = useRef(turnActive);
  useEffect(() => {
    const wasActive = activeRef.current;
    activeRef.current = turnActive;
    if (projectPath && wasActive && !turnActive) void refreshGitBranch(projectPath);
  }, [turnActive, projectPath]);

  // 本项目里有回合在跑：那边的回合结束时不会通知到这里（不是本会话），忙的期间定时重读，回到 0 就不再读
  const projectBusy = (entry.info?.running_turns ?? 0) > 0;
  useEffect(() => {
    if (!projectPath || !projectBusy) return;
    const timer = setInterval(() => {
      if (isAppWindowActive()) void refreshGitBranch(projectPath);
    }, BUSY_REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [projectPath, projectBusy]);

  const switchBranch = useCallback(
    async (name: string) => {
      const info = await switchGitBranch(projectPath ?? "", name);
      if (projectPath) applyResult(projectPath, info);
      return info;
    },
    [projectPath],
  );
  const createBranch = useCallback(
    async (name: string) => {
      const info = await createGitBranch(projectPath ?? "", name);
      if (projectPath) applyResult(projectPath, info);
      return info;
    },
    [projectPath],
  );
  const pull = useCallback(async () => {
    const result = await pullGitBranch(projectPath ?? "");
    if (projectPath) applyResult(projectPath, result);
    return result;
  }, [projectPath]);

  return {
    visible: entry.info !== null,
    info: entry.info,
    readError: entry.status === "error" ? entry.error : null,
    switchBranch,
    createBranch,
    pull,
  };
}
