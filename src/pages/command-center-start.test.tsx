/**
 * 指挥台的发起页 = 常规新会话页 + 发起适配（用户原话见
 * `features/command-center/components/start-from-conversation.tsx` 文件头；用户反馈：「进入任务控制台，默认
 * 改为进入会话tab，可以通过会话直接发起任务」，裁决：「是取默认值」）。经真实页面操作，断言落在发给后端的命令与
 * 入参上。会话页用 `__fixtures__/start-page-stub` 里的替身（真会话页在 jsdom 里挂不起来；输入框自己的规矩另见
 * `components/sessions/chat-input-start-adapter.test.tsx`，整页的样子在开发实例上量）。
 * 用例：EC-G1 ~ G8、ED-G1 ~ G4；ST-G2 / G5 ~ G8 / G7b、VW-G2 / VW-G3。
 */
import type { ContextType } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
import i18n from "@/i18n";
import { AgentContext } from "@/agents/AgentContext";
import type { AgentStatus } from "@/agents/types";
import { argsOf, commandsCalled, installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { START_INPUT_NAME, START_SEND_NAME, chatPageStubProps, startAdapterProbe } from "@/features/command-center/__fixtures__/start-page-stub";
import { getViewMode, resetCenterViewForTests, setViewMode } from "@/features/command-center/command-center-view";
import { showBoard } from "@/features/command-center/__fixtures__/show-board";
import { CommandTaskBar } from "@/features/command-center/components/task-bar";
import {
  beginLaunch,
  bindLaunchTask,
  getLaunching,
  getPendingLeadFirstMessage,
  launchTitleOf,
  resetLeadFirstMessageForTests,
  setPendingLeadFirstMessage,
} from "@/features/command-center/lead-first-message";
import { readCreateTaskDraft } from "@/features/command-center/create-task-draft";
import { COMMAND_CENTER_PLUGIN_ID } from "@/features/session-kernel/plugins/builtin/command-center-plugin";
import { __resetConfigCacheForTest, setPluginConfigForTest } from "@/features/session-kernel/plugins/config-plane";
import { makeDetail, makeTask, sampleModelOptions } from "@/features/command-center/__fixtures__/test-data";
import { pickerTrigger } from "@/features/command-center/__fixtures__/picker-helpers";
import { TIER_LABEL_KEY } from "@/features/command-center/labels";
import { getThinkingHandover, resetThinkingHandoverForTests } from "@/features/chat-core/use-thinking-level";

afterEach(() => {
  resetCenterViewForTests();
  resetLeadFirstMessageForTests();
});

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));
vi.mock("@/agents/AgentLogo", () => ({
  AgentLogo: ({ agentId }: { agentId: string }) => <span data-agent-logo={agentId} />,
}));
vi.mock("@/pages/chat-page", async () => {
  const { ChatPageStub } = await import("@/features/command-center/__fixtures__/start-page-stub");
  return { ChatPage: ChatPageStub };
});

const STARTED = makeTask({ id: "task-new", title: "给登录页加验证码", goal: "给登录页加验证码", status: "pending" });

const DEFAULTS = {
  goal: "给登录页加验证码",
  acceptance: null,
  projectScope: [],
  tier: "full_auto",
  dispatcherAgentId: "jishu-self",
  dispatcherProvider: "zhipu",
  dispatcherModel: "glm-5.3",
  executorAgentId: "jishu-self",
  executorProvider: "zhipu",
  executorModel: "glm-5.3",
  // 发起页固定统一执行者（v0.10.1 需求4）：要分步指定走看板页签的新建任务表单。
  executorMode: "unified",
  worktreeMode: false,
  autoRun: false,
  firstMessage: "给登录页加验证码",
  // v0.10.2 需求2 第 3 件：发起那一次带上直播编号（替身发送那一刻生成的，动态值）。
  pendingKey: expect.any(String),
};

/** 两个都装了的智能体（会话页底行的切换器从这里读；任务那边的候选是后端替身给的同一批 id）。 */
const AGENT_NAMES: Record<string, string> = { "jishu-self": "Jishu Agent", claude_code: "Claude Code" };
function agentContextOf(ids: string[]): ContextType<typeof AgentContext> {
  const agents = ids.map(
    (id) =>
      ({
        id,
        display_name: AGENT_NAMES[id] ?? id,
        capabilities: "",
        health: { installed: true, version: "1.0", error: null },
        config_dir_exists: true,
      }) as unknown as AgentStatus,
  );
  const noop = () => {};
  return {
    agents,
    chatAgentId: "jishu-self",
    manageAgentId: "jishu-self",
    chatAgent: agents[0] ?? null,
    manageAgent: agents[0] ?? null,
    chatCapabilities: null,
    setChatAgent: noop,
    setManageAgent: noop,
    refreshHealth: async () => {},
    healthLoading: false,
  };
}

function backend(overrides: Parameters<typeof installBackend>[1] = {}) {
  installBackend(invokeMock, {
    tasks: [],
    details: { "task-new": makeDetail({ task: STARTED, steps: [] }) },
    leadSessions: { "task-new": { task_id: "task-new", session_id: "lead-1", project_path: "", project_encoded: "", agent_id: "jishu-self" } },
    ...overrides,
  });
}

/** 挂页面（带上标题栏的任务条——页签画在那里；给 `agents` 时会话页的智能体切换器才有东西可选）。 */
function renderPage(options: { agents?: string[] } = {}) {
  const page = <CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} />;
  return render(
    options.agents ? (
      <AgentContext.Provider value={agentContextOf(options.agents)}>
        <CommandTaskBar />
        {page}
      </AgentContext.Provider>
    ) : (
      <>
        <CommandTaskBar />
        {page}
      </>
    ),
  );
}

const input = () => screen.getByRole("textbox", { name: START_INPUT_NAME });
const send = () => screen.getByRole("button", { name: START_SEND_NAME });
const startArgs = () => argsOf(invokeMock, "command_center_start_task_from_conversation");

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** 等发起页出来（任务清单到了）、等建任务要的候选都到位（发送钮可点）。 */
async function ready() {
  await screen.findByRole("textbox", { name: START_INPUT_NAME });
  await waitFor(() => expect(startAdapterProbe.current?.ready).toBe(true));
}

async function typeAndSend(text: string) {
  fireEvent.change(input(), { target: { value: text } });
  await waitFor(() => expect(send()).not.toBeDisabled());
  fireEvent.click(send());
}

const main = () => document.querySelector("[data-command-center-main]") as HTMLElement;

