/**
 * 需求11（串字根因）：切项目时输入框跟新项目的草稿键对齐。
 *
 * 现状（红）：切到「落新对话页」的项目时 sessionId 前后都是 null、[sessionId] effect 不重跑，
 * [initialDraft] effect 被 typedSince 闸门挡住——A 项目的字留在 B 的框里；在 B 接着打就把
 * A 的字写进 B:new（串字）；切回 A 框里还是串字内容，原文找不回。
 * 修复（绿）：historyScope（projectId）变化时闸门复位，新项目草稿到达即换上；切回原文回来。
 */
import type { ComponentProps } from "react";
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

type Props = ComponentProps<typeof ChatInput>;

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  invokeCommand.mockReset();
  invokeCommand.mockImplementation(async (cmd: string) => {
    if (cmd === "session_tool_list") return [];
    if (cmd === "composer_draft_get") return null;
    if (cmd === "list_project_files") return [];
    return {};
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

const baseProps = {
  sessionId: null,
  projectPath: "D:\\project",
  agentId: "claude-code",
} as Partial<Props>;

describe("需求11：切项目输入框跟新项目草稿键对齐（串字消失）", () => {
  it("A 新对话打字 → 切到 B（B 落新对话页，sessionId 仍是 null）：B 的框里没有 A 的字", async () => {
    const { rerender } = render(
      <ChatInput {...(baseProps as Props)} historyScope="enc-a" initialDraft="" onDraftChange={vi.fn()} />,
    );
    type("A项目里打到一半的话");
    expect(textbox().value).toBe("A项目里打到一半的话");
    // 切到 B：sessionId 还是 null（新对话页），草稿键换成 enc-b:new（异步读到空）
    rerender(
      <ChatInput {...(baseProps as Props)} historyScope="enc-b" initialDraft="" onDraftChange={vi.fn()} />,
    );
    await waitFor(() => expect(textbox().value).toBe(""));
    // 对齐之后再打字：写进的是 B 的键（onDraftChange 由 B 那次的 setter 持有）
    type("在B接着打的字");
    expect(textbox().value).toBe("在B接着打的字");
  });

  it("切回 A：原文随 A:new 草稿回来（不再是串字内容）", async () => {
    const onDraftA = vi.fn();
    const { rerender } = render(
      <ChatInput {...(baseProps as Props)} historyScope="enc-a" initialDraft="A的原文" onDraftChange={onDraftA} />,
    );
    await waitFor(() => expect(textbox().value).toBe("A的原文"));
    type("A的原文");
    rerender(
      <ChatInput {...(baseProps as Props)} historyScope="enc-b" initialDraft="" onDraftChange={vi.fn()} />,
    );
    await waitFor(() => expect(textbox().value).toBe(""));
    // 切回 A：A:new 的草稿（缓存/后端）读回来
    rerender(
      <ChatInput {...(baseProps as Props)} historyScope="enc-a" initialDraft="A的原文" onDraftChange={onDraftA} />,
    );
    await waitFor(() => expect(textbox().value).toBe("A的原文"));
  });

  it("切换后已经打下的新字不被后到的草稿盖掉（typedSince 保护语义不变）", async () => {
    const { rerender } = render(
      <ChatInput {...(baseProps as Props)} historyScope="enc-a" initialDraft="" onDraftChange={vi.fn()} />,
    );
    type("A的旧字");
    rerender(
      <ChatInput {...(baseProps as Props)} historyScope="enc-b" initialDraft="" onDraftChange={vi.fn()} />,
    );
    await waitFor(() => expect(textbox().value).toBe(""));
    // B 的草稿异步到达，且用户此刻没打字：正常填上
    rerender(
      <ChatInput {...(baseProps as Props)} historyScope="enc-b" initialDraft="B自己的旧草稿" onDraftChange={vi.fn()} />,
    );
    await waitFor(() => expect(textbox().value).toBe("B自己的旧草稿"));
    // 用户打字之后，同键的草稿再到达也不盖（type 是整体替换——打完是全文）
    type("B自己的旧草稿和B的新字");
    rerender(
      <ChatInput {...(baseProps as Props)} historyScope="enc-b" initialDraft="B自己的旧草稿" onDraftChange={vi.fn()} />,
    );
    expect(textbox().value).toBe("B自己的旧草稿和B的新字");
  });
});
