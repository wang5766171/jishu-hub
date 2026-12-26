/**
 * v0.10.0 需求5 第 6 条：输入框「+」旁的 git 分支徽标。
 * 用户原话：「会话输入框，+号旁边显示 git相关分支能力类似workbuddy这种功能，注意这是识别到当前项目是git项目才出现」
 *
 * - 只有当前项目是 git 仓库才画（后端回 null 就不画）；点开是分支浮层，版式照用户给的参考图：
 *   搜索框 →「本地分支」清单（当前分支打勾，点一条就切过去）→「拉取更新」→「新建分支」。
 * - 切换 / 新建 / 拉取都走系统 git，失败时把 git 自己的话（未提交改动挡住切换之类）显示在浮层里，
 *   不另编一句；徽标保持原样。
 * - 本会话回合进行中：徽标照常显示（智能体自己可能切分支，看得见是好事），但不让切——
 *   别在智能体干到一半时换它脚下的分支。同一个项目里**别的**会话（含指挥台在后台跑的步骤会话）
 *   有回合在跑时也一样：后端读分支信息时带上「这个项目里有几个回合在跑」，这里按它置灰；
 *   后端执行前还有一道闸（点下去那一刻才开始的回合由它挡，报回来的是同一句话）。
 * - 数据在模块级按项目共享（use-git-branch.ts）：同一个项目的几个标签一起变。
 * - v0.10.1 需求2：最下面一栏「Worktree」（git-worktree-row.tsx）。会话在 hub 建的工作树里跑时，徽标
 *   和浮层说的是工作树脚下的分支——切换 / 新建 / 拉取也在工作树里做（`worktreePath`）。「这个会话在不在
 *   工作树里」问后端（use-git-worktree.ts），答案回来之前不画徽标，免得先闪一下主目录的分支。
 *   只有支持工作树的智能体才有这一栏；不是 git 项目时整栏和徽标一起不画。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, GitBranch as GitBranchIcon, Loader2, Plus, RefreshCw, Search } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { COMPOSER_CHIP_HEIGHT_CLASS, COMPOSER_CHIP_ICON_ONLY_CLASS } from "@/components/sessions/composer-chip";
import { cn } from "@/lib/utils";
import { ErrorNotice } from "@/components/ui/error-notice";
import { userFacingError } from "@/lib/user-facing-error";
import { explainGitFailure } from "./git-failure";
import { enterGitWorktree, removeGitWorktree, removeGitWorktreeTree, setGitWorktreeMode } from "./api";
import { GitWorktreeRow } from "./git-worktree-row";
import { refreshGitBranch, useGitBranch } from "./use-git-branch";
import { useGitWorktree } from "./use-git-worktree";

/** 后端执行前的闸挡下来的错误前缀（Rust `TURN_RUNNING_PREFIX`）：这个项目里有回合在跑。 */
const TURN_RUNNING_PREFIX = "[turn_running]";
/** 工作树那几个结构化错误的前缀（Rust `git_worktree.rs`）：各换成界面语言的说明。 */
const WORKTREE_DIRTY_PREFIX = "[worktree_dirty]";
const WORKTREE_STARTED_PREFIX = "[worktree_started]";
const WORKTREE_UNSUPPORTED_PREFIX = "[worktree_unsupported]";
/** v0.10.3 需求32：超过删除阈值没自动删——说明 + 「仍然清理」的确认。 */
const WORKTREE_REVIEW_PREFIX = "[worktree_review]";

export interface GitBranchBadgeProps {
  /** 当前项目的目录；不是 git 仓库 / 没有项目时不画。 */
  projectPath: string | null;
  /** 本会话有回合在进行：照常显示，但切换 / 新建 / 拉取置灰。 */
  turnActive?: boolean;
  /** 当前会话的号（v0.10.1 需求2）；新对话没有会话号。 */
  sessionId?: string | null;
  /** 当前会话用的智能体；只有支持工作树的智能体才有「Worktree」那一栏。 */
  agentId?: string | null;
}

const itemClass =
  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-fast hover:bg-hover disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent";