describe("发起页就是常规新会话页（第八轮反馈第 3 条）", () => {
  beforeEach(() => {
    window.localStorage.clear();
    __resetConfigCacheForTest();
    startAdapterProbe.current = null;
    startAdapterProbe.error = null;
    backend();
  });

  it("EC-G1 / ED-G1 没选任务时「会话」页签里是常规新会话页（会话页拿到的就是发起适配），不是另画的输入框；没有「填写表单新建」", async () => {
    renderPage();
    expect(await screen.findByRole("heading", { name: "想完成什么？直接说" })).toBeInTheDocument();
    const page = document.querySelector("[data-command-center-start] [data-start-page]") as HTMLElement;
    expect(page).not.toBeNull();
    expect(input()).toHaveAttribute("placeholder", "例如：给登录页加验证码，并补上测试");
    // 主区里只有这一个输入框、这一组按钮——会话页签没在它外面另画表单、引导或入口。
    expect(within(main()).getAllByRole("textbox")).toHaveLength(1);
    for (const button of main().querySelectorAll("button")) expect(page.contains(button)).toBe(true);
    expect(screen.queryByRole("button", { name: "填写表单新建" })).toBeNull();
    expect(document.body.textContent).not.toContain("填写表单新建");
    // 空内容不能发。
    expect(send()).toBeDisabled();
    expect(screen.queryByRole("dialog")).toBeNull();
    // 会话页是按「新会话」那一屏挂的：没有左栏、不打开任何会话。候选到齐后外面说「可以发了」。
    await waitFor(() => expect(startAdapterProbe.current?.ready).toBe(true));
    expect(startAdapterProbe.current!.heading).toBe("想完成什么？直接说");
  });

  it("D10 乙 分派者的工作目录还没读到：发起页画占位、说一声在读，不是一片空白；读到之后换成会话页", async () => {
    // 让「问后端要工作目录」那一步悬着
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      const result = await base(cmd, args);
      if (cmd === "command_center_lead_workspace") await gate;
      return result;
    });
    renderPage();
    const placeholder = await waitFor(() => {
      const el = document.querySelector("[data-command-center-start][data-start-loading='true']");
      if (!el) throw new Error("目录还没读到，却没有占位");
      return el as HTMLElement;
    });
    expect(placeholder).toHaveAttribute("aria-busy", "true");
    expect(placeholder).toHaveTextContent("读取中…");
    // 占位画的是「标题 + 输入框」的轮廓，和读到之后那一屏大致对得上，不至于跳一下
    expect(placeholder.querySelectorAll(".animate-pulse").length).toBeGreaterThanOrEqual(2);
    // 目录没到之前不挂会话页（没有目录它会画成「请选择项目」，闪一下又换掉）
    expect(screen.queryByRole("textbox", { name: START_INPUT_NAME })).toBeNull();
    release();
    await ready();
    expect(document.querySelector("[data-start-loading]")).toBeNull();
    expect(screen.getByRole("textbox", { name: START_INPUT_NAME })).toBeInTheDocument();
  });

  it("LV-F1 发起页不点名要看主智能体的会话：会话页没收到 includeLeadSessions（和常规会话页一样，后端默认不列打了标的会话）", async () => {
    renderPage();
    await ready();
    expect(chatPageStubProps.current).not.toHaveProperty("includeLeadSessions");
  });

  it("ST-G2 回车发送：按新建任务的默认值建任务，那句话是任务目标、也原样发给主智能体（验收标准不带）；发完落到新任务的会话上", async () => {
    renderPage();
    await ready();
    fireEvent.change(input(), { target: { value: "  给登录页加验证码  " } });
    expect(send()).not.toBeDisabled();
    fireEvent.keyDown(input(), { key: "Enter" });

    await waitFor(() => expect(startArgs()).toHaveLength(1));
    expect(startArgs()[0]).toEqual(DEFAULTS);
    // 走的是「从会话发起」这一条，不是表单那一条（那条一建好就请分派者拆步骤）。
    expect(argsOf(invokeMock, "command_center_create_task")).toEqual([]);
    // 全程只读模型候选：不写激活模型、不写会话模型。
    const called = commandsCalled(invokeMock);
    expect(called).not.toContain("set_active");
    expect(called).not.toContain("session_model_set");

    // 发完：发起页收起，页面落在新任务的「会话」页签上（主智能体正在回答那句话）。
    await waitFor(() => expect(screen.queryByRole("textbox", { name: START_INPUT_NAME })).toBeNull());
    // 详情读到之后才有任务页签的外壳（读之前主区是读取中的骨架）。
    await waitFor(() => expect(document.querySelector('[data-task-view="chat"][data-task-id="task-new"]')).not.toBeNull());
    expect(await screen.findByTestId("chat-page")).toHaveAttribute("data-session", "lead-1");
    expect(getViewMode()).toBe("chat");
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([{ taskId: "task-new" }]);
    await settle();
  });

  it("EC-G2 这页选的智能体就是分派者：底行换一个 → 建任务入参的分派者、分派模型跟着变（按新智能体的激活模型重算）；执行者照旧取默认", async () => {
    // 两个智能体的激活模型不一样：换了分派者，模型「重算」才看得出来。
    backend({ activeModels: { "claude_code": { provider: "zhipu", model: "flash" } } });
    renderPage({ agents: ["jishu-self", "claude_code"] });
    await ready();
    // 底行的智能体切换器：当前是默认的那个（内置智能体）。
    const footer = document.querySelector("[data-command-center-start] [data-composer-footer]") as HTMLElement;
    expect(within(footer).getByTitle("Jishu Agent")).toBeInTheDocument();
    fireEvent.click(within(footer).getByTitle("Jishu Agent"));
    fireEvent.click(await screen.findByRole("button", { name: /Claude Code/ }));
    await waitFor(() => expect(within(footer).getByTitle("Claude Code")).toBeInTheDocument());

    await typeAndSend("给登录页加验证码");
    await waitFor(() => expect(startArgs()).toHaveLength(1));
    expect(startArgs()[0]).toEqual({
      ...DEFAULTS,
      dispatcherAgentId: "claude_code",
      dispatcherProvider: "zhipu",
      dispatcherModel: "flash",
      executorAgentId: "jishu-self",
    });
    await settle();
  });

  it("EC-G3 换模型：分派模型的两项跟着变；全程不写激活模型、不写会话模型", async () => {
    renderPage({ agents: ["jishu-self"] });
    await ready();
    expect(screen.getByTitle("智谱 · glm-5.3")).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("智谱 · glm-5.3"));
    fireEvent.click(await screen.findByTitle("zhipu/flash"));

    await typeAndSend("给登录页加验证码");
    await waitFor(() => expect(startArgs()).toHaveLength(1));
    expect(startArgs()[0]).toEqual({ ...DEFAULTS, dispatcherModel: "flash" });
    const called = commandsCalled(invokeMock);
    expect(called).not.toContain("set_active");
    expect(called).not.toContain("session_model_set");
    await settle();
  });

  it("EC-G4 「+」旁边是审批方式：没动之前是设置里的默认档；选「人工审核」→ 入参的 tier 变；这页没有工具权限的胶囊", async () => {
    setPluginConfigForTest({ defaultTier: "smart_review" }, COMMAND_CENTER_PLUGIN_ID);
    renderPage({ agents: ["jishu-self"] });
    await ready();
    const chip = () => screen.getByTitle("审批方式");
    expect(chip()).toHaveTextContent(tierLabel("smart_review"));
    fireEvent.click(chip());
    fireEvent.click(await screen.findByRole("menuitem", { name: tierLabel("manual_review") }));
    expect(chip()).toHaveTextContent(tierLabel("manual_review"));
    // 常规新会话页「+」右边那个是工具权限（完全访问 / 变更前审批 / 只读）：这页换成审批方式，不出现它。
    expect(document.body.textContent).not.toContain("完全访问");
    expect(document.body.textContent).not.toContain("变更前审批");
    // 再点开核对一遍菜单（v0.10.2 需求15 批次04，D19）：这一屏选不到「只读模式」——选项只有三档审批方式。
    fireEvent.click(chip());
    const offered = (await screen.findAllByRole("menuitem")).map((item) => item.textContent ?? "");
    expect(offered.some((label) => label.includes("只读模式"))).toBe(false);


    await typeAndSend("给登录页加验证码");
    await waitFor(() => expect(startArgs()).toHaveLength(1));
    expect(startArgs()[0]).toEqual({ ...DEFAULTS, tier: "manual_review" });
    await settle();
  });

  it("EC-G5 底行的项目 = 项目范围：默认「不限」；选一个 → 入参的 projectScope 是它", async () => {
    renderPage({ agents: ["jishu-self"] });
    await ready();
    const scope = () => document.querySelector("[data-command-center-start] [data-picker='scope']") as HTMLElement;
    expect(scope()).toHaveAttribute("data-value", "");
    expect(document.querySelector("[data-command-center-start] [data-composer-footer-item='scope']")?.textContent).toContain("不限");
    fireEvent.click(scope());
    const option = await screen.findByRole("option", { name: "alpha" });
    fireEvent.click(option);
    expect(scope()).toHaveAttribute("data-value", "D:\\work\\alpha");

    await typeAndSend("给登录页加验证码");
    await waitFor(() => expect(startArgs()).toHaveLength(1));
    expect(startArgs()[0]).toEqual({ ...DEFAULTS, projectScope: ["D:\\work\\alpha"] });
    await settle();
  });

  it("EC-G6 会话页交来的那句话分两段：任务目标取「附件说明之前的那一段」，原样发给主智能体的是组装好的整句", async () => {
    renderPage();
    await ready();
    const adapter = startAdapterProbe.current!;
    const full = "给登录页加验证码\n\n<!--JISHU_HUB_IMAGES_BEGIN-->\n[用户在本次对话中上传了以下文件…]\nD:\\shot.png\n<!--JISHU_HUB_IMAGES_END-->";
    await act(async () => {
      await adapter.submit(full, { text: "给登录页加验证码", toolIds: ["skill-review"], liveId: "pending-ec-g6" });
    });
    await waitFor(() => expect(startArgs()).toHaveLength(1));
    expect(startArgs()[0]).toEqual({ ...DEFAULTS, goal: "给登录页加验证码", firstMessage: full, pendingKey: "pending-ec-g6" });
    await settle();
  });

  it("ST-G5 没有能用于任务的智能体：输入框下面说一句怎么办，发送钮不能点", async () => {
    backend({ agents: [] });
    renderPage();
    await screen.findByRole("textbox", { name: START_INPUT_NAME });
    expect(await screen.findByText("还没有能用于任务的智能体：先在设置里安装或启用一个。")).toBeInTheDocument();
    fireEvent.change(input(), { target: { value: "给登录页加验证码" } });
    await waitFor(() => expect(send()).toBeDisabled());
    fireEvent.submit(input().closest("form")!);
    await settle();
    expect(startArgs()).toEqual([]);
  });

  it("ST-G6 发起失败：留在发起页、那句话还在、没有建出任务（原因由会话页弹窗提示，见输入框的真渲染用例）", async () => {
    backend({ fail: { command_center_start_task_from_conversation: "所选的项目范围里没有可用的项目" } });
    renderPage();
    await ready();
    await typeAndSend("给登录页加验证码");
    await waitFor(() => expect(startAdapterProbe.error).toBe("所选的项目范围里没有可用的项目"));
    expect(input()).toHaveValue("给登录页加验证码");
    expect(screen.getByRole("heading", { name: "想完成什么？直接说" })).toBeInTheDocument();
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([]);
    // 没记住这一组（建成功了才记）。
    expect(window.localStorage.getItem("jishu-hub.command-center.last-selection.v1")).toBeNull();
    // 先画出来的那句撤掉了（建失败），标题那行回来。
    expect(document.querySelector("[data-lead-first-message]")).toBeNull();
  });

  // 2026-12-10 第四个测试包反馈第 4 条，真机上量的：建任务要等后端把主智能体的会话开起来（4 ~ 11 秒），
  // 这段时间输入框已经清空、页面上什么都没有，像「发了没反应」。2026-12-14 公司体验反馈第 6 条（用户：
  // 「就应该和普通会话一样，一发送直接就进入第三张图的效果」）：按回车这一页当场换成会话页的样子。
  it("按发送：这一页当场换成会话页的样子（标题栏任务名；那句话在直播里，不在这里另画一份），不等后端把任务建出来；建完落到任务的会话上", async () => {
    // 让「建任务」悬着
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      const result = await base(cmd, args);
      if (cmd === "command_center_start_task_from_conversation") await gate;
      return result;
    });
    renderPage();
    await ready();
    await typeAndSend("给登录页加验证码");
    // 后端还没建完：这一页已经是会话页的样子——标题栏先写任务名（按后端起名的规则先算）
    await waitFor(() => expect(startArgs()).toHaveLength(1));
    expect(document.querySelector("[data-command-center-start] [data-session-pending]")).not.toBeNull();
    expect(document.querySelector("[data-command-center-start] [data-session-title]")).toHaveTextContent("给登录页加验证码");
    expect(document.querySelector("[data-start-composer-heading]")).toBeNull();
    // 那句话不在这里另画一份（v0.10.2 需求2 第 3 件：和普通发送同一条路，由会话页自己的直播渲染画）；
    // 发起记录带着直播编号，随发起命令交给后台（主智能体那一轮用它，前端起的直播才接得上事件）
    expect(document.querySelectorAll("[data-lead-first-message]")).toHaveLength(0);
    const liveId = getLaunching()?.liveId;
    expect(liveId).toMatch(/^pending-/);
    expect(startArgs()[0]).toMatchObject({ pendingKey: liveId });
    // 建的这一段不能重发
    expect(startAdapterProbe.current?.ready).toBe(false);
    release();
    // 建完、详情到了：发起页收起，落到新任务的会话上
    await waitFor(() => expect(screen.queryByRole("textbox", { name: START_INPUT_NAME })).toBeNull());
    await waitFor(() => expect(document.querySelector('[data-task-view="chat"][data-task-id="task-new"]')).not.toBeNull());
    await settle();
  });

  // 真机核对抓到（2026-12-10 晚）：发起页按回车之后，任务在档案里一出现主区就换成「详情读取中」的骨架。2026-12-14
  // 公司体验反馈第 6 条起：任务号还没回来、清单已经落在发起的那个任务上、详情还没读到的这一段，主区还是发起页
  // 按会话页的样子（v0.10.2 需求2 第 3 件起那句话在直播里，由会话页自己的直播渲染画），不是骨架；后端把任务号和
  // 「待交接的第一句」给了才交给任务的会话栏。
  it("任务号还没回来、清单已经落在发起的那个任务上、详情还没读到：主区还是发起页那一屏（会话页的样子），不是骨架；能交给会话页的那一刻才交出去", async () => {
    resetLeadFirstMessageForTests();
    backend({ tasks: [STARTED] });
    beginLaunch("给登录页加验证码", "给登录页加验证码", "pending-live-start-2");
    // 让「读详情」悬着
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      const result = await base(cmd, args);
      if (cmd === "command_center_get_task") await gate;
      return result;
    });
    renderPage();
    // 清单到了，默认落在最近有动静的任务上；详情还没到——主区是发起页按会话页的样子（那句话在直播里），不是骨架
    await waitFor(() =>
      expect(document.querySelector('[data-command-center-main] [data-command-center-start] [data-session-pending]')).not.toBeNull(),
    );
    expect(document.querySelector('[data-command-center-main] [data-session-title]')).toHaveTextContent("给登录页加验证码");
    expect(document.querySelector('[data-command-center-main] [aria-busy="true"]')).toBeNull();
    expect(document.querySelectorAll("[data-lead-first-message]")).toHaveLength(0);
    expect(getLaunching()?.liveId).toBe("pending-live-start-2");
    release();
    // 详情比后端先到（任务已在档案里、后端还没把这句话记成「待交接的第一句」）：它就是发起的那个任务（按目标
    // 那一句话认）——主区不改成任务页、也不换成骨架，照旧那一屏，不空一下。
    await waitFor(() => expect(argsOf(invokeMock, "command_center_get_task").length).toBeGreaterThan(0));
    await settle();
    expect(document.querySelector('[data-command-center-main] [data-command-center-start] [data-session-pending]')).not.toBeNull();
    expect(document.querySelector('[data-task-view="chat"]')).toBeNull();
    // 后端返回：任务号回来了、那句话记成「待交接的第一句」（带上直播编号）→ 主区交给任务的会话栏，不留第二份
    act(() => {
      bindLaunchTask("task-new");
      setPendingLeadFirstMessage("task-new", "给登录页加验证码", "pending-live-start-2");
    });
    await waitFor(() => expect(getLaunching()).toBeNull());
    await waitFor(() => expect(document.querySelector('[data-task-view="chat"][data-task-id="task-new"]')).not.toBeNull());
    expect(getPendingLeadFirstMessage("task-new")).toBe("给登录页加验证码");
    await settle();
  });

  // 真正的发起流程：后端建完任务（任务号回来了、那句话记成「待交接的第一句」），任务的详情还在读——主区不换成
  // 骨架，还是发起页按会话页的样子画着；详情到了才换成任务的会话栏。
  it("任务号回来了、详情还没读到：主区还是发起页那一屏（会话页的样子），不换骨架；详情到了换成任务的会话栏", async () => {
    resetLeadFirstMessageForTests();
    backend({ tasks: [STARTED], details: { "task-new": makeDetail({ task: STARTED, steps: [] }) } });
    beginLaunch("给登录页加验证码", "给登录页加验证码", "pending-live-start-3");
    // 让「读详情」悬着
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      const result = await base(cmd, args);
      if (cmd === "command_center_get_task") await gate;
      return result;
    });
    renderPage();
    // 清单到了，落在发起的那个任务上
    await waitFor(() =>
      expect(document.querySelector('[data-command-center-main] [data-command-center-start] [data-session-pending]')).not.toBeNull(),
    );
    // 后端建完了（任务号回来、那句话记下），详情还在读：主区还是发起页按会话页的样子，不是骨架
    act(() => {
      bindLaunchTask("task-new");
      setPendingLeadFirstMessage("task-new", "给登录页加验证码", "pending-live-start-3");
    });
    expect(document.querySelector('[data-command-center-main] [data-session-pending]')).not.toBeNull();
    expect(document.querySelector('[data-command-center-main] [data-session-title]')).toHaveTextContent(STARTED.title);
    expect(document.querySelector('[data-command-center-main] [aria-busy="true"]')).toBeNull();
    expect(document.querySelectorAll("[data-lead-first-message]")).toHaveLength(0);
    expect(getLaunching()?.liveId).toBe("pending-live-start-3");
    // 这一段里输入框不能发（再按回车会建出第二个任务）
    expect(startAdapterProbe.current?.ready).toBe(false);
    // 详情到了：发起页收起，换成任务的会话栏
    release();
    await waitFor(() => expect(getLaunching()).toBeNull());
    await waitFor(() => expect(document.querySelector('[data-task-view="chat"][data-task-id="task-new"]')).not.toBeNull());
    await settle();
  });

  it("发起中人点了别的任务：那个任务的详情照常画，不被发起中的那句话拦着", async () => {
    resetLeadFirstMessageForTests();
    const OTHER = makeTask({ id: "task-other", title: "别的任务", goal: "别的事情", status: "pending" });
    backend({
      tasks: [STARTED, OTHER],
      details: { "task-new": makeDetail({ task: STARTED, steps: [] }), "task-other": makeDetail({ task: OTHER, steps: [] }) },
    });
    beginLaunch("给登录页加验证码", "给登录页加验证码");
    renderPage();
    // 清单到了，默认落在最近有动静的那个任务上（它的目标就是发起的那句）：主区是发起页按会话页的样子
    await waitFor(() =>
      expect(document.querySelector('[data-command-center-main] [data-command-center-start] [data-session-pending]')).not.toBeNull(),
    );
    // 点别的任务：详情照常到、照常画（它的目标和发起的那句对不上，不是发起的那个任务）；发起中的那一屏让位
    fireEvent.click(document.querySelector('[data-task-id="task-other"]') as HTMLElement);
    await waitFor(() => expect(document.querySelector('[data-task-view="chat"][data-task-id="task-other"]')).not.toBeNull());
    expect(document.querySelector('[data-command-center-main] [data-command-center-start]')).toBeNull();
    await settle();
  });

  it("ST-G7 默认值和新建表单同源：审批档、「自动执行」跟着插件中心「任务指挥台」卡的设置走；上次建任务选的两组也带出来", async () => {
    setPluginConfigForTest({ defaultTier: "smart_review", autoRunDefault: true }, COMMAND_CENTER_PLUGIN_ID);
    window.localStorage.setItem(
      "jishu-hub.command-center.last-selection.v1",
      JSON.stringify({
        dispatcher: { agentId: "jishu-self", modelValue: "zhipu/flash" },
        executor: { agentId: "claude_code", modelValue: "zhipu/glm-5.3" },
      }),
    );
    backend({
      modelOptions: { "jishu-self": sampleModelOptions(), claude_code: sampleModelOptions() },
      activeModels: {
        "jishu-self": { provider: "zhipu", model: "glm-5.3" },
        claude_code: { provider: "zhipu", model: "glm-5.3" },
      },
    });
    renderPage();
    await ready();
    await typeAndSend("给登录页加验证码");
    await waitFor(() => expect(startArgs()).toHaveLength(1));
    expect(startArgs()[0]).toEqual({
      ...DEFAULTS,
      tier: "smart_review",
      autoRun: true,
      dispatcherModel: "flash",
      executorAgentId: "claude_code",
    });
    await settle();
  });

  it("ST-G8 候选还没到齐（智能体清单没回来）时不能发：不发带着空值的请求", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    backend();
    const installed = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "command_center_agents") {
        await gate;
      }
      return installed(cmd, args);
    });
    renderPage();
    await screen.findByRole("textbox", { name: START_INPUT_NAME });
    fireEvent.change(input(), { target: { value: "给登录页加验证码" } });
    // 任务清单到了（发起页出来了）、智能体清单没到：能打字，不能发。
    await settle();
    expect(send()).toBeDisabled();
    fireEvent.submit(input().closest("form")!);
    expect(startArgs()).toEqual([]);
    await act(async () => {
      release();
    });
    await ready();
    expect(send()).not.toBeDisabled();
  });

  it("ST-G7b 默认的智能体没有可选模型（或读不到候选）：照样能发，模型那两项按表单的规矩下发空（用智能体自己的默认模型）；模型那个位置写「智能体默认模型」", async () => {
    backend({ modelOptions: { "jishu-self": [] }, activeModels: { "jishu-self": null } });
    renderPage();
    await ready();
    expect(document.querySelector("[data-start-page] [data-start-composer-model-empty]")).toHaveTextContent("智能体默认模型");
    await typeAndSend("给登录页加验证码");
    await waitFor(() => expect(startArgs()).toHaveLength(1));
    expect(startArgs()[0]).toEqual({
      ...DEFAULTS,
      dispatcherProvider: null,
      dispatcherModel: null,
      executorProvider: null,
      executorModel: null,
    });
    await settle();
  });

  it("EC-G11 分派者的目录读不到：发起页不挂会话页，说明原因", async () => {
    backend({ fail: { command_center_lead_workspace: "档案库被占用" } });
    renderPage();
    expect(await screen.findByText(/档案库被占用/)).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: START_INPUT_NAME })).toBeNull();
    expect(startAdapterProbe.current).toBeNull();
  });

  it("EC-G6l 只点了技能、一个字没写：不建任务（目标不能是「@[某某技能]」），报一句「先写一句要做什么，再发起任务」", async () => {
    renderPage();
    await ready();
    await expect(
      startAdapterProbe.current!.submit("@[代码评审]", { text: "  ", toolIds: ["skill-review"], liveId: "pending-ec-g6l" }),
    ).rejects.toThrow("先写一句要做什么，再发起任务。");
    expect(startArgs()).toEqual([]);
    await settle();
  });

  it("EC-G6m 在途：建任务还没返回时外面说「先别发」（发送钮灰着、表单提交也不交出去）；返回后落到新任务上，只建了一个", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    backend();
    const installed = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "command_center_start_task_from_conversation") await gate;
      return installed(cmd, args);
    });
    renderPage();
    await ready();
    fireEvent.change(input(), { target: { value: "给登录页加验证码" } });
    fireEvent.click(send());
    await waitFor(() => expect(startArgs()).toHaveLength(1));
    // 在途：那句话还在、外面说先别发；再提交一次也不交出去。
    expect(input()).toHaveValue("给登录页加验证码");
    expect(document.querySelector("[data-start-page]")).toHaveAttribute("data-ready", "false");
    expect(send()).toBeDisabled();
    fireEvent.submit(input().closest("form")!);
    expect(startArgs()).toHaveLength(1);

    await act(async () => {
      release();
    });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: START_INPUT_NAME })).toBeNull());
    expect(startArgs()).toHaveLength(1);
    await settle();
  });

  it("ST-G8b 候选没到齐时外面硬交来一句：报错（不闷着头返回——输入框会把「没报错」当成发成功了），不建任务", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    backend();
    const installed = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "command_center_agents") await gate;
      return installed(cmd, args);
    });
    renderPage();
    await screen.findByRole("textbox", { name: START_INPUT_NAME });
    await settle();
    await expect(
      startAdapterProbe.current!.submit("给登录页加验证码", { text: "给登录页加验证码", toolIds: [], liveId: "pending-st-g4" }),
    ).rejects.toThrow("还在准备发起任务要用的智能体和模型，稍等一下再发。");
    expect(startArgs()).toEqual([]);
    await act(async () => {
      release();
    });
  });

  it("EC-G6n 发起页交给输入框的命令清单：扩展命令标成不可用并带一句提示（手输时输入框不发送、只提示）；提示模板和技能照旧", () => {
    const page = readFileSync(join(__dirname, "chat-page.tsx"), "utf-8");
    const block = /const composerSlashCommands = useMemo\([\s\S]*?\n  \);/.exec(page)?.[0] ?? "";
    expect(block, "没取到 composerSlashCommands").toContain("composerSlashCommands");
    expect(block).toContain('command.source === "extension"');
    expect(block).toContain("available: false");
    expect(block).toContain("sessions.startExtensionCommandBlocked");
    // 传给输入框的就是这一份（不是没加工的那一份）。
    expect(page).toMatch(/slashCommands=\{composerSlashCommands\}/);
    // 输入框：清单里不可用的命令手输也不发，交给页面提示。
    const input = readFileSync(join(__dirname, "..", "components", "sessions", "chat-input.tsx"), "utf-8");
    expect(input).toMatch(/if \(matchedEntry && !matchedEntry\.available\) \{\r?\n\s+onSlashCommandUnavailable\?\.\(matchedEntry\.name, matchedEntry\.unavailableHint\);\r?\n\s+return;/);
  });
});

