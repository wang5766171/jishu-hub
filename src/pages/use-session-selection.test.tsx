/**
 * 会话选择钩子单测——对应用例编号：
 * S23-U20 搜索态下离开会话不覆盖滚动记忆；
 * S24-U11/S24-U12 位置记忆与读消息只有一份实现（打开任何会话走同一个函数）。
 *
 * v0.9.8 评审修复轮 R2（用例编号沿用该轮界面用例清单的编号）：
 * O1-U2/U3/U5/U9/U10/U12（指令在读取之前挂好、不等读取结果、晚到的结果不留痕迹）、
 * O6-U1（占位态不记离开位置）、O10-U2/U3（读取按次序认最新结果、日志补 to）。
 *
 * 外部依赖（IPC、事件、日志）全部替身；只看「离开会话时记了什么」与
 * 「打开会话时投了什么滚动指令、显示了什么消息」。
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Message, Session } from "@/types";
import { deleteCachedSessionMessages, getCachedSessionMessages, setCachedSessionMessages } from "@/features/session-kernel/kernel/session-cache";
import { devLog } from "@/lib/dev-log";
import { streamStore } from "@/hooks/use-stream-store";
import { __resetHubTurnsForTest, isStaleAfterHubTurn, onHubTurnEnded, onHubTurnStarted, reconcileBeforeHubTurn } from "@/features/session-kernel/kernel/hub-turns";
import { getMessagesLoading as messagesLoading, resetMessagesLoadingForTest, useSessionSelection, type SelectSessionOptions } from "./use-session-selection";

const invokeCommand = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));
vi.mock("@/lib/dev-log", () => ({ devLog: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(() => Promise.resolve(() => {})) }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

function setup({ lensOn, patchSessionRow, sessions: sessionsList = [], sessionMessages: sessionMessagesInit = [] }: { lensOn: string | null; patchSessionRow?: (sessionId: string, patch: Partial<Session>) => void; sessions?: Session[]; sessionMessages?: Message[] }) {
  const el = document.createElement("div");
  // 停在会话中部：离底 300（不算在底部）
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: 1000 });
  Object.defineProperty(el, "clientHeight", { configurable: true, value: 500 });
  el.scrollTop = 200;
  const selectedSessionRef: { current: string | null } = { current: null };
  const scrollMemory = { current: new Map<string, number | "bottom">() };
  const visitedSessions = { current: new Set<string>() };
  const scrollAction: { current: Parameters<typeof useSessionSelection>[0]["scrollAction"]["current"] } = { current: null };
  const armScroll = vi.fn();
  const jumpToSearchHit = vi.fn();
  const setSessionMessages = vi.fn();
  // 选中态：页面里是 state；这里记在台子上，open() 之后重渲染一次把变化提交上去
  //（离开记录挂在选中态的变化上——二轮评审 R3 P1-1）
  const selected = { value: null as string | null };
  const setSelectedSession = (id: string | null) => {
    selected.value = id;
  };
  const closeViewer = vi.fn();
  const refreshSessionUsage = vi.fn();
  const hook = renderHook(() =>
    useSessionSelection({
      projectId: "p",
      activeId: "a",
      currentProject: null,
      // 传入的引用在每次渲染间保持不变（renderHook 回调每次渲染重建 deps 字面量，
      // 字面量里的 sessions 若是新建数组会放大 effect 依赖抖动——见实施报告）。
      sessions: sessionsList,
      setSessionMessages,
      // 界面此刻的消息（发发送快照取的就是这份引用——M19 守卫用例用旧的界面视图对照补读回来的缓存）
      sessionMessagesRef: { current: sessionMessagesInit } as { current: Message[] },
      setSelectedSession,
      selectedSessionRef,
      messageAreaRef: { current: el },
      scrollMemory,
      visitedSessions,
      scrollAction,
      selectedSession: selected.value,
      // 滚动系统的位置样本：这里没有真的滚动系统，按元素此刻的位置给
      lastScrollPositionOf: () => (el.scrollHeight - el.scrollTop - el.clientHeight <= 100 ? "bottom" : el.scrollTop),
      armScroll,
      newSessionStreamIdsRef: { current: new Set<string>() },
      reloadSessionMessagesRef: { current: () => Promise.resolve([]) },
      closeViewer,
      refreshSessionUsageRef: { current: refreshSessionUsage },
      isInSearchLens: (sessionId: string) => lensOn === sessionId,
      landsOnSearchHit: (sessionId: string) => hits.has(sessionId),
      jumpToSearchHit,
      patchSessionRow,
    }),
  );
  return {
    ...hook,
    el,
    selectedSessionRef,
    scrollMemory,
    visitedSessions,
    scrollAction,
    armScroll,
    jumpToSearchHit,
    setSessionMessages,
    closeViewer,
    refreshSessionUsage,
  };
}

let hits: Set<string>;

/** 打开会话还会问后端「这一轮还在跑吗」（`chat_turn_active`）；这里只数读盘的调用。 */
const readCalls = () => invokeCommand.mock.calls.filter(([cmd]) => cmd === "get_session_messages");

const open = async (h: ReturnType<typeof setup>, sessionId: string, options?: SelectSessionOptions) => {
  await act(async () => {
    await h.result.current.handleSelectSession(sessionId, options);
  });
  // 选中态变了：提交这一轮（真实页面里由 React 自己提交），离开记录随之发生
  await act(async () => {
    h.rerender();
  });
};

const msg = (role: "user" | "assistant", text: string): Message => ({ role, content: [{ type: "text", text }], timestamp: 1 });

