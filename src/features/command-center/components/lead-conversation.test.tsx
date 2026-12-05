/**
 * 会话页签的两件事（v0.10.0 装包后第四轮反馈）：新方案落地时重读消息（重挂会话页）；「调整方案」
 * 跳过来时光标落到输入框。对应用例 tests/06-测试清单.md §十九 CP-U6。
 * 以及装包后第八轮反馈第 1 条（用户：「会话上面飘着的不填验收标准是做什么用的，先给我说为何这样加，然后去掉」）：
 * §二十九 EA-G1 ~ EA-G3——那个按钮和为它加的「往输入框里填一句话」通道都没有了。
 * 以及 2026-12-05 主智能体交动作改走工具之后：引擎照它这一轮的回复做了事（时间线上多了一笔这类记录）→ 这条
 * 会话就地重读一次（交动作的那次调用是读出来才画成「主智能体的决定」，直播里是一张工具卡）。
 */
import { useEffect } from "react";
import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import type { TaskStatus } from "../types";
import { LeadConversation, focusLeadComposer, lastHandInSeq, lastPlanRecordSeq } from "./lead-conversation";
import { hasCachedSessionMessages, setCachedSessionMessages } from "@/features/session-kernel/kernel/session-cache";
import zh from "@/i18n/zh.json";
import en from "@/i18n/en.json";

const { mounts, reloads } = vi.hoisted(() => ({
  mounts: [] as Array<{ key: string | null; includeLeadSessions?: boolean }>,
  // 会话页登记进来的「就地重读」被调用时的会话号（一次一个）。
  reloads: [] as Array<string | null>,
}));

vi.mock("@/pages/chat-page", () => ({
  // 会话页只留记号：这里看的是「外面挂了什么」。真会话页里没有任何「外面塞进输入框」的入口。
  ChatPage: (props: { includeLeadSessions?: boolean; onRegisterReload?: (reload: (sessionId: string | null) => void) => void }) => {
    // 挂了一次就记一笔（重挂 = 重读消息）。key 是 React 内部的，测试里从 props 拿不到：用挂载次数判。
    useEffect(() => {
      mounts.push({ key: null, includeLeadSessions: props.includeLeadSessions });
      // 真会话页挂上来时把自己「就地重读」的办法登记给壳；这里登记的只记下会话号。
      props.onRegisterReload?.((sessionId) => {
        reloads.push(sessionId);
      });
    }, []);
    return (
      <div data-chat-page="">
        <textarea aria-label="message" />
      </div>
    );
  },
}));
vi.mock("../api", () => ({
  getLeadSession: async (taskId: string) => ({ task_id: taskId, session_id: "sess-lead", project_path: "", project_encoded: "", agent_id: "jishu-self" }),
}));

type TimelineEvent = { seq: number; kind: string; text: string; data: unknown; step_id: string | null; at: number; task_id: string };

function stateOf(taskId: string, status: TaskStatus, planSeqs: number[] = [], handIns: Array<{ seq: number; kind: string }> = []): CommandCenterState {
  const events: TimelineEvent[] = planSeqs.map((seq) => ({ seq, kind: "plan_adopted", text: "", data: {}, step_id: null, at: 0, task_id: taskId }));
  // 中间夹着别的种类，确认只认方案记录
  events.splice(Math.min(1, events.length), 0, { seq: 999, kind: "step_started", text: "", data: null, step_id: null, at: 0, task_id: taskId });
  events.push(...handIns.map((event) => ({ ...event, text: "", data: null, step_id: null, at: 0, task_id: taskId })));
  return { detail: { task: { id: taskId, status }, steps: [], events, open_requests: [], batches: [] } } as unknown as CommandCenterState;
}

function mount(taskId: string, status: TaskStatus, focusNonce = 0, planSeqs: number[] = [], handIns: Array<{ seq: number; kind: string }> = []) {
  const view = render(
    <CommandCenterContext.Provider value={stateOf(taskId, status, planSeqs, handIns)}>
      <LeadConversation taskId={taskId} taskTitle="T" hasPlan focusNonce={focusNonce} />
    </CommandCenterContext.Provider>,
  );
  return {
    ...view,
    rerenderWith: (next: { status: TaskStatus; planSeqs?: number[]; handIns?: Array<{ seq: number; kind: string }> }) =>
      view.rerender(
        <CommandCenterContext.Provider value={stateOf(taskId, next.status, next.planSeqs ?? planSeqs, next.handIns ?? handIns)}>
          <LeadConversation taskId={taskId} taskTitle="T" hasPlan focusNonce={focusNonce} />
        </CommandCenterContext.Provider>,
      ),
  };
}

