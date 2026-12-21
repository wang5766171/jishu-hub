/**
 * 「Worktree 模式」一栏的数据层（use-git-worktree.ts；v0.10.1 需求2 建、v0.10.2 需求16 改形状）。
 * - 按（项目，智能体，会话）各问各的，同一个同时只问一次；
 * - 没有项目目录或智能体时不问（徽标本来就不画，这一栏也不画），直接当有答案；
 * - 后端回 null = 这家智能体不支持 / 不是 git 项目：有答案，但这一栏不画；
 * - 问失败也算「问过了」（徽标照常画，不卡住），原因给浮层；再问成功就清掉；
 * - 改动之后的那一次重问（rereadGitWorktree）不跟已经在路上的那一次共用——它读的是改动之前的样子：
 *   在途的回来之后接着再读一次，在途的结果不写；普通的重问照旧「同一个同时只问一次」。
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invokeCommand } from "@/hooks/use-invoke";
import { rereadGitWorktree, refreshGitWorktree, resetGitWorktreeStoreForTest, useGitWorktree } from "./use-git-worktree";

vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: vi.fn() }));

const calls = () => vi.mocked(invokeCommand).mock.calls.map((call) => call[0]);

describe("useGitWorktree：「Worktree 模式」一栏的数据层（v0.10.2 需求16 的形状）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetGitWorktreeStoreForTest();
  });

  it("按（项目，智能体，会话）各问各的；同一个同时只问一次", async () => {
    const inWorktree = {
      mode: true,
      active: { path: "D:/p/.jishu-hub/worktrees/wt-a", branch: "wt-a" },
      trees: [{ path: "D:/p/.jishu-hub/worktrees/wt-a", branch: "wt-a", used_by: "main", dirty: false }],
    };
    vi.mocked(invokeCommand).mockImplementation(async (command, args) => {
      if (command === "git_worktree_info") {
        // 已有的会话：开了模式、在树里；新对话（没有会话号）：开关没拨开
        return typeof args?.sessionId === "string" ? inWorktree : { mode: false, active: null, trees: [] };
      }
      throw new Error("unexpected command " + command);
    });
    const a = renderHook(() => useGitWorktree("D:/p", "jishu-self", "sess-1"));
    const b = renderHook(() => useGitWorktree("D:/p", "jishu-self", "sess-1"));
    const c = renderHook(() => useGitWorktree("D:/p", "jishu-self", null));
    await waitFor(() => expect(a.result.current.ready && b.result.current.ready && c.result.current.ready).toBe(true));
    // 同一个（项目，智能体，会话）的两处只问了一次；新对话那一处是另一次
    expect(calls().filter((command) => command === "git_worktree_info")).toHaveLength(2);
    expect(vi.mocked(invokeCommand)).toHaveBeenNthCalledWith(1, "git_worktree_info", {
      projectPath: "D:/p",
      agentId: "jishu-self",
      sessionId: "sess-1",
    });
    expect(a.result.current.info).toEqual(inWorktree);
    expect(b.result.current.info).toEqual(inWorktree);
    expect(c.result.current.info).toEqual({ mode: false, active: null, trees: [] });
  });

  it("换了会话：重新问新会话的", async () => {
    vi.mocked(invokeCommand).mockResolvedValue({ mode: false, active: null, trees: [] });
    const view = renderHook(({ sessionId }) => useGitWorktree("D:/p", "jishu-self", sessionId), {
      initialProps: { sessionId: null as string | null },
    });
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    expect(calls()).toEqual(["git_worktree_info"]);
    view.rerender({ sessionId: "sess-2" });
    // 换了会话：新会话的答案还没有，先不算「问过了」
    expect(view.result.current.ready).toBe(false);
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    expect(calls()).toHaveLength(2);
    expect(vi.mocked(invokeCommand)).toHaveBeenLastCalledWith("git_worktree_info", {
      projectPath: "D:/p",
      agentId: "jishu-self",
      sessionId: "sess-2",
    });
  });

  it("没有项目目录、或没有智能体：不问，直接当有答案（空）", () => {
    const noAgent = renderHook(() => useGitWorktree("D:/p", null, null));
    const noProject = renderHook(() => useGitWorktree(null, "jishu-self", "sess-1"));
    expect(noAgent.result.current).toMatchObject({ ready: true, info: null, readError: null });
    expect(noProject.result.current).toMatchObject({ ready: true, info: null, readError: null });
    expect(invokeCommand).not.toHaveBeenCalled();
  });

  it("后端回 null（这家智能体不支持 / 不是 git 项目）：有答案，这一栏不画", async () => {
    vi.mocked(invokeCommand).mockResolvedValue(null);
    const view = renderHook(() => useGitWorktree("D:/plain", "codex", null));
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    expect(view.result.current.info).toBeNull();
    expect(view.result.current.readError).toBeNull();
  });

  it("问失败：也算问过了（徽标不卡着），原因给浮层；再问成功就清掉", async () => {
    vi.mocked(invokeCommand).mockRejectedValueOnce(new Error("读取失败啦"));
    const view = renderHook(() => useGitWorktree("D:/p", "jishu-self", "sess-1"));
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    expect(view.result.current.info).toBeNull();
    expect(view.result.current.readError).toBe("读取失败啦");

    vi.mocked(invokeCommand).mockResolvedValue({ mode: true, active: null, trees: [] });
    await act(async () => {
      await view.result.current.refresh();
    });
    expect(view.result.current.readError).toBeNull();
    expect(view.result.current.info?.mode).toBe(true);
  });

  it("外面也能让它重问（浮层打开、打开开关之后）", async () => {
    vi.mocked(invokeCommand).mockResolvedValue({ mode: false, active: null, trees: [] });
    const view = renderHook(() => useGitWorktree("D:/p", "jishu-self", "sess-1"));
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    vi.mocked(invokeCommand).mockResolvedValue({ mode: true, active: null, trees: [] });
    await act(async () => {
      await refreshGitWorktree("D:/p", "jishu-self", "sess-1");
    });
    expect(view.result.current.info?.mode).toBe(true);
  });

  it("读还在路上时改动之后重问：不并到它身上——在途的结果不写，回来之后接着再读一次，返回的等补读", async () => {
    const stale = { mode: true, active: { path: "D:/p/.jishu-hub/worktrees/wt-a", branch: "wt-a" }, trees: [] };
    const fresh = { mode: true, active: { path: "D:/p/.jishu-hub/worktrees/wt-a", branch: "feature/new" }, trees: [] };
    // 第一次读悬着不回（真机上浮层打开时那一下：每棵树都要起几个 git 进程）
    let releaseFirst!: (value: unknown) => void;
    vi.mocked(invokeCommand).mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = resolve; }));
    const view = renderHook(() => useGitWorktree("D:/p", "jishu-self", "sess-1"));
    expect(view.result.current.ready).toBe(false);

    // 路上时改动发生了（切换 / 新建之后那一下重问）：第二次读才是补读的那一次，它也先悬着
    let releaseSecond!: (value: unknown) => void;
    vi.mocked(invokeCommand).mockImplementationOnce(() => new Promise((resolve) => { releaseSecond = resolve; }));
    let settled = false;
    await act(async () => {
      void rereadGitWorktree("D:/p", "jishu-self", "sess-1").then(() => { settled = true; });
    });
    expect(settled).toBe(false);
    expect(calls().filter((command) => command === "git_worktree_info")).toHaveLength(1);

    // 悬着的那次现在带着旧样子回来：不写（已经知道它旧了），接着补读
    await act(async () => {
      releaseFirst(stale);
      await Promise.resolve();
    });
    expect(calls().filter((command) => command === "git_worktree_info")).toHaveLength(2);
    expect(view.result.current.info).toBeNull();
    expect(settled).toBe(false);

    // 补读回来：写的是补读的，等补读的调用方这时才落定
    await act(async () => {
      releaseSecond(fresh);
    });
    expect(view.result.current.info).toEqual(fresh);
    expect(settled).toBe(true);
  });

  it("在途期间改动之后重问了好几次：只补读一次", async () => {
    let releaseFirst!: (value: unknown) => void;
    vi.mocked(invokeCommand).mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = resolve; }));
    renderHook(() => useGitWorktree("D:/p", "jishu-self", "sess-1"));
    vi.mocked(invokeCommand).mockResolvedValue({ mode: false, active: null, trees: [] });
    await act(async () => {
      void rereadGitWorktree("D:/p", "jishu-self", "sess-1");
      void rereadGitWorktree("D:/p", "jishu-self", "sess-1");
      void rereadGitWorktree("D:/p", "jishu-self", "sess-1");
    });
    await act(async () => {
      releaseFirst({ mode: true, active: null, trees: [] });
      await Promise.resolve();
    });
    await waitFor(() => expect(calls().filter((command) => command === "git_worktree_info")).toHaveLength(2));
  });

  it("改动之前的普通重问（浮层打开、挂载）照旧：同一个同时只问一次", async () => {
    let releaseFirst!: (value: unknown) => void;
    vi.mocked(invokeCommand).mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = resolve; }));
    renderHook(() => useGitWorktree("D:/p", "jishu-self", "sess-1"));
    renderHook(() => useGitWorktree("D:/p", "jishu-self", "sess-1"));
    await act(async () => {
      void refreshGitWorktree("D:/p", "jishu-self", "sess-1");
    });
    await act(async () => {
      releaseFirst({ mode: false, active: null, trees: [] });
      await Promise.resolve();
    });
    await waitFor(() => expect(calls().filter((command) => command === "git_worktree_info")).toHaveLength(1));
  });
});