/** 让之后的读盘都挂起；settle 放回其中一次（按发起顺序从 0 数）——两次读可以乱序返回。
 *  只挂读盘（`get_session_messages`）：打开会话还会问后端「这一轮还在跑吗」「是不是出方案轮次」，那两个照常立刻答。 */
function holdReads() {
  const resolvers: ((v: Message[]) => void)[] = [];
  invokeCommand.mockImplementation((cmd: string) =>
    cmd === "get_session_messages"
      ? new Promise<Message[]>((r) => { resolvers.push(r); })
      : Promise.resolve(cmd === "chat_turn_active" ? false : cmd === "command_center_plan_turn_title" ? null : []),
  );
  return {
    settle: async (index: number, messages: Message[]) => {
      await act(async () => {
        resolvers[index](messages);
      });
    },
  };
}

beforeEach(() => {
  hits = new Set();
  invokeCommand.mockReset();
  // 后端答「这一轮不在跑」；读消息的默认返回仍是空数组。
  invokeCommand.mockImplementation((cmd: string) => Promise.resolve(cmd === "chat_turn_active" ? false : []));
  // 消息缓存与流式状态都是模块级的——每条用例从没有缓存、没有流开始
  for (const id of ["s1", "s2", "s3", "t1", "t2", "n1"]) {
    deleteCachedSessionMessages(id);
    streamStore.drop(id);
  }
});

afterEach(() => {
  document.body.innerHTML = "";
  // 需求27：加载态是模块级单例（不随用例自动清）——每条用例后归零。
  resetMessagesLoadingForTest();
});

describe("useSessionSelection · 搜索态下的滚动位置", () => {
  it("不在搜索态：离开会话时记下它的滚动位置", async () => {
    const h = setup({ lensOn: null });
    await open(h, "s1");
    expect(h.selectedSessionRef.current).toBe("s1");
    await open(h, "s2");
    expect(h.scrollMemory.current.get("s1")).toBe(200);
  });

  it("离开的会话正以搜索态显示：不记（保留它进入搜索前的位置）", async () => {
    const h = setup({ lensOn: "s1" });
    h.scrollMemory.current.set("s1", "bottom");
    await open(h, "s1");
    await open(h, "s2");
    expect(h.scrollMemory.current.get("s1")).toBe("bottom");
  });

  it("打开有命中的会话：不投「到底/恢复」，请求落到命中处；没有命中照旧到底——S23-U20", async () => {
    const h = setup({ lensOn: "s1" });
    setCachedSessionMessages("s2", [msg("user", "s2 的消息")]);
    hits.add("s2");
    await open(h, "s2");
    expect(h.jumpToSearchHit).toHaveBeenCalledWith("s2");
    expect(h.scrollAction.current).toBeNull();
    expect(h.armScroll).toHaveBeenCalledWith("s2");
    setCachedSessionMessages("s3", [msg("user", "s3 的消息")]);
    await open(h, "s3");
    expect(h.jumpToSearchHit).toHaveBeenCalledTimes(1);
    expect(h.scrollAction.current).toEqual({ type: "bottom", sessionId: "s3" });
  });

  it("带「完整视图」标记打开（「进入会话」）：即使有搜索词、该会话有命中，也按平时的方式落位——S23-U26", async () => {
    const h = setup({ lensOn: "s1" });
    setCachedSessionMessages("s2", [msg("user", "s2 的消息")]);
    setCachedSessionMessages("s3", [msg("user", "s3 的消息")]);
    hits.add("s2");
    await open(h, "s2", { fullView: true });
    expect(h.jumpToSearchHit).not.toHaveBeenCalled();
    expect(h.scrollAction.current).toEqual({ type: "bottom", sessionId: "s2" });
    // 对照：没带标记时仍然落到命中处
    hits.add("s3");
    await open(h, "s3");
    expect(h.jumpToSearchHit).toHaveBeenCalledWith("s3");
  });
});

