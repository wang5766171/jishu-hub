/**
 * 主会话页的「Worktree」徽标（v0.10.2 需求16 第一步 1.8）：任务开了 Worktree 模式时挂在输入框那一排
 * （和「执行设置」胶囊同一排）。点开说明这个任务的 Worktree 模式：集成分支是哪条、每一步的树叫什么、
 * 备好了没有。只读——树由引擎备、由引擎收，人不在这里动。
 */
import { useTranslation } from "react-i18next";
import { GitBranch } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { COMPOSER_CHIP_HEIGHT_CLASS, COMPOSER_CHIP_ICON_ONLY_CLASS } from "@/components/sessions/composer-chip";
import { cn } from "@/lib/utils";
import type { TaskDetail } from "../types";

export function LeadWorktreeBadge({ detail }: { detail: TaskDetail }) {
  const { t } = useTranslation();
  const task = detail.task;
  if (!task.worktree_mode) return null;
  const label = t("commandCenter.leadWorktree.badge");
  const trees = detail.steps.filter((step) => step.worktree_branch !== null);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={label}
          aria-label={label}
          data-lead-worktree-badge=""
          className={cn(
            "flex items-center gap-1.5 rounded-md border border-l3 bg-background/80 px-2 text-xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground",
            COMPOSER_CHIP_HEIGHT_CLASS,
            COMPOSER_CHIP_ICON_ONLY_CLASS,
          )}
        >
          <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--icon-config)]" />
          <span className="max-w-[9rem] truncate @max-[559px]:hidden" data-lead-worktree-label="">
            {label}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="w-80 p-3" data-lead-worktree-popover="">
        <div className="flex flex-col gap-2">
          <p className="text-xs font-medium text-foreground">{t("commandCenter.leadWorktree.title")}</p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("commandCenter.leadWorktree.intro", {
              branch: task.integration_branch ?? t("commandCenter.leadWorktree.branchPending"),
            })}
          </p>
          {/* 每一步的树：备好了写树名（悬停看整棵树的路径），还没备写「待备树」。 */}
          <ul className="flex flex-col gap-1" data-lead-worktree-steps="">
            {trees.map((step) => (
              <li key={step.id} className="flex items-baseline gap-2 text-xs text-muted-foreground">
                <span className="shrink-0">
                  {t("commandCenter.step.position", { n: step.position })} · {step.title}
                </span>
                <span
                  className="min-w-0 flex-1 truncate text-right"
                  title={step.worktree_path ?? undefined}
                >
                  {step.worktree_branch}
                  {step.worktree_path === null && ` · ${t("commandCenter.step.worktreePending")}`}
                </span>
              </li>
            ))}
            {trees.length === 0 && (
              <li className="text-xs text-muted-foreground">{t("commandCenter.leadWorktree.noTrees")}</li>
            )}
          </ul>
          <p className="text-2xs leading-relaxed text-muted-foreground">{t("commandCenter.leadWorktree.note")}</p>
        </div>
      </PopoverContent>
    </Popover>
  );
}
