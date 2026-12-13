/**
 * 发送时输入框的清空时机与「没发成放回去」（v0.10.1 缺陷：普通发送要等
 * `send_message` 返回才清空输入框，新会话第一次发送先等引擎起来要一两秒，
 * 这段时间里接着打的字会在返回的那一下被一并清掉）。真输入框渲染，看的是：
 * 清空发生在发起（乐观流起来）的那一刻；发送没成时原文放回去——放回的
 * 时候不冲掉等待期间新打的字（原文在前、新字跟在后面，中间空一行）。
 * 用例 SC-1 ~ SC-6：普通发送（成 / 没成 / 没成且期间没打字）、发起任务的
 * 改道路径没成、正在输出时直发扩展命令（成 / 没成）。
 */
import type { ComponentProps } from "react";
import i18n from "@/i18n";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatInput } from "./chat-input";

const { invokeCommand } = vi.hoisted(() => ({ invokeCommand: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand,
}));
vi.mock("@/hooks/use-stream-store", () => ({
  streamStore: {
    start: vi.fn(),
    alias: vi.fn(),
    getState: vi.fn(),
    drop: vi.fn(),
    noteProcess: vi.fn(),
    markPromptAccepted: vi.fn(),
  },
  useIsSessionStreaming: vi.fn(() => false),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

import { streamStore } from "@/hooks/use-stream-store";

type Props = ComponentProps<typeof ChatInput>;

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  invokeCommand.mockReset();
  for (const fn of Object.values(streamStore)) vi.mocked(fn).mockClear();
  invokeCommand.mockImplementation((cmd: string) => {
    if (cmd === "session_tool_list") return Promise.resolve([]);
    if (cmd === "list_project_files") return Promise.resolve([]);
    return Promise.resolve({});
  });
});

/** 把 send_message 挂起：返回「放行 / 驳回」手柄——发送在途的那一两秒由用例自己控制。 */
function gateSend() {
  let settleSend!: (value: unknown) => void;
  let failSend!: (reason: unknown) => void;
  const pending = new Promise((resolve, reject) => {
    settleSend = resolve;
    failSend = reject;
  });
  invokeCommand.mockImplementation((cmd: string) => {
    if (cmd === "session_tool_list") return Promise.resolve([]);
    if (cmd === "send_message") return pending;
    return Promise.resolve({});
  });
  return { settleSend, failSend };
}

const sendCalls = () => invokeCommand.mock.calls.filter(([cmd]) => cmd === "send_message");

function textbox() {
  const textarea = document.querySelector("textarea");
  if (!textarea) throw new Error("composer textarea not rendered");
  return textarea as HTMLTextAreaElement;
}

function type(text: string) {
  const ta = textbox();
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(ta, text);
  fireEvent.input(ta);
}

function pressEnter() {
  fireEvent.keyDown(textbox(), { key: "Enter", code: "Enter" });
}

/** 挂常规会话的输入框；发起任务的用例自己换 sessionId / onSubmitMessage。 */
function mount(extra: Partial<Props> = {}) {
  const onSendFailed = vi.fn();
  const onDraftChange = vi.fn();
  render(
    <ChatInput
      sessionId="session-1"
      projectPath="D:\\project"
      agentId="claude-code"
      onSendFailed={onSendFailed}
      onDraftChange={onDraftChange}
      {...extra}
    />,
  );
  return { onSendFailed, onDraftChange };
}

describe("发送时输入框的清空时机与没发成放回去", () => {
  it("SC-1 普通发送：发起那一刻输入框就清空；send_message 返回后，等待期间接着打的字还在", async () => {
    const { settleSend } = gateSend();
    mount();
    type("第一句");
    pressEnter();
    await waitFor(() => expect(sendCalls()).toHaveLength(1));
    // 发送还没返回（引擎还在起来）：输入框已经清空——乐观流起来的那一刻。
    await waitFor(() => expect(textbox().value).toBe(""));
    // 等待的一两秒里接着打下一句。
    type("第二句");
    await act(async () => {
      settleSend({ session_id: "session-1", process_id: 1 });
    });
    // 返回的那一下不再动输入框：新打的字还在（缺陷现场：这里整个变空）。
    expect(textbox().value).toBe("第二句");
  });

  it("SC-2 普通发送没成：发出去的那句回到输入框；期间新打的字跟在后面（中间空一行），草稿同步跟着调对", async () => {
    const { failSend } = gateSend();
    const { onSendFailed, onDraftChange } = mount();
    type("第一句");
    pressEnter();
    await waitFor(() => expect(textbox().value).toBe(""));
    type("第二句");
    await act(async () => {
      failSend("引擎没起来");
    });
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledWith("引擎没起来"));
    // 原文在前、新字在后，谁都不丢。
    await waitFor(() => expect(textbox().value).toBe("第一句\n\n第二句"));
    expect(onDraftChange).toHaveBeenLastCalledWith("第一句\n\n第二句");
    // 乐观流照旧收尾（谁起的流谁收）。
    expect(streamStore.drop).toHaveBeenCalledTimes(1);
  });

  it("SC-3 普通发送没成、期间没打字：原文原样回到输入框", async () => {
    const { failSend } = gateSend();
    const { onSendFailed } = mount();
    type("第一句");
    pressEnter();
    await waitFor(() => expect(textbox().value).toBe(""));
    await act(async () => {
      failSend("引擎没起来");
    });
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledWith("引擎没起来"));
    await waitFor(() => expect(textbox().value).toBe("第一句"));
  });

  it("SC-4 发起任务（onSubmitMessage）没成：放回原文时不冲掉建任务期间接着打的字", async () => {
    let failSubmit!: (reason: unknown) => void;
    const gate = new Promise<never>((_resolve, reject) => {
      failSubmit = reject;
    });
    const onSubmitMessage = vi.fn(() => gate);
    const { onSendFailed, onDraftChange } = mount({ sessionId: null, onSubmitMessage });
    type("给登录页加验证码");
    pressEnter();
    await waitFor(() => expect(onSubmitMessage).toHaveBeenCalledTimes(1));
    // 发起在途：这句话已经画在发起页顶上，输入框交出去的那一刻清空。
    await waitFor(() => expect(textbox().value).toBe(""));
    // 建任务要一两秒，这段时间接着打字。
    type("再补一句");
    await act(async () => {
      failSubmit("所选的项目范围里没有可用的项目");
    });
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledWith("所选的项目范围里没有可用的项目"));
    // 原文放回去，新打的字跟在后面（缺陷现场：直接 setMessage(原文) 把新字冲掉）。
    await waitFor(() => expect(textbox().value).toBe("给登录页加验证码\n\n再补一句"));
    expect(onDraftChange).toHaveBeenLastCalledWith("给登录页加验证码\n\n再补一句");
  });

  it("SC-5 正在输出时直发扩展命令：发起那一刻输入框就清空；返回后，期间接着打的字还在", async () => {
    const { settleSend } = gateSend();
    mount({
      isSessionStreaming: true,
      slashCommands: [{ name: "model", label: "切换模型", available: true, source: "extension" }],
    });
    type("/model opus");
    pressEnter();
    await waitFor(() => expect(sendCalls()).toHaveLength(1));
    expect(sendCalls()[0][1]).toMatchObject({ message: "/model opus" });
    // 命令还没返回：输入框已经清空。
    await waitFor(() => expect(textbox().value).toBe(""));
    type("接着打的字");
    await act(async () => {
      settleSend({ session_id: "session-1", process_id: 1 });
    });
    // 返回的那一下不再动输入框。
    expect(textbox().value).toBe("接着打的字");
  });

  it("SC-6 正在输出时直发扩展命令没成：命令回到输入框，期间接着打的字跟在后面", async () => {
    const { failSend } = gateSend();
    mount({
      isSessionStreaming: true,
      slashCommands: [{ name: "model", label: "切换模型", available: true, source: "extension" }],
    });
    type("/model opus");
    pressEnter();
    await waitFor(() => expect(textbox().value).toBe(""));
    type("接着打的字");
    await act(async () => {
      failSend("引擎没起来");
    });
    await waitFor(() => expect(textbox().value).toBe("/model opus\n\n接着打的字"));
  });

  it("SC-9 普通发送发起之前有等待（带附件要先上传）：等待里接着打的字不跟着这句话走，发起以后还在输入框里", async () => {
    // 发送前钩子挂起 = 「带附件要先等上传」那一段等待
    let releaseBeforeSend!: () => void;
    const beforeSend = new Promise<void>((resolve) => {
      releaseBeforeSend = resolve;
    });
    const onBeforeSend = vi.fn(() => beforeSend);
    const { settleSend } = gateSend();
    mount({ onBeforeSend });
    type("第一句");
    pressEnter();
    await waitFor(() => expect(onBeforeSend).toHaveBeenCalledTimes(1));
    // 上传还没完，接着打下一句
    type("第二句");
    await act(async () => {
      releaseBeforeSend();
    });
    await waitFor(() => expect(sendCalls()).toHaveLength(1));
    expect(sendCalls()[0][1]).toMatchObject({ message: "第一句" });
    // 只清掉刚发出去的那一句
    expect(textbox().value).toBe("第二句");
    await act(async () => {
      settleSend({ session_id: "session-1", process_id: 1 });
    });
    expect(textbox().value).toBe("第二句");
  });

  it("SC-10 新对话：第一句发出去以后会话号才出来——发送在途里接着打的字留着，并叫外面把这份草稿挪到新会话号名下", async () => {
    const { settleSend } = gateSend();
    // 我刚发出去的那条流解析出来的会话号（真机上它会比发送调用先回来）
    vi.mocked(streamStore.getState).mockReturnValue({ resolvedId: "session-real", isStreaming: true } as never);
    const onDraftChange = vi.fn();
    const onDraftCarried = vi.fn();
    const view = render(
      <ChatInput sessionId={null} projectPath="D:\project" agentId="claude-code" onSendFailed={vi.fn()} onDraftChange={onDraftChange} onDraftCarried={onDraftCarried} />,
    );
    type("第一句");
    pressEnter();
    await waitFor(() => expect(sendCalls()).toHaveLength(1));
    await waitFor(() => expect(textbox().value).toBe(""));
    // 引擎还没起来，接着打下一句
    type("第二句");
    expect(onDraftCarried).not.toHaveBeenCalled();
    // 引擎的第一批输出到了：会话号出来了，外面把它作为 sessionId 传下来（这个会话还没有草稿；回合在跑）
    await act(async () => {
      view.rerender(
        <ChatInput sessionId="session-real" initialDraft="" isSessionStreaming projectPath="D:\project" agentId="claude-code" onSendFailed={vi.fn()} onDraftChange={onDraftChange} onDraftCarried={onDraftCarried} />,
      );
    });
    // 缺陷现场（真机）：这里输入框被清空——新会话号的草稿是空的，拿它盖掉了刚打的字
    expect(textbox().value).toBe("第二句");
    expect(onDraftCarried).toHaveBeenCalledTimes(1);
    expect(onDraftCarried).toHaveBeenCalledWith("第二句");
    // 发送调用这才返回：输入框不再动
    await act(async () => {
      settleSend({ session_id: "session-real", process_id: 1 });
    });
    expect(textbox().value).toBe("第二句");
  });

  it("SC-7 普通发送当场被拒（还没来得及重画）：原文放回一次，不叠成两份", async () => {
    invokeCommand.mockImplementation((cmd: string) => {
      if (cmd === "session_tool_list") return Promise.resolve([]);
      if (cmd === "send_message") return Promise.reject("当场拒绝");
      return Promise.resolve({});
    });
    const { onSendFailed } = mount();
    type("第一句");
    pressEnter();
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledWith("当场拒绝"));
    await waitFor(() => expect(textbox().value).toBe("第一句"));
  });

  it("SC-8 正在输出时直发扩展命令当场被拒：命令放回一次，不叠成两份", async () => {
    invokeCommand.mockImplementation((cmd: string) => {
      if (cmd === "session_tool_list") return Promise.resolve([]);
      if (cmd === "send_message") return Promise.reject("当场拒绝");
      return Promise.resolve({});
    });
    mount({
      isSessionStreaming: true,
      slashCommands: [{ name: "model", label: "切换模型", available: true, source: "extension" }],
    });
    type("/model opus");
    pressEnter();
    await waitFor(() => expect(textbox().value).toBe("/model opus"));
  });
});
