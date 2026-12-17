/**
 * 需求12 · 代码框右下角的复制按钮（回放侧）——v0.10.2。
 *
 * 修前现状：代码框上没有任何复制按钮，要复制只能框选（本文件修前先红）。
 * 修后：按钮挂在代码块外壳的右下角（不在会横向滚动的 pre 里面，长代码滚
 * 动按钮不动）；点了以后剪贴板里是框里的原文（不多、不少）。被插件接管的
 * 代码块（画成动作卡、网页、流程图的）也带（00 里确认40）。
 */
import i18n from "@/i18n";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/types";
import { BlockRenderersProvider } from "@/features/session-kernel/plugins/mounts/use-block-renderers";
import { commandCenterActionNotePlugin } from "@/features/session-kernel/plugins/builtin/command-center-action-note";
import { MessageView } from "./message-view";

vi.mock("@/components/file-viewer", () => ({
  useFileViewer: () => ({ openViewer: vi.fn() }),
}));
vi.mock("@/lib/dev-log", () => ({ devLog: vi.fn() }));

const writeText = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

const CODE = 'const a = 1;\nconsole.log("你好，copy");';
const assistant = (text: string): Message => ({ role: "assistant", timestamp: null, content: [{ type: "text", text }] });
const withCode = () => assistant(`看这段：\n\n\`\`\`js\n${CODE}\n\`\`\`\n就这些。`);

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});
beforeEach(() => {
  writeText.mockClear();
});

describe("回放的代码框右下角复制按钮", () => {
  it("普通代码块：按钮在、在滚动区外（横向滚动不带走）、标了不参与搜索；点了剪贴板里是框里的原文（不多不少）", async () => {
    const { container } = render(
      <BlockRenderersProvider enabled={new Set<string>()}>
        <MessageView messages={[withCode()]} flat />
      </BlockRenderersProvider>,
    );
    const pre = container.querySelector(".markdown-prose pre");
    expect(pre).toBeTruthy();
    const button = container.querySelector("[data-code-copy-button]") as HTMLButtonElement | null;
    expect(button).toBeTruthy();
    // 按钮不在会横向滚动的 pre 里面——长代码滚动时按钮不跟着走。
    expect(pre!.contains(button!)).toBe(false);
    // 界面装饰，不参与正文搜索的命中。
    expect(button).toHaveAttribute("data-no-search");
    fireEvent.click(button!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(CODE));
  });

  it("被插件接管的代码块（动作卡）也带复制按钮，复制的是接管前的原文", async () => {
    const raw = '{"type": "replan", "instruction": "去掉依赖"}';
    const { container } = render(
      <BlockRenderersProvider enabled={new Set([commandCenterActionNotePlugin.id])}>
        <MessageView messages={[assistant(`\`\`\`jishu-action\n${raw}\n\`\`\``)]} flat />
      </BlockRenderersProvider>,
    );
    // 插件真的接管了（画成动作卡，不是裸代码块）。
    expect(container.querySelector("[data-lead-action]")).toBeTruthy();
    expect(container.querySelector(".markdown-prose pre")).toBeNull();
    const button = container.querySelector("[data-code-copy-button]") as HTMLButtonElement | null;
    expect(button).toBeTruthy();
    fireEvent.click(button!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(raw));
  });
});