type Busy = null | "switch" | "create" | "pull" | "worktreeMode" | "worktreeEnter" | "worktreeClean" | "worktreeRemove";

export function GitBranchBadge({
  projectPath,
  turnActive = false,
  sessionId = null,
  agentId = null,
}: GitBranchBadgeProps) {
  const { t } = useTranslation();
  // v0.10.1 需求2 / v0.10.2 需求16：先问这个会话在不在工作树里——在的话 git 都去工作树里问。
  // 「进入」记下的目的地（下一回合生效）也算：从那一刻起切换 / 新建 / 拉取对着将要进去的那棵树。
  const worktree = useGitWorktree(projectPath, agentId, sessionId);
  const worktreePath = worktree.info?.active?.path ?? null;
  const { visible, info, readError, switchBranch, createBranch, pull } = useGitBranch(
    projectPath,
    turnActive,
    worktreePath,
  );
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState<Busy>(null);
  /** 最近一次失败：刚才在做的是哪一件事 + 给人看的那句（回合进行中的那句说明也放这里）。 */
  const [error, setError] = useState<{ kind: Exclude<Busy, null>; text: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** v0.10.3 需求32：后端回「超过删除阈值没自动删」的那一棵（组），等用户点「仍然清理」再带 confirm 删。 */
  const [reviewAsk, setReviewAsk] = useState<{ kind: "tree"; path: string } | { kind: "group" } | null>(null);

  // 浮层关掉时收掉上一次的输入；打开时收掉上一次的提示
  useEffect(() => {
    if (open) {
      setError(null);
      setNotice(null);
    } else {
      setCreating(false);
      setNewName("");
    }
  }, [open]);

  // 浮层打开、或者这个会话换了个目录跑（停用并清理之后回到主目录）：重新问一次 git——用户可能刚在
  // 终端 / 别的工具里切过分支；工作树那一栏也重新问
  const refreshWorktree = worktree.refresh;
  const rereadWorktree = worktree.reread;
  useEffect(() => {
    if (!open || !projectPath) return;
    void refreshGitBranch(projectPath, worktreePath);
    void refreshWorktree();
  }, [open, projectPath, worktreePath, refreshWorktree]);

  const q = query.trim().toLowerCase();
  const branches = useMemo(() => info?.branches ?? [], [info]);
  const shown = q ? branches.filter((branch) => branch.name.toLowerCase().includes(q)) : branches;
  const listRef = useRef<HTMLDivElement>(null);
  // v0.10.1 需求1 B2-6：搜索词一变清单回到顶部。在清单里滚下去之后再搜，留在原处的话过滤后的头一行会被切掉一截。
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [q]);
  // 本项目里有回合在跑（任何会话，含指挥台在后台跑的步骤会话）。收口批评审 R-C P1-2：此前只看
  // 「我正看着的这个会话」，同一个项目里别的会话在跑时照样能切。
  const projectBusy = (info?.running_turns ?? 0) > 0;
  const locked = turnActive || projectBusy || busy !== null;
  // 失败拆成几段（v0.10.1 需求1 A3-1）：git 留了原话的画成三段式，本来就是一句话的照旧一行。
  // 第一句按「刚才在做的事」用界面语言说——后端那句里的「新建分支失败」是中文，英文界面下不拿它当标题。
  const failure = error !== null ? explainGitFailure(error.text, t) : null;
  const failureWhat =
    error !== null && failure !== null && failure.details !== null ? t(`gitBranch.failWhat.${error.kind}`) : null;

  const close = () => {
    setOpen(false);
    setQuery("");
  };

  /** 工作树那几个结构化错误的后端原话 → 界面语言的那一句；不是那几种 → null。 */
  const worktreeMessage = (raw: string): string | null => {
    if (raw.startsWith(WORKTREE_DIRTY_PREFIX)) return t("gitBranch.worktree.dirty");
    if (raw.startsWith(WORKTREE_STARTED_PREFIX)) return t("gitBranch.worktree.existingSession");
    if (raw.startsWith(WORKTREE_UNSUPPORTED_PREFIX)) return t("gitBranch.worktree.unsupported");
    if (raw.startsWith(WORKTREE_REVIEW_PREFIX))
      return t("gitBranch.worktree.review", { detail: raw.slice(WORKTREE_REVIEW_PREFIX.length).trim() });
    return null;
  };

  const run = async (kind: Exclude<Busy, null>, task: () => Promise<void>) => {
    setBusy(kind);
    setError(null);
    setNotice(null);
    try {
      await task();
      // 切换 / 新建 / 拉取之后工作树脚下的分支变了：「Worktree」那一栏写着的分支跟着重问一次
      //（2026-12-09 晚真机上看到：在工作树里新建了分支，徽标和清单已经是新分支，那一栏还写着上一个）。
      // 走 reread：浮层打开时起的那次重问可能还在路上，不能并到它身上（它读的是改动之前的样子）。
      if (kind === "switch" || kind === "create" || kind === "pull") void rereadWorktree();
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      if (raw.startsWith(TURN_RUNNING_PREFIX)) {
        // 点下去那一刻才开始的回合：后端执行前的闸挡下来，按界面语言说同一件事；
        // 闸挡下来说明本项目里有回合在跑、只是界面还不知道——按真值重读，徽标跟着置灰
        setError({ kind, text: t("gitBranch.busyTurn") });
        if (projectPath) void refreshGitBranch(projectPath, worktreePath);
      } else {
        setError({ kind, text: worktreeMessage(raw) ?? userFacingError(err) });
      }
    } finally {
      setBusy(null);
    }
  };

  const submitCreate = () => {
    const name = newName.trim();
    if (!name || locked) return;
    void run("create", async () => {
      await createBranch(name);
      setNewName("");
      setCreating(false);
    });
  };

  // v0.10.2 需求16：开关「Worktree 模式」（新对话页上拨）——打开不建树，只记模式。
  const setWorktreeMode = (next: boolean) =>
    void run("worktreeMode", async () => {
      await setGitWorktreeMode(projectPath ?? "", agentId ?? "", sessionId, next);
      await worktree.reread();
    });

  // 「进入」：这个会话换到那棵树里干活（下一回合起生效）。
  const enterTree = (path: string) =>
    void run("worktreeEnter", async () => {
      if (!sessionId) return;
      await enterGitWorktree(projectPath ?? "", agentId ?? "", sessionId, path);
      await worktree.reread();
      if (projectPath) void refreshGitBranch(projectPath, path);
      setNotice(t("gitBranch.worktree.enterDone"));
    });

  // 「清理」（一行一棵）：删这一棵。删不掉的把原因说出来；超过删除阈值的那一回弹「仍然清理」确认卡，
  // 点了才带 confirm 再删一次（v0.10.3 需求32：阈值拦截弹卡）。
  const cleanTree = (path: string, confirmed = false) =>
    void run("worktreeClean", async () => {
      const result = await removeGitWorktreeTree(projectPath ?? "", agentId ?? "", sessionId, path, confirmed);
      await worktree.reread();
      if (result.kept.length > 0) {
        const reasons = result.kept.map((kept) =>
          worktreeMessage(kept.reason) ?? userFacingError(kept.reason),
        );
        setNotice(`${t("gitBranch.worktree.kept")}\n${reasons.join("\n")}`);
        if (!confirmed && result.kept.some((kept) => kept.reason.startsWith(WORKTREE_REVIEW_PREFIX))) {
          setReviewAsk({ kind: "tree", path });
        }
      } else {
        setReviewAsk(null);
        setNotice(t("gitBranch.worktree.cleared"));
      }
    });

  // 「停用并清理」：按整组算——模式关掉、会话回主目录（徽标换回项目目录那份分支），干净的树删掉。
  // 没删掉的把原因说出来；超阈值的同样弹确认卡。
  const stopWorktree = (confirmed = false) =>
    void run("worktreeRemove", async () => {
      const result = await removeGitWorktree(projectPath ?? "", agentId ?? "", sessionId, confirmed);
      await worktree.reread();
      if (projectPath) void refreshGitBranch(projectPath, null);
      if (result.kept.length > 0) {
        const reasons = result.kept.map((kept) =>
          worktreeMessage(kept.reason) ?? userFacingError(kept.reason),
        );
        setNotice(`${t("gitBranch.worktree.kept")}\n${reasons.join("\n")}`);
        if (!confirmed && result.kept.some((kept) => kept.reason.startsWith(WORKTREE_REVIEW_PREFIX))) {
          setReviewAsk({ kind: "group" });
        }
      } else {
        setReviewAsk(null);
        setNotice(
          result.released > 0 ? t("gitBranch.worktree.stopped") : t("gitBranch.worktree.cleared"),
        );
      }
    });

  // 工作树那一栏的答案还没回来时不画：在不在工作树里决定 git 去哪儿问，先画会闪一下错的分支
  if (!worktree.ready || !visible || !info) return null;

  // v0.10.2 需求16（D6 / E26）：开了模式的会话，分支位置不显示主分支——还在主目录只显示
  // 「Worktree」，进了树显示「Worktree · <那棵树的分支>」（主目录是哪条分支，点开浮层看得到）。
  // 没开模式但在树里的（v0.10.1 那些会话）照旧显示分支名。
  const modeOn = worktree.info?.mode === true;
  const activeTree = worktree.info?.active ?? null;
  const badgeText = modeOn
    ? activeTree
      ? t("gitBranch.worktree.modeBranchBadge", {
          branch: activeTree.branch ?? t("gitBranch.worktree.detachedShort"),
        })
      : t("gitBranch.worktree.modeBadge")
    : info.detached
      ? t("gitBranch.detached", { name: info.current })
      : info.current;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setOpen(true);
        else close();
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          data-git-branch=""
          data-git-branch-mode={modeOn ? "on" : undefined}
          title={t("gitBranch.badgeTitle", { name: badgeText })}
          className={cn(
            "flex max-w-56 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground",
            COMPOSER_CHIP_HEIGHT_CLASS,
            COMPOSER_CHIP_ICON_ONLY_CLASS,
          )}
        >
          <GitBranchIcon className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate @max-[559px]:hidden" data-git-branch-label="">
            {badgeText}
          </span>
          <ChevronDown className="h-3 w-3 shrink-0 @max-[559px]:hidden" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" sideOffset={8} className="w-80 p-0" data-git-branch-menu="">
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input
            data-git-branch-search=""
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("gitBranch.search")}
            className="h-7 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
        </div>
        <div className="px-3 pb-1 pt-2 text-2xs font-medium uppercase tracking-wide text-muted-foreground/70">
          {t("gitBranch.local")}
        </div>
        {/* 清单的可视高度取整数行（v0.10.1 需求1 B2-6）：一行 = text-sm 的行高 1.25rem + 上下 py-1.5 = 2rem，
            可视高度 = 清单的上内边距 + 8 行。溢出的时候下内边距在内容的最后、不占窗口，所以这里只算上内边距；
            这样打开时恰好 8 整行，滚到底时头一行正好贴着上沿、下内边距垫在最后一行下面，两头都不露半截。
            行的高矮改了这里要跟着改（git-branch-badge.test.tsx 里有一条按类名算的守卫）。 */}
        <div ref={listRef} data-git-branch-list="" className="max-h-[16.25rem] overflow-y-auto p-1">
          {shown.length === 0 ? (
            <p className="px-2 py-3 text-xs text-muted-foreground">{t("gitBranch.noMatch")}</p>
          ) : (
            shown.map((branch) => (
              <button
                key={branch.name}
                type="button"
                data-git-branch-item={branch.name}
                disabled={locked}
                className={itemClass}
                onClick={() =>
                  void run("switch", async () => {
                    await switchBranch(branch.name);
                    close();
                  })
                }
              >
                <GitBranchIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{branch.name}</span>
                {branch.current && <Check data-git-branch-current="" className="h-3.5 w-3.5 shrink-0 text-primary-ink" />}
              </button>
            ))
          )}
        </div>
        <div className="border-t border-border p-1">
          <button
            type="button"
            data-git-branch-pull=""
            disabled={locked}
            className={itemClass}
            onClick={() =>
              void run("pull", async () => {
                const result = await pull();
                setNotice(result.summary.trim() || t("gitBranch.pullDone"));
              })
            }
          >
            {busy === "pull" ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            )}
            <span>{t("gitBranch.pull")}</span>
          </button>
          <button
            type="button"
            data-git-branch-new=""
            disabled={locked}
            className={itemClass}
            onClick={() => setCreating((value) => !value)}
          >
            <Plus className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span>{t("gitBranch.new")}</span>
          </button>
          {creating && (
            <div className="flex items-center gap-1.5 px-1 pb-1 pt-0.5">
              <input
                data-git-branch-name=""
                autoFocus
                value={newName}
                placeholder={t("gitBranch.namePlaceholder")}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") submitCreate();
                }}
                className="h-7 min-w-0 flex-1 rounded-md border border-border bg-transparent px-2 text-sm outline-none focus:border-ring"
              />
              <button
                type="button"
                data-git-branch-create=""
                disabled={!newName.trim() || locked}
                className="h-7 shrink-0 rounded-md bg-primary px-2 text-xs text-primary-foreground transition-fast hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-45"
                onClick={submitCreate}
              >
                {t("gitBranch.create")}
              </button>
            </div>
          )}
        </div>
        {/* v0.10.2 需求16：最下面一栏「Worktree 模式」。这家智能体不支持、或者不是 git 项目时后端回 null，不画。 */}
        {worktree.info && (
          <GitWorktreeRow
            projectPath={projectPath ?? ""}
            sessionId={sessionId}
            info={worktree.info}
            locked={locked}
            working={
              busy === "worktreeMode" ||
              busy === "worktreeEnter" ||
              busy === "worktreeClean" ||
              busy === "worktreeRemove"
            }
            onEnable={setWorktreeMode}
            onEnter={enterTree}
            onCleanTree={(path) => cleanTree(path)}
            onStop={() => stopWorktree()}
          />
        )}
        {(error || notice || reviewAsk || readError || worktree.readError || turnActive || projectBusy) && (
          <div className="space-y-1 border-t border-border px-3 py-2 text-xs">
            {error &&
              // v0.10.1 需求1 A3-1：git 留了原话的失败画成三段式（第一句翻成人话，原话收在技术信息里）；
              // 本来就是一句话的（回合进行中、超时、只有退出码）照旧一行。
              (failureWhat !== null && failure !== null ? (
                <div data-git-branch-error="">
                  <ErrorNotice compact what={failureWhat} why={failure.why} how={failure.how} details={failure.details} />
                </div>
              ) : (
                <p data-git-branch-error="" className="whitespace-pre-wrap break-words text-(--state-err-ink)">
                  {error.text}
                </p>
              ))}
            {notice && (
              <p data-git-branch-notice="" className="whitespace-pre-line break-words text-muted-foreground">
                {notice}
              </p>
            )}
            {reviewAsk && (
              <div data-git-worktree-review="" className="space-y-1">
                <p className="text-muted-foreground">{t("gitBranch.worktree.reviewAsk")}</p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    data-git-worktree-review-confirm=""
                    className="rounded-md border border-border px-2 py-0.5 hover:bg-hover"
                    onClick={() => {
                      const ask = reviewAsk;
                      setReviewAsk(null);
                      if (ask?.kind === "tree") cleanTree(ask.path, true);
                      else stopWorktree(true);
                    }}
                  >
                    {t("gitBranch.worktree.reviewConfirm")}
                  </button>
                  <button
                    type="button"
                    data-git-worktree-review-cancel=""
                    className="rounded-md border border-border px-2 py-0.5 hover:bg-hover"
                    onClick={() => setReviewAsk(null)}
                  >
                    {t("gitBranch.worktree.reviewCancel")}
                  </button>
                </div>
              </div>
            )}
            {readError && (
              <ErrorNotice compact what={t("gitBranch.readFailed")} why={userFacingError(readError)} />
            )}
            {worktree.readError && (
              <ErrorNotice compact what={t("gitBranch.worktree.readFailed")} why={userFacingError(worktree.readError)} />
            )}
            {(turnActive || projectBusy) && <p className="text-muted-foreground">{t("gitBranch.busyTurn")}</p>}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
