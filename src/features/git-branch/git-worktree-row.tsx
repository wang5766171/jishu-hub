/**
 * v0.10.2 需求16 第二步：git 分支浮层最下面一栏「Worktree 模式」。
 *
 * 几种样子：
 * - 新对话：一个开关「Worktree 模式」——打开**不建树**（对话起手在主目录里跑，建几棵、什么时候换
 *   由智能体经工具定），只把「下一个新对话开模式」记下来；
 * - 已有的会话、开了模式（或名下有树）：一组树一行一棵——路径、分支、谁在用、脏不脏，每行
 *   「进入」「清理」（子代理的树只列不删，不给按钮）；最下面「停用并清理」按整组算；
 * - 已有的会话、没开模式也没树：开关灰着——开始了的对话不能中途改成这个模式。
 *
 * 回合进行中、本项目里有回合在跑、正在操作：开关和清理都置灰（和切分支同一处判断，`locked` 由徽标给）。
 * 数据和动作都在徽标里（`GitBranchBadge`），这里只画。
 */
import { useTranslation } from "react-i18next";
import { FolderGit2, Loader2, LogIn, Trash2 } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import type { GitWorktreeInfo, GitWorktreeTree } from "./types";

export interface GitWorktreeRowProps {
  projectPath: string;
  /** 新对话没有会话号（null）；已有的会话传它的号。 */
  sessionId: string | null;
  info: GitWorktreeInfo;
  /** 开关、进入和清理都置灰的原因成立（回合进行中 / 本项目里有回合在跑 / 正在操作别的）。 */
  locked: boolean;
  /** 正在打开、进入或清理（按钮上转圈）。 */
  working: boolean;
  onEnable: (next: boolean) => void;
  onEnter: (path: string) => void;
  onCleanTree: (path: string) => void;
  onStop: () => void;
}

/** 已有的会话（不是新对话）：和后端 `is_new_conversation` 同一条规矩——没有号、空串、临时号都算新对话。 */
export function isExistingSession(sessionId: string | null): boolean {
  const id = sessionId?.trim() ?? "";
  return id !== "" && !/^(pending-|new_session_)/.test(id);
}

/** 工作树的路径按相对项目根显示（`.jishu-hub/worktrees/<名字>`）；不在项目下面的照原样给。 */
export function displayWorktreePath(path: string, projectPath: string): string {
  const slash = (value: string) => value.replace(/\\/g, "/");
  const root = slash(projectPath).replace(/\/+$/, "");
  const full = slash(path);
  return full.toLowerCase().startsWith(`${root.toLowerCase()}/`) ? full.slice(root.length + 1) : path;
}

/** 路径相等：斜杠方向、结尾的斜杠、Windows 上的大小写不算差别——和后端 `same_path` 同口径。 */
function samePath(a: string, b: string): boolean {
  const key = (value: string) => {
    const slashed = value.replace(/\\/g, "/").replace(/\/+$/, "");
    return navigator.userAgent.includes("Windows") ? slashed.toLowerCase() : slashed;
  };
  return key(a) === key(b);
}

function usedByKey(tree: GitWorktreeTree): string {
  switch (tree.used_by) {
    case "main":
      return "gitBranch.worktree.usedByMain";
    case "session":
      return "gitBranch.worktree.usedBySession";
    case "subagent":
      return "gitBranch.worktree.usedBySubagent";
    default:
      return "gitBranch.worktree.usedByFree";
  }
}

