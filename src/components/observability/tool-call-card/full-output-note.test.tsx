// v0.10.1 需求1 C-7：命令输出太长被截断、完整输出又没能保存时，命令卡写明原因。
// 样本是引擎的形状：工具结果的 details.fullOutputError 是一段系统报错原文
//（third_party/pi bash-executor.ts：`...(truncated && saved?.kind === "failed" ? { fullOutputError: saved.error } : {})`）。
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import i18n from "@/i18n";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ToolCallCard } from "./ToolCallCard";
import { fullOutputUnsavedReason } from "./full-output-note";
import type { ToolCall } from "./types";

// ToolCallCard 依赖文件预览上下文与结果渲染器注册表——单测里都替掉（本测试只关心脚注）
vi.mock("@/components/file-viewer", () => ({ useFileViewer: () => ({ openViewer: vi.fn() }) }));
vi.mock("@/features/session-kernel/plugins/mounts/use-block-renderers", () => ({
  matchToolResultRenderer: () => null,
}));

const ENOSPC = "ENOSPC: no space left on device, open 'C:\\Users\\u\\AppData\\Local\\Temp\\jishu-7f3a.output'";

const card = (details?: Record<string, unknown>, id = "call-1"): ToolCall => ({
  id,
  toolName: "bash",
  kind: "shell_exec",
  status: "success",
  input: { command: "npm test" },
  output: "[Output truncated. Could not save the full output: ENOSPC: no space left on device]",
  details,
});

const note = () => document.querySelector("[data-full-output-unsaved]");

describe("命令卡写明完整输出为什么没保存（v0.10.1 需求1 C-7）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });
  afterEach(() => {
    cleanup();
  });

  it("有 fullOutputError：卡片底部一行脚注，写「完整输出未能保存」加引擎给的原因原文", () => {
    render(<ToolCallCard call={card({ fullOutputError: ENOSPC })} />);
    expect(note()).not.toBeNull();
    expect(note()!.textContent).toBe(`输出太长，完整输出未能保存：${ENOSPC}`);
  });

  it("卡片收着的时候脚注也看得见（不用点开卡身）", () => {
    render(<ToolCallCard call={card({ fullOutputError: ENOSPC })} />);
    expect(document.querySelector("[data-call-body]")).toBeNull();
    expect(note()).not.toBeNull();
  });

  it("点开卡身以后脚注还在", () => {
    render(<ToolCallCard call={card({ fullOutputError: ENOSPC })} />);
    fireEvent.click(document.querySelector("[data-command-text]")!.closest("button")!);
    expect(document.querySelector("[data-call-body]")).not.toBeNull();
    expect(note()).not.toBeNull();
  });

  it("脚注的警告图标读主题契约的警告文字色，不写死色板的黄（v0.10.1 评审 ⑪）", () => {
    render(<ToolCallCard call={card({ fullOutputError: ENOSPC })} />);
    const classes = (note()!.querySelector("svg")!.getAttribute("class") ?? "").split(/\s+/);
    expect(classes).toContain("text-[var(--state-warn-ink)]");
    for (const name of classes) expect(name, name).not.toMatch(/^text-(amber|yellow|orange)-\d+/);
  });

  it("完整输出存下来了（只有 fullOutputPath）：没有脚注", () => {
    render(<ToolCallCard call={card({ fullOutputPath: "C:\\tmp\\a.output" })} />);
    expect(note()).toBeNull();
  });

  it("输出没被截断（没有 details）：没有脚注", () => {
    render(<ToolCallCard call={card()} />);
    expect(note()).toBeNull();
  });

  it("老引擎 / 写坏的数据：fullOutputError 不是文字、或是空白，就不画", () => {
    render(<ToolCallCard call={card({ fullOutputError: 123 })} />);
    expect(note()).toBeNull();
    cleanup();

    render(<ToolCallCard call={card({ fullOutputError: "   " })} />);
    expect(note()).toBeNull();
  });

  it("英文界面下是英文（原因原文不翻）", async () => {
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    try {
      render(<ToolCallCard call={card({ fullOutputError: ENOSPC })} />);
      expect(note()!.textContent).toBe(
        "Output was too long and the full output could not be saved: ENOSPC: no space left on device, open 'C:\\Users\\u\\AppData\\Local\\Temp\\jishu-7f3a.output'",
      );
    } finally {
      await act(async () => {
        await i18n.changeLanguage("zh");
      });
    }
  });
});

describe("fullOutputUnsavedReason", () => {
  it("只认非空文字；其余一律 null", () => {
    expect(fullOutputUnsavedReason({ fullOutputError: " disk full " })).toBe("disk full");
    expect(fullOutputUnsavedReason({ fullOutputError: "" })).toBeNull();
    expect(fullOutputUnsavedReason({ fullOutputError: null })).toBeNull();
    expect(fullOutputUnsavedReason({})).toBeNull();
    expect(fullOutputUnsavedReason(undefined)).toBeNull();
    expect(fullOutputUnsavedReason("fullOutputError")).toBeNull();
  });
});
