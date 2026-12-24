/**
 * 需求28：输入区草稿缓存含附件——附件与文字同一份按会话的草稿存储。
 *
 * 现状（红）：附件是 ChatInput 组件内 useState，切菜单（卸载重挂）就丢、
 * 页内切会话全局残留；实现（绿）后看的是：
 * R28-2 卸载重挂恢复（预览、顺序、可删）；
 * R28-3 切会话隔离（B 的框里没有 A 的附件，切回原样）；
 * R28-4 带附件发送成功清掉、发送没成保留；
 * R28-5 新会话换键随迁（会话号出来，在途补挂的附件跟着到新会话名下）。
 *
 * 附件经 store 直配（setSessionAttachments）+ 粘贴路径双管齐下；发送走
 * chat-input-send-clear 同款 gate 手法。
 */
import type { ComponentProps } from "react";
import { useEffect, useRef } from "react";
import i18n from "@/i18n";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeCommand } = vi.hoisted(() => ({ invokeCommand: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand,
}));
const streamStoreMock = vi.hoisted(() => ({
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
vi.mock("@/hooks/use-stream-store", () => streamStoreMock);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

import {
  carrySessionAttachments,
  getSessionAttachments,
  getSessionDraft,
  resetComposerStateForTest,
  setSessionAttachments,
  setSessionDraft,
  type AttachedFile,
} from "@/lib/input-history";

import { ChatInput } from "./chat-input";

/** 镜像 chat-page 的草稿接线（键现算 + 前值 + carry 两件），供换键随迁用例用。
 *  前值存 ref、提交后更新（渲染期读写 ref / 模块变量都会触发 react 告警）；carry 回调读 ref 是事件时点、不违规。
 *  子组件 effect 先于父组件 effect 跑：ChatInput 的 carry effect 触发时，prevRef 还是上一次提交的键 = 换键前的那把。 */
function WiredInput(props: Props) {
  const key = props.historyScope ? `${props.historyScope}:${props.sessionId ?? "new"}` : null;
  const prevRef = useRef<string | null>(null);
  useEffect(() => {
    prevRef.current = key;
  });
  return (
    <ChatInput
      {...props}
      onAttachmentsCarried={
        props.onAttachmentsCarried ?? (() => carrySessionAttachments(key!, prevRef.current))
      }
    />
  );
}

const img = (id: string, data = "QUJD"): AttachedFile => ({
  id,
  data,
  filename: `${id}.png`,
  label: `图片${id}`,
  isImage: true,
});

type Props = ComponentProps<typeof ChatInput>;

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  invokeCommand.mockReset();
  for (const fn of Object.values(streamStoreMock.streamStore)) vi.mocked(fn).mockReset();
  streamStoreMock.streamStore.getState.mockReturnValue(null);
  invokeCommand.mockImplementation(async (cmd: string) => {
    if (cmd === "session_tool_list") return [];
    if (cmd === "composer_draft_get") return null;
    if (cmd === "list_project_files") return [];
    if (cmd === "save_session_files") return [{ label: "图片", batch_id: "b1", path: "D:/saved/a.png" }];
    return {};
  });
  resetComposerStateForTest();
});

function textbox() {
  const textarea = document.querySelector("textarea");
  if (!textarea) throw new Error("composer textarea not rendered");
  return textarea as HTMLTextAreaElement;
}

function type(text: string) {
  const ta = textbox();
  fireEvent.change(ta, { target: { value: text } });
}

function pressEnter() {
  fireEvent.keyDown(textbox(), { key: "Enter", code: "Enter" });
}

/** 预览区里的图片缩略图（FilePreview 的 img，alt=标签）。 */
function thumbnails(): HTMLImageElement[] {
  return [...document.querySelectorAll("img")] as HTMLImageElement[];
}

function deleteButtons(): HTMLButtonElement[] {
  return [...document.querySelectorAll("button[aria-label='删除']")] as HTMLButtonElement[];
}

const baseProps = {
  projectPath: "D:\\project",
  agentId: "claude-code",
  historyScope: "proj",
} as Partial<Props>;

describe("需求28：输入区附件草稿缓存", () => {
  it("R28-2 卸载重挂恢复：预置附件 → 卸载 → 重挂 → 缩略图原样（顺序不变）、可删", () => {
    setSessionAttachments("proj:s1", [img("a"), img("b")]);
    const first = render(<ChatInput {...(baseProps as Props)} sessionId="s1" />);
    expect(thumbnails().map((el) => el.getAttribute("alt"))).toEqual(["图片a", "图片b"]);
    // 可删
    fireEvent.click(deleteButtons()[0]);
    expect(thumbnails().map((el) => el.getAttribute("alt"))).toEqual(["图片b"]);
    expect(getSessionAttachments("proj:s1").map((f) => f.id)).toEqual(["b"]);
    first.unmount();
    // 重挂：还剩的那张原样回来
    render(<ChatInput {...(baseProps as Props)} sessionId="s1" />);
    expect(thumbnails().map((el) => el.getAttribute("alt"))).toEqual(["图片b"]);
  });

  it("R28-3 切会话隔离：B 的框里没有 A 的附件；切回 A 原样；B 新挂的不串到 A", () => {
    setSessionAttachments("proj:s1", [img("a")]);
    const { rerender } = render(<ChatInput {...(baseProps as Props)} sessionId="s1" />);
    expect(thumbnails().map((el) => el.getAttribute("alt"))).toEqual(["图片a"]);
    rerender(<ChatInput {...(baseProps as Props)} sessionId="s2" />);
    expect(thumbnails()).toHaveLength(0);
    act(() => {
      setSessionAttachments("proj:s2", [img("z")]);
    });
    expect(thumbnails().map((el) => el.getAttribute("alt"))).toEqual(["图片z"]);
    rerender(<ChatInput {...(baseProps as Props)} sessionId="s1" />);
    expect(thumbnails().map((el) => el.getAttribute("alt"))).toEqual(["图片a"]);
    expect(getSessionAttachments("proj:s2").map((f) => f.id)).toEqual(["z"]);
  });

  it("R28-4 带附件发送成功：附件区清空（store 同步清）；发送没成：附件保留", async () => {
    // 成
    let settleSend!: (value: unknown) => void;
    let failSend!: (reason: unknown) => void;
    let pending = new Promise((resolve, reject) => {
      settleSend = resolve;
      failSend = reject;
    });
    invokeCommand.mockImplementation((cmd: string) => {
      if (cmd === "session_tool_list") return Promise.resolve([]);
      if (cmd === "save_session_files") {
        return Promise.resolve([{ label: "图片", batch_id: "b1", path: "D:/saved/a.png" }]);
      }
      if (cmd === "send_message") return pending;
      return Promise.resolve({});
    });
    const first = render(<ChatInput {...(baseProps as Props)} sessionId="s1" />);
    act(() => {
      setSessionAttachments("proj:s1", [img("a")]);
    });
    expect(thumbnails()).toHaveLength(1);
    pressEnter();
    await waitFor(() =>
      expect(invokeCommand.mock.calls.some(([cmd]) => cmd === "send_message")).toBe(true),
    );
    await waitFor(() => expect(thumbnails()).toHaveLength(0));
    expect(getSessionAttachments("proj:s1")).toEqual([]);
    await act(async () => {
      settleSend({ session_id: "s1", process_id: 1 });
    });
    first.unmount();

    // 没成
    pending = new Promise((_resolve, reject) => {
      failSend = reject;
    });
    const onSendFailed = vi.fn();
    render(<ChatInput {...(baseProps as Props)} sessionId="s1" onSendFailed={onSendFailed} />);
    act(() => {
      setSessionAttachments("proj:s1", [img("a")]);
    });
    pressEnter();
    await waitFor(() => expect(thumbnails()).toHaveLength(0));
    await act(async () => {
      failSend(new Error("引擎没起来"));
    });
    await waitFor(() => expect(onSendFailed).toHaveBeenCalled());
    await waitFor(() => expect(thumbnails().map((el) => el.getAttribute("alt"))).toEqual(["图片a"]));
    expect(getSessionAttachments("proj:s1").map((f) => f.id)).toEqual(["a"]);
  });

  it("R28-5 新会话换键随迁：新会话（null）挂附件发送 → 会话号出来 → 在途补挂的跟着到新会话名下", async () => {
    let settleSend!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      settleSend = resolve;
    });
    invokeCommand.mockImplementation((cmd: string) => {
      if (cmd === "session_tool_list") return Promise.resolve([]);
      if (cmd === "save_session_files") {
        return Promise.resolve([{ label: "图片", batch_id: "b1", path: "D:/saved/a.png" }]);
      }
      if (cmd === "send_message") return pending;
      return Promise.resolve({});
    });
    streamStoreMock.streamStore.getState.mockReturnValue({ resolvedId: "real-1" });
    const { rerender } = render(<WiredInput {...(baseProps as Props)} sessionId={null} />);
    act(() => {
      setSessionAttachments("proj:new", [img("a")]);
    });
    expect(thumbnails().map((el) => el.getAttribute("alt"))).toEqual(["图片a"]);
    pressEnter();
    await waitFor(() =>
      expect(invokeCommand.mock.calls.some(([cmd]) => cmd === "send_message")).toBe(true),
    );
    await waitFor(() => expect(thumbnails()).toHaveLength(0)); // 发起那一刻清掉
    // 发送在途里补挂一张（还在「新会话」那把键下）
    act(() => {
      setSessionAttachments("proj:new", (prev) => [...prev, img("c")]);
    });
    expect(thumbnails().map((el) => el.getAttribute("alt"))).toEqual(["图片c"]);
    await act(async () => {
      settleSend({ session_id: "real-1", process_id: 1 });
    });
    // 会话号出来了：附件随迁到新会话名下、还在输入区；「新会话」键下清空
    rerender(<WiredInput {...(baseProps as Props)} sessionId="real-1" />);
    await waitFor(() => expect(thumbnails().map((el) => el.getAttribute("alt"))).toEqual(["图片c"]));
    expect(getSessionAttachments("proj:real-1").map((f) => f.id)).toEqual(["c"]);
    expect(getSessionAttachments("proj:new")).toEqual([]);
  });

  it("R28-3 补充：文字草稿行为不受附件存储影响（同键各存各的）", async () => {
    // onDraftChange 接真 store（镜像 chat-page 的 setSessionDraftValue）
    render(
      <ChatInput
        {...(baseProps as Props)}
        sessionId="s1"
        initialDraft=""
        onDraftChange={(value) => setSessionDraft("proj:s1", value)}
      />,
    );
    act(() => {
      setSessionAttachments("proj:s1", [img("a")]);
    });
    type("A 会话里打的字");
    expect(textbox().value).toBe("A 会话里打的字");
    expect(thumbnails().map((el) => el.getAttribute("alt"))).toEqual(["图片a"]);
    expect(getSessionDraft("proj:s1")).toBe("A 会话里打的字");
  });
});

