/**
 * v0.10.0 需求5 第 6 条：输入框「+」旁的 git 分支徽标。
 * 用户原话：「会话输入框，+号旁边显示 git相关分支能力类似workbuddy这种功能，注意这是识别到当前项目是git项目才出现」
 * 对应用例 tests/06-测试清单.md CU-9（界面上的真实路径是 CG-5 ~ CG-7）。
 */
import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeCommand } from "@/hooks/use-invoke";
import type { GitBranchInfo, GitWorktreeInfo, GitWorktreeRemoveResult } from "./types";
import { resetGitBranchStoreForTest, BUSY_REFRESH_INTERVAL_MS } from "./use-git-branch";
import { resetGitWorktreeStoreForTest } from "./use-git-worktree";
import { GitBranchBadge } from "./git-branch-badge";

vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: vi.fn() }));

const info = (current: string, names: string[], detached = false): GitBranchInfo => ({
  current,
  detached,
  branches: names.map((name) => ({ name, current: !detached && name === current })),
  running_turns: 0,
});

/** hub 给这个对话建的工作树（Windows 写法，和后端给的一样）。 */
const WT = "D:\\repo\\.jishu-hub\\worktrees\\wt-1";
const noWorktree = (): GitWorktreeInfo => ({ active: null, pending: null });

/**
 * 一个假的仓库：记着当前分支，按命令名应答。
 * v0.10.1 需求2：主目录和工作树各记一份分支（`worktreeInfo`），`worktree` 是「Worktree」那一栏的答案
 * （null = 这家智能体不支持 / 不是 git 项目，界面不画这一栏）。
 */
function fakeRepo(initial: GitBranchInfo) {
  const repo = {
    info: initial,
    worktreeInfo: null as GitBranchInfo | null,
    worktree: noWorktree() as GitWorktreeInfo | null,
    calls: [] as Array<[string, Record<string, unknown> | undefined]>,
  };
  vi.mocked(invokeCommand).mockImplementation(async (command, args) => {
    repo.calls.push([command, args]);
    // git 在哪个目录里问：带了工作树路径就是工作树，否则是项目目录
    const inWorktree = typeof args?.worktreePath === "string" && args.worktreePath.length > 0;
    const current = () => (inWorktree ? repo.worktreeInfo : repo.info);
    if (command === "git_branch_info") return current();
    if (command === "git_worktree_info") return repo.worktree;
    if (command === "git_worktree_add") {
      repo.worktree = { active: null, pending: { path: WT, branch: "wt-1" } };
      return repo.worktree;
    }
    if (command === "git_worktree_remove") {
      const released = repo.worktree?.active ? 1 : 0;
      repo.worktree = noWorktree();
      const result: GitWorktreeRemoveResult = { ...repo.worktree, released, kept: [] };
      return result;
    }
    if (command === "git_branch_switch") {
      const name = String(args?.name);
      if (name === "conflicted") throw new Error("切换分支失败：error: Your local changes to the following files would be overwritten by checkout:\n\tsrc/a.ts");
      if (inWorktree) repo.worktreeInfo = info(name, repo.worktreeInfo?.branches.map((b) => b.name) ?? []);
      else repo.info = info(name, repo.info.branches.map((b) => b.name));
      return current();
    }
    if (command === "git_branch_create") {
      const name = String(args?.name);
      repo.info = info(name, [...repo.info.branches.map((b) => b.name), name].sort());
      return repo.info;
    }
    if (command === "git_branch_pull") return { ...current(), summary: "Already up to date." };
    throw new Error("unexpected command " + command);
  });
  return repo;
}

const badge = () => document.querySelector("[data-git-branch]") as HTMLElement | null;
const menu = () => document.querySelector("[data-git-branch-menu]") as HTMLElement | null;
const branchItem = (name: string) => menu()?.querySelector(`[data-git-branch-item="${name}"]`) as HTMLElement | null;

