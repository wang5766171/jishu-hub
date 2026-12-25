/**
 * 会话页签的两件事（v0.10.0 装包后第四轮反馈）：新方案落地时重读消息（重挂会话页）；「调整方案」
 * 跳过来时光标落到输入框。对应用例 CP-U6。
 * 以及装包后第八轮反馈第 1 条（用户：「会话上面飘着的不填验收标准是做什么用的，先给我说为何这样加，然后去掉」）：
 * EA-G1 ~ EA-G3——那个按钮和为它加的「往输入框里填一句话」通道都没有了。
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
import { makeStep, makeTask } from "../__fixtures__/test-data";
import {
  getPendingLeadFirstMessage,
  resetLeadFirstMessageForTests,
  setPendingLeadFirstMessage,
} from "../lead-first-message";
import {
  deleteCachedSessionMessages,
  getCachedSessionMessages,
  hasCachedSessionMessages,
  setCachedSessionMessages,
} from "@/features/session-kernel/kernel/session-cache";
import { streamStore } from "@/hooks/use-stream-store";
import zh from "@/i18n/zh.json";
import en from "@/i18n/en.json";
import type { Message } from "@/types";

const { mounts, reloads, leadSession, leadWorkspace, holdLeadSession } = vi.hoisted(() => ({
  mounts: [] as Array<{ key: string | null; includeLeadSessions?: boolean }>,
  // 会话页登记进来的「就地重读」被调用时的会话号（一次一个）。
  reloads: [] as Array<string | null>,
  // getLeadSession 的替身返回值：默认真实会话号；「发起任务的第一句话」的用例换成 null（会话还没解析出来）。
  // byTask 不为 null 时按任务给会话号（「直播中途方案落地」的换任务用例要两个任务两条会话）。
  leadSession: { session_id: "sess-lead" as string | null, byTask: null as Record<string, string | null> | null },
  // 发起页读到过的分派者会话所在目录（`lastLeadWorkspaceValue` 的替身）：默认没有；「发起中、会话还没建出来」
  // 的用例给上——那一屏靠它顶着画。
  leadWorkspace: { current: null as { project_path: string; project_encoded: string } | null },
  // 需求27 R27-4：置 true 时 getLeadSession 永不返回——替身卡在「读取中」那一拍。
  holdLeadSession: { current: false },
}));

vi.mock("@/pages/chat-page", () => ({
  // 会话页只留记号：这里看的是「外面挂了什么」。真会话页里没有任何「外面塞进输入框」的入口。
  // `listLeading`（画在消息列表第一行位置的东西）和 `composerAbove`（输入框上方悬浮的一排，v0.10.2
  // 需求15 批次03：方案胶囊）照画出来。
  ChatPage: (props: {
    includeLeadSessions?: boolean;
    onRegisterReload?: (reload: (sessionId: string | null) => void) => void;
    listLeading?: import("react").ReactNode;
    composerAbove?: import("react").ReactNode;
    composerAfterChip?: import("react").ReactNode;
    navigateToSession?: string | null;
    launchPending?: { title: string };
    queueBehindPlanTurn?: { hint?: import("react").ReactNode; note?: string } | null;
  }) => {
    // 挂了一次就记一笔（重挂 = 重读消息）。key 是 React 内部的，测试里从 props 拿不到：用挂载次数判。
    useEffect(() => {
      mounts.push({ key: null, includeLeadSessions: props.includeLeadSessions });
      // 真会话页挂上来时把自己「就地重读」的办法登记给壳；这里登记的只记下会话号。
      props.onRegisterReload?.((sessionId) => {
        reloads.push(sessionId);
      });
    }, []);
    return (
      <div
        data-chat-page=""
        data-session={props.navigateToSession ?? ""}
        data-session-pending={props.launchPending ? "" : undefined}
        data-queue-behind-plan={props.queueBehindPlanTurn ? String(props.queueBehindPlanTurn.note ?? "") : undefined}
      >
        {props.launchPending && <span data-session-title="">{props.launchPending.title}</span>}
        {props.listLeading}
        {props.composerAbove}
        {props.composerAfterChip}
        <textarea aria-label="message" />
      </div>
    );
  },
}));
vi.mock("../api", () => ({
  getLeadSession: async (taskId: string) => {
    // 需求27 R27-4：卡在「读取中」——骨架用例用。
    if (holdLeadSession.current) return new Promise<never>(() => {});
    return {
      task_id: taskId,
      session_id: leadSession.byTask ? (leadSession.byTask[taskId] ?? null) : leadSession.session_id,
      project_path: "",
      project_encoded: "",
      agent_id: "jishu-self",
    };
  },
  lastLeadWorkspaceValue: () => leadWorkspace.current,
  // v0.10.2 需求15：主会话输入排的只读「执行设置」读模型的显示名（use-model-label）；方案卡上的
  // 调整记录读历次方案——候选与历次方案都按空清单答（界面降级成只写「第 N 版」）。
  fetchModelOptions: async () => [],
  fetchCommandCenterPlanRevisions: async () => [],
}));
// 「主会话这一轮在不在跑」问后端（chat_turn_active）的替身（OT-4）：answer 控制答复
// （null = 问不通，按「不知道」处理）、asked 记问过几次。别的命令照实失败——vitest 里没有 Tauri，
// 和不装替身时一个样。
const { turnActiveAsk } = vi.hoisted(() => ({ turnActiveAsk: { answer: null as boolean | null, asked: 0 } }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: async (command: string) => {
    if (command !== "chat_turn_active") throw new Error(`这个替身只答 chat_turn_active：${command}`);
    turnActiveAsk.asked += 1;
    if (turnActiveAsk.answer === null) throw new Error("ipc down");
    return turnActiveAsk.answer;
  },
}));

type TimelineEvent = { seq: number; kind: string; text: string; data: unknown; step_id: string | null; at: number; task_id: string };

function stateOf(taskId: string, status: TaskStatus, planSeqs: number[] = [], handIns: Array<{ seq: number; kind: string }> = [], steps: NonNullable<CommandCenterState["detail"]>["steps"] = []): CommandCenterState {
  const events: TimelineEvent[] = planSeqs.map((seq) => ({ seq, kind: "plan_adopted", text: "", data: {}, step_id: null, at: 0, task_id: taskId }));
  // 中间夹着别的种类，确认只认方案记录
  events.splice(Math.min(1, events.length), 0, { seq: 999, kind: "step_started", text: "", data: null, step_id: null, at: 0, task_id: taskId });
  events.push(...handIns.map((event) => ({ ...event, text: "", data: null, step_id: null, at: 0, task_id: taskId })));
  // 任务对象用夹具的整份（v0.10.2 需求15：主会话输入排挂的只读「执行设置」要读任务的各栏）。
  return { detail: { task: makeTask({ id: taskId, status }), steps, events, open_requests: [], batches: [] } } as unknown as CommandCenterState;
}

function mount(taskId: string, status: TaskStatus, focusNonce = 0, planSeqs: number[] = [], handIns: Array<{ seq: number; kind: string }> = [], steps: NonNullable<CommandCenterState["detail"]>["steps"] = []) {
  const view = render(
    <CommandCenterContext.Provider value={stateOf(taskId, status, planSeqs, handIns, steps)}>
      <LeadConversation taskId={taskId} taskTitle="T" hasPlan focusNonce={focusNonce} />
    </CommandCenterContext.Provider>,
  );
  return {
    ...view,
    rerenderWith: (next: { status: TaskStatus; planSeqs?: number[]; handIns?: Array<{ seq: number; kind: string }> }) =>
      view.rerender(
        <CommandCenterContext.Provider value={stateOf(taskId, next.status, next.planSeqs ?? planSeqs, next.handIns ?? handIns, steps)}>
          <LeadConversation taskId={taskId} taskTitle="T" hasPlan focusNonce={focusNonce} />
        </CommandCenterContext.Provider>,
      ),
  };
}

describe("会话页签", () => {
  beforeEach(() => {
    mounts.length = 0;
    reloads.length = 0;
    leadSession.session_id = "sess-lead";
    leadSession.byTask = null;
    leadWorkspace.current = null;
    holdLeadSession.current = false;
    resetLeadFirstMessageForTests();
  });

  const rootTextarea = () => document.querySelector("[data-chat-page] textarea") as HTMLTextAreaElement | null;

  // 需求27 批次01 R27-4：读取期不再画居中「加载中」文字——按真实布局画骨架（头部条 + 消息行），
  // 和接下来挂上来的会话页（骨架 → 内容淡入）视觉连续，整条「打开任务会话」的路不再空发起屏 / 空文字。
  it("读取期画骨架不画「加载中」文字：会话号还没读回来时头部条 + 消息行占位（先有大概位置，再平滑渲染出内容）", async () => {
    holdLeadSession.current = true;
    const view = mount("task-1", "active");
    // 会话页还没挂上来（getLeadSession 没返回）
    expect(mounts.length).toBe(0);
    // 骨架在：头部条 + 消息行；居中「加载中」文字不在
    expect(view.container.querySelector("[data-session-header-skeleton]")).not.toBeNull();
    expect(view.container.querySelector("[data-session-messages-skeleton]")).not.toBeNull();
    expect(view.container.textContent).not.toContain("加载中");
    view.unmount();
  });

  it("EA-G1 任务还没有方案：会话上方没有飘着的「不填验收标准」——会话页签里除了会话页本身什么都没挂（任何状态下都是）", async () => {
    const statuses: TaskStatus[] = ["pending", "dispatching", "confirming", "active", "attention", "done", "cancelled"];
    const view = mount("task-1", statuses[0]);
    await waitFor(() => expect(mounts.length).toBe(1));
    for (const status of statuses) {
      view.rerenderWith({ status });
      const root = view.container;
      expect(root.querySelector("[data-lead-skip-acceptance]"), status).toBeNull();
      // v0.10.2 需求15：任务建好以后输入排常挂只读的「执行设置」胶囊；除了它不该再有任何按钮。
      expect(root.querySelector("button:not([data-task-settings-chip])"), `${status}：会话页签里不该有别的按钮`).toBeNull();
      expect(root.textContent, status).not.toContain("不填验收标准");
    }
    // 想不填验收标准：主智能体问的时候选项里带「不填」（提示词，cargo 用例 EB-G2）；人也可以自己打一句话。
    expect(rootTextarea()).toHaveValue("");
  });

  it("「主会话的汇报」不再固定在消息列尾部（v0.10.2 需求15 批次11）：汇报改走主会话的普通消息，卡片退役——会话页不再收到 listTrailing，DOM 里没有汇报卡", async () => {
    const view = mount("task-1", "active", 0, [], [], [makeStep({ id: "task-1-s1", position: 1, title: "写接口", status: "completed" })]);
    await waitFor(() => expect(mounts.length).toBe(1));
    expect(view.container.querySelector("[data-lead-completion-report]")).toBeNull();
    view.unmount();
    // 源码里也不再有挂点与组件引用（复加回来这条就红）。
    const read = (relative: string) => readFileSync(resolve(process.cwd(), relative), "utf8");
    const source = read("src/features/command-center/components/lead-conversation.tsx");
    expect(source).not.toContain("LeadCompletionReport");
    expect(source).not.toContain("listTrailing");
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
      // 发起页这一组的全部键：v0.10.1 需求4 批次08 加了「执行设置」和项目范围多选的八个；v0.10.2 需求2 第 1 件
      // 删了按钮后缀的两个（summaryPerStep / summaryAutoRun，按钮恒显示「执行设置」）
      expect(keys.filter((key) => /commandCenter\.start\./.test(key)).sort()).toEqual([
        "commandCenter.start.executionSettings",
        "commandCenter.start.executionSettingsHint",
        "commandCenter.start.needGoal",
        "commandCenter.start.noAgent",
        "commandCenter.start.notReady",
        "commandCenter.start.placeholder",
        "commandCenter.start.scopeAny",
        "commandCenter.start.scopeCount",
        "commandCenter.start.scopeLine",
        "commandCenter.start.scopeNoMatch",
        "commandCenter.start.scopeSearch",
        "commandCenter.start.title",
      ]);
    }
  });

  it("LV-F1 这一页点名要看主智能体的会话（它在档案库里打着标，常规会话区不列）——会话页收到 includeLeadSessions", async () => {
    mount("task-1", "active");
    await waitFor(() => expect(mounts.length).toBe(1));
    expect(mounts[0].includeLeadSessions).toBe(true);
  });

  it("输入框上方挂方案胶囊（v0.10.2 需求15 批次03 F3）：会话页收到 composerAbove，任务有方案就有胶囊（折叠的）；还没有方案时不出现", async () => {
    // 详情里有步骤：胶囊挂上（经替身会话页渲染），默认折叠——消息区里没有那张大卡。
    const steps = [makeStep({ id: "task-1-s1", position: 1, title: "写接口", status: "completed" })];
    const withPlan = mount("task-1", "active", 0, [], [], steps);
    await waitFor(() => expect(mounts.length).toBe(1));
    const capsule = withPlan.container.querySelector("[data-lead-plan-capsule]") as HTMLElement | null;
    expect(capsule).not.toBeNull();
    // 一步已完成（全了结）：统一进度串显示「已完成」（批次03 口径，原「1/1」）。
    expect(capsule).toHaveTextContent("给登录页加验证码 · 已完成");
    expect(withPlan.container.querySelector("[data-plan-card]")).toBeNull();
    withPlan.unmount();
    // 还没有方案：胶囊不出现（别的什么都不多画）。
    const noPlan = mount("task-1", "pending");
    await waitFor(() => expect(mounts.length).toBe(1));
    expect(noPlan.container.querySelector("[data-lead-plan-capsule]")).toBeNull();
  });

  it("主会话出方案那一轮（v0.10.2 需求15 批次02 17.4）：分派中给会话页排队信号、输入框上方有提示；别的状态不给", async () => {
    // 分派中：引擎正让主智能体出方案 / 调整方案——人的话进待发送区。
    const dispatching = mount("task-1", "dispatching", 0, [], [], [makeStep({ id: "task-1-s1", position: 1, title: "写接口", status: "queued" })]);
    const dispatchingPage = await waitFor(() => {
      const el = dispatching.container.querySelector("[data-chat-page]") as HTMLElement | null;
      if (!el) throw new Error("会话页还没挂上");
      return el;
    });
    expect(dispatchingPage.getAttribute("data-queue-behind-plan")).toBe("已排队，等主智能体出完方案再送");
    dispatching.unmount();

    // 进行中 / 待确认：那一轮不在，不给。
    for (const status of ["active", "confirming"] as const) {
      const view = mount("task-1", status, 0, [], [], [makeStep({ id: "task-1-s1", position: 1, title: "写接口", status: "queued" })]);
      const page = await waitFor(() => {
        const el = view.container.querySelector("[data-chat-page]") as HTMLElement | null;
        if (!el) throw new Error("会话页还没挂上");
        return el;
      });
      expect(page.getAttribute("data-queue-behind-plan")).toBeNull();
      view.unmount();
    }
  });

  it("主会话输入排挂只读的「执行设置」胶囊（v0.10.2 需求15 第 9 条）：任务建好以后一直在；按钮上的字恒为「执行设置」", async () => {
    // 详情到了（任务建好）：胶囊挂上。
    const withTask = mount("task-1", "active", 0, [], [], [makeStep({ id: "task-1-s1", position: 1, title: "写接口", status: "completed" })]);
    await waitFor(() => expect(mounts.length).toBe(1));
    const chip = withTask.container.querySelector("[data-task-settings-chip]") as HTMLElement | null;
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toBe("执行设置");
    withTask.unmount();
    // 详情还没有（任务删了 / 还没读到）：那一拍不画。
    const noDetail = render(
      <CommandCenterContext.Provider value={{ detail: null } as unknown as CommandCenterState}>
        <LeadConversation taskId="task-1" taskTitle="T" hasPlan focusNonce={0} />
      </CommandCenterContext.Provider>,
    );
    await waitFor(() => expect(noDetail.container.querySelector("[data-lead-conversation]")).not.toBeNull());
    expect(noDetail.container.querySelector("[data-task-settings-chip]")).toBeNull();
  });

  it("时间线里多了一笔方案记录（新方案落地）→ 会话页就地重读一次（卡片自然画出，不重挂；2026-12-10 反馈第 3 条）；只换状态、多别的事件不重读", async () => {
    const view = mount("task-1", "confirming", 0, [5]);
    await waitFor(() => expect(mounts.length).toBe(1));
    view.rerenderWith({ status: "dispatching" });
    view.rerenderWith({ status: "active" });
    view.rerenderWith({ status: "attention" });
    expect(mounts.length).toBe(1);
    expect(reloads).toEqual([]);
    view.rerenderWith({ status: "confirming", planSeqs: [5, 12] });
    expect(reloads, "新方案落地：就地重读，卡片落进来").toEqual(["sess-lead"]);
    expect(mounts.length, "不重挂——重挂就是用户说的「页面刷新」").toBe(1);
    view.rerenderWith({ status: "active", planSeqs: [5, 12] });
    expect(reloads.length).toBe(1);
  });

  it("新方案落地时先清掉这条会话的消息缓存（就地重读读到的才是带新卡片的消息）", async () => {
    const key = "sess-lead";
    setCachedSessionMessages(key, []);
    expect(hasCachedSessionMessages(key)).toBe(true);
    const view = mount("task-1", "confirming", 0, [5]);
    await waitFor(() => expect(mounts.length).toBe(1));
    expect(hasCachedSessionMessages(key), "没有新方案时不动缓存").toBe(true);
    view.rerenderWith({ status: "confirming", planSeqs: [5, 12] });
    expect(hasCachedSessionMessages(key)).toBe(false);
    expect(mounts.length).toBe(1);
  });

  it("人切走再回来：详情直接带着已落地的方案、缓存还是切走前读的旧一份（没有卡片）→ 清缓存就地重读，卡片已经在", async () => {
    const key = "sess-lead";
    // 切走前的旧一份：有内容、没有方案卡片。
    setCachedSessionMessages(key, [{ role: "user", content: [{ type: "text", text: "给登录页加验证码" }], timestamp: 0 }]);
    const view = mount("task-1", "active", 0, [5]);
    await waitFor(() => expect(mounts.length).toBe(1));
    await waitFor(() => expect(reloads, "旧缓存被就地重读换下来").toEqual(["sess-lead"]));
    expect(hasCachedSessionMessages(key), "旧缓存清掉，重读读到带卡片的新一份").toBe(false);
    expect(mounts.length).toBe(1);
    // 缓存里已经有卡片（读到的就是带卡片的）：不重读。
    setCachedSessionMessages(key, [
      { role: "user", content: [{ type: "text", text: "给登录页加验证码" }], timestamp: 0 },
      { role: "assistant", content: [{ type: "text", text: "```jishu-plan\n{\"steps\":[]}\n```" }], timestamp: 1 },
    ]);
    view.rerenderWith({ status: "attention", planSeqs: [5, 12] });
    expect(reloads.length, "新方案落地照常重读一次（planSeq 变了）").toBe(2);
    view.rerenderWith({ status: "active", planSeqs: [5, 12] });
    expect(reloads.length, "缓存里已有卡片就不再因为「没卡片」重读").toBe(2);
  });

  it("lastPlanRecordSeq：详情不是这个任务 / 没有详情 → 0", () => {
    expect(lastPlanRecordSeq(null, "task-1")).toBe(0);
    expect(lastPlanRecordSeq({ task: { id: "other" }, events: [{ seq: 3, kind: "plan_adopted" }] }, "task-1")).toBe(0);
    expect(lastPlanRecordSeq({ task: { id: "task-1" }, events: [{ seq: 3, kind: "plan_adopted" }, { seq: 9, kind: "step_started" }, { seq: 7, kind: "plan_adopted" }] }, "task-1")).toBe(7);
  });

  it("lastHandInSeq：只认「引擎照主智能体的回复做了事」那几种记录，取最后一笔；详情不是这个任务 / 没有详情 → 0", () => {
    expect(lastHandInSeq(null, "task-1")).toBe(0);
    expect(lastHandInSeq({ task: { id: "other" }, events: [{ seq: 3, kind: "dispatch_requested" }] }, "task-1")).toBe(0);
    for (const kind of ["dispatch_requested", "lead_action", "talk_replan_requested", "talk_batch_requested", "talk_action_failed", "talk_failed"]) {
      expect(lastHandInSeq({ task: { id: "task-1" }, events: [{ seq: 3, kind: "step_started" }, { seq: 8, kind }] }, "task-1"), kind).toBe(8);
    }
    expect(lastHandInSeq({ task: { id: "task-1" }, events: [{ seq: 3, kind: "plan_adopted" }, { seq: 9, kind: "step_started" }, { seq: 7, kind: "lead_action" }] }, "task-1")).toBe(7);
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
    view.rerender(shell(stateOf("task-1", "active", [], [{ seq: 5, kind: "dispatch_requested" }, { seq: 9, kind: "lead_action" }])));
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

/**
 * 直播中途方案落地（v0.10.1「出方案改成一段」，用户 2026-12-11 裁决：主智能体在**同一轮**里交方案，
 * 交完还会说两句收尾）：方案落地那一刻这条会话还在输出——此刻重读，磁盘上这一轮的消息正整段截掉
 * 交给直播区，读不出卡片。要等这一轮结束再清缓存、就地重读一次；不在输出就照旧立刻重读。流自己
 * 收口时先把整轮消息写进缓存，重读必须排在它之后（否则被它盖回去）。
 */
