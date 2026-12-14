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
import { LeadActionStreamShield } from "@/features/command-center/lead-action-stream";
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

// 这一轮还没结束时，消息列表也可能画到这条还没写完的消息（就地重读把磁盘上的半截读回来了、
// 停止后的本地提交把流里的半截正文直接进了列表）。主智能体会话那一页包着 LeadActionStreamShield，
// 回放这条路的动作块也走它——和直播同一个判法，不让内部 JSON 以代码块的样式露出来。
describe("MessageView: 回放里的动作块（包着 LeadActionStreamShield 的会话）", () => {
  // 和真机用例同一个判法：凡是画成 pre code 且带着 jishu-action 语言标记（或正文里露出 jishu-action
  // 字样）的，都算「被当成普通代码块画了出来」。
  const rawActionBlocks = (container: HTMLElement) =>
    [...container.querySelectorAll("pre code")].filter(
      (el) =>
        /(^|\s)language-jishu-action(\s|$)/.test(typeof el.className === "string" ? el.className : "")
        || (el.textContent || "").includes("jishu-action"),
    );
  const pending = (container: HTMLElement) => container.querySelector('[data-lead-action="pending"]');
  const unfinished = (container: HTMLElement) => container.querySelector('[data-lead-action="unfinished"]');

  // `live`：这一条会话此刻在输出（回放画到半截消息多半就是这一种）。
  const renderLead = (messages: Message[], pluginOn = true, live = true) => {
    const enabled = new Set(pluginOn ? [PLUGIN_ID] : ["session.command-center-plan-card"]);
    return render(
      <LeadActionStreamShield live={live}>
        <BlockRenderersProvider enabled={enabled}>
          <MessageView messages={messages} flat />
        </BlockRenderersProvider>
      </LeadActionStreamShield>,
    );
  };

  it("围栏没收尾（本地提交进列表的半截正文）：画成占位，不当代码块露出 JSON", async () => {
    const { container } = renderLead([
      assistant('好的，验收标准我来定。\n\n```jishu-action\n{"type": "plan", "acceptance": "根目录多出'),
    ]);
    await i18n.changeLanguage("zh");
    expect(rawActionBlocks(container)).toHaveLength(0);
    expect(container.textContent).not.toContain('"type": "plan"');
    expect(pending(container)).toHaveTextContent("正在读取主智能体的决定…");
  });

  it("围栏闭上了但里面是空的（读会话把没收尾的围栏补齐后的样子）：也画成占位，不出空代码块", async () => {
    const { container } = renderLead([assistant("好的。\n\n```jishu-action\n```")]);
    await i18n.changeLanguage("zh");
    expect(rawActionBlocks(container)).toHaveLength(0);
    expect(pending(container)).toHaveTextContent("正在读取主智能体的决定…");
  });

  it("这一轮已经停了（停在写动作块的半截，会话不在输出）：写「没有写完」，不一直挂着「正在读取」", async () => {
    const { container } = renderLead([assistant('好的，我来调整。\n\n```jishu-action\n{"type": "replan", "inst')], true, false);
    await i18n.changeLanguage("zh");
    expect(rawActionBlocks(container)).toHaveLength(0);
    expect(container.textContent).not.toContain('"type": "replan"');
    expect(pending(container)).toBeNull();
    expect(unfinished(container)).toHaveTextContent("主智能体的决定没有写完。");
  });

  it("闭合且带内容的动作块照旧交给会话插件：还是一行「主智能体的决定」，不因包了这层变样", async () => {
    const { container } = renderLead([
      assistant('好的，我来调整。\n\n```jishu-action\n{"type": "replan", "instruction": "去掉依赖"}\n```'),
    ]);
    await i18n.changeLanguage("zh");
    expect(pending(container)).toBeNull();
    expect(container.querySelector('[data-lead-action="replan"]')).toHaveTextContent("主智能体的决定：调整方案——去掉依赖");
    expect(rawActionBlocks(container)).toHaveLength(0);
  });

  it("插件关着：闭合的动作块照旧按普通代码块画（这层只管「还没写完」的那一种）", async () => {
    const { container } = renderLead(
      [assistant('```jishu-action\n{"type": "replan", "instruction": "去掉依赖"}\n```')],
      false,
    );
    await i18n.changeLanguage("zh");
    expect(pending(container)).toBeNull();
    expect(rawActionBlocks(container)).toHaveLength(1);
  });

  it("没包这层的会话照旧：不出占位（占位是主智能体会话那一页包了这层才有的），该怎样还怎样", async () => {
    const { container } = render(
      <BlockRenderersProvider enabled={new Set([PLUGIN_ID])}>
        <MessageView messages={[assistant('```jishu-action\n{"type": "replan"')]} flat />
      </BlockRenderersProvider>,
    );
    await i18n.changeLanguage("zh");
    expect(pending(container)).toBeNull();
    // 收没收尾这层不管：照插件自己的规矩画（认不出类型的小提示），不是占位。
    expect(container.querySelector("[data-lead-action]")).not.toBeNull();
  });
});
