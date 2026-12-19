/**
 * 发送前模型护栏（v0.10.2 需求8）：清单里有候选、这个会话没选、全局也没默认
 * 时，普通发送拦在前端——`send_message` 不发、原文留在输入框、原因经
 * `onSendFailed` 提示（「先在输入框选一个模型」），后端那句报错不露出来。
 */
import i18n from "@/i18n";
import { fireEvent, render, waitFor } from "@testing-library/react";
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

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  invokeCommand.mockReset();
  invokeCommand.mockImplementation((cmd: string) => {
    if (cmd === "session_tool_list") return Promise.resolve([]);
    return Promise.resolve({});
  });
});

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

const sendCalls = () => invokeCommand.mock.calls.filter(([cmd]) => cmd === "send_message");

function mountGuarded(reason: string | null) {
  const onSendFailed = vi.fn();
  render(
    <ChatInput
      sessionId="session-1"
      projectPath="D:\\project"
      agentId="jishu-self"
      onSendFailed={onSendFailed}
      onDraftChange={() => {}}
      onModelGuard={() => reason}
    />,
  );
  return onSendFailed;
}

describe("无默认无会话锁时发送拦在前端（v0.10.2 需求8）", () => {
  it("护栏给了文案：不调 send_message，原文留在输入框，原因经 onSendFailed 提示", async () => {
    const onSendFailed = mountGuarded(i18n.t("sessions.pickModelFirst"));
    type("第一句");
    pressEnter();
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledTimes(1));
    expect(sendCalls()).toHaveLength(0);
    // 原文还在输入框里，选完模型不用重打。
    expect(textbox().value).toBe("第一句");
    expect(String(onSendFailed.mock.calls[0][0])).toContain("模型菜单");
  });

  it("护栏放行（null）：照常发送", async () => {
    mountGuarded(null);
    type("第二句");
    pressEnter();
    await waitFor(() => expect(sendCalls()).toHaveLength(1));
  });

  it("没给护栏：照常发送（发起页等入口不受影响）", async () => {
    const onSendFailed = vi.fn();
    render(
      <ChatInput
        sessionId="session-1"
        projectPath="D:\\project"
        agentId="jishu-self"
        onSendFailed={onSendFailed}
        onDraftChange={() => {}}
      />,
    );
    type("第三句");
    pressEnter();
    await waitFor(() => expect(sendCalls()).toHaveLength(1));
    expect(onSendFailed).not.toHaveBeenCalled();
  });
});
