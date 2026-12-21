/**
 * git 分支徽标的数据层（use-git-branch.ts）里改动与重读的先后。
 * - 切换 / 新建 / 拉取的结果直接写进去；在它之前就已经在路上的那次重读回来时，不盖住它；
 * - 改动之前的普通重问照旧「同一个目录同时只读一次」。
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invokeCommand } from "@/hooks/use-invoke";
import { refreshGitBranch, resetGitBranchStoreForTest, useGitBranch } from "./use-git-branch";
import type { GitBranchInfo } from "./types";

vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: vi.fn() }));

const info = (current: string, names: string[]): GitBranchInfo => ({
  current,
  detached: false,
  branches: names.map((name) => ({ name, current: name === current })),
  running_turns: 0,
});
const reads = () => vi.mocked(invokeCommand).mock.calls.filter((call) => call[0] === "git_branch_info").length;

/** 起一个悬着不回的读取，返回放它回来的函数。 */
function pendingRead(): (value: unknown) => void {
  let release!: (value: unknown) => void;
  vi.mocked(invokeCommand).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
  return (value) => {
    release(value);
  };
}

describe("useGitBranch：重读的时序", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetGitBranchStoreForTest();
  });

  it("重读还在路上时切了分支：切换的结果写进去；在途的那次带着旧分支回来，不盖", async () => {
    const release = pendingRead();
    const view = renderHook(() => useGitBranch("D:/p", false, null));
    expect(view.result.current.visible).toBe(false);

    vi.mocked(invokeCommand).mockResolvedValue(info("feature/existing", ["main", "feature/existing"]));
    await act(async () => {
      await view.result.current.switchBranch("feature/existing");
    });
    expect(view.result.current.info?.current).toBe("feature/existing");

    await act(async () => {
      release(info("main", ["main", "feature/existing"]));
      await Promise.resolve();
    });
    // 旧分支的那次没有盖掉切换的结果
    expect(view.result.current.info?.current).toBe("feature/existing");
  });

  it("改动之前的普通重问（浮层打开、挂载、回合结束）照旧：同一个目录同时只读一次", async () => {
    let releaseFirst!: (value: unknown) => void;
    vi.mocked(invokeCommand).mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = resolve; }));
    const a = renderHook(() => useGitBranch("D:/p", false, null));
    const b = renderHook(() => useGitBranch("D:/p", false, null));
    await act(async () => {
      void refreshGitBranch("D:/p", null);
    });
    expect(reads()).toBe(1);
    await act(async () => {
      releaseFirst(info("main", ["main"]));
      await Promise.resolve();
    });
    await waitFor(() => expect(a.result.current.info?.current).toBe("main"));
    expect(b.result.current.info?.current).toBe("main");
    expect(reads()).toBe(1);
  });
});
