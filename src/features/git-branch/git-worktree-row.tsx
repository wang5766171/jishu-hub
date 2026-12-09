/**
 * v0.10.1 需求2：git 分支浮层最下面一栏「Worktree」。
 * 用户原话（v0.10.0 需求5 第 6 条）：「会话输入框，+号旁边显示 git相关分支能力类似workbuddy这种功能」
 * ——参考图最下面一栏是「Worktree / 本次使用 Worktree」。
 *
 * 三种样子：
 * - 没在用（新对话，开关没打开）：一个开关「本次使用 Worktree」；
 * - 在用（这个会话正在工作树里跑），或者已经给这个新对话备好了：工作树的路径和分支，按钮「停用并清理」；
 * - 已有的会话本来就不在工作树里：开关灰着——它的记录里记着项目目录，开始了的对话不能改用工作树。
 *
 * 回合进行中、本项目里有回合在跑、正在操作：开关和清理都置灰（和切分支同一处判断，`locked` 由徽标给）。
 * 数据和动作都在徽标里（`GitBranchBadge`），这里只画。
 */
import { useTranslation } from "react-i18next";
import { FolderGit2, Loader2, Trash2 } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import type { GitWorktreeInfo } from "./types";

export interface GitWorktreeRowProps {
  projectPath: string;
  /** 新对话没有会话号（null）；已有的会话传它的号。 */
  sessionId: string | null;
  info: GitWorktreeInfo;
  /** 开关和「停用并清理」都置灰的原因成立（回合进行中 / 本项目里有回合在跑 / 正在操作别的）。 */
  locked: boolean;
  /** 正在打开或清理（按钮上转圈）。 */
  working: boolean;
  onEnable: () => void;
  onStop: () => void;
}

/** 已有的会话（不是新对话）：和后端 `is_new_conversation` 同一条规矩——没有号、空串、临时号都算新对话。 */
function isExistingSession(sessionId: string | null): boolean {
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

export function GitWorktreeRow({
  projectPath,
  sessionId,
  info,
  locked,
  working,
  onEnable,
  onStop,
}: GitWorktreeRowProps) {
  const { t } = useTranslation();
  const inUse = info.active !== null;
  const current = info.active ?? info.pending;
  const existing = !inUse && isExistingSession(sessionId);

  return (
    <div data-git-worktree="" className="border-t border-border p-1">
      <div className="px-2 pb-1 pt-1.5 text-2xs font-medium uppercase tracking-wide text-muted-foreground/70">
        {t("gitBranch.worktree.title")}
      </div>
      {current ? (
        <>
          <div
            data-git-worktree-path=""
            title={current.path}
            className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground"
          >
            <FolderGit2 className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {t("gitBranch.worktree.path", { path: displayWorktreePath(current.path, projectPath) })}
            </span>
          </div>
          <div data-git-worktree-branch="" className="px-2 pb-1 pl-7 text-xs text-muted-foreground">
            {current.branch
              ? t("gitBranch.worktree.branch", { name: current.branch })
              : t("gitBranch.worktree.detached")}
          </div>
          <p className="px-2 pb-1.5 text-2xs leading-relaxed text-muted-foreground">
            {inUse ? t("gitBranch.worktree.stopHint") : t("gitBranch.worktree.readyHint")}
          </p>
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
              checked={false}
              disabled={locked || existing}
              onCheckedChange={(next) => {
                if (next) onEnable();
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