describe("会话页签", () => {
  beforeEach(() => {
    mounts.length = 0;
    reloads.length = 0;
  });

  const rootTextarea = () => document.querySelector("[data-chat-page] textarea") as HTMLTextAreaElement | null;

  it("EA-G1 任务还没有方案：会话上方没有飘着的「不填验收标准」——会话页签里除了会话页本身什么都没挂（任何状态下都是）", async () => {
    const statuses: TaskStatus[] = ["pending", "dispatching", "confirming", "active", "attention", "done", "cancelled"];
    const view = mount("task-1", statuses[0]);
    await waitFor(() => expect(mounts.length).toBe(1));
    for (const status of statuses) {
      view.rerenderWith({ status });
      const root = view.container;
      expect(root.querySelector("[data-lead-skip-acceptance]"), status).toBeNull();
      expect(root.querySelector("button"), `${status}：会话页签里不该有任何按钮`).toBeNull();
      expect(root.textContent, status).not.toContain("不填验收标准");
    }
    // 想不填验收标准：主智能体问的时候选项里带「不填」（提示词，cargo 用例 EB-G2）；人也可以自己打一句话。
    expect(rootTextarea()).toHaveValue("");
  });

  it("EA-G2 为那个按钮加的「往输入框里填一句话」通道一并拆掉", () => {
    const read = (relative: string) => readFileSync(resolve(process.cwd(), relative), "utf8");
    for (const file of [
      "src/pages/chat-page.tsx",
      "src/components/sessions/chat-input.tsx",
      "src/features/command-center/components/lead-conversation.tsx",
    ]) {
      const source = read(file);
      expect(source, file).not.toContain("composerFill");
      expect(source, file).not.toContain("ComposerFill");
    }
    // 输入框句柄上不再有「是不是空的」（只有那条通道在问）。只看句柄这个接口本身——别处有个同名的小函数不算。
    const chatInput = read("src/components/sessions/chat-input.tsx");
    const handleBody = /export interface ChatInputHandle \{[\r\n\s\S]*?\n\}/.exec(chatInput)?.[0] ?? "";
    expect(handleBody, "没取到 ChatInputHandle 的接口体").toContain("setText");
    expect(handleBody).not.toMatch(/\bisEmpty\b/);
    expect(existsSync(resolve(process.cwd(), "src/features/chat-core/use-composer-fill.ts"))).toBe(false);
    expect(existsSync(resolve(process.cwd(), "src/features/chat-core/use-composer-fill.test.tsx"))).toBe(false);
  });

  it("EA-G3 文案表里不留它的两条（中英文都没有）", () => {
    const keysOf = (tree: unknown, prefix = ""): string[] =>
      typeof tree === "object" && tree !== null
        ? Object.entries(tree).flatMap(([key, value]) => keysOf(value, prefix ? `${prefix}.${key}` : key))
        : [prefix];
    for (const dictionary of [zh, en]) {
      const keys = keysOf(dictionary);
      expect(keys.filter((key) => key.includes("skipAcceptance"))).toEqual([]);
      expect(keys.filter((key) => /commandCenter\.start\./.test(key)).sort()).toEqual([
        "commandCenter.start.needGoal",
        "commandCenter.start.noAgent",
        "commandCenter.start.notReady",
        "commandCenter.start.placeholder",
        "commandCenter.start.title",
      ]);
    }
  });

  it("LV-F1 这一页点名要看主智能体的会话（它在档案库里打着标，常规会话区不列）——会话页收到 includeLeadSessions", async () => {
    mount("task-1", "active");
    await waitFor(() => expect(mounts.length).toBe(1));
    expect(mounts[0].includeLeadSessions).toBe(true);
  });

  it("时间线里多了一笔方案记录（新方案落地）→ 会话页重挂一次（重读消息，新卡片才出现）；只换状态、多别的事件不重挂", async () => {
    const view = mount("task-1", "confirming", 0, [5]);
    await waitFor(() => expect(mounts.length).toBe(1));
    view.rerenderWith({ status: "dispatching" });
    view.rerenderWith({ status: "active" });
    view.rerenderWith({ status: "attention" });
    expect(mounts.length).toBe(1);
    view.rerenderWith({ status: "confirming", planSeqs: [5, 12] });
    expect(mounts.length).toBe(2);
    view.rerenderWith({ status: "active", planSeqs: [5, 12] });
    expect(mounts.length).toBe(2);
  });

  it("新方案落地时先清掉这条会话的消息缓存（重挂后读到的才是带新卡片的消息）", async () => {
    const key = "sess-lead";
    setCachedSessionMessages(key, []);
    expect(hasCachedSessionMessages(key)).toBe(true);
    const view = mount("task-1", "confirming", 0, [5]);
    await waitFor(() => expect(mounts.length).toBe(1));
    expect(hasCachedSessionMessages(key), "没有新方案时不动缓存").toBe(true);
    view.rerenderWith({ status: "confirming", planSeqs: [5, 12] });
    expect(hasCachedSessionMessages(key)).toBe(false);
    expect(mounts.length).toBe(2);
  });

  it("lastPlanRecordSeq：详情不是这个任务 / 没有详情 → 0", () => {
    expect(lastPlanRecordSeq(null, "task-1")).toBe(0);
    expect(lastPlanRecordSeq({ task: { id: "other" }, events: [{ seq: 3, kind: "plan_adopted" }] }, "task-1")).toBe(0);
    expect(lastPlanRecordSeq({ task: { id: "task-1" }, events: [{ seq: 3, kind: "plan_adopted" }, { seq: 9, kind: "step_started" }, { seq: 7, kind: "plan_adopted" }] }, "task-1")).toBe(7);
  });

  it("lastHandInSeq：只认「引擎照主智能体的回复做了事」那几种记录，取最后一笔；详情不是这个任务 / 没有详情 → 0", () => {
    expect(lastHandInSeq(null, "task-1")).toBe(0);
    expect(lastHandInSeq({ task: { id: "other" }, events: [{ seq: 3, kind: "dispatch_requested" }] }, "task-1")).toBe(0);
    for (const kind of ["dispatch_requested", "step_talk_instructed", "talk_replan_requested", "talk_batch_requested", "talk_action_failed", "talk_failed"]) {
      expect(lastHandInSeq({ task: { id: "task-1" }, events: [{ seq: 3, kind: "step_started" }, { seq: 8, kind }] }, "task-1"), kind).toBe(8);
    }
    expect(lastHandInSeq({ task: { id: "task-1" }, events: [{ seq: 3, kind: "plan_adopted" }, { seq: 9, kind: "step_started" }, { seq: 7, kind: "step_talk_instructed" }] }, "task-1")).toBe(7);
  });

  it("时间线里多了一笔「引擎照主智能体的回复做了事」→ 这条会话就地重读一次（会话页不重挂）；只换状态、多别的事件不重读", async () => {
    const view = mount("task-1", "pending");
    await waitFor(() => expect(mounts.length).toBe(1));
    await act(async () => {});
    view.rerenderWith({ status: "dispatching" });
    view.rerenderWith({ status: "pending", handIns: [{ seq: 4, kind: "step_started" }] });
    expect(reloads, "状态变了、多的是别的事件：不重读").toEqual([]);
    view.rerenderWith({ status: "dispatching", handIns: [{ seq: 4, kind: "step_started" }, { seq: 9, kind: "dispatch_requested" }] });
    expect(reloads, "重读的是这条会话").toEqual(["sess-lead"]);
    expect(mounts.length, "就地重读：会话页没有重挂").toBe(1);
    view.rerenderWith({ status: "active", handIns: [{ seq: 4, kind: "step_started" }, { seq: 9, kind: "dispatch_requested" }] });
    expect(reloads.length, "没有新的记录不重读").toBe(1);
    view.rerenderWith({ status: "active", handIns: [{ seq: 9, kind: "dispatch_requested" }, { seq: 15, kind: "talk_action_failed" }] });
    expect(reloads.length, "又多一笔（想做没做成）再重读一次").toBe(2);
  });

  it("会话页已经挂上、详情才到：第一份详情里本来就有这类记录也不重读（只用来对齐起点）；之后再多一笔才重读", async () => {
    // 新建的任务就是这样：先挂上会话页，任务的详情稍后才到。
    const shell = (state: CommandCenterState) => (
      <CommandCenterContext.Provider value={state}>
        <LeadConversation taskId="task-1" taskTitle="T" hasPlan />
      </CommandCenterContext.Provider>
    );
    const view = render(shell({ detail: null } as unknown as CommandCenterState));
    await waitFor(() => expect(mounts.length).toBe(1));
    await act(async () => {});
    view.rerender(shell(stateOf("task-1", "dispatching", [], [{ seq: 5, kind: "dispatch_requested" }])));
    expect(reloads, "第一份详情不触发重读").toEqual([]);
    view.rerender(shell(stateOf("task-1", "active", [], [{ seq: 5, kind: "dispatch_requested" }, { seq: 9, kind: "step_talk_instructed" }])));
    expect(reloads, "之后多了一笔才重读").toEqual(["sess-lead"]);
    expect(mounts.length).toBe(1);
  });

  it("focusNonce 变了 → 光标落到输入框（会话号读到之后）", async () => {
    mount("task-1", "confirming", 1);
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector("[data-chat-page] textarea")));
  });

  it("focusNonce 没给（0）→ 不抢光标", async () => {
    mount("task-1", "confirming");
    await waitFor(() => expect(mounts.length).toBe(1));
    expect(document.activeElement).not.toBe(document.querySelector("[data-chat-page] textarea"));
  });
});

describe("focusLeadComposer", () => {
  it("输入框还没渲染时隔几拍再试，渲染了就聚焦；取消后不再试", () => {
    vi.useFakeTimers();
    try {
      const host = { setTimeout: window.setTimeout.bind(window), clearTimeout: window.clearTimeout.bind(window) } as Pick<Window, "setTimeout" | "clearTimeout">;
      const stop = focusLeadComposer("sess-lead", host);
      vi.advanceTimersByTime(600);
      expect(document.activeElement).toBe(document.body);
      const textarea = document.createElement("textarea");
      const root = document.createElement("div");
      root.setAttribute("data-lead-conversation", "sess-lead");
      root.appendChild(textarea);
      document.body.appendChild(root);
      vi.advanceTimersByTime(200);
      expect(document.activeElement).toBe(textarea);
      stop();
      root.remove();
      vi.advanceTimersByTime(2000);
    } finally {
      vi.useRealTimers();
    }
  });
});