describe("输入框「+」旁的 git 分支徽标（需求5 第 6 条）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetGitBranchStoreForTest();
    resetGitWorktreeStoreForTest();
  });
  afterEach(() => {
    cleanup();
  });

  it("CU-9a 不是 git 仓库（后端回 null）→ 不画徽标；没有项目路径 → 不画也不问后端", async () => {
    fakeRepo(info("main", ["main"]));
    vi.mocked(invokeCommand).mockImplementation(async () => null);
    const view = render(<GitBranchBadge projectPath="D:/plain" />);
    await waitFor(() => expect(invokeCommand).toHaveBeenCalledWith("git_branch_info", { projectPath: "D:/plain", worktreePath: null }));
    expect(badge()).toBeNull();
    view.unmount();
    vi.mocked(invokeCommand).mockClear();
    render(<GitBranchBadge projectPath={null} />);
    expect(badge()).toBeNull();
    expect(invokeCommand).not.toHaveBeenCalled();
  });

  it("CU-9b git 仓库 → 徽标显示当前分支；点开列出本地分支（当前打勾）、搜索框、拉取更新、新建分支", async () => {
    fakeRepo(info("feature_v0.10.0", ["master", "feature/v0.10.0", "feature/v0.9.1"]));
    render(<GitBranchBadge projectPath="D:/repo" />);
    await waitFor(() => expect(badge()).toHaveTextContent("feature_v0.10.0"));
    expect(badge()).toHaveAttribute("title", "当前分支：feature_v0.10.0");
    fireEvent.click(badge()!);
    await waitFor(() => expect(menu()).not.toBeNull());
    expect(menu()).toHaveTextContent("本地分支");
    expect(branchItem("master")).not.toBeNull();
    expect(branchItem("feature/v0.9.1")).not.toBeNull();
    expect(branchItem("feature_v0.10.0")?.querySelector("[data-git-branch-current]")).not.toBeNull();
    expect(menu()!.querySelector("[data-git-branch-search]")).not.toBeNull();
    expect(menu()!.querySelector("[data-git-branch-pull]")).not.toBeNull();
    expect(menu()!.querySelector("[data-git-branch-new]")).not.toBeNull();
  });

  it("CU-9c 点另一条分支 → 切过去、徽标跟着变、清单收起；切换被挡住时浮层不收、显示 git 的原话、徽标不变", async () => {
    const repo = fakeRepo(info("main", ["conflicted", "feature/one", "main"]));
    render(<GitBranchBadge projectPath="D:/repo" />);
    await waitFor(() => expect(badge()).toHaveTextContent("main"));
    fireEvent.click(badge()!);
    await waitFor(() => expect(menu()).not.toBeNull());
    fireEvent.click(branchItem("feature/one")!);
    await waitFor(() => expect(badge()).toHaveTextContent("feature/one"));
    // v0.10.1 需求2：不在工作树里的会话，git 照旧在项目目录里问（不带工作树路径）
    expect(invokeCommand).toHaveBeenCalledWith("git_branch_switch", { projectPath: "D:/repo", worktreePath: null, name: "feature/one" });
    await waitFor(() => expect(menu()).toBeNull());

    fireEvent.click(badge()!);
    await waitFor(() => expect(menu()).not.toBeNull());
    fireEvent.click(branchItem("conflicted")!);
    await waitFor(() => expect(menu()!.querySelector("[data-git-branch-error]")).toHaveTextContent("Your local changes"));
    expect(badge()).toHaveTextContent("feature/one");
    expect(menu()).not.toBeNull();
    expect(repo.calls.filter((c) => c[0] === "git_branch_switch")).toHaveLength(2);
    // v0.10.1 需求1 A3-1：是三段式——第一句是做了什么，为什么 / 怎么办是人话，git 原话默认收在技术信息里
    const box = menu()!.querySelector("[data-git-branch-error]") as HTMLElement;
    expect(box.querySelector('[data-error-part="what"]')).toHaveTextContent("切换分支失败");
    expect(box.querySelector('[data-error-part="why"]')).toHaveTextContent("有改了还没提交的文件");
    expect(box.querySelector('[data-error-part="how"]')?.textContent).toMatch(/提交或暂存/);
    expect(box.querySelector('[data-error-part="details"]')).not.toHaveAttribute("open");
    expect(box.querySelector("[data-error-details-text]")).toHaveTextContent("would be overwritten by checkout");
  });

  it("CU-32 失败是三段式：认得出的 git 原话有两句人话、原话收在技术信息里；认不出的只有第一句和原话（v0.10.1 需求1 A3-1）", async () => {
    const repo = fakeRepo(info("main", ["main"]));
    vi.mocked(invokeCommand).mockImplementation(async (command, args) => {
      repo.calls.push([command, args]);
      if (command === "git_branch_info") return repo.info;
      if (command === "git_branch_create") throw new Error("新建分支失败：fatal: a branch 'dup' already exists");
      if (command === "git_branch_pull") throw new Error("拉取更新失败：fatal: some brand new git message");
      throw new Error("unexpected command " + command);
    });
    render(<GitBranchBadge projectPath="D:/repo" />);
    await waitFor(() => expect(badge()).toHaveTextContent("main"));
    fireEvent.click(badge()!);
    await waitFor(() => expect(menu()).not.toBeNull());

    // ① 新建一个已经存在的分支名
    fireEvent.click(menu()!.querySelector("[data-git-branch-new]")!);
    const input = (await waitFor(() => menu()!.querySelector("[data-git-branch-name]"))) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "dup" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(menu()!.querySelector('[data-error-part="why"]')).toHaveTextContent("已经有一支分支"));
    const box = menu()!.querySelector("[data-git-branch-error]") as HTMLElement;
    expect(box.querySelector('[data-error-part="what"]')).toHaveTextContent("新建分支失败");
    expect(box.querySelector('[data-error-part="how"]')?.textContent).toMatch(/换一个名字/);
    expect(box.querySelector('[data-error-part="details"]')).not.toHaveAttribute("open");
    expect(box.querySelector("[data-error-details-text]")).toHaveTextContent("fatal: a branch 'dup' already exists");
    expect(badge()).toHaveTextContent("main");
    expect(menu()).not.toBeNull();

    // ② 认不出的：只有第一句和原话
    fireEvent.click(menu()!.querySelector("[data-git-branch-pull]")!);
    await waitFor(() => expect(menu()!.querySelector('[data-error-part="what"]')).toHaveTextContent("拉取更新失败"));
    expect(menu()!.querySelector('[data-error-part="why"]')).toBeNull();
    expect(menu()!.querySelector("[data-error-details-text]")).toHaveTextContent("fatal: some brand new git message");
  });

  it("CU-9d 搜索按名字过滤；新建分支：空名不发，填了名字 → 创建并切过去、徽标变、清单里有它", async () => {
    const repo = fakeRepo(info("main", ["main", "feature/x"]));
    render(<GitBranchBadge projectPath="D:/repo" />);
    await waitFor(() => expect(badge()).not.toBeNull());
    fireEvent.click(badge()!);
    await waitFor(() => expect(menu()).not.toBeNull());
    fireEvent.change(menu()!.querySelector("[data-git-branch-search]")!, { target: { value: "X" } });
    expect(branchItem("feature/x")).not.toBeNull();
    expect(branchItem("main")).toBeNull();
    fireEvent.change(menu()!.querySelector("[data-git-branch-search]")!, { target: { value: "zzz" } });
    expect(menu()).toHaveTextContent("没有匹配的分支");
    fireEvent.change(menu()!.querySelector("[data-git-branch-search]")!, { target: { value: "" } });

    fireEvent.click(menu()!.querySelector("[data-git-branch-new]")!);
    const input = (await waitFor(() => menu()!.querySelector("[data-git-branch-name]"))) as HTMLInputElement;
    fireEvent.click(menu()!.querySelector("[data-git-branch-create]")!);
    expect(repo.calls.map((c) => c[0])).not.toContain("git_branch_create");
    fireEvent.change(input, { target: { value: "feature/y" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(badge()).toHaveTextContent("feature/y"));
    expect(repo.calls.find((c) => c[0] === "git_branch_create")?.[1]).toEqual({ projectPath: "D:/repo", worktreePath: null, name: "feature/y" });
    expect(branchItem("feature/y")).not.toBeNull();
  });

  it("CU-9e 拉取更新 → 调 git_branch_pull，浮层里显示 git 说的一句", async () => {
    const repo = fakeRepo(info("main", ["main"]));
    render(<GitBranchBadge projectPath="D:/repo" />);
    await waitFor(() => expect(badge()).not.toBeNull());
    fireEvent.click(badge()!);
    await waitFor(() => expect(menu()).not.toBeNull());
    fireEvent.click(menu()!.querySelector("[data-git-branch-pull]")!);
    await waitFor(() => expect(menu()!.querySelector("[data-git-branch-notice]")).toHaveTextContent("Already up to date."));
    expect(repo.calls.map((c) => c[0])).toContain("git_branch_pull");
  });

  it("CU-9f 同一个项目的两个会话共享结果：一边切了分支，另一边的徽标跟着变，且只问了一次后端", async () => {
    const repo = fakeRepo(info("main", ["main", "dev"]));
    const a = render(<GitBranchBadge projectPath="D:/repo" />);
    const b = render(<GitBranchBadge projectPath="D:/repo" />);
    await waitFor(() => expect(badge()).not.toBeNull());
    await act(async () => {});
    expect(repo.calls.filter((c) => c[0] === "git_branch_info")).toHaveLength(1);
    fireEvent.click(document.querySelectorAll("[data-git-branch]")[1]);
    await waitFor(() => expect(menu()).not.toBeNull());
    fireEvent.click(branchItem("dev")!);
    await waitFor(() => {
      const names = [...document.querySelectorAll("[data-git-branch]")].map((n) => n.textContent);
      expect(names).toEqual(["dev", "dev"]);
    });
    a.unmount();
    b.unmount();
  });

  it("CU-9g 回合进行中 → 徽标还在、浮层能开，但切换 / 拉取 / 新建都置灰，点了不发；回合里切过的分支结束后能读到新的", async () => {
    const repo = fakeRepo(info("main", ["main", "dev"]));
    const view = render(<GitBranchBadge projectPath="D:/repo" turnActive />);
    await waitFor(() => expect(badge()).not.toBeNull());
    fireEvent.click(badge()!);
    await waitFor(() => expect(menu()).not.toBeNull());
    expect(menu()).toHaveTextContent("回合进行中");
    expect(branchItem("dev")).toBeDisabled();
    expect(menu()!.querySelector("[data-git-branch-pull]")).toBeDisabled();
    expect(menu()!.querySelector("[data-git-branch-new]")).toBeDisabled();
    fireEvent.click(branchItem("dev")!);
    fireEvent.click(menu()!.querySelector("[data-git-branch-pull]")!);
    await act(async () => {});
    // 浮层打开时本来就会再读一次分支；除了读，不该发任何切换 / 拉取
    expect(repo.calls.map((c) => c[0]).filter((c) => c !== "git_branch_info")).toEqual([]);

    // 智能体在回合里自己切了分支：结束后再读一次就是新的
    repo.info = info("dev", ["dev", "main"]);
    view.rerender(<GitBranchBadge projectPath="D:/repo" turnActive={false} />);
    await waitFor(() => expect(badge()).toHaveTextContent("dev"));
  });

  it("回合结束（turnActive 由真变假）→ 重新问一次后端（智能体可能自己切过分支）", async () => {
    const repo = fakeRepo(info("main", ["main"]));
    const view = render(<GitBranchBadge projectPath="D:/repo" turnActive />);
    await waitFor(() => expect(repo.calls.filter((c) => c[0] === "git_branch_info")).toHaveLength(1));
    view.rerender(<GitBranchBadge projectPath="D:/repo" turnActive={false} />);
    await waitFor(() => expect(repo.calls.filter((c) => c[0] === "git_branch_info")).toHaveLength(2));
  });

  it("CU-9i 本项目里别的会话有回合在跑（后端报 running_turns > 0，本会话是空闲的）→ 一样置灰、显示同一句提示；回合数回到 0 就能切——收口批 R-C P1-2", async () => {
    const repo = fakeRepo({ ...info("main", ["main", "dev"]), running_turns: 1 });
    render(<GitBranchBadge projectPath="D:/repo" />);
    await waitFor(() => expect(badge()).toHaveTextContent("main"));
    expect(badge()).not.toBeNull();
    fireEvent.click(badge()!);
    await waitFor(() => expect(menu()).not.toBeNull());
    expect(menu()).toHaveTextContent("回合进行中");
    expect(branchItem("dev")).toBeDisabled();
    expect(menu()!.querySelector("[data-git-branch-pull]")).toBeDisabled();
    expect(menu()!.querySelector("[data-git-branch-new]")).toBeDisabled();
    await act(async () => {});
    expect(repo.calls.map((c) => c[0]).filter((c) => c !== "git_branch_info")).toEqual([]);

    // 那个会话结束了：浮层一开就重新问后端，读到 0 → 能切
    repo.info = info("main", ["main", "dev"]);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(menu()).toBeNull());
    fireEvent.click(badge()!);
    await waitFor(() => expect(branchItem("dev")).not.toBeDisabled());
    expect(menu()).not.toHaveTextContent("回合进行中");
    fireEvent.click(branchItem("dev")!);
    await waitFor(() => expect(badge()).toHaveTextContent("dev"));
  });

  it("CU-9j 点下去那一刻才开始了一个回合（前端还不知道）：后端执行前的闸挡下来，浮层里按界面语言显示同一句提示——收口批 R-C P1-2", async () => {
    const repo = fakeRepo(info("main", ["main", "dev"]));
    render(<GitBranchBadge projectPath="D:/repo" />);
    await waitFor(() => expect(badge()).toHaveTextContent("main"));
    fireEvent.click(badge()!);
    await waitFor(() => expect(menu()).not.toBeNull());
    vi.mocked(invokeCommand).mockImplementation(async (command, args) => {
      repo.calls.push([command, args]);
      if (command === "git_branch_info") return repo.info;
      if (command === "git_branch_switch") {
        throw new Error("[turn_running] 这个项目里有 1 个会话的回合还在进行，现在动分支会换掉它们脚下的分支；等它们结束（或先停止）再切。");
      }
      throw new Error("unexpected command " + command);
    });
    fireEvent.click(branchItem("dev")!);
    await waitFor(() => expect(menu()!.querySelector("[data-git-branch-error]")).toHaveTextContent("回合进行中"));
    expect(menu()!.querySelector("[data-git-branch-error]")).not.toHaveTextContent("[turn_running]");
    // 这一句是「现在不能做」的说明，不是失败：不画成三段式（v0.10.1 需求1 A3-1）
    expect(menu()!.querySelector("[data-git-branch-error] [data-error-part]")).toBeNull();
    expect(badge()).toHaveTextContent("main");
    expect(menu()).not.toBeNull();
  });

  it("CU-9k 后端的闸挡下来之后：除了浮层里的提示，按真值重读——清单和拉取 / 新建跟着置灰——收口批二轮评审 P1-5", async () => {
    const repo = fakeRepo(info("main", ["main", "dev"]));
    render(<GitBranchBadge projectPath="D:/repo" />);
    await waitFor(() => expect(badge()).toHaveTextContent("main"));
    fireEvent.click(badge()!);
    await waitFor(() => expect(menu()).not.toBeNull());
    expect(branchItem("dev")).not.toBeDisabled();
    // 点下去那一刻别的会话的回合开始了：切换被闸挡下，之后读回来 running_turns = 1
    repo.info = { ...info("main", ["main", "dev"]), running_turns: 1 };
    vi.mocked(invokeCommand).mockImplementation(async (command, args) => {
      repo.calls.push([command, args]);
      if (command === "git_branch_info") return repo.info;
      if (command === "git_branch_switch") throw new Error("[turn_running] 这个项目里有 1 个会话的回合还在进行。");
      throw new Error("unexpected command " + command);
    });
    fireEvent.click(branchItem("dev")!);
    await waitFor(() => expect(menu()!.querySelector("[data-git-branch-error]")).toHaveTextContent("回合进行中"));
    await waitFor(() => expect(branchItem("dev")).toBeDisabled());
    expect(menu()!.querySelector("[data-git-branch-pull]")).toBeDisabled();
    expect(menu()!.querySelector("[data-git-branch-new]")).toBeDisabled();
  });

  it("CU-9l 别的会话的回合结束了（不是本会话，没有通知到这里）：忙的期间定时重读，置灰自己解除，回到 0 就不再读——收口批二轮评审 P1-5", async () => {
    vi.useFakeTimers();
    try {
      const repo = fakeRepo({ ...info("main", ["main", "dev"]), running_turns: 1 });
      render(<GitBranchBadge projectPath="D:/repo" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(badge()).toHaveTextContent("main");
      const reads = () => repo.calls.filter((c) => c[0] === "git_branch_info").length;
      expect(reads()).toBe(1);
      // 那边的回合结束了
      repo.info = info("main", ["main", "dev"]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BUSY_REFRESH_INTERVAL_MS - 100);
      });
      expect(reads()).toBe(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(reads()).toBe(2);
      // 回到 0：定时器收掉，不再起 git 进程
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BUSY_REFRESH_INTERVAL_MS * 3);
      });
      expect(reads()).toBe(2);
      fireEvent.click(badge()!);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(menu()).not.toBeNull();
      expect(menu()).not.toHaveTextContent("回合进行中");
      expect(branchItem("dev")).not.toBeDisabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("CU-9h 后端给的不是分支信息（旧版后端 / 调用层给了 undefined）→ 不画徽标、不报错", async () => {
    vi.mocked(invokeCommand).mockImplementation(async () => undefined);
    render(<GitBranchBadge projectPath="D:/repo" />);
    await waitFor(() => expect(invokeCommand).toHaveBeenCalledWith("git_branch_info", { projectPath: "D:/repo", worktreePath: null }));
    await act(async () => {});
    expect(badge()).toBeNull();
  });
});

