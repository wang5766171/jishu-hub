/**
 * v0.10.0 需求5 第 6 条：git 分支徽标的数据层。
 *
 * - 结果按「git 在哪个目录里问」在模块级共享（同一个目录的几个会话标签看到同一个分支，一边切了
 *   另一边跟着变）；localStorage 不存——分支是仓库的实时状态，存了只会过期。
 *   v0.10.1 需求2：会话在 hub 建的工作树里跑时，目录是工作树（`worktreePath`），它脚下的分支和主目录
 *   的各是各的；「有几个回合在跑」两边都按项目数（后端照 projectPath 数）。
 * - 什么时候重新问 git：首次挂载、窗口重新获得焦点（限 2 秒一次）、浮层打开、本会话的回合结束
 *   （智能体自己可能切过分支）。
 * - 读失败（超时、git 报错）留着上一次读到的分支继续显示，错误只在浮层里给人看。
 * - 改动与重读的先后（v0.10.2 需求16 批次02）：切换 / 新建 / 拉取的结果直接写进去，并且从那一刻起作废已经
 *   在途的那次重读——它读的是改动之前的分支，晚回来时不写（此前会把刚切过去的分支盖回旧的）。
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
/** 读的序号：每个键只认最后一次起的那次读的结果（改动结果落下时也把序号往前推，作废在途的读）。 */
let readSeq = 0;
const latestRead = new Map<string, number>();

/** 窗口重新获得焦点时的最小间隔（切来切去不该每次都起三个 git 进程）。 */
const FOCUS_REFRESH_MIN_INTERVAL_MS = 2000;
/**
 * 本项目里有回合在跑（别的会话、指挥台后台跑的步骤）时的重读间隔：那边的回合结束没有任何通知到这里，
 * 置灰只能靠重读解除。只在忙的期间读，回到 0 就停（收口批二轮评审 P1-5）。
 */
export const BUSY_REFRESH_INTERVAL_MS = 5000;

/** 结果共享的键：git 在哪个目录里问（工作树里的会话各是各的，项目目录里的会话共用一份）。 */
function storeKey(projectPath: string, worktreePath: string | null): string {
  return worktreePath ?? projectPath;
}

function emit(): void {
  for (const fn of listeners) fn();
}