describe("发起页的思考档位（用户：「发起任务的时候，没法选择思考等级」）", () => {
  beforeEach(() => {
    window.localStorage.clear();
    __resetConfigCacheForTest();
    startAdapterProbe.current = null;
    startAdapterProbe.error = null;
    resetThinkingHandoverForTests();
    backend();
  });

  afterEach(() => {
    resetThinkingHandoverForTests();
  });

  it("发起建成：这一页选的思考档位标记为「已随这次发起交出去」——发起页卸载时不把它当还没生效的选择撤掉", async () => {
    renderPage();
    await ready();
    await typeAndSend("给登录页加验证码");
    await waitFor(() => expect(startArgs()).toHaveLength(1));
    // 档位走的是「这家智能体的下一个新会话」的一次性意图，不写聊天用的全局默认（模型同理）。
    expect(getThinkingHandover()).toBe("jishu-self");
    const called = commandsCalled(invokeMock);
    expect(called).not.toContain("set_active");
    await settle();
  });

  it("发起没建成：不标记——页面上选的档位照旧按「还没生效的选择」处理", async () => {
    backend({ fail: { command_center_start_task_from_conversation: "所选的项目范围里没有可用的项目" } });
    renderPage();
    await ready();
    await typeAndSend("给登录页加验证码");
    await waitFor(() => expect(startAdapterProbe.error).toBe("所选的项目范围里没有可用的项目"));
    expect(getThinkingHandover()).toBeNull();
    await settle();
  });

  it("发起页画档位控件（模型右边）：候选跟分派模型走，不是全局当前模型；常规会话页照旧用全局当前模型的候选", () => {
    const page = readFileSync(join(__dirname, "chat-page.tsx"), "utf8");
    // 控件不再对发起适配整块隐藏；发起页给它分派模型的档位清单，常规页用模型选择域自己的清单。
    expect(page).toMatch(
      /levels=\{startAdapter \? startComposerThinkingLevels\(pickerOptions, pickerValue\) : modelPicker\.thinkingLevels\}/,
    );
    expect(page).not.toMatch(/\{!startAdapter && \(\s*<ThinkingLevelSelect/);
  });

  // 2026-12-14 公司体验反馈第 6 条（用户：「就应该和普通会话一样，一发送直接就进入第三张图的效果」）。
  // 真会话页在 jsdom 里挂不起来（见 __fixtures__/start-page-stub.tsx），它这一段的接线按源码守。
  it("会话页的「会话还没建出来」画法：按会话页布局画、标题栏写任务名；不发也不能选档位", () => {
    const page = readFileSync(join(__dirname, "chat-page.tsx"), "utf8");
    // 新会话那一屏的居中布局让位：给了 launchPending 就按会话页布局画（输入框在底下、消息列在上面）
    expect(page).toMatch(/const showStartComposer = !!projectId && \(!selectedSession \|\| selectedSession === "new"\) && !launchPending;/);
    // 标题栏：发起态排在「完整会话头」前面（发起那一次当前会话是直播编号，先走完整会话头会把标题变成
    // 直播编号、还冒出一排对还不存在的会话没有定义的按钮——v0.10.2 需求2 第 3 件），给了 launchPending 写任务名
    expect(page).toMatch(/\{launchPending \? \(/);
    expect(page).toMatch(/\) : selectedSession && selectedSession !== NEW_SESSION_PLACEHOLDER \? \(/);
    expect(page).toMatch(/<span className="font-medium text-sm truncate min-w-0" data-session-title="">\{launchPending\.title\}<\/span>/);
    // 不能发（这时发出去会另起一个普通会话）、不能选档位（选的会记给「下一个新会话」）
    expect(page).toMatch(/sendDisabled=\{startAdapter \? startAdapter\.ready === false : Boolean\(launchPending\)\}/);
    expect(page).toMatch(/\{!launchPending && \(\s*<ThinkingLevelSelect/);
  });

  it("任务还没建出来时标题栏的任务名：和后端给任务起名同一条规则（目标的第一行、超过 40 个字截到 39 个加省略号）", () => {
    expect(launchTitleOf("写一篇小说，10章节")).toBe("写一篇小说，10章节");
    expect(launchTitleOf("  第一行是目标\n第二行不算  ")).toBe("第一行是目标");
    const forty = "字".repeat(40);
    expect(launchTitleOf(forty)).toBe(forty);
    expect(launchTitleOf(`${forty}多`)).toBe(`${"字".repeat(39)}…`);
  });
});

describe("页签切换 ⇄ 新建表单（第八轮反馈第 4 条）", () => {
  beforeEach(() => {
    window.localStorage.clear();
    __resetConfigCacheForTest();
    startAdapterProbe.current = null;
    startAdapterProbe.error = null;
    installBackend(invokeMock, {
      tasks: [],
      details: { "task-new": makeDetail({ task: STARTED, steps: [] }) },
      projects: [
        { path: "D:\\work\\alpha", name: "alpha", display_name: "alpha" },
        { path: "D:\\work\\beta", name: "beta", display_name: "beta" },
      ],
    });
  });

  const formGoal = () => screen.findByRole("textbox", { name: "要做成什么" });

  it("ED-G2 在新会话页点「看板」：直接是新建任务表单（不发请求）；点回「会话」又是新会话页", async () => {
    renderPage();
    await ready();
    // 页签在标题栏的任务条里；没选任务时任务条只写「任务指挥台」。
    expect(screen.getByRole("tab", { name: "会话" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("tab", { name: "看板" }));

    expect(await formGoal()).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: START_INPUT_NAME })).toBeNull();
    expect(screen.getByRole("tab", { name: "看板" })).toHaveAttribute("aria-selected", "true");
    expect(startArgs()).toEqual([]);
    expect(argsOf(invokeMock, "command_center_create_task")).toEqual([]);

    fireEvent.click(screen.getByRole("tab", { name: "会话" }));
    expect(await screen.findByRole("textbox", { name: START_INPUT_NAME })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "要做成什么" })).toBeNull();
  });

  it("ED-G3 表单里打到一半切页签再回来：目标、验收标准、项目范围、审批方式都还在", async () => {
    renderPage();
    await ready();
    fireEvent.click(screen.getByRole("tab", { name: "看板" }));
    await formGoal();
    fireEvent.change(screen.getByRole("textbox", { name: "要做成什么" }), { target: { value: "做一个销售报表页" } });
    fireEvent.change(screen.getByRole("textbox", { name: "验收标准" }), { target: { value: "能按月筛选" } });
    fireEvent.click(screen.getByTitle("D:\\work\\alpha"));
    fireEvent.click(screen.getByRole("radio", { name: "人工审核" }));

    fireEvent.click(screen.getByRole("tab", { name: "会话" }));
    await screen.findByRole("textbox", { name: START_INPUT_NAME });
    fireEvent.click(screen.getByRole("tab", { name: "看板" }));
    expect(await formGoal()).toHaveValue("做一个销售报表页");
    expect(screen.getByRole("textbox", { name: "验收标准" })).toHaveValue("能按月筛选");
    expect(screen.getByTitle("D:\\work\\alpha")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("radio", { name: "人工审核" })).toHaveAttribute("aria-checked", "true");
    expect(readCreateTaskDraft()).toMatchObject({ goal: "做一个销售报表页", acceptance: "能按月筛选", scope: ["D:\\work\\alpha"], tier: "manual_review" });
  });

  it("ED-G3b 表单打到一半、从发起页把任务建成了：那份表单草稿不要了（再进表单是干净的）", async () => {
    renderPage();
    await ready();
    fireEvent.click(screen.getByRole("tab", { name: "看板" }));
    await formGoal();
    fireEvent.change(screen.getByRole("textbox", { name: "要做成什么" }), { target: { value: "做一个销售报表页" } });
    expect(readCreateTaskDraft()).toMatchObject({ goal: "做一个销售报表页" });

    fireEvent.click(screen.getByRole("tab", { name: "会话" }));
    await screen.findByRole("textbox", { name: START_INPUT_NAME });
    await typeAndSend("给登录页加验证码");
    await waitFor(() => expect(startArgs()).toHaveLength(1));
    expect(readCreateTaskDraft()).toBeNull();
    await waitFor(() => expect(screen.queryByRole("textbox", { name: START_INPUT_NAME })).toBeNull());
    await settle();
  });

  it("ED-G4 表单上的「取消」：丢下表单、回「会话」页签的新会话页，还是什么都不选；表单里填的不再带出来", async () => {
    renderPage();
    await ready();
    fireEvent.click(screen.getByRole("tab", { name: "看板" }));
    await formGoal();
    fireEvent.change(screen.getByRole("textbox", { name: "要做成什么" }), { target: { value: "做一个销售报表页" } });

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(await screen.findByRole("textbox", { name: START_INPUT_NAME })).toBeInTheDocument();
    expect(getViewMode()).toBe("chat");
    expect(readCreateTaskDraft()).toBeNull();
    // 再进表单是干净的。
    fireEvent.click(screen.getByRole("tab", { name: "看板" }));
    expect(await formGoal()).toHaveValue("");
    expect(argsOf(invokeMock, "command_center_get_task")).toEqual([]);
  });

  it("B01-发起页的草稿 发起页选了审批档、关掉直接执行、选分步、勾两个项目范围：切「看板」再切回「会话」四项都还在，点任务行离开再回来也一样", async () => {
    setPluginConfigForTest({ autoRunDefault: true }, COMMAND_CENTER_PLUGIN_ID);
    const A = makeTask({ id: "task-1", title: "任务甲", updated_at: 20 });
    // 任务清单先空着（有任务就会自动选中、主区换任务视图）；后半段再把任务放出来。
    let exposeTask = false;
    backend({ tasks: [] });
    const installed = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "command_center_list_tasks") return exposeTask ? [A] : [];
      return installed(cmd, args);
    });
    const first = renderPage({ agents: ["jishu-self"] });
    await ready();
    const execChip = () => document.querySelector("[data-command-center-start] [data-execution-settings-chip]") as HTMLElement;
    const scopeTrigger = () => document.querySelector("[data-command-center-start] [data-picker='scope']") as HTMLElement;
    // 审批档 → 人工审核
    fireEvent.click(screen.getByTitle("审批方式"));
    fireEvent.click(await screen.findByRole("menuitem", { name: tierLabel("manual_review") }));
    // 项目范围 → 勾两个
    fireEvent.click(scopeTrigger());
    fireEvent.click(await screen.findByRole("option", { name: "alpha" }));
    fireEvent.click(await screen.findByRole("option", { name: "beta" }));
    // 直接执行：默认跟着设置（勾着），点一下关掉（人动过、值是关）；执行者方式 → 分步
    fireEvent.click(execChip());
    const mode = await screen.findByRole("radiogroup", { name: "执行者方式" });
    const auto = screen.getByRole("checkbox", { name: "方案出来后直接开始执行" }) as HTMLInputElement;
    expect(auto.checked).toBe(true);
    fireEvent.click(auto);
    fireEvent.click(within(mode).getByRole("radio", { name: "分步指定执行者" }));
    // 切「看板」再切回「会话」：四项都在
    fireEvent.click(screen.getByRole("tab", { name: "看板" }));
    fireEvent.click(screen.getByRole("tab", { name: "会话" }));
    await screen.findByRole("textbox", { name: START_INPUT_NAME });
    expect(screen.getByTitle("审批方式")).toHaveTextContent(tierLabel("manual_review"));
    expect(scopeTrigger()).toHaveAttribute("data-value", "D:\\work\\alpha|D:\\work\\beta");
    fireEvent.click(execChip());
    const mode2 = await screen.findByRole("radiogroup", { name: "执行者方式" });
    expect(within(mode2).getByRole("radio", { name: "分步指定执行者" })).toHaveAttribute("aria-checked", "true");
    // 分步下勾选框禁用；切回统一执行者，「关掉」这个值从草稿带出来了（没跟着设置重新勾上）
    const auto2 = screen.getByRole("checkbox", { name: "方案出来后直接开始执行" }) as HTMLInputElement;
    expect(auto2.disabled).toBe(true);
    fireEvent.click(within(mode2).getByRole("radio", { name: "统一执行者" }));
    expect(auto2.checked).toBe(false);
    await settle();
    // 离开指挥台再回来（整页卸载重挂）；回来时清单里有了任务甲、自动选中（主区换任务视图，发起页卸载）；
    // 点「新建任务」回发起页：四项还在。
    exposeTask = true;
    first.unmount();
    renderPage({ agents: ["jishu-self"] });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: START_INPUT_NAME })).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    await screen.findByRole("textbox", { name: START_INPUT_NAME });
    expect(screen.getByTitle("审批方式")).toHaveTextContent(tierLabel("manual_review"));
    expect(scopeTrigger()).toHaveAttribute("data-value", "D:\\work\\alpha|D:\\work\\beta");
    await settle();
  });

  it("B01-两个入口同一份 发起页选了审批档和项目范围，看板表单里是同一组；在表单里改了，发起页也跟着变", async () => {
    backend();
    renderPage({ agents: ["jishu-self"] });
    await ready();
    const scopeTrigger = () => document.querySelector("[data-command-center-start] [data-picker='scope']") as HTMLElement;
    // 发起页：审批档 → 人工审核；项目范围 → alpha
    fireEvent.click(screen.getByTitle("审批方式"));
    fireEvent.click(await screen.findByRole("menuitem", { name: tierLabel("manual_review") }));
    fireEvent.click(scopeTrigger());
    fireEvent.click(await screen.findByRole("option", { name: "alpha" }));
    // 切到看板表单：同一组
    fireEvent.click(screen.getByRole("tab", { name: "看板" }));
    await formGoal();
    expect(screen.getByRole("radio", { name: tierLabel("manual_review") })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTitle("D:\\work\\alpha")).toHaveAttribute("aria-pressed", "true");
    // 在表单里改：审批档 → 智能审核；项目范围加勾 beta
    fireEvent.click(screen.getByRole("radio", { name: tierLabel("smart_review") }));
    fireEvent.click(screen.getByTitle("D:\\work\\beta"));
    // 切回发起页：改过的两项跟着变
    fireEvent.click(screen.getByRole("tab", { name: "会话" }));
    await screen.findByRole("textbox", { name: START_INPUT_NAME });
    expect(screen.getByTitle("审批方式")).toHaveTextContent(tierLabel("smart_review"));
    expect(scopeTrigger()).toHaveAttribute("data-value", "D:\\work\\alpha|D:\\work\\beta");
    await settle();
  });

  it("B01-没动过的不进草稿 只进发起页、审批档 / 直接执行 / 执行者方式都没改：切到看板表单，三项的默认值不被定住", async () => {
    setPluginConfigForTest({ defaultTier: "smart_review", autoRunDefault: true }, COMMAND_CENTER_PLUGIN_ID);
    backend();
    renderPage({ agents: ["jishu-self"] });
    await ready();
    // 发起页上什么都不选：审批档显示「智能审核」、直接执行默认勾着（跟设置走）；发起页也没写草稿
    //（项目范围没有「动过」标记、两边始终同一份清单，不在此列——它此刻也是空清单）
    expect(screen.getByTitle("审批方式")).toHaveTextContent(tierLabel("smart_review"));
    expect(readCreateTaskDraft()).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "看板" }));
    await formGoal();
    // 三项按默认规则带（不被定住）：审批档跟设置、直接执行跟设置（勾着）、执行者方式统一（勾选框不禁用）
    expect(screen.getByRole("radio", { name: tierLabel("smart_review") })).toHaveAttribute("aria-checked", "true");
    const auto = screen.getByRole("checkbox", { name: "方案出来后直接开始执行" }) as HTMLInputElement;
    expect(auto.checked).toBe(true);
    expect(auto.disabled).toBe(false);
    await settle();
  });
});

