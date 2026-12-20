/**
 * v0.10.2 需求16 第二步：「Worktree 模式」一栏本身（git-worktree-row.tsx）——开关打开不建树、
 * 一组树一行一棵（路径 / 分支 / 谁在用 / 脏不脏、每行「进入」「清理」、子代理的树只列不动）、
 * 「停用并清理」按整组、置灰。
 */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { displayWorktreePath, GitWorktreeRow } from "./git-worktree-row";
import type { GitWorktreeInfo, GitWorktreeTree } from "./types";

const tree = (over: Partial<GitWorktreeTree> & Pick<GitWorktreeTree, "path">): GitWorktreeTree => ({
  branch: "wt-01a2b3c4-1",
  used_by: "main",
  dirty: false,
  ...over,
});

const props = (over?: {
  sessionId?: string | null;
  info?: Partial<GitWorktreeInfo>;
  locked?: boolean;
  working?: boolean;
}) => ({
  projectPath: "D:\\work\\app",
  // null 是「新对话」的合法值，不能被 ?? 吞掉。
  sessionId: over && "sessionId" in over ? over.sessionId! : "sess-1",
  info: {
    mode: true,
    active: { path: "D:\\work\\app\\.jishu-hub\\worktrees\\wt-01a2b3c4-1", branch: "wt-01a2b3c4-1" },
    trees: [
      tree({
        path: "D:\\work\\app\\.jishu-hub\\worktrees\\wt-01a2b3c4-1",
        used_by: "main",
      }),
      tree({
        path: "D:\\work\\app\\.jishu-hub\\worktrees\\wt-01a2b3c4-2",
        branch: "wt-01a2b3c4-2",
        used_by: "free",
        dirty: true,
      }),
    ],
    ...over?.info,
  } as GitWorktreeInfo,
  locked: over?.locked ?? false,
  working: over?.working ?? false,
  onEnable: vi.fn(),
  onEnter: vi.fn(),
  onCleanTree: vi.fn(),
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

describe("「Worktree 模式」一栏（v0.10.2 需求16 第二步）", () => {
  afterEach(() => cleanup());

  it("新对话：一个开关，打开**不建树**——没有树、没有「停用并清理」，说明起手在主目录", () => {
    const own = props({
      sessionId: null,
      info: { mode: false, active: null, trees: [] },
    });
    const view = render(<GitWorktreeRow {...own} />);
    const row = view.container.querySelector("[data-git-worktree]") as HTMLElement;
    expect(row.querySelector("[data-git-worktree-toggle]")).not.toBeNull();
    expect(row.querySelector("[data-git-worktree-tree]")).toBeNull();
    expect(row.querySelector("[data-git-worktree-stop]")).toBeNull();
    expect(row.querySelector("[data-git-worktree-hint]")).toHaveTextContent("起手在项目主目录");
    // 拨开：叫外面记模式（不建树的事在后端）
    fireEvent.click(row.querySelector("[data-git-worktree-toggle]")!);
    expect(own.onEnable).toHaveBeenCalledWith(true);
  });

  it("新对话、开关已经拨开：勾着，还是没有树", () => {
    const own = props({ sessionId: null, info: { mode: true, active: null, trees: [] } });
    const view = render(<GitWorktreeRow {...own} />);
    const row = view.container.querySelector("[data-git-worktree]") as HTMLElement;
    expect(row.querySelector("[data-git-worktree-toggle]")).toHaveAttribute("data-state", "checked");
    expect(row.querySelector("[data-git-worktree-stop]")).toBeNull();
  });

  it("已有的会话开了模式：一组树一行一棵（路径 / 分支 / 谁在用 / 脏不脏），每行「进入」「清理」，最下「停用并清理」", () => {
    const own = props();
    const view = render(<GitWorktreeRow {...own} />);
    const row = view.container.querySelector("[data-git-worktree]") as HTMLElement;
    const rows = row.querySelectorAll("[data-git-worktree-tree]");
    expect(rows.length).toBe(2);
    const first = rows[0];
    expect(first.querySelector("[title]")).toHaveAttribute(
      "title",
      "D:\\work\\app\\.jishu-hub\\worktrees\\wt-01a2b3c4-1",
    );
    expect(first).toHaveTextContent(".jishu-hub/worktrees/wt-01a2b3c4-1");
    expect(first).toHaveTextContent("分支：wt-01a2b3c4-1");
    expect(first).toHaveTextContent("本会话在用");
    expect(first).not.toHaveTextContent("有改动");
    const second = rows[1];
    expect(second).toHaveTextContent("没人用");
    expect(second).toHaveTextContent("有改动");
    // 每行的按钮：进入 / 清理
    expect(row.querySelectorAll("[data-git-worktree-enter]").length).toBe(2);
    expect(row.querySelectorAll("[data-git-worktree-clean]").length).toBe(2);
    fireEvent.click(second.querySelector("[data-git-worktree-enter]")!);
    expect(own.onEnter).toHaveBeenCalledWith("D:\\work\\app\\.jishu-hub\\worktrees\\wt-01a2b3c4-2");
    fireEvent.click(second.querySelector("[data-git-worktree-clean]")!);
    expect(own.onCleanTree).toHaveBeenCalledWith("D:\\work\\app\\.jishu-hub\\worktrees\\wt-01a2b3c4-2");
    // 最下面按整组的那个
    expect(row.querySelector("[data-git-worktree-stop]")).toHaveTextContent("停用并清理");
    fireEvent.click(row.querySelector("[data-git-worktree-stop]")!);
    expect(own.onStop).toHaveBeenCalledTimes(1);
  });

  it("正在用的那棵不给「进入」（已经在了）；子代理的树只列不动——按钮点不动、有一句说明", () => {
    const own = props({
      info: {
        trees: [
          tree({ path: "D:\\work\\app\\.jishu-hub\\worktrees\\wt-01a2b3c4-1", used_by: "main" }),
          tree({
            path: "C:\\Users\\me\\.jishu-hub\\worktrees\\app\\pi-worktree-run-1",
            branch: "pi-subagents/run-1",
            used_by: "subagent",
            dirty: true,
          }),
        ],
      },
    });
    const view = render(<GitWorktreeRow {...own} />);
    const row = view.container.querySelector("[data-git-worktree]") as HTMLElement;
    const rows = row.querySelectorAll("[data-git-worktree-tree]");
    expect(rows.length).toBe(2);
    expect(rows[0].querySelector("[data-git-worktree-enter]")!).toBeDisabled();
    const sub = rows[1];
    expect(sub.querySelector("[data-git-worktree-enter]")!).toBeDisabled();
    expect(sub.querySelector("[data-git-worktree-clean]")!).toBeDisabled();
    expect(sub).toHaveTextContent("子代理在用");
    expect(row.querySelector("[data-git-worktree-subagents]")).toHaveTextContent("子代理的工作树由子代理自己管理");
  });

  it("游离 HEAD 的树：写明没有分支", () => {
    const own = props({
      info: {
        trees: [tree({ path: "D:\\work\\app\\.jishu-hub\\worktrees\\wt-x", branch: null })],
      },
    });
    const view = render(<GitWorktreeRow {...own} />);
    expect(view.container.querySelector("[data-git-worktree-tree]")).toHaveTextContent("游离 HEAD");
  });

  it("「已在用」的高亮按归一化比路径（斜杠写法不同也算同一棵；大小写只在 Windows 上忽略）", () => {
    const own = props({
      info: {
        active: { path: "D:/work/app/.jishu-hub/worktrees/wt-01a2b3c4-1", branch: "wt-01a2b3c4-1" },
        trees: [
          tree({
            path: "D:\\work\\app\\.jishu-hub\\worktrees\\wt-01a2b3c4-1",
            used_by: "main",
          }),
          tree({
            path: "D:\\work\\app\\.jishu-hub\\worktrees\\wt-01a2b3c4-2",
            used_by: "free",
          }),
        ],
      },
    });
    const view = render(<GitWorktreeRow {...own} />);
    const row = view.container.querySelector("[data-git-worktree]") as HTMLElement;
    const rows = row.querySelectorAll("[data-git-worktree-tree]");
    // 正在用的那棵写法不同也要认出来：「进入」不给（已经在它里面），第二棵照常能进。
    expect(rows[0].querySelector("[data-git-worktree-enter]")!).toBeDisabled();
    expect(rows[0]).toHaveTextContent("本会话在用");
    expect(rows[1].querySelector("[data-git-worktree-enter]")!).toBeEnabled();
  });

  it("已有的会话没开模式也没树：开关灰着，说明开始了的对话不能中途改", () => {
    const own = props({ info: { mode: false, active: null, trees: [] } });
    const view = render(<GitWorktreeRow {...own} />);
    const row = view.container.querySelector("[data-git-worktree]") as HTMLElement;
    expect(row.querySelector("[data-git-worktree-toggle]")).toBeDisabled();
    expect(row.querySelector("[data-git-worktree-hint]")).toHaveTextContent("不能中途改成 Worktree 模式");
  });

  it("置灰的时候按钮点不动；正在操作时「停用并清理」在转圈", () => {
    const own = props({ locked: true });
    const view = render(<GitWorktreeRow {...own} />);
    const stop = view.container.querySelector("[data-git-worktree-stop]") as HTMLElement;
    expect(stop).toBeDisabled();
    fireEvent.click(stop);
    expect(own.onStop).not.toHaveBeenCalled();
    const enter = view.container.querySelectorAll("[data-git-worktree-enter]")[1] as HTMLElement;
    expect(enter).toBeDisabled();
    cleanup();
    const busy = props({ working: true });
    const spinning = render(<GitWorktreeRow {...busy} />);
    expect(spinning.container.querySelector("[data-git-worktree-stop] .animate-spin")).not.toBeNull();
  });
});
