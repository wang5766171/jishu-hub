/**
 * 消息视图里的推荐块占位（v0.10.1 需求5 S4）：流式输出时推荐块还没写完 → 画「整理中」的占位，
 * 不画写了一半的原文；写坏的和不像推荐块的，按文字处理、不出占位。
 */
import i18n from "@/i18n";
import { cleanup, render } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Message } from "@/types";
import { MessageView } from "./message-view";
import { catalogStub } from "./__stubs__/tool-catalog";

vi.mock("@/lib/tool-catalog", async () => await import("./__stubs__/tool-catalog"));
const { listSessionPlugins } = vi.hoisted(() => ({ listSessionPlugins: vi.fn() }));
vi.mock("@/features/session-kernel/plugins/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/session-kernel/plugins/registry")>()),
  listSessionPlugins,
}));

const OPEN = "<JISHU-EQUIP-RECOMMEND>";
const CLOSE = "</JISHU-EQUIP-RECOMMEND>";
const assistant = (text: string): Message => ({ role: "assistant", timestamp: null, content: [{ type: "text", text }] });

describe("消息视图 · 推荐块的占位（S4）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  beforeEach(() => {
    catalogStub.set({}, {});
    listSessionPlugins.mockReturnValue([]);
  });

  it("流式半写：画占位、不画原文；写完以后占位消失", () => {
    const partial = `先看一下这个模块\n${OPEN}{"items":[{"ref":"curated:secret","reason":"半截的理`;
    const view = render(<MessageView messages={[assistant(partial)]} sessionId="s1" flat />);
    const pending = document.querySelector('[data-equip-recommend="pending"]');
    expect(pending).toBeTruthy();
    expect(pending?.textContent).toContain("正在整理插件推荐");
    expect(document.body.textContent).toContain("先看一下这个模块");
    // 原文（标记和半截 JSON）不露出来。
    expect(document.body.textContent).not.toContain("JISHU-EQUIP-RECOMMEND");
    expect(document.body.textContent).not.toContain("curated:secret");

    // 写完了：占位消失（卡片本身按配置决定画不画——默认关闭时是隐藏的）。
    const done = `先看一下这个模块\n${OPEN}{"items":[{"ref":"curated:secret","reason":"理由"}]}${CLOSE}`;
    view.rerender(<MessageView messages={[assistant(done)]} sessionId="s1" flat />);
    expect(document.querySelector('[data-equip-recommend="pending"]')).toBeNull();
    expect(document.body.textContent).not.toContain("JISHU-EQUIP-RECOMMEND");
  });

  it("标记名写短了（模型真写成过 JISHU-EQUIP-RECOMM）：没写完画占位、写完不出占位，标记和里面的内容都不露出来", () => {
    const shortOpen = "<JISHU-EQUIP-RECOMM>";
    const shortClose = "</JISHU-EQUIP-RECOMM>";
    const view = render(
      <MessageView messages={[assistant(`顺带推荐给你\n${shortOpen}{"items":[{"ref":"curated:secret","reason":"半截的理`)]} sessionId="s1" flat />,
    );
    expect(document.querySelector('[data-equip-recommend="pending"]')).toBeTruthy();
    expect(document.body.textContent).toContain("顺带推荐给你");
    expect(document.body.textContent).not.toContain("JISHU-EQUIP-RECOMM");

    const done = `顺带推荐给你\n${shortOpen}{"items":[{"ref":"curated:secret","reason":"理由"}]}${shortClose}\n装不装都行`;
    view.rerender(<MessageView messages={[assistant(done)]} sessionId="s1" flat />);
    expect(document.querySelector('[data-equip-recommend="pending"]')).toBeNull();
    expect(document.body.textContent).toContain("顺带推荐给你");
    expect(document.body.textContent).toContain("装不装都行");
    expect(document.body.textContent).not.toContain("JISHU-EQUIP-RECOMM");
    expect(document.body.textContent).not.toContain("curated:secret");
  });

  it("写坏的块和不像推荐块的文字：不出占位", () => {
    const broken = `说明\n${OPEN}不是JSON${CLOSE}后续文字`;
    render(<MessageView messages={[assistant(broken)]} sessionId="s1" flat />);
    expect(document.querySelector('[data-equip-recommend="pending"]')).toBeNull();
    expect(document.body.textContent).toContain("后续文字");
    cleanup();
    // 正文里提到了标记本身（后面没有 `{`）：按文字处理。
    render(<MessageView messages={[assistant(`输出 ${OPEN}…${CLOSE} 这样的块`)]} sessionId="s1" flat />);
    expect(document.querySelector('[data-equip-recommend="pending"]')).toBeNull();
    expect(document.body.textContent).toContain("这样的块");
  });
});
