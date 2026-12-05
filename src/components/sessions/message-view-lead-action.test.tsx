// v0.10.0 公司实测反馈轮装包后第二轮：主智能体在会话里给引擎的动作块（```jishu-action）渲染成一行小提示。
// 收口批评审 R-B P1-3：渲染件是会话插件 session.command-center-action-note（内容件在 features/command-center），
// 内核的 MarkdownPreWithRenderers 只走块渲染器咨询点——所以下面都要经 BlockRenderersProvider 给启用集。
import i18n from "@/i18n";
import { render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Message } from "@/types";
import { BlockRenderersProvider } from "@/features/session-kernel/plugins/mounts/use-block-renderers";
import { ACTION_NOTE_LANGUAGE, commandCenterActionNotePlugin } from "@/features/session-kernel/plugins/builtin/command-center-action-note";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { LeadActionNote } from "@/features/command-center/components/lead-action-note";
import { MessageView } from "./message-view";

vi.mock("@/components/file-viewer", () => ({
  useFileViewer: () => ({ openViewer: vi.fn() }),
}));

const PLUGIN_ID = "session.command-center-action-note";

const assistant = (text: string): Message => ({ role: "assistant", timestamp: null, content: [{ type: "text", text }] });

const MESSAGES: Message[] = [
  assistant("好的，我让它用示例配置。\n\n```jishu-action\n{\"type\": \"instruct\", \"step\": 2, \"text\": \"用示例配置\"}\n```"),
  assistant("```jishu-action\n{\"type\": \"replan\", \"instruction\": \"去掉依赖\"}\n```"),
  assistant("```jishu-action\n{\"type\": \"add_batch\", \"instruction\": \"写文档\"}\n```"),
  assistant("```jishu-action\n{\"type\": \"abort\"}\n```"),
  // 在会话里发起的任务：主智能体定的验收标准（三轮评审 R3：以前这一种落进「附带了一个决定」）。
  assistant("```jishu-action\n{\"type\": \"plan\", \"acceptance\": \"登录页有验证码\"}\n```"),
  assistant("```jishu-action\n{\"type\": \"plan\", \"acceptance\": \"\"}\n```"),
  assistant("```json\n{\"type\": \"replan\"}\n```"),
];

describe("MessageView: lead action block", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  it("渲染件是会话插件：接管代码块语言 jishu-action，内容件在指挥台目录，注册表里有它", () => {
    expect(ACTION_NOTE_LANGUAGE).toBe("jishu-action");
    expect(commandCenterActionNotePlugin.id).toBe(PLUGIN_ID);
    expect(commandCenterActionNotePlugin.mounts).toHaveLength(1);
    expect(commandCenterActionNotePlugin.mounts[0]).toMatchObject({ kind: "block-renderer", matching: "code", languages: ["jishu-action"] });
    expect(commandCenterActionNotePlugin.mounts[0]).toHaveProperty("Component", LeadActionNote);
    expect(listSessionPlugins().some((p) => p.id === PLUGIN_ID)).toBe(true);
  });

  it("插件启用：```jishu-action 块写成一句话（四种动作 + 认不出），普通代码块照旧", async () => {
    const { container } = render(
      <BlockRenderersProvider enabled={new Set([PLUGIN_ID])}>
        <MessageView messages={MESSAGES} flat />
      </BlockRenderersProvider>,
    );
    await i18n.changeLanguage("zh");
    const notes = container.querySelectorAll("[data-lead-action]");
    expect(notes).toHaveLength(6);
    expect(notes[0]).toHaveAttribute("data-lead-action", "instruct");
    expect(notes[0]).toHaveTextContent("主智能体的决定：第 2 步这样做——用示例配置");
    expect(notes[1]).toHaveTextContent("主智能体的决定：调整方案——去掉依赖");
    expect(notes[2]).toHaveTextContent("主智能体的决定：安排下一批——写文档");
    expect(notes[3]).toHaveAttribute("data-lead-action", "unknown");
    expect(notes[3]).toHaveTextContent("主智能体附带了一个决定");
    expect(notes[4]).toHaveAttribute("data-lead-action", "plan");
    expect(notes[4]).toHaveTextContent("主智能体的决定：验收标准——登录页有验证码");
    expect(notes[5]).toHaveAttribute("data-lead-action", "plan");
    expect(notes[5]).toHaveTextContent("主智能体的决定：不填验收标准，直接出方案");
    expect(notes[0].textContent).not.toContain("{");
    // 普通代码块不被动：仍是代码块（pre > code）。
    expect(container.querySelectorAll("pre code").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/主智能体的决定：第 2 步/)).not.toBeNull();
  });

  it("插件关掉：内核不认这种代码块，按普通代码块原样显示（没有写死的分支）", async () => {
    const { container } = render(
      <BlockRenderersProvider enabled={new Set(["session.command-center-plan-card"])}>
        <MessageView messages={MESSAGES} flat />
      </BlockRenderersProvider>,
    );
    await i18n.changeLanguage("zh");
    expect(container.querySelectorAll("[data-lead-action]")).toHaveLength(0);
    expect(screen.queryByText(/主智能体的决定/)).toBeNull();
    // 六个动作块都回落成代码块，JSON 原样可见
    const codeBlocks = [...container.querySelectorAll("pre code")];
    expect(codeBlocks.length).toBe(7);
    expect(codeBlocks.some((el) => el.textContent?.includes('"type": "instruct"'))).toBe(true);
  });
});
