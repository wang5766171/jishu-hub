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
 * 这一栏此刻的样子：当前会话在不在工作树里、新对话的开关是不是已经打开。
 * 不是 git 项目 / 这家智能体不支持 → null（界面不画这一栏）。新对话没有会话号，`sessionId` 传 null。
 */
export function fetchGitWorktreeInfo(
  projectPath: string,
  agentId: string,
  sessionId: string | null,
): Promise<GitWorktreeInfo | null> {
  return invokeCommand<GitWorktreeInfo | null>("git_worktree_info", { projectPath, agentId, sessionId });
}

/** 打开「本次使用 Worktree」：给下一个新对话备一个工作树。 */
export function addGitWorktree(projectPath: string, agentId: string, sessionId: string | null): Promise<GitWorktreeInfo> {
  return invokeCommand<GitWorktreeInfo>("git_worktree_add", { projectPath, agentId, sessionId });
}

/** 「停用并清理」：会话回到主目录，再删工作树（有没提交的改动时不删）。 */
export function removeGitWorktree(
  projectPath: string,
  agentId: string,
  sessionId: string | null,
): Promise<GitWorktreeRemoveResult> {
  return invokeCommand<GitWorktreeRemoveResult>("git_worktree_remove", { projectPath, agentId, sessionId });
}