describe("useSessionSelection · 打开后视图停在哪只由打开函数决定（v0.9.8 评审修复轮 R2）", () => {
  it("打开函数不等读取结果：调用返回那一刻选中态已改、首次访问已登记、指令已挂好、遮蔽已武装；用量刷新等读完了再做——O1-U2", async () => {
    const h = setup({ lensOn: null });
    const held = holdReads();
    let returned: unknown = "还没返回";
    act(() => {
      returned = h.result.current.handleSelectSession("s1");
    });
    expect(returned).toBeUndefined(); // 同步返回——没有等读取
    expect(h.selectedSessionRef.current).toBe("s1");
    expect(h.visitedSessions.current.has("s1")).toBe(true);
    expect(h.scrollAction.current).toEqual({ type: "bottom", sessionId: "s1" });
    expect(h.armScroll).toHaveBeenCalledTimes(1);
    expect(h.armScroll).toHaveBeenCalledWith("s1");
    expect(h.setSessionMessages).toHaveBeenCalledWith([]); // 读盘期间屏幕上没有内容
    expect(h.refreshSessionUsage).not.toHaveBeenCalled();
    expect(readCalls()).toHaveLength(1);

    await held.settle(0, [msg("user", "读回来的")]);
    expect(h.setSessionMessages).toHaveBeenLastCalledWith([msg("user", "读回来的")]);
    // 内容上屏时遮蔽与消息同一批武装（指令此刻才执行）
    expect(h.armScroll).toHaveBeenCalledTimes(2);
    expect(h.refreshSessionUsage).toHaveBeenCalledTimes(1);
    expect(h.refreshSessionUsage).toHaveBeenCalledWith("s1");
  });

  it("读盘期间屏幕上不放上一个会话的消息——O1-U3", async () => {
    const h = setup({ lensOn: null });
    setCachedSessionMessages("s1", [msg("user", "s1 的消息")]);
    await open(h, "s1");
    expect(h.setSessionMessages).toHaveBeenLastCalledWith([msg("user", "s1 的消息")]);

    const held = holdReads();
    act(() => {
      h.result.current.handleSelectSession("s2");
    });
    expect(h.setSessionMessages).toHaveBeenLastCalledWith([]);

    await held.settle(0, [msg("user", "s2 的消息")]);
    expect(h.setSessionMessages).toHaveBeenLastCalledWith([msg("user", "s2 的消息")]);
  });

  it("读盘期间切到别的会话：晚到的结果不留任何痕迹（缓存照常记下）——O1-U5 / S24-U12", async () => {
    const h = setup({ lensOn: null });
    setCachedSessionMessages("s3", [msg("user", "s3 的消息")]);
    const held = holdReads();
    act(() => {
      h.result.current.handleSelectSession("s2");
    });
    // s2 自己的遮蔽与指令（读盘之前就挂好）
    expect(h.armScroll).toHaveBeenCalledTimes(1);
    expect(h.scrollAction.current).toEqual({ type: "bottom", sessionId: "s2" });

    // 读盘还没回来，用户点开了有缓存的 s3：s3 的遮蔽与指令（消息上屏时遮蔽再武装一次），
    // 同一次提交里消费
    await open(h, "s3");
    expect(h.setSessionMessages).toHaveBeenLastCalledWith([msg("user", "s3 的消息")]);
    expect(h.armScroll.mock.calls.map((call) => call[0])).toEqual(["s2", "s3", "s3"]);
    expect(h.scrollAction.current).toEqual({ type: "bottom", sessionId: "s3" });

    // s2 这才读回来：只进缓存——屏幕、指令、遮蔽、用量刷新都没动
    await held.settle(0, [msg("user", "s2 晚到的消息")]);
    expect(h.setSessionMessages).toHaveBeenLastCalledWith([msg("user", "s3 的消息")]);
    expect(h.armScroll.mock.calls.map((call) => call[0])).toEqual(["s2", "s3", "s3"]);
    expect(h.scrollAction.current).toEqual({ type: "bottom", sessionId: "s3" });
    expect(h.refreshSessionUsage).not.toHaveBeenCalledWith("s2");
    expect(h.refreshSessionUsage).toHaveBeenCalledWith("s3");
    expect(getCachedSessionMessages("s2")).toEqual([msg("user", "s2 晚到的消息")]);
  });

  it("读盘期间离开后又回到同一个会话：前一次读回来的结果不作数，收尾以最后一次打开为准——O1-U5", async () => {
    const h = setup({ lensOn: null });
    const held = holdReads();
    act(() => {
      h.result.current.handleSelectSession("s1");
    });
    setCachedSessionMessages("s2", [msg("user", "s2 的消息")]);
    await open(h, "s2");
    act(() => {
      h.result.current.handleSelectSession("s1"); // 读盘又挂起（这是第二次读 s1）
    });
    expect(readCalls()).toHaveLength(2);
    // 第一次读 s1 的结果这时才回来
    await held.settle(0, [msg("user", "第一次读回来的")]);
    // 屏幕上不出现它（第二次打开 s1 时屏幕已清空，等着）、它的收尾不做：第二次读回来才显示、才刷新用量
    expect(h.setSessionMessages).toHaveBeenLastCalledWith([]);
    expect(h.setSessionMessages).not.toHaveBeenCalledWith([msg("user", "第一次读回来的")]);
    expect(h.refreshSessionUsage).not.toHaveBeenCalledWith("s1");
    expect(getCachedSessionMessages("s1")).toBeUndefined();
    await held.settle(1, [msg("user", "第二次读回来的")]);
    expect(h.setSessionMessages).toHaveBeenLastCalledWith([msg("user", "第二次读回来的")]);
    expect(h.refreshSessionUsage).toHaveBeenCalledWith("s1");
    expect(getCachedSessionMessages("s1")).toEqual([msg("user", "第二次读回来的")]);
  });

  it("离开会话时：在底部记「底部」，停在中部记当时的高度——S24-U11", async () => {
    const h = setup({ lensOn: null });
    await open(h, "s1");
    await open(h, "s2");
    expect(h.scrollMemory.current.get("s1")).toBe(200);

    h.el.scrollTop = 500; // 1000 - 500：正好在底部
    await open(h, "s3");
    expect(h.scrollMemory.current.get("s2")).toBe("bottom");
  });

  it("离开时的位置决定重访时投的指令：在底部离开投「到底」，停在中部投「恢复到原处」——O1-U8（单元）", async () => {
    const h = setup({ lensOn: null });
    setCachedSessionMessages("s1", [msg("user", "s1 的消息")]);
    await open(h, "s1");
    expect(h.scrollAction.current).toEqual({ type: "bottom", sessionId: "s1" }); // 首次打开：到底
    await open(h, "s2"); // 离开 s1 时停在 200
    await open(h, "s1");
    expect(h.scrollAction.current).toEqual({ type: "restore", top: 200, sessionId: "s1" });
    // 在 s1 里滚到底部再离开：回来投「到底」
    h.el.scrollTop = 500;
    await open(h, "s2");
    expect(h.scrollMemory.current.get("s1")).toBe("bottom");
    await open(h, "s1");
    expect(h.scrollAction.current).toEqual({ type: "bottom", sessionId: "s1" });
  });

  it("读消息只有一份实现：有缓存不读磁盘；强制重读先显示缓存再替换；读失败有缓存就保留——S24-U12", async () => {
    const cached = [msg("user", "缓存里的")];
    setCachedSessionMessages("s1", cached);
    const h = setup({ lensOn: null });
    await open(h, "s1");
    expect(readCalls()).toHaveLength(0); // 有缓存：不读磁盘（问后端「这一轮还在跑吗」不算读盘）
    expect(h.setSessionMessages).toHaveBeenLastCalledWith(cached);

    const latest = [msg("assistant", "磁盘上的最新一条")];
    invokeCommand.mockResolvedValue(latest);
    let got: Message[] = [];
    await act(async () => {
      got = await h.result.current.reloadSessionMessagesRef.current("s1", "a", true);
    });
    // 强制重读：先把缓存显示出来（不闪空），磁盘回来后替换
    expect(h.setSessionMessages).toHaveBeenCalledWith(cached);
    expect(got).toEqual(latest);
    expect(h.setSessionMessages).toHaveBeenLastCalledWith(latest);
    expect(getCachedSessionMessages("s1")).toEqual(latest);

    // 磁盘读失败：有缓存 → 保留缓存里的内容
    invokeCommand.mockRejectedValue(new Error("disk boom"));
    await act(async () => {
      got = await h.result.current.reloadSessionMessagesRef.current("s1", "a", true);
    });
    expect(got).toEqual(latest);
    expect(h.setSessionMessages).toHaveBeenLastCalledWith(latest);

    // 磁盘读失败且没有缓存（打开一个没有缓存的会话）→ 显示空列表，不报错
    invokeCommand.mockRejectedValue(new Error("disk boom"));
    await open(h, "s2");
    expect(h.selectedSessionRef.current).toBe("s2");
    expect(h.setSessionMessages).toHaveBeenLastCalledWith([]);
  });

  it("缓存旧了（上次读盘之后有过机枢代送的回合、页面没接着流）→ 打开时不用缓存、读盘——R2G-4（v0.10.3 需求2 批次07）", async () => {
    const cached = [msg("user", "07:38 读到的旧一份")];
    setCachedSessionMessages("s1", cached);
    const h = setup({ lensOn: null });
    // 2026-12-26 08:37 那一轮：页面在别的会话上，开始 / 结束事件到了（没有事件管线接着流）
    onHubTurnStarted({ turn_no: 5, task_id: "t", kind: "completion_report", session_id: "s1", started_at: 1 });
    onHubTurnEnded({ turn_no: 5, task_id: "t", kind: "completion_report", session_id: "s1", started_at: 1, reason: "turn_complete", at: 2 });
    expect(isStaleAfterHubTurn("s1")).toBe(true);
    expect(getCachedSessionMessages("s1")).toBeUndefined();
    // 回到这条会话：没有缓存可用了，读盘
    const latest = [msg("user", "【任务简报】任务「示例」已完成"), msg("assistant", "做完了")];
    invokeCommand.mockImplementation((cmd: string) => Promise.resolve(cmd === "chat_turn_active" ? false : cmd === "get_session_messages" ? latest : []));
    await open(h, "s1");
    expect(readCalls()).toHaveLength(1);
    expect(h.setSessionMessages).toHaveBeenLastCalledWith(latest);
    expect(getCachedSessionMessages("s1")).toEqual(latest);
    // 读回来（写缓存）之后不再旧；切走再回来用缓存（s1 不再读盘）
    expect(isStaleAfterHubTurn("s1")).toBe(false);
    await open(h, "s2");
    await open(h, "s1");
    expect(readCalls().filter(([cmd, args]) => cmd === "get_session_messages" && (args as { sessionId?: string }).sessionId === "s1")).toHaveLength(1);
    expect(h.setSessionMessages).toHaveBeenLastCalledWith(latest);

    // 正跑着一代送回合（开始事件到了、还没结束）：缓存也按旧的对待——打开时读盘，直播由流接着画
    setCachedSessionMessages("s1", cached);
    onHubTurnStarted({ turn_no: 6, task_id: "t", kind: "stop_report", session_id: "s3", started_at: 1 });
    setCachedSessionMessages("s3", cached);
    await open(h, "s3");
    expect(readCalls().filter(([cmd, args]) => cmd === "get_session_messages" && (args as { sessionId?: string }).sessionId === "s3")).toHaveLength(1);
  });
});