/**
 * v0.10.1 需求1 B2-6（走查 UI-P2-4）：git 浮层打开时不露半行。
 * 走查原话是「打开时自动滚到当前分支、顶上露半行空白」——实测这个浮层从来不滚（代码里也没有滚动定位），
 * 真实存在的是两处：清单的可视高度不是行高的整数倍，最下面那一行被切掉一小条贴着底栏；
 * 在清单里滚下去之后再搜索，留在原处的话过滤后的头一行会被切掉一截。
 */
describe("git 分支浮层的清单不露半行（v0.10.1 需求1 B2-6）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetGitBranchStoreForTest();
    resetGitWorktreeStoreForTest();
  });
  afterEach(() => {
    cleanup();
  });

  const SOURCE = fs.readFileSync(path.resolve(__dirname, "git-branch-badge.tsx"), "utf8");
  /** Tailwind 的间距刻度：1 = 0.25rem（`py-1.5` → 0.375；`p-1` → 0.25）。 */
  const spacing = (classes: string, prefix: string) => {
    const hit = classes.split(/\s+/).find((cls) => cls.startsWith(prefix));
    expect(hit, `「${classes}」里要有 ${prefix}…`).toBeTruthy();
    return Number(hit!.slice(prefix.length)) * 0.25;
  };

  it("清单的可视高度 = 整数行 × 行高 + 清单的上内边距（行的高矮变了这里必须跟着变）", () => {
    const item = /const itemClass =\s*"([^"]+)"/.exec(SOURCE)![1];
    const list = /data-git-branch-list="" className="([^"]+)"/.exec(SOURCE)![1];
    // 一行 = text-sm 的行高（1.25rem，项目没有改它）+ 上下内边距
    expect(item.split(/\s+/)).toContain("text-sm");
    const row = 1.25 + 2 * spacing(item, "py-");
    // 只加上内边距：清单溢出时下内边距在内容的最后，不占窗口（多算它，下一行就会露出同样宽的一条）
    const total = row * 8 + spacing(list, "p-");
    expect(list.split(/\s+/)).toContain(`max-h-[${total}rem]`);
    expect(list.split(/\s+/)).toContain("overflow-y-auto");
  });

  it("在清单里滚下去之后再搜索，清单回到顶部", async () => {
    fakeRepo(info("main", ["main", ...Array.from({ length: 12 }, (_, i) => `feature/${i}`)]));
    render(<GitBranchBadge projectPath="D:/repo" />);
    await waitFor(() => expect(badge()).toHaveTextContent("main"));
    fireEvent.click(badge()!);
    await waitFor(() => expect(menu()).not.toBeNull());
    const list = menu()!.querySelector("[data-git-branch-list]") as HTMLElement;
    // jsdom 不排版：滚到哪就记到哪，正好拿来摆位置
    list.scrollTop = 90;
    fireEvent.change(menu()!.querySelector("[data-git-branch-search]")!, { target: { value: "feature/1" } });
    await waitFor(() => expect(list.scrollTop).toBe(0));
  });
});
