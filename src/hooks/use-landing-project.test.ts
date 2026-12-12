/**
 * 应用启动落在哪个项目上、没有当前项目时怎么办（useLandingProject）。
 *
 * 「第一次打开 → 落默认空间」这条路在真机上造不出条件（真实的「上次打开的项目」一直在），所以在这里对着替身走：
 * 后端的两条命令（读上次打开的项目、取默认空间）换成可以手动放行的Promise，什么时候回来由用例定。
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/types";

const { invokeMock, persistMock } = vi.hoisted(() => ({ invokeMock: vi.fn(), persistMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("@/lib/last-project", () => ({
  persistLastProjectChoice: (...args: unknown[]) => persistMock(...args),
}));
vi.mock("@/lib/dev-log", () => ({ devLog: vi.fn() }));

import { useLandingProject } from "./use-landing-project";
import { userFacingError } from "@/lib/user-facing-error";

const project = (encoded_name: string): Project => ({
  encoded_name,
  name: encoded_name.toUpperCase(),
  path: `/tmp/${encoded_name}`,
  session_count: 0,
  last_active: null,
  has_claude_md: false,
  agent_ids: [],
  initialized: true,
});
const A = project("a");
const B = project("b");
const DEFAULT = project("default");

/** 一条命令的下一次调用什么时候回来，由用例定。 */
interface Pending<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}
function pending<T>(): Pending<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let lastProject: Pending<string | null>;
let defaultWorkspace: Pending<Project>;

beforeEach(() => {
  localStorage.clear();
  invokeMock.mockReset();
  persistMock.mockReset();
  lastProject = pending<string | null>();
  defaultWorkspace = pending<Project>();
  invokeMock.mockImplementation(async (command: string) => {
    if (command === "load_last_project") return lastProject.promise;
    if (command === "get_default_workspace") return defaultWorkspace.promise;
    throw new Error(`替身不认识这条命令：${command}`);
  });
});

const callsOf = (command: string) => invokeMock.mock.calls.filter((call) => call[0] === command).length;

