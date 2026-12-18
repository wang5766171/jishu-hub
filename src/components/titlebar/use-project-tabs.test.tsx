/**
 * 项目标签的状态灯怎么算（v0.10.1 需求1 C-8；评审 ⑩）。
 *
 * 「等你处理」的黄灯按项目下**所有**会话算：项目下有三条会话、等你回答的不是最近打开的那一条时，
 * 标签也要亮——行首黄点、会话头标记、入口角标都是按会话逐条算的，标签灯数的是同一批。
 * 以前它沿用未读灯的映射（项目最近会话的未读 = 标签的未读），只看最近那一条。
 *
 * 「会话 → 项目」取自后端「有回合在跑」的清单（chat_active_sessions）：这里把清单替成几行，
 * 「哪个会话里有事等你」用真的登记处（一个会话页替身登记进去）。只动 jsdom 的内存存储。
 */
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePublishSessionWaiting, type WaitingMap } from "@/features/session-kernel/session-waiting";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("@/features/session-kernel/signals", () => ({ subscribeSessionSignals: () => () => {} }));
vi.mock("@/features/session-kernel/session-unread", () => ({
  useSessionUnread: () => ({}),
  setUnread: vi.fn(),
  clearUnread: vi.fn(),
}));

import { LEAVE_NEW, useProjectTabs, waitingProjects } from "./use-project-tabs";

interface ActiveRow {
  session_id: string;
  agent_id: string;
  project_encoded: string;
}
const row = (session_id: string, project_encoded: string): ActiveRow => ({ session_id, agent_id: "jishu-self", project_encoded });

/** 后端「有回合在跑」的清单（替身）：清单一变、再轮询一次，标签条就读到新的。 */
let activeRows: ActiveRow[] = [];

/** 一个「会话页」替身：把「哪个会话里有几件事等你」登记进真的登记处；卸载就撤。 */
function Source({ map }: { map: WaitingMap }) {
  usePublishSessionWaiting(map);
  return null;
}

/** 让标签条再轮询一次（它除了定时，窗口拿到焦点也会轮询）。 */
const repoll = async () => {
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
};

beforeEach(() => {
  localStorage.clear();
  activeRows = [];
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string) => (cmd === "chat_active_sessions" ? activeRows : null));
});

afterEach(() => {
  cleanup();
});

/** 清单里每个项目的第一条就是这个项目最近的会话（标签条自己的取法）。 */
const latestByProject = () =>
  Object.fromEntries(
    activeRows
      .filter((row) => row.project_encoded)
      .filter((row, index, all) => all.findIndex((other) => other.project_encoded === row.project_encoded) === index)
      .map((row) => [row.project_encoded, { sessionId: row.session_id, agentId: row.agent_id }]),
  );

/** 挂上标签条（真的钩子），等它把清单读回来；再挂一个会话页替身，返回给它换登记的函数。 */
async function mountTabs() {
  const hook = renderHook(() => useProjectTabs());
  // 清单读回来、记下「最近会话」才算这一轮轮询走完
  await waitFor(() => expect(hook.result.current.lastSession).toEqual(latestByProject()));
  const page = render(<Source map={{}} />);
  const publish = async (map: WaitingMap) => {
    await act(async () => {
      page.rerender(<Source map={map} />);
    });
  };
  return { hook, publish };
}

