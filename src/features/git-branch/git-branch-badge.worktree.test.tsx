/**
 * v0.10.1 需求2：git 分支浮层最下面一栏「Worktree」（界面那一层，对应测试清单 B01-CG-1 ~ B01-CG-6、B01-CG-8）。
 * 用户原话：「会话输入框，+号旁边显示 git相关分支能力类似workbuddy这种功能」——参考图最下面一栏是
 * 「Worktree / 本次使用 Worktree」。
 *
 * 真实路径（真的让智能体跑 pwd、真的建 / 删工作树）在场景包 `git-worktree` 里；这里问的是界面：
 * 什么时候画开关、什么时候画路径和「停用并清理」、置灰、失败怎么说、徽标读的是哪个目录的分支。
 */
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { invokeCommand } from "@/hooks/use-invoke";
import type { GitBranchInfo, GitWorktreeInfo, GitWorktreeRemoveResult } from "./types";
import { resetGitBranchStoreForTest } from "./use-git-branch";
import { resetGitWorktreeStoreForTest } from "./use-git-worktree";
import { GitBranchBadge } from "./git-branch-badge";

vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: vi.fn() }));

const CJK = /[\u3400-\u9fff]/;
const PROJECT = "D:/repo";
/** hub 给这个对话建的工作树（后端给的是 Windows 写法）。 */
const WT = "D:\\repo\\.jishu-hub\\worktrees\\wt-1";

const info = (current: string, names: string[], runningTurns = 0): GitBranchInfo => ({
  current,
  detached: false,
  branches: names.map((name) => ({ name, current: name === current })),
  running_turns: runningTurns,
});

const noWorktree = (): GitWorktreeInfo => ({ active: null, pending: null });
const inWorktree = (): GitWorktreeInfo => ({ active: { path: WT, branch: "wt-1" }, pending: null });
const pendingWorktree = (): GitWorktreeInfo => ({ active: null, pending: { path: WT, branch: "wt-1" } });

/**
 * 假的后端：主目录和工作树各记一份分支；`worktree` 是「Worktree」那一栏的答案（null = 不支持 / 不是 git 项目）。
 * `removeResult`：下一次「停用并清理」回什么（默认：成功，用着的会话回到主目录）。
 */
function fakeBackend(initial: GitBranchInfo) {
  const backend = {
    info: initial,
    worktreeInfo: null as GitBranchInfo | null,
    worktree: noWorktree() as GitWorktreeInfo | null,
    removeError: null as string | null,
    removeKept: [] as Array<{ path: string; reason: string }>,
    calls: [] as Array<[string, Record<string, unknown> | undefined]>,
    commands: () => backend.calls.map((call) => call[0]),
  };
  vi.mocked(invokeCommand).mockImplementation(async (command, args) => {
    backend.calls.push([command, args]);
    const atWorktree = typeof args?.worktreePath === "string" && args.worktreePath.length > 0;
    const current = () => (atWorktree ? backend.worktreeInfo : backend.info);
    if (command === "git_branch_info") return current();
    if (command === "git_worktree_info") return backend.worktree;
    if (command === "git_worktree_add") {
      backend.worktree = pendingWorktree();
      return backend.worktree;
    }
    if (command === "git_worktree_remove") {
      if (backend.removeError) throw new Error(backend.removeError);
      const released = backend.worktree?.active ? 1 : 0;
      backend.worktree = noWorktree();
      const result: GitWorktreeRemoveResult = { ...backend.worktree, released, kept: backend.removeKept };
      return result;
    }
    if (command === "git_branch_switch") {
      if (atWorktree) backend.worktreeInfo = info(String(args?.name), backend.worktreeInfo?.branches.map((b) => b.name) ?? []);
      else backend.info = info(String(args?.name), backend.info.branches.map((b) => b.name));
      return current();
    }
    if (command === "git_branch_create") {
      const name = String(args?.name);
      if (atWorktree) backend.worktreeInfo = info(name, [...(backend.worktreeInfo?.branches.map((b) => b.name) ?? []), name]);
      else backend.info = info(name, [...backend.info.branches.map((b) => b.name), name]);
      // 后端「切 / 建之后这一栏的样子」：在工作树里建的，这一栏写的分支就是新的那一条
      if (atWorktree && backend.worktree?.active) backend.worktree = { active: { path: WT, branch: name }, pending: null };
      return current();
    }
    throw new Error("unexpected command " + command);
  });
  return backend;
};

