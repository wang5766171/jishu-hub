/**
 * v0.10.0 需求5 第 6 条：输入框「+」旁的 git 分支徽标。
 * 形状与后端 `src-tauri/src/commands/git_branch.rs` 的 struct 逐字段一致
 * （backend-contract.test.ts 从 Rust 源码对锚）。
 */

/** 一条本地分支。 */
export interface GitBranch {
  name: string;
  current: boolean;
}

/** 项目当前的分支情况。current：当前分支名，游离 HEAD 时是短哈希。 */
export interface GitBranchInfo {
  current: string;
  detached: boolean;
  branches: GitBranch[];
  /** 这个项目里有几个会话的回合在跑（任何会话，含指挥台在后台跑的步骤会话）。 */
  running_turns: number;
}

/** 「拉取更新」的结果：分支情况 + git 自己说的一句（后端 #[serde(flatten)] 摊平）。 */
export interface GitPullResult {
  current: string;
  detached: boolean;
  branches: GitBranch[];
  running_turns: number;
  summary: string;
}