describe("标签的黄灯按项目下所有会话算（评审 ⑩）", () => {
  it("项目下有三条会话，等你回答的不是最近打开的那一条：标签也亮；答了就灭", async () => {
    // 清单里头一条就是这个项目最近的会话
    activeRows = [row("s-latest", "enc-a"), row("s-other", "enc-a"), row("s-third", "enc-a")];
    const { hook, publish } = await mountTabs();
    expect(hook.result.current.lastSession["enc-a"]?.sessionId).toBe("s-latest");
    expect(hook.result.current.lights["enc-a"]).toBe("running");

    // 等你回答的是第三条——不是最近那条
    await publish({ "s-third": { approvals: 0, interactions: 1 } });
    expect(hook.result.current.lights["enc-a"]).toBe("waiting");

    // 答了（登记撤掉）：黄灯灭，回到「进行中」的蓝灯
    await publish({ "s-third": { approvals: 0, interactions: 0 } });
    expect(hook.result.current.lights["enc-a"]).toBe("running");
  });

  it("别的项目里没有事等你的会话：那一个标签不亮", async () => {
    activeRows = [row("s-a", "enc-a"), row("s-b", "enc-b")];
    const { hook, publish } = await mountTabs();
    await publish({ "s-a": { approvals: 1, interactions: 0 } });
    expect(hook.result.current.lights).toEqual({ "enc-a": "waiting", "enc-b": "running" });
  });

  it("查不到它属于哪个项目的会话不算：比如指挥台主智能体自己的会话（后端不列在清单里，也没有项目标签）", async () => {
    activeRows = [row("s-a", "enc-a")];
    const { hook, publish } = await mountTabs();
    await publish({ "lead-session": { approvals: 0, interactions: 2 } });
    expect(hook.result.current.lights).toEqual({ "enc-a": "running" });
  });

  it("灯跟着清单走：清单里没有这条会话了（回合结束了），哪怕登记还在也不亮", async () => {
    activeRows = [row("s-latest", "enc-a"), row("s-other", "enc-a")];
    const { hook, publish } = await mountTabs();
    await publish({ "s-other": { approvals: 0, interactions: 1 } });
    expect(hook.result.current.lights["enc-a"]).toBe("waiting");

    activeRows = [row("s-latest", "enc-a")];
    await repoll();
    expect(hook.result.current.lights["enc-a"]).toBe("running");
  });
});

describe("waitingProjects：有事等你的会话落在哪些项目上", () => {
  const sessionProject = new Map([
    ["s-a", "enc-a"],
    ["s-b", "enc-b"],
  ]);

  it("按会话逐条算，同一项目的只记一次", () => {
    expect(waitingProjects({ "s-a": { approvals: 1, interactions: 0 }, "s-b": { approvals: 0, interactions: 2 } }, sessionProject)).toEqual(new Set(["enc-a", "enc-b"]));
    expect(waitingProjects({ "s-a": { approvals: 1, interactions: 0 } }, sessionProject)).toEqual(new Set(["enc-a"]));
  });

  it("合计为 0 的、查不到项目的都不算", () => {
    expect(waitingProjects({ "s-a": { approvals: 0, interactions: 0 }, "lead": { approvals: 1, interactions: 1 } }, sessionProject)).toEqual(new Set());
    expect(waitingProjects({}, sessionProject)).toEqual(new Set());
  });
});

describe("forgetLastSession：记着的会话已经不在了（点项目标签不再去找它）", () => {
  const stored = () => JSON.parse(localStorage.getItem("jishu-titlebar-last-session") ?? "null");
  const gone = { sessionId: "s-gone", agentId: "jishu-self" };
  const keep = { sessionId: "s-keep", agentId: "jishu-self" };

  it("哪几个项目记的是它就都去掉，存储里一起去掉；别的项目的记录不动", async () => {
    localStorage.setItem("jishu-titlebar-last-session", JSON.stringify({ "enc-a": gone, "enc-b": gone, "enc-c": keep }));
    const { result } = renderHook(() => useProjectTabs());
    await act(async () => {}); // 等第一次轮询回来
    expect(result.current.lastSession).toEqual({ "enc-a": gone, "enc-b": gone, "enc-c": keep });

    act(() => result.current.forgetLastSession("s-gone"));

    expect(result.current.lastSession).toEqual({ "enc-c": keep });
    expect(stored()).toEqual({ "enc-c": keep });
  });

  it("去掉以后再轮询一次，别的项目有动静时，它不会被加回来", async () => {
    localStorage.setItem("jishu-titlebar-last-session", JSON.stringify({ "enc-a": gone, "enc-c": keep }));
    const { result } = renderHook(() => useProjectTabs());
    act(() => result.current.forgetLastSession("s-gone"));

    activeRows = [row("s-new", "enc-c")];
    await repoll();

    expect(result.current.lastSession["enc-a"]).toBeUndefined();
    expect(stored()["enc-a"]).toBeUndefined();
  });

  it("没有哪个项目记的是它：什么都不动", async () => {
    localStorage.setItem("jishu-titlebar-last-session", JSON.stringify({ "enc-c": keep }));
    const { result } = renderHook(() => useProjectTabs());
    await act(async () => {}); // 等第一次轮询回来
    act(() => result.current.forgetLastSession("s-gone"));
    expect(result.current.lastSession).toEqual({ "enc-c": keep });
    expect(stored()).toEqual({ "enc-c": keep });
  });
});