describe("useSessionSelection · 搜索态下打开有命中的会话（v0.9.8 评审修复轮 R2）", () => {
  it("走磁盘的：读盘挂起时不发跳转信号（消息视图收到信号当场处理，消息没就绪时发它定位不到），读回来才发——O1-U9", async () => {
    const h = setup({ lensOn: null });
    setCachedSessionMessages("s2", [msg("user", "s2 的消息")]);
    hits.add("s2");
    await open(h, "s2");
    expect(h.jumpToSearchHit).toHaveBeenCalledTimes(1); // 有缓存：打开时当场发

    hits.add("s3");
    const held = holdReads();
    act(() => {
      h.result.current.handleSelectSession("s3");
    });
    expect(h.jumpToSearchHit).toHaveBeenCalledTimes(1); // 读盘挂起：不发
    expect(h.armScroll).toHaveBeenCalledWith("s3"); // 遮蔽已武装：定位完成前不上屏
    expect(h.scrollAction.current).toBeNull(); // 不投「到底/恢复」
    await held.settle(0, [msg("user", "s3 的消息")]);
    expect(h.jumpToSearchHit).toHaveBeenLastCalledWith("s3");
  });

  it("走磁盘的搜索跳转：读盘期间切走了就不再发——O1-U9", async () => {
    const h = setup({ lensOn: null });
    hits.add("s2");
    const held = holdReads();
    act(() => {
      h.result.current.handleSelectSession("s2");
    });
    setCachedSessionMessages("s3", [msg("user", "s3 的消息")]);
    await open(h, "s3");
    await held.settle(0, [msg("user", "s2 的消息")]);
    expect(h.jumpToSearchHit).not.toHaveBeenCalled();
    expect(h.scrollAction.current).toEqual({ type: "bottom", sessionId: "s3" });
  });

  it("打开有命中的会话时，上一个会话还没执行的指令被撤掉——O1-U9", async () => {
    const h = setup({ lensOn: null });
    holdReads(); // s1 的读盘一直不回来
    act(() => {
      h.result.current.handleSelectSession("s1");
    });
    expect(h.scrollAction.current).toEqual({ type: "bottom", sessionId: "s1" });
    setCachedSessionMessages("s2", [msg("user", "s2 的消息")]);
    hits.add("s2");
    await open(h, "s2");
    // 搜索跳转由消息视图定位，这里不投指令；s1 的指令留着的话，会按到 s2 的消息上
    expect(h.scrollAction.current).toBeNull();
  });
});

