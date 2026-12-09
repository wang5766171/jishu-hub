/**
 * v0.10.1 需求2：「Worktree」一栏本身（git-worktree-row.tsx）：路径怎么显示、游离 HEAD 怎么写、
 * 给新对话备着的工作树和在用的长得一样（路径 + 分支 +「停用并清理」）、置灰。
 */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { displayWorktreePath, GitWorktreeRow } from "./git-worktree-row";

const props = () => ({
  projectPath: "D:\\work\\app",
  sessionId: "sess-1",
  info: { active: { path: "D:\\work\\app\\.jishu-hub\\worktrees\\wt-1", branch: "wt-1" }, pending: null },
  locked: false,
  working: false,
  onEnable: vi.fn(),
  onStop: vi.fn(),
});

describe("工作树的路径按相对项目根显示", () => {
  it("在项目下面的去掉项目根；写法不同（斜杠、大小写）也算在下面；不在的照原样给", () => {
    expect(displayWorktreePath("D:\\work\\app\\.jishu-hub\\worktrees\\wt-1", "D:\\work\\app")).toBe(
      ".jishu-hub/worktrees/wt-1",
    );
    expect(displayWorktreePath("D:/work/app/.jishu-hub/worktrees/wt-1", "d:\\WORK\\app\\")).toBe(
      ".jishu-hub/worktrees/wt-1",
    );
    expect(displayWorktreePath("E:\\elsewhere\\wt-1", "D:\\work\\app")).toBe("E:\\elsewhere\\wt-1");
    // 只是开头像、不是它的下级
    expect(displayWorktreePath("D:\\work\\app2\\wt-1", "D:\\work\\app")).toBe("D:\\work\\app2\\wt-1");
  });
});

describe("「Worktree」一栏（v0.10.1 需求2）", () => {
  afterEach(() => cleanup());

  it("在用的：路径（悬停给全称）、分支、「停用并清理」；点了叫外面来收拾", () => {
    const own = props();
    const view = render(<GitWorktreeRow {...own} />);
    const row = view.container.querySelector("[data-git-worktree]") as HTMLElement;
    expect(row.querySelector("[data-git-worktree-path]")).toHaveTextContent("工作树：.jishu-hub/worktrees/wt-1");
    expect(row.querySelector("[data-git-worktree-path]")).toHaveAttribute("title", own.info.active.path);
    expect(row.querySelector("[data-git-worktree-branch]")).toHaveTextContent("分支：wt-1");
    expect(row.querySelector("[data-git-worktree-stop]")).toHaveTextContent("停用并清理");
    fireEvent.click(row.querySelector("[data-git-worktree-stop]")!);
    expect(own.onStop).toHaveBeenCalledTimes(1);
    expect(own.onEnable).not.toHaveBeenCalled();
  });

  it("游离 HEAD 的工作树：写明没有分支", () => {
    const own = { ...props(), info: { active: { path: "D:\\work\\app\\.jishu-hub\\worktrees\\wt-1", branch: null }, pending: null } };
    const view = render(<GitWorktreeRow {...own} />);
    expect(view.container.querySelector("[data-git-worktree-branch]")).toHaveTextContent("游离 HEAD");
  });

  it("给新对话备着的（还没有会话在用）：也是路径 + 分支 + 按钮，说的是这个新对话会在这里运行", () => {
    const own = { ...props(), sessionId: null, info: { active: null, pending: { path: "D:\\work\\app\\.jishu-hub\\worktrees\\wt-1", branch: "wt-1" } } };
    const view = render(<GitWorktreeRow {...own} />);
    const row = view.container.querySelector("[data-git-worktree]") as HTMLElement;
    expect(row).toHaveTextContent("这个新对话会在这个工作树里运行");
    expect(row).not.toHaveTextContent("停用后这个对话回到主目录");
    expect(row.querySelector("[data-git-worktree-stop]")).not.toBeNull();
  });

  it("置灰的时候按钮点不动；正在操作时按钮在转圈", () => {
    const own = { ...props(), locked: true };
    const view = render(<GitWorktreeRow {...own} />);
    const stop = view.container.querySelector("[data-git-worktree-stop]") as HTMLElement;
    expect(stop).toBeDisabled();
    fireEvent.click(stop);
    expect(own.onStop).not.toHaveBeenCalled();
    cleanup();
    const busy = { ...props(), working: true };
    const spinning = render(<GitWorktreeRow {...busy} />);
    expect(spinning.container.querySelector("[data-git-worktree-stop] .animate-spin")).not.toBeNull();
  });
});