const badge = () => document.querySelector("[data-git-branch]") as HTMLElement | null;
const menu = () => document.querySelector("[data-git-branch-menu]") as HTMLElement | null;
const row = () => menu()?.querySelector("[data-git-worktree]") as HTMLElement | null;
const toggle = () => row()?.querySelector("[data-git-worktree-toggle]") as HTMLElement | null;
const stop = () => row()?.querySelector("[data-git-worktree-stop]") as HTMLElement | null;
const notice = () => menu()?.querySelector("[data-git-branch-notice]") as HTMLElement | null;
const errorBox = () => menu()?.querySelector("[data-git-branch-error]") as HTMLElement | null;

async function openMenu(): Promise<void> {
  await waitFor(() => expect(badge()).not.toBeNull());
  fireEvent.click(badge()!);
  await waitFor(() => expect(menu()).not.toBeNull());
}

describe("git 分支浮层的「Worktree」一栏（v0.10.1 需求2）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetGitBranchStoreForTest();
    resetGitWorktreeStoreForTest();
  });
  afterEach(async () => {
    cleanup();
    await i18n.changeLanguage("zh");
  });

  it("WT-1 新对话：最下面一栏是开关；打开后备好工作树，显示路径和分支，徽标和分支操作都对着工作树；停用并清理之后回到开关", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    backend.worktreeInfo = info("wt-1", ["main", "wt-1"]);
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId={null} />);
    await openMenu();
    expect(row()).not.toBeNull();
    expect(row()).toHaveTextContent("Worktree");
    expect(toggle()).toHaveAttribute("aria-checked", "false");
    expect(toggle()).not.toBeDisabled();
    expect(toggle()).toHaveAccessibleName("本次使用 Worktree");
    expect(row()).toHaveTextContent("不动你的主目录");
    expect(stop()).toBeNull();
    expect(badge()).toHaveTextContent("main");

    fireEvent.click(toggle()!);
    await waitFor(() =>
      expect(invokeCommand).toHaveBeenCalledWith("git_worktree_add", { projectPath: PROJECT, agentId: "jishu-self", sessionId: null }),
    );
    // 打开之后：路径（相对项目根）和分支，按钮「停用并清理」；开关收起来
    await waitFor(() => expect(row()).toHaveTextContent(".jishu-hub/worktrees/wt-1"));
    expect(row()).toHaveTextContent("分支：wt-1");
    expect(row()).toHaveTextContent("这个新对话会在这个工作树里运行");
    expect(stop()).not.toBeNull();
    expect(stop()).not.toBeDisabled();
    expect(toggle()).toBeNull();
    // 开关一打开，这个对话的命令就在工作树里跑了：徽标说的是工作树的分支，git 都去工作树里问
    //（2026-12-09 更正：原来这里断言「备着的工作树不影响徽标」——真机上开关打开之后徽标还是项目目录的分支，
    // 这时候切分支改的是主目录，和「主目录不动」对不上）
    await waitFor(() => expect(badge()).toHaveTextContent("wt-1"));
    expect(invokeCommand).toHaveBeenCalledWith("git_branch_info", { projectPath: PROJECT, worktreePath: WT });
    // 清单是工作树的那一份（项目目录那一份里没有 wt-1），对勾在工作树的分支上；切分支也在工作树里切
    expect(menu()!.querySelector('[data-git-branch-item="wt-1"] [data-git-branch-current]')).not.toBeNull();
    fireEvent.click(menu()!.querySelector('[data-git-branch-item="main"]')!);
    await waitFor(() =>
      expect(invokeCommand).toHaveBeenCalledWith("git_branch_switch", { projectPath: PROJECT, worktreePath: WT, name: "main" }),
    );
    expect(backend.info.current).toBe("main");
    await waitFor(() => expect(menu()).toBeNull());

    await openMenu();
    fireEvent.click(stop()!);
    await waitFor(() =>
      expect(invokeCommand).toHaveBeenCalledWith("git_worktree_remove", { projectPath: PROJECT, agentId: "jishu-self", sessionId: null }),
    );
    await waitFor(() => expect(toggle()).not.toBeNull());
    await waitFor(() => expect(notice()).toHaveTextContent("已清理"));
    expect(row()).not.toHaveTextContent("worktrees");
    // 停用之后回到项目目录：徽标换回项目目录的分支
    await waitFor(() => expect(badge()).toHaveTextContent("main"));
  });

  it("WT-12 在工作树里新建分支之后：「Worktree」那一栏写着的分支跟着换（徽标和清单换了的同一下）", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    backend.worktreeInfo = info("wt-1", ["main", "wt-1"]);
    backend.worktree = inWorktree();
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    await waitFor(() => expect(badge()).toHaveTextContent("wt-1"));
    await openMenu();
    expect(row()).toHaveTextContent("分支：wt-1");

    fireEvent.click(menu()!.querySelector("[data-git-branch-new]")!);
    fireEvent.change(menu()!.querySelector("[data-git-branch-name]")!, { target: { value: "feature/x" } });
    fireEvent.click(menu()!.querySelector("[data-git-branch-create]")!);
    await waitFor(() =>
      expect(invokeCommand).toHaveBeenCalledWith("git_branch_create", { projectPath: PROJECT, worktreePath: WT, name: "feature/x" }),
    );
    // 浮层还开着：徽标是新的分支，这一栏写着的也是新的分支（撤掉「切 / 建 / 拉取之后重问这一栏」会停在上一个）
    await waitFor(() => expect(badge()).toHaveTextContent("feature/x"));
    await waitFor(() => expect(row()).toHaveTextContent("分支：feature/x"));
    expect(row()).not.toHaveTextContent("分支：wt-1");
    expect(backend.worktree?.active?.branch).toBe("feature/x");
  });

  it("WT-2 在工作树里的会话：徽标读的是工作树的分支，切分支也在工作树里切；停用并清理之后回到项目目录", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    backend.worktreeInfo = info("wt-1", ["main", "wt-1"]);
    backend.worktree = inWorktree();
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    // 没等「在不在工作树里」的答案之前不画徽标；答案回来，画的是工作树的分支
    await waitFor(() => expect(badge()).toHaveTextContent("wt-1"));
    expect(invokeCommand).toHaveBeenCalledWith("git_branch_info", { projectPath: PROJECT, worktreePath: WT });

    await openMenu();
    expect(row()).toHaveTextContent("工作树：.jishu-hub/worktrees/wt-1");
    expect(row()).toHaveTextContent("分支：wt-1");
    expect(row()).toHaveTextContent("回到主目录");
    expect(toggle()).toBeNull();

    fireEvent.click(menu()!.querySelector('[data-git-branch-item="main"]')!);
    await waitFor(() =>
      expect(invokeCommand).toHaveBeenCalledWith("git_branch_switch", { projectPath: PROJECT, worktreePath: WT, name: "main" }),
    );
    await waitFor(() => expect(menu()).toBeNull());

    await openMenu();
    fireEvent.click(stop()!);
    await waitFor(() =>
      expect(invokeCommand).toHaveBeenCalledWith("git_worktree_remove", { projectPath: PROJECT, agentId: "jishu-self", sessionId: "sess-1" }),
    );
    // 回到主目录：徽标换回项目目录的分支，之后的 git 都不带工作树路径
    await waitFor(() => expect(badge()).toHaveTextContent("main"));
    expect(invokeCommand).toHaveBeenCalledWith("git_branch_info", { projectPath: PROJECT, worktreePath: null });
    await waitFor(() => expect(notice()).toHaveTextContent("已停用"));
    // 已经开始的会话不在工作树里：开关灰着（见 WT-3）
    await waitFor(() => expect(toggle()).not.toBeNull());
    expect(toggle()).toBeDisabled();
  });

  it("WT-3 已有的会话不在工作树里：开关灰着并说明原因，点了也不发", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-9" />);
    await openMenu();
    expect(toggle()).toBeDisabled();
    expect(row()).toHaveTextContent("已经开始的对话不能改用工作树");
    fireEvent.click(toggle()!);
    await act(async () => {});
    expect(backend.commands()).not.toContain("git_worktree_add");
  });

  it("WT-4 回合进行中：开关和「停用并清理」都置灰，点了也不发（和切分支同一处判断）", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    const first = render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId={null} turnActive />);
    await openMenu();
    expect(toggle()).toBeDisabled();
    expect(menu()).toHaveTextContent("回合进行中");
    first.unmount();

    backend.worktreeInfo = info("wt-1", ["wt-1"]);
    backend.worktree = inWorktree();
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" turnActive />);
    await openMenu();
    expect(stop()).toBeDisabled();
    fireEvent.click(stop()!);
    await act(async () => {});
    expect(backend.commands()).not.toContain("git_worktree_remove");
    expect(backend.commands()).not.toContain("git_worktree_add");
  });

  it("WT-5 本项目里别的会话有回合在跑（后端报 running_turns > 0）：一样置灰", async () => {
    const backend = fakeBackend(info("main", ["main"], 1));
    backend.worktreeInfo = info("wt-1", ["wt-1"], 1);
    backend.worktree = inWorktree();
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    await openMenu();
    expect(stop()).toBeDisabled();
  });

  it("WT-6 这家智能体不支持工作树：徽标照常，没有这一栏；没给智能体时也不问", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    backend.worktree = null;
    const view = render(<GitBranchBadge projectPath={PROJECT} agentId="codex" sessionId={null} />);
    await openMenu();
    expect(row()).toBeNull();
    expect(badge()).toHaveTextContent("main");
    view.unmount();
    cleanup();
    resetGitBranchStoreForTest();
    resetGitWorktreeStoreForTest();

    vi.mocked(invokeCommand).mockClear();
    backend.calls.length = 0;
    render(<GitBranchBadge projectPath={PROJECT} />);
    await waitFor(() => expect(badge()).toHaveTextContent("main"));
    await waitFor(() => expect(backend.commands()).toContain("git_branch_info"));
    expect(backend.commands()).not.toContain("git_worktree_info");
  });

  it("WT-7 工作树里有没提交的改动：停用被挡下，按界面语言说明原因，工作树还在", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    backend.worktreeInfo = info("wt-1", ["wt-1"]);
    backend.worktree = inWorktree();
    backend.removeError = "[worktree_dirty] " + WT;
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    await openMenu();
    fireEvent.click(stop()!);
    await waitFor(() => expect(errorBox()).toHaveTextContent("工作树里有没提交的改动"));
    expect(errorBox()).not.toHaveTextContent("[worktree_dirty]");
    expect(errorBox()).not.toHaveTextContent("D:\\repo");
    // 这一栏照旧：还在工作树里
    expect(stop()).not.toBeNull();
    expect(stop()).not.toBeDisabled();
    expect(badge()).toHaveTextContent("wt-1");
  });

  it("WT-8 会话回到了主目录、但工作树没删掉：说出来是哪一个、为什么", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    backend.worktreeInfo = info("wt-1", ["wt-1"]);
    backend.worktree = inWorktree();
    backend.removeKept = [{ path: WT, reason: "[worktree_dirty] " + WT }];
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    await openMenu();
    fireEvent.click(stop()!);
    await waitFor(() => expect(notice()).toHaveTextContent("工作树没有删掉"));
    expect(notice()).toHaveTextContent("工作树里有没提交的改动");
    expect(badge()).toHaveTextContent("main");
  });

  it("WT-9 空仓库建不出工作树：三段式——做了什么、为什么、怎么办；git 的原话收在技术信息里", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    vi.mocked(invokeCommand).mockImplementation(async (command, args) => {
      backend.calls.push([command, args]);
      if (command === "git_branch_info") return backend.info;
      if (command === "git_worktree_info") return noWorktree();
      if (command === "git_worktree_add") throw new Error("启用工作树失败：fatal: invalid reference: HEAD");
      throw new Error("unexpected command " + command);
    });
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId={null} />);
    await openMenu();
    fireEvent.click(toggle()!);
    await waitFor(() => expect(errorBox()?.querySelector('[data-error-part="what"]')).toHaveTextContent("启用工作树失败"));
    expect(errorBox()?.querySelector('[data-error-part="why"]')).toHaveTextContent("还没有任何提交");
    expect(errorBox()?.querySelector('[data-error-part="how"]')?.textContent).toMatch(/先提交一次/);
    expect(errorBox()?.querySelector("[data-error-details-text]")).toHaveTextContent("fatal: invalid reference: HEAD");
  });

  it("WT-10 「在不在工作树里」还没问出来：先不画徽标，免得闪一下主目录的分支", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    vi.mocked(invokeCommand).mockImplementation(async (command, args) => {
      backend.calls.push([command, args]);
      if (command === "git_worktree_info") return new Promise<null>(() => {});
      return backend.info;
    });
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    await waitFor(() => expect(backend.commands()).toContain("git_branch_info"));
    await act(async () => {});
    expect(badge()).toBeNull();
  });

  it("WT-11 英文界面：这一栏全英文（标题、开关、路径、分支、按钮、提示）", async () => {
    await i18n.changeLanguage("en");
    const backend = fakeBackend(info("main", ["main"]));
    backend.worktreeInfo = info("wt-1", ["wt-1"]);
    backend.worktree = inWorktree();
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    await openMenu();
    expect(row()).toHaveTextContent("Stop & clean up");
    expect(row()).toHaveTextContent("Branch: wt-1");
    expect(row()!.textContent ?? "").not.toMatch(CJK);
    // 已有的会话不在工作树里：灰着的开关和它的说明
    cleanup();
    backend.worktree = noWorktree();
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-9" />);
    await openMenu();
    expect(toggle()).toBeDisabled();
    expect(row()!.textContent ?? "").not.toMatch(CJK);
    expect(row()).toHaveTextContent("Use a worktree for this conversation");
  });
});
