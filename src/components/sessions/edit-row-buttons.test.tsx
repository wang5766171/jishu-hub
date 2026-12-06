/**
 * 消息编辑行的一对按钮（v0.10.1 需求1 A2-3）：「取消」是描边小按钮、「重发」是主按钮小按钮，
 * 点「取消」只退出编辑、不提交。已发出的消息（MessageView）和直播中的消息（StreamingMessage）各一条。
 * 走查里这三种编辑行是手写的 <button>（取消是一行灰字），和弹窗底栏的描边「取消」不是一种。
 */
import i18n from "@/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { Message } from "@/types";
import { MessageView } from "./message-view";
import { StreamingMessage } from "./streaming-message";
import { streamStore } from "@/hooks/use-stream-store";

// MessageView 渲染工具卡时依赖 FileViewer 上下文，单测没有 Provider——mock 掉（同 message-view-interaction.test.tsx）。
vi.mock("@/components/file-viewer", () => ({
  useFileViewer: () => ({ openViewer: vi.fn() }),
}));

const expectPair = (scope: HTMLElement) => {
  const cancel = scope.querySelector<HTMLButtonElement>('[data-slot="button"][data-variant="outline"]');
  const primary = scope.querySelector<HTMLButtonElement>('[data-slot="button"][data-variant="default"]');
  expect(cancel?.textContent?.trim()).toBe("取消");
  expect(cancel?.dataset.size).toBe("xs");
  expect(primary?.textContent?.trim()).toBe("重发");
  expect(primary?.dataset.size).toBe("xs");
  return { cancel: cancel!, primary: primary! };
};

describe("消息编辑行：取消是描边小按钮、重发是主按钮小按钮", () => {
  const previous = i18n.language;

  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });
  afterAll(async () => {
    await i18n.changeLanguage(previous);
  });

  it("已发出的消息：点「编辑」出一对按钮；点「取消」退出编辑，不提交", () => {
    const messages: Message[] = [
      { role: "user", timestamp: null, content: [{ type: "text", text: "帮我看一下这段话" }] },
      { role: "assistant", timestamp: null, content: [{ type: "text", text: "好的。" }] },
    ];
    const onEditLastUserMessage = vi.fn();
    render(<MessageView messages={messages} flat onEditLastUserMessage={onEditLastUserMessage} />);

    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    const textbox = screen.getByRole("textbox");
    expect((textbox as HTMLTextAreaElement).value).toContain("帮我看一下这段话");
    const row = screen.getByRole("button", { name: "重发" }).parentElement as HTMLElement;
    const { cancel } = expectPair(row);

    fireEvent.click(cancel);
    expect(screen.queryByRole("button", { name: "重发" })).toBeNull();
    expect(onEditLastUserMessage).not.toHaveBeenCalled();
  });

  it("直播中的消息：同一对按钮；点「取消」退出编辑，不提交", () => {
    const sessionId = "session-edit-row-buttons";
    streamStore.start(sessionId, null);
    try {
      const onEditUserMessage = vi.fn();
      render(<StreamingMessage sessionId={sessionId} userMessage="正在赶来的这句话" onEditUserMessage={onEditUserMessage} />);

      fireEvent.click(screen.getByRole("button", { name: "编辑" }));
      const row = screen.getByRole("button", { name: "重发" }).parentElement as HTMLElement;
      const { cancel } = expectPair(row);

      fireEvent.click(cancel);
      expect(screen.queryByRole("button", { name: "重发" })).toBeNull();
      expect(onEditUserMessage).not.toHaveBeenCalled();
    } finally {
      streamStore.drop(sessionId);
    }
  });

  afterEach(() => {
    streamStore.drop("session-edit-row-buttons");
  });
});
