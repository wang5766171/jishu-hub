/**
 * v0.10.0 需求5 第 6 条：git 分支徽标的后端调用。参数名与 Rust 命令的参数名（snake → camel）一致，
 * backend-contract.test.ts 对锚。
 */
import { invokeCommand } from "@/hooks/use-invoke";
import type { GitBranchInfo, GitPullResult } from "./types";

/** 当前分支与本地分支清单；不是 git 仓库 / 机器上没有 git → null（界面不画徽标）。 */
export function fetchGitBranchInfo(projectPath: string): Promise<GitBranchInfo | null> {
  return invokeCommand<GitBranchInfo | null>("git_branch_info", { projectPath });
}

/** 切到已有的本地分支。 */
export function switchGitBranch(projectPath: string, name: string): Promise<GitBranchInfo> {
  return invokeCommand<GitBranchInfo>("git_branch_switch", { projectPath, name });
}

/** 新建分支并切过去。 */
export function createGitBranch(projectPath: string, name: string): Promise<GitBranchInfo> {
  return invokeCommand<GitBranchInfo>("git_branch_create", { projectPath, name });
}

/** 拉取更新（后端只允许快进）。 */
export function pullGitBranch(projectPath: string): Promise<GitPullResult> {
  return invokeCommand<GitPullResult>("git_branch_pull", { projectPath });
}