describe("落在哪个页签：默认页签在选中任务那一刻定，只在一次打开里算数", () => {
  const A = makeTask({ id: "task-1", title: "任务甲", updated_at: 20 });
  const B = makeTask({ id: "task-2", title: "任务乙", updated_at: 10 });
  const details = {
    "task-1": makeDetail({ task: A, steps: [] }),
    "task-2": makeDetail({ task: B, steps: [] }),
  };
  const chatView = (taskId: string) => document.querySelector(`[data-task-view="chat"][data-task-id="${taskId}"]`);

  beforeEach(() => {
    window.localStorage.clear();
    __resetConfigCacheForTest();
    startAdapterProbe.current = null;
    backend({ tasks: [A, B], details });
  });

  it("VW-G2 在看板上离开、再进来：还是落在会话页签（「进过哪个任务」不跨次记）", async () => {
    const first = renderPage();
    await waitFor(() => expect(chatView("task-1")).not.toBeNull());
    await showBoard("task-1");
    expect(getViewMode()).toBe("board");

    first.unmount();
    renderPage();
    await waitFor(() => expect(chatView("task-1")).not.toBeNull());
    expect(getViewMode()).toBe("chat");
  });

  it("VW-G3 点了另一个任务马上点「看板」：它的详情后到，也不把页签拨回会话", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const installed = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "command_center_get_task" && args?.taskId === "task-2") await gate;
      return installed(cmd, args);
    });
    renderPage();
    await waitFor(() => expect(chatView("task-1")).not.toBeNull());

    fireEvent.click(screen.getByText("任务乙"));
    expect(getViewMode()).toBe("chat");
    act(() => setViewMode("board"));
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(getViewMode()).toBe("board");
  });
});