describe("useSessionSelection · 位置记忆与离开记录（v0.9.8 评审修复轮 R2）", () => {
  it("位置记忆只在本次运行期：打开、离开、再打开一轮，不写任何持久化存储——O1-U10", async () => {
    // 前面的用例也走过「离开记录」：从清空后的状态起量，否则同一个键早已存在、键数不变，
    // 这条守卫在整文件运行里就成了空转
    localStorage.clear();
    const h = setup({ lensOn: null });
    await open(h, "s1");
    await open(h, "s2");
    expect(h.scrollMemory.current.get("s1")).toBe(200);
    expect(h.visitedSessions.current.has("s1")).toBe(true);
    expect(localStorage.length).toBe(0);
  });

  it("当前是占位（新对话）时打开别的会话：不记离开位置——O6-U1", async () => {
    const h = setup({ lensOn: null });
    // 选中态就是占位（页面上点「新对话」的那一轮）
    h.selectedSessionRef.current = "new";
    await open(h, "s1");
    expect(h.scrollMemory.current.has("new")).toBe(false);
    expect(h.scrollMemory.current.has("s1")).toBe(false); // 刚打开、还没显示过，不记
    // 对照：从真实会话离开照旧记
    await open(h, "s2");
    expect(h.scrollMemory.current.get("s1")).toBe(200);
  });

  it("离开记录的日志写明离开的会话与记下的位置——O10-U3", async () => {
    const h = setup({ lensOn: null });
    await open(h, "s1");
    await open(h, "s2");
    // 二轮评审 R3：日志里不再有「去哪」——记录跟着选中态走，不再由打开函数带着目的地名调用
    expect(devLog).toHaveBeenCalledWith("session", "离开会话（记下滚动位置）", { session: "s1", position: 200 });
  });
});