describe("需求11：leaveSession 的新对话哨兵（甲：回到离开时正看的会话）", () => {
  it("停在新对话页离开记下 LEAVE_NEW，不再删除记录", () => {
    const { result } = renderHook(() => useProjectTabs());
    act(() => result.current.noteLeaveSession("enc-a", null)); // 旧语义：清记录
    expect(result.current.leaveSession["enc-a"]).toBeUndefined();
    act(() => result.current.noteLeaveSession("enc-a", LEAVE_NEW));
    expect(result.current.leaveSession["enc-a"]).toBe(LEAVE_NEW);
  });

  it("看的是真实会话：照旧记会话号", () => {
    const { result } = renderHook(() => useProjectTabs());
    act(() => result.current.noteLeaveSession("enc-a", "s-1"));
    expect(result.current.leaveSession["enc-a"]).toBe("s-1");
  });

  it("null 仍是清除语义（切到真实会话离开不残留旧哨兵）", () => {
    const { result } = renderHook(() => useProjectTabs());
    act(() => result.current.noteLeaveSession("enc-a", LEAVE_NEW));
    act(() => result.current.noteLeaveSession("enc-a", null));
    expect(result.current.leaveSession["enc-a"]).toBeUndefined();
  });
});

describe("需求11：置顶标签（头插，跨重启记住）", () => {
  const stored = () => JSON.parse(localStorage.getItem("jishu-titlebar-topped-projects") ?? "[]");

  it("置顶：头插到置顶序最前（后置顶的更靠前），localStorage 持久化", () => {
    const { result } = renderHook(() => useProjectTabs());
    act(() => result.current.topProject("enc-a"));
    act(() => result.current.topProject("enc-b"));
    expect(result.current.topped).toEqual(["enc-b", "enc-a"]);
    expect(stored()).toEqual(["enc-b", "enc-a"]);
  });

  it("重复置顶同一个：序不变", () => {
    const { result } = renderHook(() => useProjectTabs());
    act(() => result.current.topProject("enc-a"));
    act(() => result.current.topProject("enc-b"));
    act(() => result.current.topProject("enc-b"));
    expect(result.current.topped).toEqual(["enc-b", "enc-a"]);
  });

  it("取消置顶：从置顶序移除；别的置顶不动", () => {
    const { result } = renderHook(() => useProjectTabs());
    act(() => result.current.topProject("enc-a"));
    act(() => result.current.topProject("enc-b"));
    act(() => result.current.untopProject("enc-b"));
    expect(result.current.topped).toEqual(["enc-a"]);
    expect(stored()).toEqual(["enc-a"]);
  });

  it("跨重启记住：新 hook 实例从 localStorage 读回置顶序", () => {
    localStorage.setItem("jishu-titlebar-topped-projects", JSON.stringify(["enc-b", "enc-a"]));
    const { result } = renderHook(() => useProjectTabs());
    expect(result.current.topped).toEqual(["enc-b", "enc-a"]);
  });

  it("解除固定（关标签）：置顶一并解除，不留下幽灵置顶", () => {
    const { result } = renderHook(() => useProjectTabs());
    act(() => result.current.pinProject("enc-a"));
    act(() => result.current.topProject("enc-a"));
    expect(result.current.topped).toEqual(["enc-a"]);
    act(() => result.current.unpinProject("enc-a"));
    expect(result.current.topped).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it("渲染序经 tabOrder 出去：置顶在前，普通固定跟随", () => {
    localStorage.setItem("jishu-titlebar-pinned-projects", JSON.stringify(["enc-a", "enc-b", "enc-c"]));
    const { result } = renderHook(() => useProjectTabs());
    act(() => result.current.topProject("enc-c"));
    expect(result.current.topped).toEqual(["enc-c"]);
    expect(result.current.tabOrder).toEqual(["enc-c", "enc-a", "enc-b"]);
  });
});