/**
 * 执行设置 + 项目范围多选（v0.10.1 需求4 批次08：会话模式对齐看板；用户 2026-12-15 晚定的三件事——胶囊放审批方式右边、
 * 叫「执行设置」、项目范围多选）。经真实页面操作，断言落在发给后端的建任务入参上。
 */
describe("执行设置与项目范围多选（会话模式对齐看板）", () => {
  // 发起成功会记「上次选的」：每个用例从干净的记忆开始，默认值才是内置智能体。
  beforeEach(() => {
    window.localStorage.clear();
  });

  const execChip = () => document.querySelector("[data-command-center-start] [data-execution-settings-chip]") as HTMLElement | null;
  const scopeTrigger = () => document.querySelector("[data-command-center-start] [data-picker='scope']") as HTMLElement;
  const scopeLabel = () => document.querySelector("[data-command-center-start] [data-composer-footer-item='scope']")?.textContent ?? "";

  it("EX-G1 审批方式右边紧跟一枚「执行设置」，没动过就写「执行设置」；点开是执行者方式、执行者、方案出来后直接开始执行", async () => {
    backend();
    renderPage({ agents: ["jishu-self"] });
    await ready();
    const tierChip = document.querySelector("[data-command-center-start] [data-chip]") as HTMLElement;
    expect(execChip()).not.toBeNull();
    expect(tierChip.compareDocumentPosition(execChip()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(execChip()!.textContent).toBe("执行设置");
    fireEvent.click(execChip()!);
    const mode = await screen.findByRole("radiogroup", { name: "执行者方式" });
    expect(within(mode).getByRole("radio", { name: "统一执行者" })).toHaveAttribute("aria-checked", "true");
    expect(document.querySelector("[data-role-picker='executor']")).not.toBeNull();
    expect(screen.getByRole("checkbox", { name: "方案出来后直接开始执行" })).not.toBeChecked();
  });

  it("B01-按钮恒显示 没动过 / 选了分步 / 勾了直接执行 / 手动关掉直接执行：按钮上的字都是「执行设置」，不带后缀也不带记号", async () => {
    backend();
    renderPage({ agents: ["jishu-self", "claude_code"] });
    await ready();
    const chipEl = () => document.querySelector("[data-command-center-start] [data-execution-settings-chip]") as HTMLElement;
    const labelOf = () => (chipEl().querySelector("[data-execution-settings-label]") as HTMLElement).textContent ?? "";
    const ariaOf = () => chipEl().getAttribute("aria-label") ?? "";
    const classOf = () => chipEl().className;
    // 没动过
    const baseClass = classOf();
    expect(labelOf()).toBe("执行设置");
    expect(ariaOf()).toBe("执行设置");
    // 选了分步
    fireEvent.click(chipEl());
    const mode = await screen.findByRole("radiogroup", { name: "执行者方式" });
    fireEvent.click(within(mode).getByRole("radio", { name: "分步指定执行者" }));
    expect(labelOf()).toBe("执行设置");
    expect(ariaOf()).toBe("执行设置");
    // 切回统一执行者，勾「直接开始执行」再手动关掉（以前勾上带记号、关掉不带，例外也一起消失）
    fireEvent.click(within(mode).getByRole("radio", { name: "统一执行者" }));
    const auto = screen.getByRole("checkbox", { name: "方案出来后直接开始执行" }) as HTMLInputElement;
    fireEvent.click(auto);
    expect(auto.checked).toBe(true);
    expect(labelOf()).toBe("执行设置");
    expect(ariaOf()).toBe("执行设置");
    fireEvent.click(auto);
    expect(auto.checked).toBe(false);
    expect(labelOf()).toBe("执行设置");
    expect(ariaOf()).toBe("执行设置");
    // 记号也没有：四种情形下按钮的样式一个样（以前动过会换更亮的字色）
    expect(classOf()).toBe(baseClass);
    await settle();
  });

  it("EX-G2 选「分步指定执行者」：按钮恒写「执行设置」，「直接开始执行」勾不了，发起时下发的就是分步", async () => {
    backend();
    renderPage({ agents: ["jishu-self"] });
    await ready();
    fireEvent.click(execChip()!);
    const mode = await screen.findByRole("radiogroup", { name: "执行者方式" });
    fireEvent.click(within(mode).getByRole("radio", { name: "分步指定执行者" }));
    expect(execChip()!.textContent).toBe("执行设置");
    const auto = screen.getByRole("checkbox", { name: "方案出来后直接开始执行" }) as HTMLInputElement;
    expect(auto.disabled).toBe(true);
    expect(document.querySelector("[data-start-auto-run-off]")).not.toBeNull();
    await typeAndSend("给登录页加验证码");
    await waitFor(() => expect(startArgs()).toHaveLength(1));
    expect(startArgs()[0]).toEqual({ ...DEFAULTS, executorMode: "per_step", autoRun: false });
    await settle();
  });

  it("EX-G3 换执行者、勾「直接开始执行」：按钮恒写「执行设置」，发起时都下发", async () => {
    backend();
    renderPage({ agents: ["jishu-self", "claude_code"] });
    await ready();
    fireEvent.click(execChip()!);
    fireEvent.click(pickerTrigger("executor", "agent"));
    fireEvent.click(await screen.findByRole("option", { name: "Claude Code" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "方案出来后直接开始执行" }));
    expect(execChip()!.textContent).toBe("执行设置");
    await typeAndSend("给登录页加验证码");
    await waitFor(() => expect(startArgs()).toHaveLength(1));
    expect(startArgs()[0]).toEqual({ ...DEFAULTS, executorAgentId: "claude_code", autoRun: true });
    await settle();
  });

  it("EX-G4 项目范围可多选：勾两个 → 底行写「2 个项目」、入参的 projectScope 是这两个；能搜索", async () => {
    backend();
    renderPage({ agents: ["jishu-self"] });
    await ready();
    expect(scopeTrigger()).toHaveAttribute("data-value", "");
    expect(scopeLabel()).toContain("不限项目");
    fireEvent.click(scopeTrigger());
    // 多选：点一个不收起，接着点第二个
    fireEvent.click(await screen.findByRole("option", { name: "alpha" }));
    fireEvent.click(await screen.findByRole("option", { name: "beta" }));
    expect(scopeTrigger()).toHaveAttribute("data-value", "D:\\work\\alpha|D:\\work\\beta");
    expect(scopeLabel()).toContain("2 个项目");
    // 搜索：只剩对得上的
    fireEvent.change(document.querySelector("[data-scope-search]") as HTMLElement, { target: { value: "bet" } });
    expect(screen.queryByRole("option", { name: "alpha" })).toBeNull();
    expect(screen.getByRole("option", { name: "beta" })).toBeInTheDocument();
    await typeAndSend("给登录页加验证码");
    await waitFor(() => expect(startArgs()).toHaveLength(1));
    expect(startArgs()[0]).toEqual({ ...DEFAULTS, projectScope: ["D:\\work\\alpha", "D:\\work\\beta"] });
    await settle();
  });

  it("EX-G5 选了项目再点「不限项目」：清空（入参的 projectScope 是空的）", async () => {
    backend();
    renderPage({ agents: ["jishu-self"] });
    await ready();
    fireEvent.click(scopeTrigger());
    fireEvent.click(await screen.findByRole("option", { name: "alpha" }));
    expect(scopeLabel()).toContain("1 个项目");
    fireEvent.click(await screen.findByRole("option", { name: "不限项目" }));
    expect(scopeTrigger()).toHaveAttribute("data-value", "");
    await typeAndSend("给登录页加验证码");
    await waitFor(() => expect(startArgs()).toHaveLength(1));
    expect(startArgs()[0]).toEqual(DEFAULTS);
    await settle();
  });

  it("EX-G6 英文界面：底行是「Project scope: …」（半角冒号），勾一个项目不写成复数；清单是多选语义；「执行设置」按钮的无障碍名跟着它显示的字走", async () => {
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    try {
      backend();
      renderPage({ agents: ["jishu-self"] });
      await ready();
      expect(scopeLabel().trim()).toBe("Project scope: Any project");
      fireEvent.click(scopeTrigger());
      const list = await screen.findByRole("listbox", { name: "Project scope" });
      expect(list).toHaveAttribute("aria-multiselectable", "true");
      fireEvent.click(within(list).getByRole("option", { name: "alpha" }));
      expect(scopeLabel().trim()).toBe("Project scope: 1 selected");
      fireEvent.click(within(list).getByRole("option", { name: "beta" }));
      expect(scopeLabel().trim()).toBe("Project scope: 2 selected");
      expect(scopeLabel()).not.toContain("\uFF1A");
      // 「执行设置」按钮：无障碍名就是它显示的字（恒为 Execution settings，不带后缀）
      const visible = () => execChip()!.querySelector("[data-execution-settings-label]")?.textContent ?? "";
      expect(execChip()!.getAttribute("aria-label")).toBe(visible());
      fireEvent.click(execChip()!);
      const mode = await screen.findByRole("radiogroup");
      fireEvent.click(within(mode).getAllByRole("radio")[1]);
      expect(visible()).toBe("Execution settings");
      expect(execChip()!.getAttribute("aria-label")).toBe(visible());
      await settle();
    } finally {
      await act(async () => {
        await i18n.changeLanguage("zh");
      });
    }
  });
});

function tierLabel(tier: keyof typeof TIER_LABEL_KEY): string {
  return { full_auto: "全托管", smart_review: "智能审核", manual_review: "人工审核" }[tier];
}