function setEntry(key: string, entry: Entry): void {
  cache.set(key, entry);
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

/** 起一次读；它回来时还是这个键最后一次起的读，结果才写进去（改动结果落下之后回来的不写）。 */
function startRead(key: string, projectPath: string, worktreePath: string | null): Promise<void> {
  const seq = ++readSeq;
  latestRead.set(key, seq);
  const task: Promise<void> = fetchGitBranchInfo(projectPath, worktreePath)
    .then((info) => {
      if (latestRead.get(key) !== seq) return;
      if (isGitBranchInfo(info)) setEntry(key, { status: "ready", info, error: null, loadedAt: Date.now() });
      else setEntry(key, { status: "none", info: null, error: null, loadedAt: Date.now() });
    })
    .catch((error: unknown) => {
      if (latestRead.get(key) !== seq) return;
      const prev = cache.get(key);
      setEntry(key, {
        status: "error",
        info: prev?.info ?? null,
        error: messageOf(error),
        loadedAt: Date.now(),
      });
    })
    .finally(() => {
      if (inflight.get(key) === task) inflight.delete(key);
    });
  inflight.set(key, task);
  return task;
}

/**
 * 读一次当前分支；同一个目录同时只跑一个请求。
 * `worktreePath`（v0.10.1 需求2）：这个会话在 hub 建的工作树里跑时传它的路径，git 在工作树里问；
 * 没传 = 在项目目录里问。
 */
export function refreshGitBranch(projectPath: string, worktreePath: string | null = null): Promise<void> {
  const key = storeKey(projectPath, worktreePath);
  const running = inflight.get(key);
  if (running) return running;
  const prev = cache.get(key);
  if (!prev?.info) setEntry(key, { status: "loading", info: null, error: null, loadedAt: prev?.loadedAt ?? 0 });
  return startRead(key, projectPath, worktreePath);
}

function refreshIfStale(projectPath: string, worktreePath: string | null): void {
  const entry = cache.get(storeKey(projectPath, worktreePath));
  if (!entry || Date.now() - entry.loadedAt >= FOCUS_REFRESH_MIN_INTERVAL_MS) {
    void refreshGitBranch(projectPath, worktreePath);
  }
}

function applyResult(key: string, info: GitBranchInfo): void {
  if (!isGitBranchInfo(info)) return;
  // 改动的结果直接写进去，同时把读的序号往前推：它之前已经在途的那次重读回来时发现自己不是最新的，
  // 读到的旧分支不写进来。
  latestRead.set(key, ++readSeq);
  setEntry(key, { status: "ready", info, error: null, loadedAt: Date.now() });
}

/** 测试口：清空共享结果。 */
export function resetGitBranchStoreForTest(): void {
  cache.clear();
  listeners.clear();
  inflight.clear();
  latestRead.clear();
  readSeq = 0;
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

/**
 * `worktreePath`（v0.10.1 需求2）：这个会话在 hub 建的工作树里跑时传它的路径——徽标和浮层说的就是
 * 工作树脚下的分支，切换 / 新建 / 拉取也在工作树里做。换回主目录（传 null）时换成项目目录那份结果。
 */
export function useGitBranch(
  projectPath: string | null,
  turnActive = false,
  worktreePath: string | null = null,
): GitBranchState {
  const key = projectPath ? storeKey(projectPath, worktreePath) : null;
  const subscribe = useCallback((fn: () => void) => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);
  const getSnapshot = useCallback(
    () => (key ? (cache.get(key) ?? EMPTY_ENTRY) : EMPTY_ENTRY),
    [key],
  );
  const entry = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // 首次挂载 / 换了目录：没有结果、读失败过 → 读
  useEffect(() => {
    if (!projectPath) return;
    const current = key ? cache.get(key) : undefined;
    if (!current?.info || current.status === "error") void refreshGitBranch(projectPath, worktreePath);
  }, [projectPath, worktreePath, key]);

  // 窗口重新获得焦点：用户可能刚在终端 / 别的工具里切过分支
  useEffect(() => {
    if (!projectPath) return;
    return subscribeWindowActivity(() => {
      if (isAppWindowActive()) refreshIfStale(projectPath, worktreePath);
    });
  }, [projectPath, worktreePath]);

  // 本会话回合结束（由进行中变成结束的那一下）：智能体自己可能切过分支，不受上面的间隔限制
  const activeRef = useRef(turnActive);
  useEffect(() => {
    const wasActive = activeRef.current;
    activeRef.current = turnActive;
    if (projectPath && wasActive && !turnActive) void refreshGitBranch(projectPath, worktreePath);
  }, [turnActive, projectPath, worktreePath]);

  // 本项目里有回合在跑：那边的回合结束时不会通知到这里（不是本会话），忙的期间定时重读，回到 0 就不再读
  const projectBusy = (entry.info?.running_turns ?? 0) > 0;
  useEffect(() => {
    if (!projectPath || !projectBusy) return;
    const timer = setInterval(() => {
      if (isAppWindowActive()) void refreshGitBranch(projectPath, worktreePath);
    }, BUSY_REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [projectPath, worktreePath, projectBusy]);

  const switchBranch = useCallback(
    async (name: string) => {
      const info = await switchGitBranch(projectPath ?? "", worktreePath, name);
      if (key) applyResult(key, info);
      return info;
    },
    [projectPath, worktreePath, key],
  );
  const createBranch = useCallback(
    async (name: string) => {
      const info = await createGitBranch(projectPath ?? "", worktreePath, name);
      if (key) applyResult(key, info);
      return info;
    },
    [projectPath, worktreePath, key],
  );
  const pull = useCallback(async () => {
    const result = await pullGitBranch(projectPath ?? "", worktreePath);
    if (key) applyResult(key, result);
    return result;
  }, [projectPath, worktreePath, key]);

  return {
    visible: entry.info !== null,
    info: entry.info,
    readError: entry.status === "error" ? entry.error : null,
    switchBranch,
    createBranch,
    pull,
  };
}
