/**
 * v0.10.1 反馈#9：待发送区（输入框上方那些卡片）里的消息超长时最多显示 3 行，末尾「查看完整消息」
 * 开「完整消息」浮层看全。jsdom 没有布局：超长与否直接摆 scrollHeight / clientHeight。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MessageStaging, type StagedMessage } from "./message-staging";

const LONG = "这是一条很长很长的待发送消息。".repeat(50);
const context = { projectPath: "D:/p", agentId: "jishu-self" } as StagedMessage["context"];

function message(content: string): StagedMessage {
  return { id: "m1", content, context };
}

function setup(over: { scrollHeight?: number; clientHeight?: number }) {
  return [
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => over.scrollHeight ?? 0),
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => over.clientHeight ?? 0),
  ];
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("v0.10.1 反馈#9：待发送区里的超长消息", () => {
  it("超长：折叠到 3 行（第 3 行裁一半），末尾有「查看完整消息」；点开是「完整消息」浮层，正文完整", () => {
    setup({ scrollHeight: 400, clientHeight: 40 });
    render(
      <MessageStaging
        messages={[message(LONG)]}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onSend={vi.fn()}
        sendLabel="引导"
      />,
    );
    const folded = document.querySelector('[data-user-fold="folded"]') as HTMLElement | null;
    expect(folded).not.toBeNull();
    expect(folded?.style.maxHeight).toBe("calc(3.75em)");
    fireEvent.click(screen.getByText("查看完整消息"));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(screen.getByText("完整消息")).not.toBeNull();
    // 正文完整：浮层里是同一份内容
    expect(document.querySelector("[data-full-message-body]")?.textContent).toContain(LONG);
  });

  it("不超长：没有入口、不限高；编辑、删除、引导三个钮照旧", () => {
    setup({ scrollHeight: 40, clientHeight: 40 });
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    const onSend = vi.fn();
    render(
      <MessageStaging
        messages={[message("收到后只回复：好")]}
        onEdit={onEdit}
        onDelete={onDelete}
        onSend={onSend}
        sendLabel="引导"
      />,
    );
    expect(screen.queryByText("查看完整消息")).toBeNull();
    expect(document.querySelector('[data-user-fold="folded"]')).toBeNull();
    fireEvent.click(screen.getByTitle("编辑"));
    // 编辑是原地的：点开是带全文的文本框，确认了才交给外面
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(box.value).toBe("收到后只回复：好");
    fireEvent.click(screen.getByRole("button", { name: "确认" }));
    expect(onEdit).toHaveBeenCalledWith("m1", "收到后只回复：好");
    fireEvent.click(screen.getByTitle("删除"));
    expect(onDelete).toHaveBeenCalledWith("m1");
    fireEvent.click(screen.getByRole("button", { name: "引导" }));
    expect(onSend).toHaveBeenCalledWith("m1", "收到后只回复：好");
  });

  it("超长的消息也照样能编辑：点编辑是带全文的文本框（折叠只管显示）", () => {
    setup({ scrollHeight: 400, clientHeight: 40 });
    render(
      <MessageStaging messages={[message(LONG)]} onEdit={vi.fn()} onDelete={vi.fn()} onSend={vi.fn()} sendLabel="引导" />,
    );
    fireEvent.click(screen.getByTitle("编辑"));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(LONG);
    // 编辑态不折叠
    expect(screen.queryByText("查看完整消息")).toBeNull();
  });
});
