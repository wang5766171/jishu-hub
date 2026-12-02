/**
 * v0.10.0 需求5 第 1 条：命令卡默认最多三行。
 * 用户原话：「命令行卡片，默认展示指定最多三行，展开才显示全部。就是在会话中，命令行有的太长了，占一页都
 * 经常遇到，非常影响观感」。
 * 对应用例 tests/06-测试清单.md CU-1（行数判定与折叠渲染）、CU-2（展开 / 收起与保持）。
 * CU-3（外部展开信号）不适用：会话搜索不索引命令文本，落不到命令卡上（见 `01` §一的更正）。
 */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolCallCard } from "./ToolCallCard";
import { resetCommandExpandStateForTest } from "./command-expand-state";
import type { ToolCall } from "./types";

// ToolCallCard 依赖文件预览上下文与结果渲染器注册表——单测里都替掉（本测试只关心表头的折叠）
vi.mock("@/components/file-viewer", () => ({ useFileViewer: () => ({ openViewer: vi.fn() }) }));
vi.mock("@/features/session-kernel/plugins/mounts/use-block-renderers", () => ({
  matchToolResultRenderer: () => null,
}));

const lines = (n: number) => Array.from({ length: n }, (_, i) => `echo line-${i + 1}`).join("\n");
const cmd = (command: string, id = "call-1"): ToolCall => ({
  id,
  toolName: "bash",
  kind: "shell_exec",
  status: "success",
  input: { command },
  output: "ok",
  startedAt: 0,
  endedAt: 1000,
});

const textSpan = () => document.querySelector("[data-command-text]") as HTMLElement;
const toggle = () => document.querySelector("[data-command-toggle]") as HTMLElement | null;
const body = () => document.querySelector("[data-call-body]");

describe("命令卡默认最多三行（需求5 第 1 条）", () => {
  beforeEach(() => {
    localStorage.clear();
    resetCommandExpandStateForTest();
  });
  afterEach(() => {
    cleanup();
  });

  it("CU-1a 3 行及以内的命令：不折叠、没有展开控件；表头文案仍是完整命令", () => {
    render(<ToolCallCard call={cmd(lines(3))} />);
    expect(textSpan()).not.toHaveClass("line-clamp-3");
    expect(toggle()).toBeNull();
    expect(textSpan()!.textContent).toBe(lines(3));
  });

  it("CU-1b 4 行 / 20 行：默认折叠成 3 行，控件写明还有几行；表头 DOM 里仍是完整命令（不截字符串）", () => {
    const view = render(<ToolCallCard call={cmd(lines(4))} />);
    expect(textSpan()).toHaveClass("line-clamp-3");
    expect(toggle()).toHaveTextContent("展开（还有 1 行）");
    expect(textSpan()!.textContent).toBe(lines(4));
    view.unmount();

    render(<ToolCallCard call={cmd(lines(20))} />);
    expect(textSpan()).toHaveClass("line-clamp-3");
    expect(toggle()).toHaveTextContent("展开（还有 17 行）");
  });

  it("CU-2 点展开 → 全显、控件变「收起」；卸载重挂仍是展开；点收起 → 回 3 行", () => {
    const first = render(<ToolCallCard call={cmd(lines(10))} />);
    fireEvent.click(toggle()!);
    expect(textSpan()).not.toHaveClass("line-clamp-3");
    expect(toggle()).toHaveTextContent("收起");
    first.unmount();

    // 切走再回来（组件重挂）：展开状态按这一张卡记着
    const second = render(<ToolCallCard call={cmd(lines(10))} />);
    expect(textSpan()).not.toHaveClass("line-clamp-3");
    expect(toggle()).toHaveTextContent("收起");

    fireEvent.click(toggle()!);
    expect(textSpan()).toHaveClass("line-clamp-3");
    expect(toggle()).toHaveTextContent("展开（还有 7 行）");
    second.unmount();
  });

  it("CU-2b 流式中命令还在变长：已展开的卡不收起；没展开的仍折叠并更新行数", () => {
    const view = render(<ToolCallCard call={cmd(lines(6), "call-live")} />);
    fireEvent.click(toggle()!);
    view.rerender(<ToolCallCard call={cmd(lines(9), "call-live")} />);
    expect(textSpan()).not.toHaveClass("line-clamp-3");
    expect(toggle()).toHaveTextContent("收起");
    view.unmount();

    const view2 = render(<ToolCallCard call={cmd(lines(6), "call-live-2")} />);
    expect(toggle()).toHaveTextContent("展开（还有 3 行）");
    view2.rerender(<ToolCallCard call={cmd(lines(12), "call-live-2")} />);
    expect(textSpan()).toHaveClass("line-clamp-3");
    expect(toggle()).toHaveTextContent("展开（还有 9 行）");
  });

  it("CU-2c 点「展开 / 收起」只管命令正文，不冒泡到表头（卡身不跟着展开 / 收起）；键盘 Enter、空格同样", () => {
    render(<ToolCallCard call={cmd(lines(8))} />);
    expect(body()).toBeNull();
    fireEvent.click(toggle()!);
    expect(body()).toBeNull();
    fireEvent.keyDown(toggle()!, { key: "Enter" });
    expect(toggle()).toHaveTextContent("展开（还有 5 行）");
    expect(body()).toBeNull();
    fireEvent.keyDown(toggle()!, { key: " " });
    expect(toggle()).toHaveTextContent("收起");
    expect(body()).toBeNull();
  });

  it("非命令卡（文件路径、搜索词）不受影响：不折叠、没有控件", () => {
    const longPath = "D:/" + "very-long-dir/".repeat(40) + "file.ts";
    const view = render(<ToolCallCard call={{ ...cmd(""), kind: "file_read", toolName: "read", input: { file_path: longPath } }} />);
    expect(textSpan()).not.toHaveClass("line-clamp-3");
    expect(toggle()).toBeNull();
    view.unmount();
    render(<ToolCallCard call={{ ...cmd(""), kind: "search", toolName: "grep", input: { pattern: "TODO" } }} />);
    expect(toggle()).toBeNull();
  });
});
