/**
 * v0.10.0 需求5 第 6 条：git 分支徽标的后端调用。参数名与 Rust 命令的参数名（snake → camel）一致，
 * backend-contract.test.ts 对锚。
 *
 * v0.10.1 需求2：会话在 hub 建的工作树里跑时，分支的四个调用多带一个 `worktreePath`——git 在工作树里问
 * （徽标说的是这个会话脚下那个目录的分支）；`projectPath` 照旧是项目目录（「有几个回合在跑」按项目数）。
 * 工作树自己的三个调用在下面。
 */
import { invokeCommand } from "@/hooks/use-invoke";
import type { GitBranchInfo, GitPullResult, GitWorktreeInfo, GitWorktreeRemoveResult } from "./types";

/** 当前分支与本地分支清单；不是 git 仓库 / 机器上没有 git → null（界面不画徽标）。 */
export function fetchGitBranchInfo(projectPath: string, worktreePath: string | null = null): Promise<GitBranchInfo | null> {
  return invokeCommand<GitBranchInfo | null>("git_branch_info", { projectPath, worktreePath });
}

/** 切到已有的本地分支。 */
export function switchGitBranch(projectPath: string, worktreePath: string | null, name: string): Promise<GitBranchInfo> {
  return invokeCommand<GitBranchInfo>("git_branch_switch", { projectPath, worktreePath, name });
}

/** 新建分支并切过去。 */
export function createGitBranch(projectPath: string, worktreePath: string | null, name: string): Promise<GitBranchInfo> {
  return invokeCommand<GitBranchInfo>("git_branch_create", { projectPath, worktreePath, name });
}

/** 拉取更新（后端只允许快进）。 */
export function pullGitBranch(projectPath: string, worktreePath: string | null): Promise<GitPullResult> {
  return invokeCommand<GitPullResult>("git_branch_pull", { projectPath, worktreePath });
}

/**
 * 这一栏此刻的样子：模式开没开、这个会话此刻在哪棵树、它名下的一组树各是什么样子。
 * 不是 git 项目 / 这家智能体不支持 → null（界面不画这一栏）。新对话没有会话号，`sessionId` 传 null。
 */
export function fetchGitWorktreeInfo(
  projectPath: string,
  agentId: string,
  sessionId: string | null,
): Promise<GitWorktreeInfo | null> {
  return invokeCommand<GitWorktreeInfo | null>("git_worktree_info", { projectPath, agentId, sessionId });
}

/**
 * 开关「Worktree 模式」（只在 new 对话页上能拨）：打开**不建树**——只记「下一个新对话开模式」的
 * 一次性意图，第一句话发出去的时候落到会话号下。已有的会话不能中途改（开始了的对话不开新模式）。
 */
export function setGitWorktreeMode(
  projectPath: string,
  agentId: string,
  sessionId: string | null,
  enabled: boolean,
): Promise<GitWorktreeInfo> {
  return invokeCommand<GitWorktreeInfo>("git_worktree_mode", { projectPath, agentId, sessionId, enabled });
}

/** 「进入」：这个会话换到那棵树里干活——本回合还在原目录，下一回合起命令在新树里跑。 */
export function enterGitWorktree(
  projectPath: string,
  agentId: string,
  sessionId: string,
  path: string,
): Promise<GitWorktreeInfo> {
  return invokeCommand<GitWorktreeInfo>("git_worktree_enter", { projectPath, agentId, sessionId, path });
}

/** 「清理」（一行一棵）：删这一棵；脏则拒绝；这棵树里有回合在跑则等一等。超过删除阈值的那一回回
 * `[worktree_review]` 原因、不删；`confirm` = 用户已在界面上确认「仍然清理」。 */
export function removeGitWorktreeTree(
  projectPath: string,
  agentId: string,
  sessionId: string | null,
  path: string,
  confirm = false,
): Promise<GitWorktreeRemoveResult> {
  return invokeCommand<GitWorktreeRemoveResult>("git_worktree_remove_tree", { projectPath, agentId, sessionId, path, confirm });
}

/** 「停用并清理」：按整组算——模式关掉、会话回主目录、干净的树删掉，脏的留着并说明。 */
export function removeGitWorktree(
  projectPath: string,
  agentId: string,
  sessionId: string | null,
  confirm = false,
): Promise<GitWorktreeRemoveResult> {
  return invokeCommand<GitWorktreeRemoveResult>("git_worktree_remove", { projectPath, agentId, sessionId, confirm });
}