describe("useLandingProject：启动落在哪个项目上", () => {
  it("上次打开的项目还在清单里：落到它，不问默认空间，不改「上次打开的项目」", async () => {
    const onLanded = vi.fn();
    const hook = renderHook(() => useLandingProject([A, B], onLanded));
    await waitFor(() => expect(callsOf("load_last_project")).toBe(1));
    await act(async () => {
      lastProject.resolve("b");
    });
    expect(hook.result.current.currentProject).toBe(B);
    expect(hook.result.current.initialProjectRestored).toBe(true);
    expect(onLanded).toHaveBeenCalledTimes(1);
    expect(onLanded).toHaveBeenCalledWith(B);
    expect(callsOf("get_default_workspace")).toBe(0);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("没有上次打开的项目（第一次打开）：落默认空间，并把它记成上次打开的项目", async () => {
    const onLanded = vi.fn();
    const hook = renderHook(() => useLandingProject([A, B], onLanded));
    await waitFor(() => expect(callsOf("load_last_project")).toBe(1));
    await act(async () => {
      lastProject.resolve(null);
    });
    await waitFor(() => expect(callsOf("get_default_workspace")).toBe(1));
    // 默认空间还没回来：当前项目是空的，恢复那一趟已经走完
    expect(hook.result.current.currentProject).toBeNull();
    expect(hook.result.current.initialProjectRestored).toBe(true);
    expect(hook.result.current.landingError).toBeNull();
    await act(async () => {
      defaultWorkspace.resolve(DEFAULT);
    });
    expect(hook.result.current.currentProject).toBe(DEFAULT);
    expect(onLanded).toHaveBeenLastCalledWith(DEFAULT);
    expect(persistMock).toHaveBeenCalledTimes(1);
    expect(persistMock).toHaveBeenCalledWith(DEFAULT.encoded_name);
  });

  it("上次打开的项目已经不在清单里：也落默认空间", async () => {
    const hook = renderHook(() => useLandingProject([A, B]));
    await waitFor(() => expect(callsOf("load_last_project")).toBe(1));
    await act(async () => {
      lastProject.resolve("gone");
    });
    await waitFor(() => expect(callsOf("get_default_workspace")).toBe(1));
    await act(async () => {
      defaultWorkspace.resolve(DEFAULT);
    });
    expect(hook.result.current.currentProject).toBe(DEFAULT);
    expect(persistMock).toHaveBeenCalledWith(DEFAULT.encoded_name);
  });

  it("清单还没读到：不去读上次打开的项目，也不算恢复完", async () => {
    const hook = renderHook(({ projects }) => useLandingProject(projects), { initialProps: { projects: null as Project[] | null } });
    expect(hook.result.current.initialProjectRestored).toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
    hook.rerender({ projects: [A, B] });
    await waitFor(() => expect(callsOf("load_last_project")).toBe(1));
    await act(async () => {
      lastProject.resolve("a");
    });
    expect(hook.result.current.currentProject).toBe(A);
  });

  it("读上次打开的项目出了错：也算恢复完，接着落默认空间", async () => {
    const hook = renderHook(() => useLandingProject([A, B]));
    await waitFor(() => expect(callsOf("load_last_project")).toBe(1));
    await act(async () => {
      lastProject.reject(new Error("state.json 读不了"));
    });
    await waitFor(() => expect(callsOf("get_default_workspace")).toBe(1));
    expect(hook.result.current.initialProjectRestored).toBe(true);
    await act(async () => {
      defaultWorkspace.resolve(DEFAULT);
    });
    expect(hook.result.current.currentProject).toBe(DEFAULT);
  });
});

describe("useLandingProject：没有当前项目的时候、拿不到默认空间的时候", () => {
  it("启动以后当前项目没了：再落一次默认空间", async () => {
    const hook = renderHook(() => useLandingProject([A, B]));
    await waitFor(() => expect(callsOf("load_last_project")).toBe(1));
    await act(async () => {
      lastProject.resolve("a");
    });
    expect(hook.result.current.currentProject).toBe(A);
    expect(callsOf("get_default_workspace")).toBe(0);
    // 刷新以后当前项目不在清单里了（应用层把它置空）
    await act(async () => {
      hook.result.current.setCurrentProject(null);
    });
    await waitFor(() => expect(callsOf("get_default_workspace")).toBe(1));
    await act(async () => {
      defaultWorkspace.resolve(DEFAULT);
    });
    expect(hook.result.current.currentProject).toBe(DEFAULT);
    // 这一回不是人挑的：不改「上次打开的项目」
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("落默认空间的路上，别的路径已经切了项目：不覆盖它，也不改「上次打开的项目」", async () => {
    const onLanded = vi.fn();
    const hook = renderHook(() => useLandingProject([A, B], onLanded));
    await waitFor(() => expect(callsOf("load_last_project")).toBe(1));
    await act(async () => {
      lastProject.resolve(null);
    });
    await waitFor(() => expect(callsOf("get_default_workspace")).toBe(1));
    await act(async () => {
      hook.result.current.setCurrentProject(B);
    });
    await act(async () => {
      defaultWorkspace.resolve(DEFAULT);
    });
    expect(hook.result.current.currentProject).toBe(B);
    expect(onLanded).not.toHaveBeenCalledWith(DEFAULT);
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("默认空间拿不到：记下原因，不自己一遍遍重试；点了重试才再落一次", async () => {
    const hook = renderHook(() => useLandingProject([A, B]));
    await waitFor(() => expect(callsOf("load_last_project")).toBe(1));
    await act(async () => {
      lastProject.resolve(null);
    });
    await waitFor(() => expect(callsOf("get_default_workspace")).toBe(1));
    const failure = new Error("default workspace unavailable");
    await act(async () => {
      defaultWorkspace.reject(failure);
    });
    expect(hook.result.current.landingError).toBe(userFacingError(failure));
    expect(hook.result.current.currentProject).toBeNull();
    // 再渲染几遍：不会再去取
    for (let i = 0; i < 3; i++) {
      hook.rerender();
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(callsOf("get_default_workspace")).toBe(1);
    // 人点了重试：再取一次，这次拿到了
    const again = pending<Project>();
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "get_default_workspace") return again.promise;
      throw new Error(`替身不认识这条命令：${command}`);
    });
    await act(async () => {
      hook.result.current.retryLanding();
    });
    await waitFor(() => expect(callsOf("get_default_workspace")).toBe(2));
    expect(hook.result.current.landingError).toBeNull();
    await act(async () => {
      again.resolve(DEFAULT);
    });
    expect(hook.result.current.currentProject).toBe(DEFAULT);
    // 启动以后第一次落到项目上就是默认空间：记成「上次打开的项目」
    expect(persistMock).toHaveBeenCalledTimes(1);
    expect(persistMock).toHaveBeenCalledWith(DEFAULT.encoded_name);
  });
});