describe("直播中途方案落地：等这一轮结束再重读", () => {
  const userMessage = (text: string): Message => ({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
  /** 流收口时写进缓存的完整一份（真实路径里 turn_complete 的提交在流状态翻转之前）。 */
  const afterTurn = (): Message[] => [
    userMessage("给登录页加验证码"),
    { role: "assistant", content: [{ type: "text", text: "方案如下" }], timestamp: 1 },
  ];
  /** 让这条会话进入「正在输出」（起了流、还没收口）。 */
  const startStreaming = () => {
    act(() => {
      streamStore.start("sess-lead", "第一句话");
    });
  };

  beforeEach(() => {
    mounts.length = 0;
    reloads.length = 0;
    leadSession.session_id = "sess-lead";
    leadSession.byTask = null;
    leadWorkspace.current = null;
    resetLeadFirstMessageForTests();
    deleteCachedSessionMessages("sess-lead");
    deleteCachedSessionMessages("sess-two");
    streamStore.forgetSession("sess-lead");
    streamStore.forgetSession("sess-two");
  });

  it("输出中方案落地：不立刻重读；流先自己把消息写进缓存，结束之后才清缓存重读一次（且不重挂）", async () => {
    // 这一轮开始前读的旧一份（没有卡片）。
    setCachedSessionMessages("sess-lead", [userMessage("给登录页加验证码")]);
    startStreaming();
    const view = mount("task-1", "pending", 0, [5]);
    await waitFor(() => expect(mounts.length).toBe(1));
    await act(async () => {});
    expect(reloads, "输出中：兜底也不动手（此刻读了也读不出卡片）").toEqual([]);
    expect(hasCachedSessionMessages("sess-lead"), "等着重读：缓存不动").toBe(true);

    // 方案落地（时间线里多了一笔 plan_adopted）：还在输出，先不重读。
    view.rerenderWith({ status: "confirming", planSeqs: [5, 12] });
    expect(reloads, "输出中方案落地：先不重读").toEqual([]);
    expect(mounts.length).toBe(1);

    // 流收口：先把整轮消息写进缓存，流状态才翻转（真实路径就是这个先后）。
    act(() => {
      setCachedSessionMessages("sess-lead", afterTurn());
    });
    act(() => {
      streamStore.drop("sess-lead");
    });
    await waitFor(() => expect(reloads).toEqual(["sess-lead"]));
    expect(hasCachedSessionMessages("sess-lead"), "重读清掉了流刚写进来的那份——排在它之后").toBe(false);
    expect(mounts.length, "就地重读：会话页没有重挂").toBe(1);
  });

  it("不在输出时方案落地：照旧立刻重读（现有行为不变）", async () => {
    setCachedSessionMessages("sess-lead", [userMessage("给登录页加验证码")]);
    const view = mount("task-1", "pending", 0, [5]);
    await waitFor(() => expect(mounts.length).toBe(1));
    await act(async () => {});
    expect(reloads, "切走前读的旧一份没有卡片：挂上来就重读").toEqual(["sess-lead"]);
    view.rerenderWith({ status: "confirming", planSeqs: [5, 12] });
    expect(reloads, "方案落地立刻重读").toEqual(["sess-lead", "sess-lead"]);
  });

  it("等待期间换了任务：那一笔不再重读（等的是上一个任务的会话）", async () => {
    leadSession.byTask = { "task-1": "sess-lead", "task-2": "sess-two" };
    setCachedSessionMessages("sess-lead", [userMessage("给登录页加验证码")]);
    startStreaming();
    const view = mount("task-1", "pending", 0, [5]);
    await waitFor(() => expect(mounts.length).toBe(1));
    await act(async () => {});
    view.rerenderWith({ status: "confirming", planSeqs: [5, 12] });
    expect(reloads).toEqual([]);
    // 换到任务二（它自己的会话是另一条）：任务一等着的那笔作废。
    view.rerender(
      <CommandCenterContext.Provider value={stateOf("task-2", "pending")}>
        <LeadConversation taskId="task-2" taskTitle="T" hasPlan />
      </CommandCenterContext.Provider>,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // 任务一的这一轮结束了：也不再重读。
    act(() => {
      streamStore.drop("sess-lead");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(reloads, "换任务后，等着的重读被丢弃").toEqual([]);
  });

  it("等待期间组件卸载：流结束也不再重读", async () => {
    setCachedSessionMessages("sess-lead", [userMessage("给登录页加验证码")]);
    startStreaming();
    const view = mount("task-1", "pending", 0, [5]);
    await waitFor(() => expect(mounts.length).toBe(1));
    await act(async () => {});
    view.rerenderWith({ status: "confirming", planSeqs: [5, 12] });
    expect(reloads).toEqual([]);
    view.unmount();
    act(() => {
      setCachedSessionMessages("sess-lead", afterTurn());
      streamStore.drop("sess-lead");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(reloads).toEqual([]);
  });
});

/**
 * OT-4（2026-12-19 晚 one-turn-live 真机，合并后回归）：从发起页发起任务、出方案途中点一次「停止」——
 * 时间线上什么都不记（v0.10.1 需求4 批次08：和普通会话里点停止一样），任务停在「待分派」。之后人在
 * 主会话里说的话照「引擎正让主智能体出方案」排在这一轮后面等它结束——这一轮早就结束了，永远等不到
 * （输入框上方一直挂着「主智能体正在调整方案」，待发送区一直「已排队」，五分钟任务纹丝不动）。
 * 「这一轮在不在跑」要看事实：前端看得见这条会话的流（leadStreaming）、或后端回合表答「在跑」
 * （chat_turn_active——出方案那一轮发界面，答得上来；点停 / 出错 / 正常结束都答「不在跑」），才排队。
 */
describe("OT-4 出方案那一轮被点停：排不排队看事实，不只看任务状态", () => {
  /** OT-4 的时间线：只有 task_created（点停那一笔按批次08 的规矩什么都不记）。 */
  const ot4State = (
    status: TaskStatus,
    kinds: Array<{ seq: number; kind: string }> = [{ seq: 1, kind: "task_created" }],
  ): CommandCenterState =>
    ({
      detail: {
        task: makeTask({ id: "task-1", status }),
        steps: [],
        events: kinds.map((event) => ({ ...event, text: "", data: null, step_id: null, at: 0, task_id: "task-1" })),
        open_requests: [],
        batches: [],
      },
    }) as unknown as CommandCenterState;

  const mountOt4 = (state: CommandCenterState) =>
    render(
      <CommandCenterContext.Provider value={state}>
        <LeadConversation taskId="task-1" taskTitle="T" hasPlan focusNonce={0} />
      </CommandCenterContext.Provider>,
    );

  const queueAttr = (view: { container: HTMLElement }) =>
    view.container.querySelector("[data-chat-page]")?.getAttribute("data-queue-behind-plan") ?? null;

  beforeEach(() => {
    mounts.length = 0;
    reloads.length = 0;
    leadSession.session_id = "sess-lead";
    leadSession.byTask = null;
    leadWorkspace.current = null;
    resetLeadFirstMessageForTests();
    streamStore.forgetSession("sess-lead");
    turnActiveAsk.answer = null;
    turnActiveAsk.asked = 0;
  });

  it("任务停在「待分派」、时间线上只有 task_created、后端也答「这一轮不在跑」：不排队——人的话直接发，不再死等一个结束不了的回合", async () => {
    turnActiveAsk.answer = false;
    const view = mountOt4(ot4State("pending"));
    await waitFor(() => expect(view.container.querySelector("[data-chat-page]")).not.toBeNull());
    await waitFor(() => expect(queueAttr(view)).toBeNull());
    expect(turnActiveAsk.asked).toBeGreaterThan(0);
    view.unmount();
  });

  it("同一时序、后端答「在跑」（那一轮还在出方案，只是人没看着）：照旧排队", async () => {
    turnActiveAsk.answer = true;
    const view = mountOt4(ot4State("pending"));
    await waitFor(() => expect(queueAttr(view)).toBe("已排队，等主智能体出完方案再送"));
    view.unmount();
  });

  it("前端正看得见这条会话的流：流本身就是事实，不问后端也排队", async () => {
    act(() => {
      streamStore.start("sess-lead", "正在出方案");
    });
    const view = mountOt4(ot4State("pending"));
    await waitFor(() => expect(queueAttr(view)).toBe("已排队，等主智能体出完方案再送"));
    expect(turnActiveAsk.asked, "看得见流就不问").toBe(0);
    view.unmount();
  });

  it("问不通（IPC 失败）：不知道就保持排队，不把毛刺当回合结束", async () => {
    const view = mountOt4(ot4State("pending"));
    await waitFor(() => expect(queueAttr(view)).toBe("已排队，等主智能体出完方案再送"));
    view.unmount();
  });

  it("这一轮是主智能体在等用户接话（lead_no_plan）：照旧不拦——后端答「在跑」也不排队", async () => {
    turnActiveAsk.answer = true;
    const view = mountOt4(
      ot4State("pending", [
        { seq: 1, kind: "task_created" },
        { seq: 2, kind: "lead_no_plan" },
      ]),
    );
    await waitFor(() => expect(view.container.querySelector("[data-chat-page]")).not.toBeNull());
    await act(async () => {});
    expect(queueAttr(view)).toBeNull();
    view.unmount();
  });
});

/**
 * 发起任务的第一句话（2026-12-10 第四个测试包反馈第 4 条）：那句话是引擎替人发的（send_message_as），
 * 直播里没有它的用户气泡、会话页要拿到真实会话号才挂上（而这一轮事件按临时键发）。做法：发起时把那句话
 * 记成「待交接的第一句」，主智能体的会话页签先把它画出来（位置在主智能体这一轮输出的上方）；页面自己读到的
 * 消息里出现了这句话（缓存是页面读盘的唯一入口）、或引擎照第一句的回复做了事（就地重读会把这句话带回来），
 * 投影就摘掉——重读会话后这条消息只出现一次。第一句没发出去（talk_failed）就摘掉，不画一条没发出去的话。
 */
describe("发起任务的第一句话（投影与交接）", () => {
  const TEXT = "给登录页加验证码";
  /** 页面读盘结果的形状：一条用户消息。 */
  const userMessage = (text: string): Message[] => [
    { role: "user", content: [{ type: "text", text }], timestamp: 0 },
  ];

  beforeEach(() => {
    mounts.length = 0;
    reloads.length = 0;
    leadSession.session_id = "sess-lead";
    leadWorkspace.current = null;
    resetLeadFirstMessageForTests();
    // 会话消息缓存是模块级的：上一条用例写进去的消息不能留给下一条（否则交接轮询会捡到别人的消息）。
    deleteCachedSessionMessages("sess-lead");
    streamStore.forgetSession("sess-lead");
    streamStore.forgetSession("pending-live-1");
  });

  it("会话号还没解析出来：那句话先画出来（发出去就显示，不用等会话页挂上）", async () => {
    leadSession.session_id = null;
    setPendingLeadFirstMessage("task-1", TEXT);
    mount("task-1", "pending");
    await waitFor(() => expect(document.querySelector("[data-lead-first-message]")).not.toBeNull());
    expect(document.querySelector("[data-lead-first-message]")).toHaveTextContent(TEXT);
    // 还没有会话页：这一份是壳自己画的。
    expect(document.querySelector("[data-chat-page]")).toBeNull();
  });

  // 2026-12-14 公司体验反馈第 6 条（用户：「就应该和普通会话一样，一发送直接就进入第三张图的效果」）。
  it("发起中、主智能体的会话还没建出来：这一栏按会话页的样子画（标题任务名），不写「方案还没出来」、不另画那句话；会话号到了换成真的会话页", async () => {
    leadSession.session_id = null;
    leadWorkspace.current = { project_path: "D:/hub/dispatcher", project_encoded: "hub-dispatcher" };
    setPendingLeadFirstMessage("task-1", TEXT, "pending-live-1");
    mount("task-1", "pending");
    await waitFor(() => expect(document.querySelector('[data-lead-conversation="pending"]')).not.toBeNull());
    // 原来这一段写的那句「方案还没出来，主智能体还没有自己的会话」不出现
    expect(document.querySelector("[data-lead-no-session]")).toBeNull();
    // 交给会话页的：按会话页的样子画（launchPending，标题写任务名），当前会话是直播编号；
    // 那句话由直播画，这里不另画一份，也没有自画的「正在赶来」（v0.10.2 需求2 第 3 件）
    const page = document.querySelector('[data-lead-conversation="pending"] [data-chat-page]');
    expect(page).not.toBeNull();
    expect(page).toHaveAttribute("data-session-pending", "");
    expect(page).toHaveAttribute("data-session", "pending-live-1");
    expect(page?.querySelector("[data-session-title]")).toHaveTextContent("T");
    expect(page?.querySelector("[data-lead-first-message]")).toBeNull();
    expect(page?.querySelector("[data-lead-launch-waiting]")).toBeNull();
    // 会话号解析出来了：换成真的会话页（带会话号），那句话原位交给它
    leadSession.session_id = "sess-lead";
    await waitFor(() => expect(document.querySelector('[data-lead-conversation="sess-lead"]')).not.toBeNull(), { timeout: 4000 });
    expect(
      document.querySelector('[data-lead-conversation="sess-lead"] [data-chat-page][data-session="sess-lead"] [data-lead-first-message]'),
    ).toHaveTextContent(TEXT);
    expect(document.querySelector('[data-lead-conversation="pending"]')).toBeNull();
  });

  // v0.10.2 需求2 第 3 件（九步之 6）：任务的会话栏挂上来时当前会话就是直播编号——前端按普通发送起的
  // 那条直播接着画，不先停在「新会话起始页」。看板表单发起的那条路没有直播编号，不给。
  it("发起带了直播编号：会话栏挂上来的会话页当前会话就是直播编号", async () => {
    leadSession.session_id = null;
    leadWorkspace.current = { project_path: "D:/hub/dispatcher", project_encoded: "hub-dispatcher" };
    setPendingLeadFirstMessage("task-1", TEXT, "pending-live-1");
    mount("task-1", "pending");
    const page = await waitFor(() => {
      const node = document.querySelector('[data-lead-conversation="pending"] [data-chat-page]');
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(page).toHaveAttribute("data-session-pending", "");
    expect(page).toHaveAttribute("data-session", "pending-live-1");
  });

  it("看板表单发起（没有直播编号）：会话栏的会话页不带会话号，照旧等会话号到了再挂", async () => {
    leadSession.session_id = null;
    leadWorkspace.current = { project_path: "D:/hub/dispatcher", project_encoded: "hub-dispatcher" };
    setPendingLeadFirstMessage("task-1", TEXT);
    mount("task-1", "pending");
    const page = await waitFor(() => {
      const node = document.querySelector('[data-lead-conversation="pending"] [data-chat-page]');
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(page).toHaveAttribute("data-session", "");
  });

  it("按直播编号也能触发摘除（过渡期直播按直播编号画，真实会话号还没解析出来）", async () => {
    leadSession.session_id = "sess-lead";
    setCachedSessionMessages("sess-lead", []);
    setPendingLeadFirstMessage("task-1", TEXT, "pending-live-1");
    mount("task-1", "pending");
    await waitFor(() => expect(document.querySelector("[data-chat-page] [data-lead-first-message]")).not.toBeNull());
    // 直播里出现同一句话——按直播编号查到（真实会话号那条这时还没有流）
    streamStore.start("pending-live-1", TEXT);
    await waitFor(() => expect(getPendingLeadFirstMessage("task-1")).toBeNull());
    expect(document.querySelector("[data-lead-first-message]")).toBeNull();
  });

  it("直播把这句话画成气泡、先画的那份摘掉以后，会话号还没出来：这一栏还是按直播编号画着的那一页，不换成「主智能体还没有自己的会话」", async () => {
    leadSession.session_id = null;
    leadWorkspace.current = { project_path: "D:/hub/dispatcher", project_encoded: "hub-dispatcher" };
    setPendingLeadFirstMessage("task-1", TEXT, "pending-live-1");
    mount("task-1", "pending");
    await waitFor(() => expect(document.querySelector('[data-lead-conversation="pending"] [data-chat-page]')).not.toBeNull());
    // 直播里出现同一句话：先画的那份让位（摘掉）
    streamStore.start("pending-live-1", TEXT);
    await waitFor(() => expect(getPendingLeadFirstMessage("task-1")).toBeNull());
    // 会话号还没解析出来：这一栏照旧是按直播编号画着的那一页，同一个实例
    expect(document.querySelector("[data-lead-no-session]")).toBeNull();
    expect(document.querySelector('[data-lead-conversation="pending"] [data-chat-page][data-session="pending-live-1"]')).not.toBeNull();
    expect(mounts).toHaveLength(1);
    // 会话信息再读一遍还是没有会话号（读不到会每 1.5 秒重读）：照旧不变
    await new Promise((resolve) => setTimeout(resolve, 1700));
    expect(document.querySelector("[data-lead-no-session]")).toBeNull();
    expect(document.querySelector('[data-lead-conversation="pending"] [data-chat-page][data-session="pending-live-1"]')).not.toBeNull();
    // 会话号出来了：原位换成真的会话页，不重挂
    leadSession.session_id = "sess-lead";
    await waitFor(() => expect(document.querySelector('[data-lead-conversation="sess-lead"] [data-chat-page]')).not.toBeNull(), { timeout: 4000 });
    expect(mounts).toHaveLength(1);
  });

  it("会话号回来：会话页不重挂（原位切过去），换任务才重挂", async () => {
    leadSession.session_id = null;
    leadWorkspace.current = { project_path: "D:/hub/dispatcher", project_encoded: "hub-dispatcher" };
    setPendingLeadFirstMessage("task-1", TEXT, "pending-live-1");
    mount("task-1", "pending");
    await waitFor(() => expect(document.querySelector('[data-lead-conversation="pending"] [data-chat-page]')).not.toBeNull());
    // 会话号解析出来了：还是那个会话页实例（不整页重挂），只是给它的会话号换成了真的
    leadSession.session_id = "sess-lead";
    await waitFor(() => expect(document.querySelector('[data-lead-conversation="sess-lead"] [data-chat-page]')).not.toBeNull(), { timeout: 4000 });
    expect(mounts).toHaveLength(1);
  });

  it("会话页挂上来之后：先画的那份交给了会话页，画在消息列表第一行的位置（不叠在会话头上面——那样交接时这句话会跳）", async () => {
    setCachedSessionMessages("sess-lead", []);
    setPendingLeadFirstMessage("task-1", TEXT);
    mount("task-1", "pending");
    await waitFor(() => expect(document.querySelector("[data-chat-page] [data-lead-first-message]")).not.toBeNull());
    // 会话页外面没有第二份。
    expect(document.querySelectorAll("[data-lead-first-message]")).toHaveLength(1);
    expect(document.querySelectorAll("[data-chat-page] [data-lead-first-message]")).toHaveLength(1);
    // 读到的消息写进缓存：先画的那份在同一拍摘掉。
    act(() => {
      setCachedSessionMessages("sess-lead", userMessage(TEXT));
    });
    await waitFor(() => expect(document.querySelector("[data-lead-first-message]")).toBeNull());
  });

  // 2026-12-15 开发实例上抓到：发起后第一轮里那句话有两个气泡——引擎落盘的用户消息后面跟着任务现状块，
  // 读回来的文字和先画的那句不是逐字相等，投影没摘。
  it("读回来的那一句后面还跟着内部块（任务现状块）：也算读到了，同一拍摘投影", async () => {
    setCachedSessionMessages("sess-lead", []);
    setPendingLeadFirstMessage("task-1", TEXT);
    mount("task-1", "pending");
    await waitFor(() => expect(document.querySelector("[data-chat-page] [data-lead-first-message]")).not.toBeNull());
    act(() => {
      setCachedSessionMessages("sess-lead", userMessage(`${TEXT}\n\n<JISHU-TASK-TALK>\n你现在在和用户说话。\n</JISHU-TASK-TALK>`));
    });
    // 缓存更新的通知排到下一帧才到：读「投影摘没摘」也要等，别抢在它前面（整库并行跑时踩到过）
    await waitFor(() => expect(getPendingLeadFirstMessage("task-1")).toBeNull());
    await waitFor(() => expect(document.querySelector("[data-lead-first-message]")).toBeNull());
  });

  it("只是开头相同的另一句话（后面跟的不是内部块）：不算读到，投影留着", async () => {
    setCachedSessionMessages("sess-lead", []);
    setPendingLeadFirstMessage("task-1", TEXT);
    mount("task-1", "pending");
    await waitFor(() => expect(document.querySelector("[data-chat-page] [data-lead-first-message]")).not.toBeNull());
    act(() => {
      setCachedSessionMessages("sess-lead", userMessage(`${TEXT}，再补一句别的`));
    });
    expect(getPendingLeadFirstMessage("task-1")).toBe(TEXT);
  });

  // 2026-12-15 开发实例上抓到：主智能体的会话刚建起来时页面从磁盘读到的是 0 条消息（引擎还没落盘），
  // 但这一轮的直播已经把这句话画成了用户气泡——先画的那份要在这一刻让位，不然同一句话两个气泡。
  it("会话刚建起来、磁盘上还没有这句话、直播里已经把它画成气泡：先画的那份让位，不留两个", async () => {
    setCachedSessionMessages("sess-lead", []);
    setPendingLeadFirstMessage("task-1", TEXT);
    streamStore.start("sess-lead", TEXT);
    try {
      mount("task-1", "pending");
      await waitFor(() => expect(document.querySelector("[data-chat-page]")).not.toBeNull());
      await waitFor(() => expect(document.querySelector("[data-lead-first-message]")).toBeNull());
      expect(getPendingLeadFirstMessage("task-1")).toBeNull();
    } finally {
      streamStore.drop("sess-lead");
    }
  });

  it("直播里的用户气泡是别的话：先画的那份留着", async () => {
    setCachedSessionMessages("sess-lead", []);
    setPendingLeadFirstMessage("task-1", TEXT);
    streamStore.start("sess-lead", "另一句话");
    try {
      mount("task-1", "pending");
      await waitFor(() => expect(document.querySelector("[data-chat-page] [data-lead-first-message]")).not.toBeNull());
      expect(getPendingLeadFirstMessage("task-1")).toBe(TEXT);
    } finally {
      streamStore.drop("sess-lead");
    }
  });

  it("页面读到的消息里有了这句话 → 同一拍摘投影（之前一直在；重读会话后只出现一次）", async () => {
    // 页面已经读过一次、还没读到这句话（真实机器上的时序：页面挂上时引擎还没把消息写进会话）。
    setCachedSessionMessages("sess-lead", []);
    setPendingLeadFirstMessage("task-1", TEXT);
    mount("task-1", "pending");
    // 先画的那份在会话信息读取中也画（主区交接过来的）；「交接」要等会话页挂上来才开始听缓存——等到那一步。
    await waitFor(() => expect(document.querySelector("[data-chat-page] [data-lead-first-message]")).not.toBeNull());
    // 页面重读到了这条消息（读盘结果写进缓存）：写进缓存的那一刻投影就摘，不等下一次轮询。
    act(() => {
      setCachedSessionMessages("sess-lead", userMessage(TEXT));
    });
    expect(getPendingLeadFirstMessage("task-1")).toBeNull();
    await waitFor(() => expect(document.querySelector("[data-lead-first-message]")).toBeNull());
    expect(getCachedSessionMessages("sess-lead")?.some((m) => m.role === "user")).toBe(true);
    // 摘掉之后缓存再写多少次都不必再管（监听已撤）。
    act(() => {
      setCachedSessionMessages("sess-lead", userMessage(TEXT));
    });
    expect(getPendingLeadFirstMessage("task-1")).toBeNull();
  });

  it("引擎照第一句的回复做了事（时间线多一笔）→ 就地重读；重读结果落地之前先画的那份还在，落地才摘", async () => {
    setPendingLeadFirstMessage("task-1", TEXT);
    const view = mount("task-1", "pending");
    await waitFor(() => expect(document.querySelector("[data-chat-page] [data-lead-first-message]")).not.toBeNull());
    view.rerenderWith({ status: "dispatching", handIns: [{ seq: 3, kind: "dispatch_requested" }] });
    expect(reloads).toEqual(["sess-lead"]);
    // 重读是异步的：结果还没回来，这句话不能空一下
    expect(document.querySelector("[data-lead-first-message]")).not.toBeNull();
    expect(getPendingLeadFirstMessage("task-1")).toBe(TEXT);
    // 重读的结果写进缓存（带着磁盘上的这句话）：同一拍摘
    act(() => {
      setCachedSessionMessages("sess-lead", [...userMessage(TEXT), { role: "assistant", content: [{ type: "text", text: "做完了" }], timestamp: 1 }]);
    });
    expect(getPendingLeadFirstMessage("task-1")).toBeNull();
    await waitFor(() => expect(document.querySelector("[data-lead-first-message]")).toBeNull());
  });

  it("交动作那次重读回来的消息里没有这句话（磁盘上没有）：先画的那份也摘，不比这一轮活得久", async () => {
    setPendingLeadFirstMessage("task-1", TEXT);
    const view = mount("task-1", "pending");
    await waitFor(() => expect(document.querySelector("[data-chat-page] [data-lead-first-message]")).not.toBeNull());
    view.rerenderWith({ status: "dispatching", handIns: [{ seq: 3, kind: "dispatch_requested" }] });
    act(() => {
      setCachedSessionMessages("sess-lead", [{ role: "assistant", content: [{ type: "text", text: "做完了" }], timestamp: 1 }]);
    });
    expect(getPendingLeadFirstMessage("task-1")).toBeNull();
  });

  it("第一句没发出去（talk_failed，连第一份详情里都带着）→ 投影摘掉，不画一条没发出去的话", async () => {
    setPendingLeadFirstMessage("task-1", TEXT);
    mount("task-1", "pending", 0, [], [{ seq: 2, kind: "talk_failed" }]);
    await waitFor(() => expect(mounts.length).toBe(1));
    await waitFor(() => expect(getPendingLeadFirstMessage("task-1")).toBeNull());
    expect(document.querySelector("[data-lead-first-message]")).toBeNull();
    expect(reloads, "没发出去的话没有「重读」可言").toEqual([]);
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
