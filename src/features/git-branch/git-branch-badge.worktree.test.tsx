/**
 * git 分支浮层最下面一栏「Worktree 模式」（界面那一层；v0.10.2 需求16 第二步重写）。
 * 用户原话：「会话输入框，+号旁边显示 git相关分支能力类似workbuddy这种功能」——参考图最下面一栏是
 * 「Worktree / 本次使用 Worktree」，这一版把开关改成 Worktree 模式：打开不建树，起手在主目录。
 *
 * 真实路径（真的让智能体建树 / 换树 / 清理）在场景包 `git-worktree` 里；这里问的是界面：
 * 什么时候画开关、什么时候按组列树、徽标显示什么、置灰、失败怎么说。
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
/** hub 给这个会话建的工作树（后端给的是 Windows 写法）。 */
const WT = "D:\\repo\\.jishu-hub\\worktrees\\wt-01a2b3c4-1";

const info = (current: string, names: string[], runningTurns = 0): GitBranchInfo => ({
  current,
  detached: false,
  branches: names.map((name) => ({ name, current: name === current })),
  running_turns: runningTurns,
});

const noWorktree = (): GitWorktreeInfo => ({ mode: false, active: null, trees: [] });
const modeInMain = (): GitWorktreeInfo => ({ mode: true, active: null, trees: [] });
const inWorktree = (mode = true): GitWorktreeInfo => ({
  mode,
  active: { path: WT, branch: "wt-01a2b3c4-1" },
  trees: [
    { path: WT, branch: "wt-01a2b3c4-1", used_by: "main", dirty: false },
    { path: "D:\\repo\\.jishu-hub\\worktrees\\wt-01a2b3c4-2", branch: "wt-01a2b3c4-2", used_by: "free", dirty: true },
  ],
});

