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

/** hub 建的一个工作树（v0.10.1 需求2）。形状与后端 `GitWorktree` 逐字段一致。 */
export interface GitWorktree {
  /** 绝对路径。 */
  path: string;
  /** 工作树所在的分支；游离 HEAD 时是 null。 */
  branch: string | null;
}

/** git 浮层「Worktree」一栏要的东西（后端 `GitWorktreeInfo`）。不是 git 项目 / 这家智能体不支持 → null。 */
export interface GitWorktreeInfo {
  /** 当前会话正在用的工作树；没在用 → null。 */
  active: GitWorktree | null;
  /** 新对话的开关已经打开：下一个新对话用这个工作树；没打开 → null。 */
  pending: GitWorktree | null;
}

/** 没删掉的工作树和原因（后端 `GitWorktreeKept`）。 */
export interface GitWorktreeKept {
  path: string;
  /** `[worktree_dirty] <路径>`，或者 git 自己的话。 */
  reason: string;
}

/** 「停用并清理」的结果：收拾完之后那一栏的样子（摊平）+ 做成了什么（后端 `GitWorktreeRemoveResult`）。 */
export interface GitWorktreeRemoveResult extends GitWorktreeInfo {
  /** 回到主目录的会话数。 */
  released: number;
  /** 没删掉的工作树。 */
  kept: GitWorktreeKept[];
}