describe("useSessionSelection · 读取按次序认最新结果（v0.9.8 评审修复轮 R2）", () => {
  it("同一个会话两次读乱序返回：晚到的旧结果不上屏、不覆盖缓存——O10-U2", async () => {
    const h = setup({ lensOn: null });
    h.selectedSessionRef.current = "n1";
    const held = holdReads();
    let first: Message[] | Promise<Message[]> = [];
    let second: Message[] | Promise<Message[]> = [];
    act(() => {
      first = h.result.current.reloadSessionMessagesRef.current("n1", "codex", true);
    });
    // 带着另一个智能体参数再读一次；第一次读还没回来
    act(() => {
      second = h.result.current.reloadSessionMessagesRef.current("n1", "claude_code", true);
    });
    expect(invokeCommand).toHaveBeenLastCalledWith("get_session_messages", expect.objectContaining({ sessionId: "n1", agentId: "claude_code" }));

    // 后发起的先回来：上屏、进缓存
    await held.settle(1, [msg("user", "后发起的读")]);
    expect(h.setSessionMessages).toHaveBeenLastCalledWith([msg("user", "后发起的读")]);
    expect(getCachedSessionMessages("n1")).toEqual([msg("user", "后发起的读")]);

    // 先发起的后回来：只把结果交给调用方，不上屏、不覆盖缓存
    await held.settle(0, [msg("user", "先发起的读")]);
    expect(await first).toEqual([msg("user", "先发起的读")]);
    expect(h.setSessionMessages).toHaveBeenLastCalledWith([msg("user", "后发起的读")]);
    expect(getCachedSessionMessages("n1")).toEqual([msg("user", "后发起的读")]);
    expect(await second).toEqual([msg("user", "后发起的读")]);
  });

  it("先发起的读晚到、而且失败：不清屏、不动缓存——O10-U2", async () => {
    const h = setup({ lensOn: null });
    h.selectedSessionRef.current = "n1";
    let rejectFirst: (reason: Error) => void = () => {};
    invokeCommand
      .mockImplementationOnce(() => new Promise<Message[]>((_resolve, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce([msg("user", "后发起的读")]);
    let first: Message[] | Promise<Message[]> = [];
    act(() => {
      first = h.result.current.reloadSessionMessagesRef.current("n1", "codex", true);
    });
    await act(async () => {
      await h.result.current.reloadSessionMessagesRef.current("n1", "claude_code", true);
    });
    expect(h.setSessionMessages).toHaveBeenLastCalledWith([msg("user", "后发起的读")]);

    let got: Message[] = [msg("user", "占位")];
    await act(async () => {
      rejectFirst(new Error("disk boom"));
      got = await first;
    });
    // 结果照常交给调用方（没有缓存，失败就是空）；屏幕与缓存都不动
    expect(got).toEqual([]);
    expect(h.setSessionMessages).toHaveBeenLastCalledWith([msg("user", "后发起的读")]);
    expect(getCachedSessionMessages("n1")).toEqual([msg("user", "后发起的读")]);
  });

  it("对照：两次读先后有序返回时，后一次的结果照常替换前一次——O10-U2", async () => {
    const h = setup({ lensOn: null });
    h.selectedSessionRef.current = "n1";
    invokeCommand.mockResolvedValueOnce([msg("user", "第一次")]).mockResolvedValueOnce([msg("user", "第二次")]);
    let first: Message[] | Promise<Message[]> = [];
    act(() => {
      first = h.result.current.reloadSessionMessagesRef.current("n1", "codex", true);
    });
    await act(async () => {
      await h.result.current.reloadSessionMessagesRef.current("n1", "claude_code", true);
    });
    expect(await first).toEqual([msg("user", "第一次")]);
    expect(h.setSessionMessages).toHaveBeenLastCalledWith([msg("user", "第二次")]);
    expect(getCachedSessionMessages("n1")).toEqual([msg("user", "第二次")]);
  });
});

/**
 * v0.10.0（2026-12-01 公司实测「任务中的步骤会自己停……会话已经结束了，实际也没有完成」）：步骤会话是
 * 引擎在后台发起的，人后来才点进去时前端没有它的流式状态——页面只把磁盘上的消息摆出来，输入框给的是
 * 发送而不是停止，看着像执行者自己停了。打开会话时前端没有它的流，就问一次后端「这一轮还在跑吗」。
 */
describe("useSessionSelection · 打开前端没跟着看的会话：问后端这一轮还在跑吗", () => {
  const turnActiveCalls = () => invokeCommand.mock.calls.filter(([cmd]) => cmd === "chat_turn_active");

  it("后端说还在跑：接上这条流——页面按进行中显示，不按「已结束」", async () => {
    const h = setup({ lensOn: null });
    invokeCommand.mockImplementation((cmd: string) => Promise.resolve(cmd === "chat_turn_active" ? true : []));
    await open(h, "s1");

    expect(turnActiveCalls()).toEqual([["chat_turn_active", { sessionId: "s1" }]]);
    await act(async () => {
      await Promise.resolve();
    });
    const state = streamStore.getState("s1");
    expect(state?.isStreaming).toBe(true);
    expect(state?.pendingUserMessage).toBeNull();
    expect(state?.committedUserMessage).toBe(true);
    expect(state?.sessionResolved && state?.hasReceivedEvent && state.promptAccepted).toBe(true);
  });

  it("后端说不在跑 / 问失败：不起流，页面照旧", async () => {
    const h = setup({ lensOn: null });
    await open(h, "s1");
    await act(async () => {
      await Promise.resolve();
    });
    expect(turnActiveCalls()).toHaveLength(1);
    expect(streamStore.hasState("s1")).toBe(false);

    invokeCommand.mockImplementation((cmd: string) =>
      cmd === "chat_turn_active" ? Promise.reject(new Error("backend not ready")) : Promise.resolve([]),
    );
    await open(h, "s2");
    await act(async () => {
      await Promise.resolve();
    });
    expect(streamStore.hasState("s2")).toBe(false);
  });

  it("前端已有这条会话的流（这里发起或跟着看过一轮）：不问、不覆盖", async () => {
    const h = setup({ lensOn: null });
    act(() => {
      streamStore.start("s1", "这里刚发的一句话");
    });
    await open(h, "s1");
    await act(async () => {
      await Promise.resolve();
    });
    expect(turnActiveCalls()).toHaveLength(0);
    expect(streamStore.getState("s1")?.pendingUserMessage).toBe("这里刚发的一句话");
  });

  it("问回来之前人在这里发了话：新起的那条流不被接上动作冲掉", async () => {
    const h = setup({ lensOn: null });
    let answer: (active: boolean) => void = () => {};
    invokeCommand.mockImplementation((cmd: string) =>
      cmd === "chat_turn_active" ? new Promise<boolean>((resolve) => { answer = resolve; }) : Promise.resolve([]),
    );
    await open(h, "s1");
    expect(streamStore.hasState("s1")).toBe(false);
    act(() => {
      streamStore.start("s1", "人刚发的一句话");
    });
    await act(async () => {
      answer(true);
      await Promise.resolve();
    });
    expect(streamStore.getState("s1")?.pendingUserMessage).toBe("人刚发的一句话");
    expect(streamStore.getState("s1")?.text).toBe("");
  });

  it("问回来之前这一轮已经结束了（那时没有流，终结者进不了流）：不接——收口批 R-B P1-1", async () => {
    const h = setup({ lensOn: null });
    const end = (sessionId: string) =>
      streamStore.pushTracked(sessionId, { session_id: sessionId, event_type: "turn_complete", data: { kind: "turn_complete", reason: "Complete", usage: null } });
    let answer: (active: boolean) => void = () => {};
    invokeCommand.mockImplementation((cmd: string) =>
      cmd === "chat_turn_active" ? new Promise<boolean>((resolve) => { answer = resolve; }) : Promise.resolve([]),
    );
    await open(h, "s1");
    expect(streamStore.hasState("s1")).toBe(false);
    // 后端查的时候这一轮还在跑（答的是 true），但「回合结束」比答案先到：没有流，它进不了任何一条流
    expect(end("s1")).toBe(false);
    await act(async () => {
      answer(true);
      await Promise.resolve();
    });
    // 接上的是一条已经结束的回合：流永远等不到结束（输入框一直是停止键）
    expect(streamStore.hasState("s1")).toBe(false);

    // 对照：结束发生在问之前不算——号是问的时候取的，之后没有新的结束，后端说在跑就接
    expect(end("s2")).toBe(false);
    invokeCommand.mockImplementation((cmd: string) => Promise.resolve(cmd === "chat_turn_active" ? true : []));
    await open(h, "s2");
    await act(async () => {
      await Promise.resolve();
    });
    expect(streamStore.hasState("s2")).toBe(true);
    expect(turnActiveCalls().map(([, args]) => (args as { sessionId: string }).sessionId)).toEqual(["s1", "s2"]);
  });

  /** v0.10.0 需求2 装包后第七轮反馈第 2 条（评审修复）：出方案轮次开头那条「正在出方案」分隔线，后端只在
   * 头一批事件里发一次；页面晚一步才挂上来（从看板发起的任务就是这样）已经错过了——接流时问一次补上。 */
  const planTitleCalls = () =>
    invokeCommand.mock.calls.filter(([cmd]) => cmd === "command_center_plan_turn_title");
  const settleAttach = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  it("ST-G13a 接上的是出方案轮次：流的开头补上「正在出方案」分隔线（回合一结束不画，见 streaming-message-live-divider 的 ST-G12i）", async () => {
    const h = setup({ lensOn: null });
    invokeCommand.mockImplementation((cmd: string) =>
      Promise.resolve(
        cmd === "chat_turn_active" ? true : cmd === "command_center_plan_turn_title" ? "正在出方案…" : [],
      ),
    );
    await open(h, "s1");
    await settleAttach();
    expect(planTitleCalls()).toEqual([["command_center_plan_turn_title", { sessionId: "s1" }]]);
    expect(streamStore.getState("s1")?.liveDivider).toEqual({ phase: "task_plan", title: "正在出方案…" });
  });

  it("ST-G13b 不是出方案轮次 / 这一问失败：照旧接流，不带分隔线", async () => {
    const h = setup({ lensOn: null });
    invokeCommand.mockImplementation((cmd: string) =>
      Promise.resolve(cmd === "chat_turn_active" ? true : cmd === "command_center_plan_turn_title" ? null : []),
    );
    await open(h, "s1");
    await settleAttach();
    expect(streamStore.getState("s1")?.isStreaming).toBe(true);
    expect(streamStore.getState("s1")?.liveDivider ?? null).toBeNull();

    invokeCommand.mockImplementation((cmd: string) =>
      cmd === "command_center_plan_turn_title"
        ? Promise.reject(new Error("指挥台没启动"))
        : Promise.resolve(cmd === "chat_turn_active" ? true : []),
    );
    await open(h, "s2");
    await settleAttach();
    expect(streamStore.getState("s2")?.isStreaming).toBe(true);
    expect(streamStore.getState("s2")?.liveDivider ?? null).toBeNull();
  });
});

describe("useSessionSelection · 已有会话发出消息时那一行自己跟着动（v0.10.2 需求10）", () => {
  it("已有会话发出消息：给列表这一行打补丁、最后活跃时间补成现在（发出即归「今天」，不等回合结束）；不重读整张清单", async () => {
    const patchSessionRow = vi.fn();
    const h = setup({ lensOn: null, patchSessionRow });
    // 已有会话：选中态不是空也不是「新对话」占位
    h.selectedSessionRef.current = "s3";
    await act(async () => {
      h.result.current.handleMessageSent("s3", "你好");
    });
    expect(patchSessionRow).toHaveBeenCalledTimes(1);
    const [calledId, patch] = patchSessionRow.mock.calls[0] as [string, Partial<Session>];
    expect(calledId).toBe("s3");
    expect(patch.last_active).toBeDefined();
    expect(new Date(patch.last_active ?? "").getTime()).toBeGreaterThan(Date.now() - 5_000);
  });

  // v0.10.3 需求2 批次07（c）的守卫（变异检查 M19 的用例缺口，修复轮 C 补）：发话前刚补读过
  // （机枢代送把缓存弄旧、reconcileBeforeHubTurn 补读过并记了「刚补读」），发送那一刻的缓存
  // 快照必须取补读回来的那一份——不能取界面还没重渲染的旧消息数组（界面状态比缓存慢一拍）。
  it("刚补读过就发送：缓存快照取补读回来的那一份，不取界面上的旧数组（M19 守卫）——R2G-7c", async () => {
    __resetHubTurnsForTest();
    const patchSessionRow = vi.fn();
    const staleView = [msg("user", "界面上的旧那份"), msg("assistant", "旧回复")];
    const reconciled = [msg("user", "界面上的旧那份"), msg("assistant", "旧回复"), msg("assistant", "补读回来的代送回合")];
    const h = setup({ lensOn: null, patchSessionRow, sessionMessages: staleView });
    // 已有会话（选中态不是空也不是「新对话」占位），缓存里是补读后的最新一份
    h.selectedSessionRef.current = "s3";
    setCachedSessionMessages("s3", reconciled);
    // 走产品的真实路径：代送回合开始把缓存记旧 → 发话前对账（补读 + 记「刚补读」一次性记号）
    await act(async () => {
      onHubTurnStarted({ session_id: "s3", turn_no: 7, kind: "completion_report", task_id: "t1" });
    });
    expect(isStaleAfterHubTurn("s3"), "代送回合后缓存记旧").toBe(true);
    await act(async () => {
      await reconcileBeforeHubTurn("s3", () => Promise.resolve([]));
    });
    // 发送：快照若取界面旧数组，缓存会被旧份盖回去（变异 M19 把 takeJustReconciled 短路成 false 时就是这个形态）
    await act(async () => {
      h.result.current.handleMessageSent("s3", "新的一句");
    });
    expect(getCachedSessionMessages("s3"), "快照取补读回来的那份（含代送回合），不是界面上的旧数组").toEqual(reconciled);
    expect(patchSessionRow).toHaveBeenCalledTimes(1);
    expect(patchSessionRow.mock.calls[0][0]).toBe("s3");
  });


});

describe("useSessionSelection · 加载态单一来源 messagesLoading（需求27 批次01）", () => {
  it("读盘打开（没缓存）：置位 true，消息上屏后复位 false——骨架盖住的就是这一段", async () => {
    const h = setup({ lensOn: null });
    const { settle } = holdReads();
    await act(async () => {
      h.result.current.handleSelectSession("s1");
    });
    expect(messagesLoading(), "读盘期间在加载").toBe(true);
    await settle(0, [msg("user", "读回来了")]);
    expect(messagesLoading(), "消息上屏后不算在加载").toBe(false);
    expect(h.setSessionMessages).toHaveBeenCalledWith([msg("user", "读回来了")]);
  });

  it("读失败：回退空列表也复位——「读完了但没消息」不是「还在读」", async () => {
    const h = setup({ lensOn: null });
    invokeCommand.mockImplementation((cmd: string) =>
      cmd === "get_session_messages"
        ? Promise.reject(new Error("读盘失败"))
        : Promise.resolve(cmd === "chat_turn_active" ? false : []),
    );
    await open(h, "s1");
    expect(messagesLoading()).toBe(false);
  });

  it("缓存命中：同步上屏，不置加载态（直接出内容，不闪骨架）", async () => {
    const h = setup({ lensOn: null });
    setCachedSessionMessages("s2", [msg("user", "缓存里的")]);
    await open(h, "s2");
    expect(messagesLoading()).toBe(false);
    expect(readCalls().length, "缓存命中不读盘").toBe(0);
  });

  it("就地重读（reloadSessionMessagesRef 直调——刷新 / 方案落地重读 / 编辑回滚）：不置加载态，画面上旧内容不动读完原位替换", async () => {
    const h = setup({ lensOn: null });
    await open(h, "s1");
    const { settle } = holdReads();
    await act(async () => {
      void h.result.current.reloadSessionMessagesRef.current("s1", null, true);
    });
    expect(messagesLoading(), "就地重读不算加载").toBe(false);
    await settle(0, [msg("user", "最新一份")]);
    expect(messagesLoading()).toBe(false);
  });

  it("切会话：新会话的读盘继续算加载；晚到的旧结果不干扰（show 只认还选中的会话）", async () => {
    const h = setup({ lensOn: null });
    const { settle } = holdReads();
    await act(async () => {
      h.result.current.handleSelectSession("s1");
    });
    await act(async () => {
      h.result.current.handleSelectSession("s2");
    });
    expect(messagesLoading()).toBe(true);
    await settle(0, [msg("user", "s1 晚到的结果")]);
    expect(messagesLoading(), "s1 已不选中，它的结果不改变加载态").toBe(true);
    await settle(1, [msg("user", "s2 的消息")]);
    expect(messagesLoading()).toBe(false);
  });

  // 走查修复轮 F1：读盘途中点了「新对话」，那条读的 show() 被选中态守卫拦住、复位永远
  // 轮不到它——加载态挂着；接着在新对话里发第一句、选中态落到新会话号，画面按「选中了
  // 且在读」画骨架，把整段回答盖到回合结束。弃读路径（新会话首句分支）要复位。
  it("读盘途中点「新对话」再发一句：弃读复位，新会话首句不被骨架盖住（修复轮 F1）", async () => {
    const h = setup({ lensOn: null });
    const { settle } = holdReads();
    await act(async () => {
      h.result.current.handleSelectSession("s1"); // 没缓存的长会话，读盘途中
    });
    expect(messagesLoading(), "读盘期间在加载").toBe(true);
    // 读没回来就点「新对话」：选中态落到占位（handleNewSession 的两步；页面那条路还会
    // clearMessagesLoading，钩子层只模拟选中态的变化）——那条读被弃掉
    h.selectedSessionRef.current = "new";
    await act(async () => {
      h.rerender();
    });
    // 新对话里发第一句（handleMessageSent 新会话分支：选中态落到新会话号）
    await act(async () => {
      h.result.current.handleMessageSent("n1", "第一句");
    });
    expect(messagesLoading(), "弃读已复位，新会话首句不再挂着加载").toBe(false);
    // 那条被弃掉的读晚到了：不把加载态顶回去
    await settle(0, [msg("user", "晚到的首屏")]);
    expect(messagesLoading(), "晚到的弃读结果不复活加载态").toBe(false);
  });
});