/**
 * 假的后端：主目录和工作树各记一份分支；`worktree` 是「Worktree 模式」那一栏的答案
 * （null = 不支持 / 不是 git 项目）。`removeResult`：下一次「停用并清理 / 清理一棵」回什么。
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
    if (command === "git_worktree_mode") {
      const enabled = Boolean(args?.enabled);
      backend.worktree = enabled ? modeInMain() : noWorktree();
      return backend.worktree;
    }
    if (command === "git_worktree_enter") {
      backend.worktree = inWorktree();
      backend.worktreeInfo = info("wt-01a2b3c4-1", ["main", "wt-01a2b3c4-1"]);
      return backend.worktree;
    }
    if (command === "git_worktree_remove_tree") {
      if (backend.removeError) throw new Error(backend.removeError);
      const result: GitWorktreeRemoveResult = { mode: true, active: null, trees: [], released: 0, kept: backend.removeKept };
      return result;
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
      else backend.info = info(name, [...(backend.info.branches.map((b) => b.name) ?? []), name]);
      if (atWorktree && backend.worktree?.active) backend.worktree = { ...backend.worktree, active: { path: WT, branch: name } };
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
const enterOf = (path: string) => row()?.querySelector(`[data-git-worktree-enter="${CSS.escape(path)}"]`) as HTMLElement | null;
const cleanOf = (path: string) => row()?.querySelector(`[data-git-worktree-clean="${CSS.escape(path)}"]`) as HTMLElement | null;
const notice = () => menu()?.querySelector("[data-git-branch-notice]") as HTMLElement | null;
const errorBox = () => menu()?.querySelector("[data-git-branch-error]") as HTMLElement | null;

async function openMenu(): Promise<void> {
  await waitFor(() => expect(badge()).not.toBeNull());
  fireEvent.click(badge()!);
  await waitFor(() => expect(menu()).not.toBeNull());
}

describe("git 分支浮层的「Worktree 模式」一栏（v0.10.2 需求16 第二步）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetGitBranchStoreForTest();
    resetGitWorktreeStoreForTest();
  });
  afterEach(async () => {
    cleanup();
    await i18n.changeLanguage("zh");
  });

  it("WT-1 新对话：开关打开**不建树**——只记模式，徽标显示「Worktree」，拨回去即撤", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId={null} />);
    await openMenu();
    expect(row()).not.toBeNull();
    expect(toggle()).toHaveAttribute("aria-checked", "false");
    expect(toggle()).not.toBeDisabled();
    expect(row()).toHaveTextContent("起手在项目主目录");
    expect(stop()).toBeNull();
    // 没开模式：徽标是主目录的分支
    expect(badge()).toHaveTextContent("main");

    fireEvent.click(toggle()!);
    await waitFor(() =>
      expect(invokeCommand).toHaveBeenCalledWith("git_worktree_mode", {
        projectPath: PROJECT,
        agentId: "jishu-self",
        sessionId: null,
        enabled: true,
      }),
    );
    // 打开之后：开关勾着，还是这一栏（没有建出树来）；徽标只显示「Worktree」
    await waitFor(() => expect(toggle()).toHaveAttribute("aria-checked", "true"));
    expect(row()).toHaveTextContent("Worktree 模式");
    expect(row()).not.toHaveTextContent("worktrees");
    await waitFor(() => expect(badge()).toHaveTextContent("Worktree"));
    expect(badge()).not.toHaveTextContent("main");
    // 没有建树的调用
    expect(backend.commands()).not.toContain("git_worktree_enter");

    // 拨回去：撤掉
    fireEvent.click(toggle()!);
    await waitFor(() =>
      expect(invokeCommand).toHaveBeenCalledWith("git_worktree_mode", {
        projectPath: PROJECT,
        agentId: "jishu-self",
        sessionId: null,
        enabled: false,
      }),
    );
    await waitFor(() => expect(badge()).toHaveTextContent("main"));
  });

  it("WT-2 已有的会话开了模式、进了树：徽标「Worktree · <分支>」，git 去树里问；一行一棵、每行「进入」「清理」", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    backend.worktreeInfo = info("wt-01a2b3c4-1", ["main", "wt-01a2b3c4-1"]);
    backend.worktree = inWorktree();
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    await waitFor(() => expect(badge()).toHaveTextContent("Worktree · wt-01a2b3c4-1"));
    expect(badge()).not.toHaveTextContent("main");
    expect(invokeCommand).toHaveBeenCalledWith("git_branch_info", { projectPath: PROJECT, worktreePath: WT });

    await openMenu();
    expect(toggle()).toBeNull();
    const rows = row()!.querySelectorAll("[data-git-worktree-tree]");
    expect(rows.length).toBe(2);
    expect(rows[0]).toHaveTextContent(".jishu-hub/worktrees/wt-01a2b3c4-1");
    expect(rows[0]).toHaveTextContent("分支：wt-01a2b3c4-1");
    expect(rows[0]).toHaveTextContent("本会话在用");
    expect(rows[1]).toHaveTextContent("没人用");
    expect(rows[1]).toHaveTextContent("有改动");
    // 正在用的那棵不给「进入」；另一棵给
    expect(enterOf(WT)).toBeDisabled();
    expect(enterOf("D:\\repo\\.jishu-hub\\worktrees\\wt-01a2b3c4-2")).not.toBeDisabled();
    fireEvent.click(cleanOf("D:\\repo\\.jishu-hub\\worktrees\\wt-01a2b3c4-2")!);
    await waitFor(() =>
      expect(invokeCommand).toHaveBeenCalledWith("git_worktree_remove_tree", {
        projectPath: PROJECT,
        agentId: "jishu-self",
        sessionId: "sess-1",
        path: "D:\\repo\\.jishu-hub\\worktrees\\wt-01a2b3c4-2",
        confirm: false,
      }),
    );
    await waitFor(() => expect(notice()).toHaveTextContent("已清理"));
  });

  it("WT-2b 每行「进入」：换到那棵树（下一回合起），git 从那一刻起对着它问", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    backend.worktree = modeInMain();
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    await waitFor(() => expect(badge()).toHaveTextContent("Worktree"));
    // 名下还没有树：浮层里只有停用并清理（模式关掉用）
    await openMenu();
    expect(stop()).not.toBeNull();
    // 后端说有了一组树（别的路建的）：每行可以进入
    backend.worktree = inWorktree();
    fireEvent.click(menu()!.querySelector("[data-git-branch-search]")!);
    cleanup();
    resetGitBranchStoreForTest();
    resetGitWorktreeStoreForTest();
    backend.worktreeInfo = info("wt-01a2b3c4-1", ["main", "wt-01a2b3c4-1"]);
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    await openMenu();
    fireEvent.click(enterOf("D:\\repo\\.jishu-hub\\worktrees\\wt-01a2b3c4-2")!);
    await waitFor(() =>
      expect(invokeCommand).toHaveBeenCalledWith("git_worktree_enter", {
        projectPath: PROJECT,
        agentId: "jishu-self",
        sessionId: "sess-1",
        path: "D:\\repo\\.jishu-hub\\worktrees\\wt-01a2b3c4-2",
      }),
    );
    await waitFor(() => expect(notice()).toHaveTextContent("下一回合"));
  });

  it("WT-3 已有的会话没开模式也没树：开关灰着并说明原因，点了也不发", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-9" />);
    await openMenu();
    expect(toggle()).toBeDisabled();
    expect(row()).toHaveTextContent("不能中途改成 Worktree 模式");
    fireEvent.click(toggle()!);
    await act(async () => {});
    expect(backend.commands()).not.toContain("git_worktree_mode");
  });

  it("WT-4 回合进行中：开关、进入、清理和「停用并清理」都置灰，点了也不发（和切分支同一处判断）", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    const first = render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId={null} turnActive />);
    await openMenu();
    expect(toggle()).toBeDisabled();
    expect(menu()).toHaveTextContent("回合进行中");
    first.unmount();

    backend.worktreeInfo = info("wt-01a2b3c4-1", ["wt-01a2b3c4-1"]);
    backend.worktree = inWorktree();
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" turnActive />);
    await openMenu();
    expect(stop()).toBeDisabled();
    expect(enterOf(WT)).toBeDisabled();
    expect(cleanOf(WT)).toBeDisabled();
    fireEvent.click(stop()!);
    await act(async () => {});
    expect(backend.commands()).not.toContain("git_worktree_remove");
    expect(backend.commands()).not.toContain("git_worktree_mode");
  });

  it("WT-5 本项目里别的会话有回合在跑（后端报 running_turns > 0）：一样置灰", async () => {
    const backend = fakeBackend(info("main", ["main"], 1));
    backend.worktreeInfo = info("wt-01a2b3c4-1", ["wt-01a2b3c4-1"], 1);
    backend.worktree = inWorktree();
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    await openMenu();
    expect(stop()).toBeDisabled();
    expect(cleanOf(WT)).toBeDisabled();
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

  it("WT-7 清理一棵被挡下（脏）：按界面语言说明原因，树还在", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    backend.worktreeInfo = info("wt-01a2b3c4-1", ["wt-01a2b3c4-1"]);
    backend.worktree = inWorktree();
    backend.removeError = "[worktree_dirty] " + WT;
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    await openMenu();
    fireEvent.click(cleanOf("D:\\repo\\.jishu-hub\\worktrees\\wt-01a2b3c4-2")!);
    await waitFor(() => expect(errorBox()).toHaveTextContent("工作树里有没提交的改动"));
    expect(errorBox()).not.toHaveTextContent("[worktree_dirty]");
    expect(errorBox()).not.toHaveTextContent("D:\\repo");
    expect(badge()).toHaveTextContent("Worktree · wt-01a2b3c4-1");
  });

  it("WT-8 停用并清理：干净的删了、会话回主目录；没删掉的（脏 / 还在跑）说出来是哪一个、为什么", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    backend.worktreeInfo = info("wt-01a2b3c4-1", ["wt-01a2b3c4-1"]);
    backend.worktree = inWorktree();
    backend.removeKept = [{ path: WT, reason: "[worktree_dirty] " + WT }];
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    await openMenu();
    fireEvent.click(stop()!);
    await waitFor(() =>
      expect(invokeCommand).toHaveBeenCalledWith("git_worktree_remove", { projectPath: PROJECT, agentId: "jishu-self", sessionId: "sess-1", confirm: false }),
    );
    await waitFor(() => expect(notice()).toHaveTextContent("工作树没有删掉"));
    expect(notice()).toHaveTextContent("工作树里有没提交的改动");
    // 模式关掉了：徽标回到主目录的分支
    await waitFor(() => expect(badge()).toHaveTextContent("main"));
    // 已有的会话没开模式也没树：开关灰着（见 WT-3）
    await waitFor(() => expect(toggle()).not.toBeNull());
    expect(toggle()).toBeDisabled();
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

  it("WT-12 超过删除阈值没自动删（v0.10.3 需求32）：说明带数字、弹「仍然清理」卡；点了才带 confirm 再删，没点不发", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    backend.worktreeInfo = info("wt-01a2b3c4-1", ["wt-01a2b3c4-1"]);
    backend.worktree = inWorktree();
    const review = "[worktree_review] " + WT + " 有 ≥6000 个文件 / 1.2 GB，超过删除阈值（文件 6000 > 5000）；没有自动删，要删请确认后手动清理";
    let calls = 0;
    vi.mocked(invokeCommand).mockImplementation(async (command, args) => {
      backend.calls.push([command, args]);
      if (command === "git_branch_info") return info("main", ["main"]);
      if (command === "git_worktree_info") return backend.worktree;
      if (command === "git_worktree_remove_tree") {
        calls += 1;
        if (args?.confirm) {
          backend.worktree = noWorktree();
          return { mode: false, active: null, trees: [], released: 0, kept: [] } as GitWorktreeRemoveResult;
        }
        return { mode: true, active: null, trees: [], released: 0, kept: [{ path: WT, reason: review }] } as GitWorktreeRemoveResult;
      }
      throw new Error("unexpected command " + command);
    });
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    await openMenu();
    fireEvent.click(cleanOf(WT)!);
    await waitFor(() => expect(notice()).toHaveTextContent("超过删除阈值"));
    expect(notice()).toHaveTextContent("6000");
    expect(notice()).not.toHaveTextContent("[worktree_review]");
    const ask = menu()?.querySelector("[data-git-worktree-review]") as HTMLElement | null;
    expect(ask).not.toBeNull();
    expect(ask).toHaveTextContent("仍然清理");
    // 第一次不带 confirm；卡出来了，树还在
    expect(calls).toBe(1);
    expect(invokeCommand).toHaveBeenCalledWith("git_worktree_remove_tree", {
      projectPath: PROJECT,
      agentId: "jishu-self",
      sessionId: "sess-1",
      path: WT,
      confirm: false,
    });
    expect(cleanOf(WT)).not.toBeNull();
    // 点「仍然清理」才带 confirm 再删一次；删完卡收起
    fireEvent.click(menu()!.querySelector("[data-git-worktree-review-confirm]")!);
    await waitFor(() => expect(calls).toBe(2));
    expect(invokeCommand).toHaveBeenCalledWith("git_worktree_remove_tree", {
      projectPath: PROJECT,
      agentId: "jishu-self",
      sessionId: "sess-1",
      path: WT,
      confirm: true,
    });
    await waitFor(() => expect(menu()?.querySelector("[data-git-worktree-review]")).toBeNull());
  });

  it("WT-12b 卡上点「先不删」：不再发删除，卡收起，树还在", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    backend.worktreeInfo = info("wt-01a2b3c4-1", ["wt-01a2b3c4-1"]);
    backend.worktree = inWorktree();
    backend.removeKept = [{ path: WT, reason: "[worktree_review] 超过删除阈值" }];
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    await openMenu();
    fireEvent.click(cleanOf(WT)!);
    await waitFor(() => expect(menu()?.querySelector("[data-git-worktree-review]")).not.toBeNull());
    fireEvent.click(menu()!.querySelector("[data-git-worktree-review-cancel]")!);
    await waitFor(() => expect(menu()?.querySelector("[data-git-worktree-review]")).toBeNull());
    expect(backend.commands().filter((c) => c === "git_worktree_remove_tree")).toHaveLength(1);
    expect(cleanOf(WT)).not.toBeNull();
  });

  it("WT-11 英文界面：这一栏全英文（标题、开关、组行的字段、按钮、提示）", async () => {
    await i18n.changeLanguage("en");
    const backend = fakeBackend(info("main", ["main"]));
    backend.worktreeInfo = info("wt-01a2b3c4-1", ["wt-01a2b3c4-1"]);
    backend.worktree = inWorktree();
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    await waitFor(() => expect(badge()).toHaveTextContent("Worktree · wt-01a2b3c4-1"));
    await openMenu();
    expect(row()).toHaveTextContent("Stop & clean up");
    expect(row()).toHaveTextContent("Branch: wt-01a2b3c4-1");
    expect(row()).toHaveTextContent("this conversation");
    expect(row()).toHaveTextContent("unused");
    expect(row()).toHaveTextContent("has changes");
    expect(row()).toHaveTextContent("Enter");
    expect(row()).toHaveTextContent("Clean");
    expect(row()!.textContent ?? "").not.toMatch(CJK);
    // 已有的会话不开模式：灰着的开关和它的说明
    cleanup();
    backend.worktree = noWorktree();
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-9" />);
    await openMenu();
    expect(toggle()).toBeDisabled();
    expect(row()!.textContent ?? "").not.toMatch(CJK);
    expect(row()).toHaveTextContent("Worktree mode");
  });
  it("WT-12 浮层打开时那次重问还没回来，在树里新建分支：徽标换成新分支（浮层不关）", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    backend.worktreeInfo = info("wt-01a2b3c4-1", ["main", "wt-01a2b3c4-1"]);
    backend.worktree = inWorktree();
    // 「Worktree」那一栏的每次重问都由这里放行（真机上每棵树要起几个 git 进程，慢）
    const inner = vi.mocked(invokeCommand).getMockImplementation()!;
    const reads: Array<(value: unknown) => void> = [];
    vi.mocked(invokeCommand).mockImplementation((command, args) => {
      if (command === "git_worktree_info") {
        return new Promise((resolve) => {
          reads.push(resolve);
        });
      }
      return inner(command, args);
    });
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId="sess-1" />);
    await act(async () => {
      reads[0](backend.worktree);
    });
    await waitFor(() => expect(badge()).toHaveTextContent("Worktree · wt-01a2b3c4-1"));

    // 打开浮层：这一次重问悬着不回
    await openMenu();
    expect(reads).toHaveLength(2);
    // 在树里新建分支（浮层不关）
    fireEvent.click(menu()!.querySelector("[data-git-branch-new]")!);
    fireEvent.change(menu()!.querySelector("[data-git-branch-name]")!, { target: { value: "feature/new" } });
    fireEvent.click(menu()!.querySelector("[data-git-branch-create]")!);
    await waitFor(() => expect(backend.commands()).toContain("git_branch_create"));
    expect(reads).toHaveLength(2);

    // 悬着的那次带着建分支之前的样子回来：不写，回来之后接着补读了一次
    await act(async () => {
      reads[1](inWorktree());
      await Promise.resolve();
    });
    await waitFor(() => expect(reads).toHaveLength(3));
    expect(badge()).toHaveTextContent("Worktree · wt-01a2b3c4-1");

    await act(async () => {
      reads[2](backend.worktree);
    });
    await waitFor(() => expect(badge()).toHaveTextContent("Worktree · feature/new"));
    expect(badge()).not.toHaveTextContent("wt-01a2b3c4-1");
    // 浮层还开着
    expect(menu()).not.toBeNull();
  });
  it("WT-13 浮层打开时那次重问还没回来，拨开开关：开关状态和徽标跟上（不并到在途的那次上）", async () => {
    const backend = fakeBackend(info("main", ["main"]));
    backend.worktree = noWorktree();
    const inner = vi.mocked(invokeCommand).getMockImplementation()!;
    const reads: Array<(value: unknown) => void> = [];
    vi.mocked(invokeCommand).mockImplementation((command, args) => {
      if (command === "git_worktree_info") {
        return new Promise((resolve) => {
          reads.push(resolve);
        });
      }
      return inner(command, args);
    });
    render(<GitBranchBadge projectPath={PROJECT} agentId="jishu-self" sessionId={null} />);
    await act(async () => {
      reads[0](backend.worktree);
    });
    await waitFor(() => expect(badge()).toHaveTextContent("main"));

    // 打开浮层：这一次重问悬着不回；这时拨开开关
    await openMenu();
    expect(reads).toHaveLength(2);
    fireEvent.click(toggle()!);
    await waitFor(() => expect(backend.commands()).toContain("git_worktree_mode"));

    // 悬着的那次带着拨之前的样子回来：不写，接着补读了一次
    await act(async () => {
      reads[1](noWorktree());
      await Promise.resolve();
    });
    await waitFor(() => expect(reads).toHaveLength(3));
    expect(toggle()).toHaveAttribute("aria-checked", "false");

    await act(async () => {
      reads[2](backend.worktree);
    });
    await waitFor(() => expect(toggle()).toHaveAttribute("aria-checked", "true"));
    await waitFor(() => expect(badge()).toHaveTextContent("Worktree"));
  });
});
