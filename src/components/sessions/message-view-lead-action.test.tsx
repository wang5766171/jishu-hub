// v0.10.0 公司实测反馈轮装包后第二轮：主智能体在会话里给引擎的动作块（```jishu-action）渲染成一行小提示。
import i18n from "@/i18n";
import { render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Message } from "@/types";
import { MessageView } from "./message-view";

vi.mock("@/components/file-viewer", () => ({
  useFileViewer: () => ({ openViewer: vi.fn() }),
}));

describe("MessageView: lead action block", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  const assistant = (text: string): Message => ({ role: "assistant", timestamp: null, content: [{ type: "text", text }] });

  it("```jishu-action 块写成一句话（三种动作 + 认不出），普通代码块照旧", async () => {
    const messages = [
      assistant("好的，我让它用示例配置。\n\n```jishu-action\n{\"type\": \"instruct\", \"step\": 2, \"text\": \"用示例配置\"}\n```"),
      assistant("```jishu-action\n{\"type\": \"replan\", \"instruction\": \"去掉依赖\"}\n```"),
      assistant("```jishu-action\n{\"type\": \"add_batch\", \"instruction\": \"写文档\"}\n```"),
      assistant("```jishu-action\n{\"type\": \"abort\"}\n```"),
      assistant("```json\n{\"type\": \"replan\"}\n```"),
    ];
    const { container } = render(<MessageView messages={messages} flat />);
    await i18n.changeLanguage("zh");
    const notes = container.querySelectorAll("[data-lead-action]");
    expect(notes).toHaveLength(4);
    expect(notes[0]).toHaveAttribute("data-lead-action", "instruct");
    expect(notes[0]).toHaveTextContent("主智能体的决定：第 2 步这样做——用示例配置");
    expect(notes[1]).toHaveTextContent("主智能体的决定：调整方案——去掉依赖");
    expect(notes[2]).toHaveTextContent("主智能体的决定：安排下一批——写文档");
    expect(notes[3]).toHaveAttribute("data-lead-action", "unknown");
    expect(notes[0].textContent).not.toContain("{");
    // 普通代码块不被动：仍是代码块（pre > code）。
    expect(container.querySelectorAll("pre code").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/主智能体的决定：第 2 步/)).not.toBeNull();
  });
});
