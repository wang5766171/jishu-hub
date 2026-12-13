/**
 * 页面以为回合还在跑的时候按回车，这句话进待发送区；等页面发现这个会话其实空闲了（流式状态翻回去），
 * 待发送区里的话要有人接着发——平时它只在「回合结束」事件里投递，回合在别的页面上跑完时没有这个事件，
 * 这句话会一直卡在待发送区（自动测试里碰到过一回：方案出来后点「调整方案」说一句怎么改，这句一直没发出去）。
 * 输入框这一层只负责「发现」：翻回空闲以后的短短一段里待发送区还有话，就叫一声壳层（onStagedStranded）。
 */
import type { ComponentProps } from "react";
import i18n from "@/i18n";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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


type Props = ComponentProps<typeof ChatInput>;

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  invokeCommand.mockReset();
  invokeCommand.mockImplementation((cmd: string) => {
    if (cmd === "session_tool_list") return Promise.resolve([]);
    if (cmd === "list_project_files") return Promise.resolve([]);
    return Promise.resolve({});
  });
});

afterEach(() => {
  vi.useRealTimers();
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

const pressEnter = () => fireEvent.keyDown(textbox(), { key: "Enter", code: "Enter" });
const stagedRows = () => document.querySelectorAll("[data-staged-message]");

/** 挂一个回合「在跑」的会话的输入框。 */
function mount(extra: Partial<Props> = {}) {
  const onStagedStranded = vi.fn();
  const props: Props = { sessionId: "session-1", projectPath: "D:\\project", agentId: "claude-code", onStagedStranded, ...extra };
  const utils = render(<ChatInput {...props} />);
  return { ...utils, onStagedStranded, props };
}

/** 等过「翻回空闲以后先让一让」的那一段。 */
const waitGrace = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1000));
  });

describe("待发送区的话在会话翻回空闲以后要有人接着发", () => {
  it("SS-1 页面以为回合还在跑时按回车 → 进待发送区；翻回空闲以后待发送区里还有话 → 叫壳层来领，带着会话键，只叫一次", async () => {
    const { rerender, onStagedStranded, props } = mount({ isSessionStreaming: true });
    type("把方案改成两步");
    pressEnter();
    await waitFor(() => expect(stagedRows()).toHaveLength(1));
    expect(onStagedStranded).not.toHaveBeenCalled();
    // 页面发现这个会话其实空闲了（流式状态被对账清掉）
    rerender(<ChatInput {...props} isSessionStreaming={false} />);
    await waitGrace();
    expect(onStagedStranded).toHaveBeenCalledTimes(1);
    expect(onStagedStranded).toHaveBeenCalledWith("session-1");
    // 再重画也不重叫
    rerender(<ChatInput {...props} />);
    await waitGrace();
    expect(onStagedStranded).toHaveBeenCalledTimes(1);
  });

  it("SS-2 待发送区里没有话时翻回空闲：不叫", async () => {
    const { rerender, onStagedStranded, props } = mount({ isSessionStreaming: true });
    rerender(<ChatInput {...props} isSessionStreaming={false} />);
    await waitGrace();
    expect(onStagedStranded).not.toHaveBeenCalled();
  });

  it("SS-3 翻回空闲只是「回合结束」那一下的间隙——下一轮跟着就起来了：不叫（那一下自有回合结束事件去领）", async () => {
    const { rerender, onStagedStranded, props } = mount({ isSessionStreaming: true });
    type("把方案改成两步");
    pressEnter();
    await waitFor(() => expect(stagedRows()).toHaveLength(1));
    rerender(<ChatInput {...props} isSessionStreaming={false} />);
    rerender(<ChatInput {...props} isSessionStreaming={true} />);
    await waitGrace();
    expect(onStagedStranded).not.toHaveBeenCalled();
  });
});
