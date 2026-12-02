/**
 * v0.10.0 需求5 第 1 条（测试期修复）：回放的长命令卡也要折叠。
 *
 * 场景包 R5-CG1 在开发实例上发现：回放的工具调用块没有渲染意图（view），全部落成「工具」
 * 通用卡——命令卡的折叠只认 shell_exec，回放里不生效；用户抱怨的「命令太长占一页」恰恰
 * 多数发生在回放。修复在后端（`get_session_messages` 出口按直播同一个分类器补 view，
 * 见 tool_view::attach_tool_views）；这里锁定前端这一侧：块带了 view 就按命令卡渲染并折叠。
 */
import i18n from "@/i18n";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Message } from "@/types";
import { resetCommandExpandStateForTest } from "@/components/observability/tool-call-card/command-expand-state";
import { MessageView } from "./message-view";

// MessageView 渲染 tool_use 块时经 ToolCallCard 依赖文件预览上下文与结果渲染器注册表——单测里替掉
vi.mock("@/components/file-viewer", () => ({ useFileViewer: () => ({ openViewer: vi.fn() }) }));
vi.mock("@/features/session-kernel/plugins/mounts/use-block-renderers", () => ({
  matchToolResultRenderer: () => null,
}));

const lines = (n: number) => Array.from({ length: n }, (_, i) => `echo line-${i + 1}`).join("\n");

const replayed = (block: Message["content"][number]): Message[] => [
  {
    role: "assistant",
    timestamp: null,
    content: [block, { type: "tool_result", tool_use_id: "call-1", content: "ok" }],
  },
];

const textSpan = () => document.querySelector("[data-command-text]") as HTMLElement;
const toggle = () => document.querySelector("[data-command-toggle]") as HTMLElement | null;
const kindBadge = () => document.querySelector("[data-command-text]")!.previousElementSibling!.textContent;

describe("MessageView 回放：长命令卡折叠（需求5 第 1 条）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("en");
  });
  beforeEach(() => {
    localStorage.clear();
    resetCommandExpandStateForTest();
  });
  afterEach(() => {
    cleanup();
  });

  it("CU-1c 工具调用块带渲染意图（后端回放时补的）：按命令卡渲染，默认 3 行 + 展开控件；点开全显、再点收回", () => {
    const view = render(
      <MessageView
        flat
        messages={replayed({
          type: "tool_use",
          id: "call-1",
          name: "bash",
          input: { command: lines(5) },
          view: { kind: "shell_exec" },
        })}
      />,
    );
    // 完成的回合默认只显示正文：工具调用收在「已工作」里，先点开
    fireEvent.click(view.getByRole("button", { name: /Worked/i }));

    expect(kindBadge()).toBe("Run");
    expect(textSpan()).toHaveClass("line-clamp-3");
    expect(toggle()).toHaveTextContent("Expand (2 more lines)");
    expect(textSpan().textContent).toBe(lines(5));

    fireEvent.click(toggle()!);
    expect(textSpan()).not.toHaveClass("line-clamp-3");
    expect(toggle()).toHaveTextContent("Collapse");

    fireEvent.click(toggle()!);
    expect(textSpan()).toHaveClass("line-clamp-3");
    expect(toggle()).toHaveTextContent("Expand (2 more lines)");
  });

  it("读文件块带渲染意图：显示成读文件卡（路径取 view 里的位置），没有命令折叠", () => {
    const view = render(
      <MessageView
        flat
        messages={replayed({
          type: "tool_use",
          id: "call-1",
          name: "read",
          input: { path: "src/main.rs" },
          view: { kind: "file_read", locations: [{ path: "src/main.rs" }] },
        })}
      />,
    );
    fireEvent.click(view.getByRole("button", { name: /Worked/i }));

    expect(kindBadge()).toBe("Read");
    expect(textSpan().textContent).toBe("src/main.rs");
    expect(toggle()).toBeNull();
  });

  it("块没有渲染意图：仍是通用卡、不折叠——回放的 view 由后端补（get_session_messages），前端不做名称分类", () => {
    const view = render(
      <MessageView
        flat
        messages={replayed({ type: "tool_use", id: "call-1", name: "bash", input: { command: lines(5) } })}
      />,
    );
    fireEvent.click(view.getByRole("button", { name: /Worked/i }));

    expect(kindBadge()).toBe("Tool");
    expect(textSpan()).not.toHaveClass("line-clamp-3");
    expect(toggle()).toBeNull();
  });
});