export function GitWorktreeRow({
  projectPath,
  sessionId,
  info,
  locked,
  working,
  onEnable,
  onEnter,
  onCleanTree,
  onStop,
}: GitWorktreeRowProps) {
  const { t } = useTranslation();
  const existing = isExistingSession(sessionId);
  // 这一组的树里有没有 hub 自己的（子代理的只列不删——「停用并清理」和每行的按钮都不管它们）。
  const hubTrees = info.trees.filter((tree) => tree.used_by !== "subagent");
  const subagentTrees = info.trees.filter((tree) => tree.used_by === "subagent");
  // 新对话永远是开关的样子（拨开了也只是勾着，还没有树可列）；已有的会话开了模式或名下有树
  // 才按组列。
  const group = existing && (info.mode || info.trees.length > 0);

  return (
    <div data-git-worktree="" className="border-t border-border p-1">
      <div className="px-2 pb-1 pt-1.5 text-2xs font-medium uppercase tracking-wide text-muted-foreground/70">
        {t("gitBranch.worktree.title")}
      </div>
      {group ? (
        <>
          {info.trees.map((tree) => {
            const active = info.active !== null && samePath(tree.path, info.active.path);
            const subagent = tree.used_by === "subagent";
            return (
              <div
                key={tree.path}
                data-git-worktree-tree={tree.path}
                className="flex flex-col gap-0.5 border-b border-l1 px-2 py-1.5 last:border-b-0"
              >
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <FolderGit2 className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate" title={tree.path}>
                    {displayWorktreePath(tree.path, projectPath)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 pl-7 text-2xs leading-relaxed text-muted-foreground">
                  <span data-git-worktree-tree-info="" className="min-w-0 truncate">
                    {tree.branch
                      ? t("gitBranch.worktree.branch", { name: tree.branch })
                      : t("gitBranch.worktree.detached")}
                    {" · "}
                    {t(usedByKey(tree))}
                    {tree.dirty ? ` · ${t("gitBranch.worktree.dirtyMark")}` : ""}
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      data-git-worktree-enter={tree.path}
                      disabled={locked || working || subagent || active}
                      title={
                        active
                          ? t("gitBranch.worktree.enterActiveHint")
                          : subagent
                            ? t("gitBranch.worktree.subagentNote")
                            : t("gitBranch.worktree.enterHint")
                      }
                      className="flex items-center gap-1 rounded-md px-1.5 py-0.5 transition-fast hover:bg-hover disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                      onClick={() => onEnter(tree.path)}
                    >
                      <LogIn className="h-3 w-3" aria-hidden />
                      {t("gitBranch.worktree.enter")}
                    </button>
                    <button
                      type="button"
                      data-git-worktree-clean={tree.path}
                      disabled={locked || working || subagent}
                      title={subagent ? t("gitBranch.worktree.subagentNote") : t("gitBranch.worktree.cleanHint")}
                      className="flex items-center gap-1 rounded-md px-1.5 py-0.5 transition-fast hover:bg-hover disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                      onClick={() => onCleanTree(tree.path)}
                    >
                      <Trash2 className="h-3 w-3" aria-hidden />
                      {t("gitBranch.worktree.clean")}
                    </button>
                  </span>
                </div>
              </div>
            );
          })}
          {subagentTrees.length > 0 && (
            <p data-git-worktree-subagents="" className="px-2 pb-1.5 pt-1 text-2xs leading-relaxed text-muted-foreground">
              {t("gitBranch.worktree.subagentNote")}
            </p>
          )}
          {hubTrees.length > 0 && (
            <p className="px-2 pb-1.5 pt-1 text-2xs leading-relaxed text-muted-foreground">
              {t("gitBranch.worktree.stopHint")}
            </p>
          )}
          <button
            type="button"
            data-git-worktree-stop=""
            disabled={locked}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-fast hover:bg-hover disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
            onClick={onStop}
          >
            {working ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
            ) : (
              <Trash2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            )}
            <span>{t("gitBranch.worktree.stop")}</span>
          </button>
        </>
      ) : (
        <>
          <label className="flex items-center gap-2 px-2 py-1.5 text-sm">
            <Switch
              data-git-worktree-toggle=""
              size="sm"
              checked={info.mode}
              disabled={locked || existing}
              onCheckedChange={(next) => {
                if (next !== info.mode) onEnable(next);
              }}
            />
            <span>{t("gitBranch.worktree.use")}</span>
          </label>
          <p data-git-worktree-hint="" className="px-2 pb-1.5 text-2xs leading-relaxed text-muted-foreground">
            {existing ? t("gitBranch.worktree.existingSession") : t("gitBranch.worktree.useHint")}
          </p>
        </>
      )}
    </div>
  );
}
