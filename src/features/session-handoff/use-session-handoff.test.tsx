/**
 * 会话页上的聚合会话那一层（v0.10.1 需求6 二段）——对照测试清单 B01-CU-9 / B01-CG-2 / B01-CG-3 / B01-CG-5：
 * - 没切换过的会话：画出来的就是页面手里的那一份，什么都不多；
 * - 切换后：会话页换到新一段（会话号待定的临时键），别家那段折叠成一组，点开能看到；
 * - 切换本身不发消息（前端这一侧只调切换命令）；
 * - 新一段第一条消息正要发出时，说明卡画在它上方。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEffect, useState } from "react";
import type { Message, Project } from "@/types";
import { useSessionHandoff } from "./use-session-handoff";
import type { HandoffSession } from "./types";

const { invokeMock, agentState } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  agentState: {
    agents: [
      { id: "a", display_name: "Claude Code", health: { installed: true }, transport: "acp_preferred" },
      { id: "b", display_name: "Jishu Agent", health: { installed: true }, transport: "pi_rpc" },
      { id: "x", display_name: "没装的", health: { installed: false }, transport: "cli" },
    ],
    setChatAgent: null as ((id: string) => void) | null,
  },
}));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({
    agents: agentState.agents,
    setChatAgent: (id: string) => agentState.setChatAgent?.(id),
  }),
}));
vi.mock("@/agents/AgentContext", () => ({
  useAgent: () => ({
    agents: agentState.agents,
    setChatAgent: (id: string) => agentState.setChatAgent?.(id),
  }),
}));
vi.mock("@/hooks/use-theme", () => ({ useTheme: () => ({ theme: "dark" }) }));

const T0 = 1_767_225_600_000;
const user = (text: string): Message => ({ role: "user", timestamp: T0, content: [{ type: "text", text }] });
const assistant = (text: string): Message => ({ role: "assistant", timestamp: T0, content: [{ type: "text", text }] });
const textOf = (message: Message): string => {
  const block = message.content[0];
  return block && block.type === "text" ? block.text : "";
};
const A_HISTORY: Message[] = [user("帮我做登录页"), assistant("做完了")];

const project: Project = { name: "demo", path: "D:\\p", encoded_name: "--D--p--", session_count: 0, last_active: null, agent_ids: ["a"], initialized: true } as Project;

const segment = (index: number, agent: string, key: string, extra: Record<string, unknown> = {}) => ({
  index,
  agent_id: agent,
  session_key: key,
  pending: false,
  start_at: T0,
  end_at: index === 0 ? T0 + 1000 : null,
  start_index: 0,
  end_index: index === 0 ? 2 : null,
  switch_at: index === 0 ? null : T0 + 1000,
  switched_from: index === 0 ? null : "a",
  reason: null,
  handoff_pending: false,
  handoff_text: index === 0 ? null : "【接力说明】前面的情况",
  record_path: index === 0 ? null : "D:/hub/handoffs/h1-1.md",
  record_chars: index === 0 ? null : 120,
  status: null,
  result_summary: null,
  ...extra,
});

const aggregated = (extra: Record<string, unknown> = {}): HandoffSession =>
  ({
    id: "h1",
    project_path: "D:/p",
    project_encoded: "--D--p--",
    title: "登录功能",
    current_agent_id: "b",
    origin: { kind: "conversation" },
    created_at: T0,
    updated_at: T0,
    segments: [segment(0, "a", "sa"), segment(1, "b", "pending-k", { pending: true, handoff_pending: true, ...extra })],
  }) as HandoffSession;

let aggregatedNow = false;

function installBackend() {
  invokeMock.mockReset();
  invokeMock.mockImplementation((command: string) => {
    if (command === "command_center_step_for_session") return Promise.resolve(null);
    if (command === "session_handoff_earlier_messages") {
      return Promise.resolve([{ index: 0, agent_id: "a", messages: A_HISTORY, carried_user_ordinal: null }]);
    }
    if (command === "session_handoff_lookup") {
      return Promise.resolve(aggregatedNow ? aggregated() : null);
    }
    if (command === "session_handoff_switch") {
      aggregatedNow = true;
      return Promise.resolve(aggregated());
    }
    return Promise.reject(new Error(`没有替身这个命令：${command}`));
  });
}

/** 会话页的缩影：跟着智能体变化清选中态（真页面也这样），其余照钩子的入参给。 */
function Page({ streamingUserMessage = null, initialAgent = "a" }: { streamingUserMessage?: string | null; initialAgent?: string }) {
  const [activeId, setActiveId] = useState(initialAgent);
  agentState.setChatAgent = setActiveId;
  const [selected, setSelected] = useState<string | null>("sa");
  const [messages, setMessages] = useState<Message[]>([user("继续完成")]);
  useEffect(() => {
    setMessages(selected === "sa" ? [user("继续完成")] : []);
  }, [selected]);
  const handoff = useSessionHandoff({
    activeId,
    projectId: "--D--p--",
    selectedSession: selected,
    currentProject: project,
    sessionMessages: messages,
    isSearching: () => false,
    turnActive: false,
    streamingUserMessage,
    title: () => "登录功能",
    openSession: (key: string) => setSelected(key),
    onError: vi.fn(),
  });
  latest.current = handoff;
  return (
    <div>
      <span data-testid="agent">{activeId}</span>
      <span data-testid="selected">{selected}</span>
      <span data-testid="view">{handoff.viewMessages.map(textOf).join(" | ")}</span>
      <span data-testid="title">{handoff.title ?? ""}</span>
      <div data-testid="trail">
        {handoff.trailing}
        {handoff.viewMessages.map((message, index) => (
          <div key={index}>
            {handoff.rowHeader?.(index)}
            <div data-row={index}>{textOf(message)}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

const latest: { current: ReturnType<typeof useSessionHandoff> | null } = { current: null };

const settle = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
};

beforeEach(() => {
  localStorage.clear();
  aggregatedNow = false;
  latest.current = null;
  installBackend();
});

afterEach(() => cleanup());

describe("useSessionHandoff", () => {
  it("B01-CU-1：没切换过的会话——画出来的就是页面那一份，不多任何东西", async () => {
    render(<Page />);
    expect((await screen.findByTestId("view")).textContent).toBe("继续完成");
    await settle();
    const handoff = latest.current;
    expect(handoff?.handoff).toBeNull();
    expect(handoff?.rowHeader).toBeNull();
    expect(handoff?.trailing).toBeNull();
    expect(handoff?.editAllowed).toBe(true);
    expect(screen.getByTestId("title").textContent).toBe("");
    expect(invokeMock.mock.calls.map((call) => call[0])).toContain("session_handoff_lookup");
    expect(invokeMock.mock.calls.map((call) => call[0])).not.toContain("session_handoff_earlier_messages");
  });

  it("B01-CG-1：候选——当前的不可选、没装的置灰、这段对话里做过的标「之前用过」", async () => {
    aggregatedNow = true;
    render(<Page />);
    await waitFor(() => expect(latest.current?.handoff).not.toBeNull());
    const candidates = latest.current?.candidates ?? [];
    expect(candidates.map((c) => [c.id, c.current, c.usable, c.unusableReason, c.usedBefore])).toEqual([
      // a 当前在用、这段对话里它做过一段（第一段）；b 只在最后一段（当前一段），不算「之前用过」。
      ["a", true, true, null, true],
      ["b", false, true, null, false],
      ["x", false, false, "notInstalled", false],
    ]);
    expect(latest.current?.title).toBe("登录功能");
    expect(latest.current?.switchDisabled).toBe(false);
  });

  it("B01-CG-2 / B01-CG-5：切换后会话页当场换到新一段；只调了切换命令，没有发消息", async () => {
    render(<Page />);
    await settle();
    let ok = false;
    await act(async () => {
      ok = await (latest.current?.switchTo("b") ?? Promise.resolve(false));
    });
    expect(ok).toBe(true);
    // 切换命令的入参：原会话 + 目标智能体 + 标题；没有 reason、没有消息。
    const switchCall = invokeMock.mock.calls.find((call) => call[0] === "session_handoff_switch");
    expect(switchCall?.[1]).toEqual({
      handoffId: null,
      agentId: "a",
      sessionId: "sa",
      targetAgentId: "b",
      projectPath: "D:\\p",
      projectEncoded: "--D--p--",
      title: "登录功能",
      reason: null,
    });
    expect(invokeMock.mock.calls.some((call) => call[0] === "send_message")).toBe(false);
    await waitFor(() => expect(screen.getByTestId("selected").textContent).toBe("pending-k"), { timeout: 3000 });
    expect(screen.getByTestId("agent").textContent).toBe("b");
    // 别家那段折叠成一组：组头在（当前一段还没有消息，落在最后），消息不在。
    await waitFor(() => expect(screen.getByTestId("trail").querySelector('[data-handoff-group="0"][data-handoff-collapsed="true"]')).not.toBeNull());
    expect(screen.getByTestId("view").textContent).toBe("");
    expect(latest.current?.editAllowed).toBe(false);
  });

  it("B01-CG-3：点组头展开——前面那家的消息出现；再点收起", async () => {
    aggregatedNow = true;
    localStorage.setItem(
      "jishu-hub.handoff.expanded",
      JSON.stringify({ nope: [0] }),
    );
    // 直接停在聚合会话的当前一段上（会话号已经出来的那一种）。
    invokeMock.mockImplementation((command: string) => {
      if (command === "command_center_step_for_session") return Promise.resolve(null);
      if (command === "session_handoff_earlier_messages") {
        return Promise.resolve([{ index: 0, agent_id: "a", messages: A_HISTORY, carried_user_ordinal: null }]);
      }
      if (command === "session_handoff_lookup") return Promise.resolve(aggregated());
      return Promise.reject(new Error(`没有替身这个命令：${command}`));
    });
    render(<Page />);
    await waitFor(() => expect(latest.current?.handoff).not.toBeNull());
    // 当前一段（sa 这把钥匙在替身里只是占位）自己的消息还在；默认折叠。
    await waitFor(() => expect(screen.getByTestId("trail").querySelector('[data-handoff-group="0"]')).not.toBeNull());
    expect(screen.queryByText("帮我做登录页")).toBeNull();
    fireEvent.click(screen.getByTestId("trail").querySelector('[data-handoff-toggle="0"]') as HTMLElement);
    await waitFor(() => expect(screen.getByText("帮我做登录页")).not.toBeNull());
    expect(screen.getByTestId("trail").querySelector('[data-handoff-group="0"]')?.getAttribute("data-handoff-collapsed")).toBe("false");
    // 开合记住了：按聚合会话记。
    expect(JSON.parse(localStorage.getItem("jishu-hub.handoff.expanded") ?? "{}")).toEqual({ nope: [0], h1: [0] });
    fireEvent.click(screen.getByTestId("trail").querySelector('[data-handoff-toggle="0"]') as HTMLElement);
    await waitFor(() => expect(screen.queryByText("帮我做登录页")).toBeNull());
    // 组头上有「在它里面查看原始会话」。
    expect(screen.getByTestId("trail").querySelector('[data-handoff-open-original="0"]')).not.toBeNull();
  });

  it("新一段的会话号从临时号换成真实号（同一条聚合会话、分段没增减）：分段消息重取，上一段的组头还在", async () => {
    // 2026-12-09 真机上切到 Claude Code、发了第一条之后查出来的：换了会话号，分段消息被清空，
    // 可重取只认聚合会话的 id 和分段签名——两样都没变，就再也不取了，上一段的组头没了。
    const resolve: { current: () => void } = { current: () => {} };
    function ResolvingPage() {
      const [selected, setSelected] = useState<string | null>("pending-k");
      const handoff = useSessionHandoff({
        activeId: "b",
        projectId: "--D--p--",
        selectedSession: selected,
        currentProject: project,
        sessionMessages: [user("接着做")],
        isSearching: () => false,
        turnActive: false,
        streamingUserMessage: null,
        title: () => "登录功能",
        openSession: setSelected,
        onError: vi.fn(),
      });
      resolve.current = () => setSelected("sb");
      latest.current = handoff;
      return (
        <div data-testid="trail">
          {handoff.trailing}
          {handoff.viewMessages.map((message, index) => (
            <div key={index}>
              {handoff.rowHeader?.(index)}
              <div data-row={index}>{textOf(message)}</div>
            </div>
          ))}
        </div>
      );
    }
    const groupHeader = () => screen.getByTestId("trail").querySelector('[data-handoff-group="0"]');
    invokeMock.mockImplementation((command: string, args: { sessionId?: string }) => {
      if (command === "command_center_step_for_session") return Promise.resolve(null);
      if (command === "session_handoff_earlier_messages") {
        return Promise.resolve([{ index: 0, agent_id: "a", messages: A_HISTORY, carried_user_ordinal: null }]);
      }
      if (command === "session_handoff_lookup") {
        const key = args?.sessionId ?? "";
        return Promise.resolve(aggregated({ session_key: key, pending: key.startsWith("pending-"), handoff_pending: key.startsWith("pending-") }));
      }
      return Promise.reject(new Error(`没有替身这个命令：${command}`));
    });
    render(<ResolvingPage />);
    await waitFor(() => expect(groupHeader()).not.toBeNull());
    const earlierCalls = () => invokeMock.mock.calls.filter((call) => call[0] === "session_handoff_earlier_messages").length;
    expect(earlierCalls()).toBe(1);

    // 临时号换成真实号（新一段的第一条消息发出去、会话文件建出来之后产品就是这么做的）
    await act(async () => {
      resolve.current();
    });
    await waitFor(() => expect(earlierCalls()).toBe(2));
    await waitFor(() => expect(groupHeader()).not.toBeNull());
    // 同一条会话里回合结束（消息条数变了）只是再问一次，不重取分段
    expect(latest.current?.handoff?.segments[1]?.session_key).toBe("sb");
  });

  it("B01-CG-11：第一条消息正要发出时，说明卡画在列表最后（流式的那条消息画在它后面）", async () => {
    aggregatedNow = true;
    render(<Page streamingUserMessage="继续完成" />);
    await waitFor(() => expect(latest.current?.handoff).not.toBeNull());
    const card = await waitFor(() => {
      const found = screen.getByTestId("trail").querySelector("[data-handoff-card]");
      if (!found) throw new Error("还没有说明卡");
      return found;
    });
    expect(card.querySelector("[data-handoff-card-line]")?.textContent).toMatch(/^已从 Claude Code 切到 Jishu Agent · \d{2}:\d{2}$/);
    // 点开是那次的接力内容原文。
    fireEvent.click(card.querySelector("[data-handoff-card-toggle]") as HTMLElement);
    expect(card.querySelector("[data-handoff-card-content]")?.textContent).toBe("【接力说明】前面的情况");
    expect(screen.getByTestId("view").textContent).toBe("继续完成");
  });

  it("切换没成：原因交给页面，会话不变", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "command_center_step_for_session") return Promise.resolve(null);
      if (command === "session_handoff_lookup") return Promise.resolve(null);
      if (command === "session_handoff_switch") return Promise.reject("HANDOFF_BUSY:这一段正在回复");
      return Promise.reject(new Error(`没有替身这个命令：${command}`));
    });
    const onError = vi.fn();
    const setChatAgent = vi.fn();
    agentState.setChatAgent = setChatAgent;
    const Harness = () => {
      const handoff = useSessionHandoff({
        activeId: "a",
        projectId: "--D--p--",
        selectedSession: "sa",
        currentProject: project,
        sessionMessages: [user("继续完成")],
        isSearching: () => false,
        turnActive: false,
        streamingUserMessage: null,
        title: () => null,
        openSession: () => undefined,
        onError,
      });
      latest.current = handoff;
      return null;
    };
    render(<Harness />);
    let ok = true;
    await act(async () => {
      ok = await (latest.current?.switchTo("b") ?? Promise.resolve(true));
    });
    expect(ok).toBe(false);
    expect(onError).toHaveBeenCalledWith("正在回复，先等这一轮结束或先停止再切换");
    expect(setChatAgent).not.toHaveBeenCalled();
    expect(latest.current?.handoff).toBeNull();
  });

  it("聚合会话的标题是空白（建它的时候这条会话还没起名）：当没有标题，会话头照显示原来的", async () => {
    aggregatedNow = true;
    const blank = aggregated();
    blank.title = "  ";
    invokeMock.mockImplementation((command: string) => {
      if (command === "command_center_step_for_session") return Promise.resolve(null);
      if (command === "session_handoff_earlier_messages") {
        return Promise.resolve([{ index: 0, agent_id: "a", messages: A_HISTORY, carried_user_ordinal: null }]);
      }
      if (command === "session_handoff_lookup") return Promise.resolve(blank);
      return Promise.reject(new Error(`没有替身这个命令：${command}`));
    });
    render(<Page />);
    await waitFor(() => expect(latest.current?.handoff).not.toBeNull());
    expect(latest.current?.title).toBeNull();
    expect(screen.getByTestId("title").textContent).toBe("");
  });

  it("「在它里面查看原始会话」打开的那一页：切到那家智能体、打开它的原生会话，这一页不能再切换智能体", async () => {
    aggregatedNow = true;
    render(<Page />);
    await waitFor(() => expect(screen.getByTestId("trail").querySelector('[data-handoff-open-original="0"]')).not.toBeNull());
    expect(latest.current?.finishedSegmentView).toBe(false);
    fireEvent.click(screen.getByTestId("trail").querySelector('[data-handoff-open-original="0"]') as HTMLElement);
    // 这一段是 a 的原生会话 sa：当前智能体换成 a、打开 sa。
    await waitFor(() => expect(screen.getByTestId("agent").textContent).toBe("a"));
    await waitFor(() => expect(screen.getByTestId("selected").textContent).toBe("sa"));
    expect(latest.current?.finishedSegmentView).toBe(true);
    expect(latest.current?.switchDisabled).toBe(true);
    expect(latest.current?.title).toBe("登录功能");
  });
});
