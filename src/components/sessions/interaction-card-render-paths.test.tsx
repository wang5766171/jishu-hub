/**
 * 主会话里的往来卡片块（```jishu-interaction）不露原生 JSON——回放与直播两条路都要有用例
 * （v0.10.3 需求2 批次02 反馈：装包 2026-12-24-02 后主智能体会话里往来记录显示成两段原生
 * JSON 代码块，见需求2 批次02 的 01-反馈原文）。
 *
 * 这种代码块不是模型写的——读分派者会话时数据层把往来记录合成这一条
 * （`rust:command_center/interaction_cards.rs`）。回放（`message-view.tsx`）和就地重读进直播
 * 列表（`streaming-message.tsx`）两个渲染者都可能画到同一条；判法与
 * `plan-card-render-paths.test.tsx` 同款：凡是画成 pre code 且带着 jishu-interaction 语言标记
 * （或正文里露出卡片 JSON 的字段）的，都算「被当成普通代码块画了出来」。
 *
 * 夹具就是用户截图里的那两条 JSON（direction / kind / title / entries 原样）。
 */
import i18n from "@/i18n";
import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/types";
import { streamStore } from "@/hooks/use-stream-store";
import { MessageView } from "./message-view";
import { StreamingMessage } from "./streaming-message";
import { BlockRenderersProvider } from "@/features/session-kernel/plugins/mounts/use-block-renderers";
import {
  COMMAND_CENTER_INTERACTION_PLUGIN_ID,
  INTERACTION_CARD_LANGUAGE,
} from "@/features/session-kernel/plugins/builtin/command-center-interaction-card";
import { LeadActionStreamShield } from "@/features/command-center/lead-action-stream";

vi.mock("@/components/file-viewer", () => ({
  useFileViewer: () => ({ openViewer: vi.fn() }),
}));
vi.mock("@/lib/dev-log", () => ({ devLog: vi.fn() }));

/** 用户截图里的两条（2026-12-24 上午，批次01 装包后；at 省成原时刻）。 */
const SCREENSHOT_ACTION_JSON = JSON.stringify({
  v: 1,
  direction: "none",
  kind: "tool",
  title: "安排下一批",
  entries: [
    {
      id: 28,
      at: 1766543000000,
      detail: "add_batch",
      summary: "安排下一批",
      content: "用户 2026-12-24 早原话「打包并复制到文件目录」……",
    },
  ],
});
const SCREENSHOT_MESSAGE_JSON = JSON.stringify({
  v: 1,
  direction: "to_executor",
  kind: "message",
  title: "给 Jishu Agent 发送了一条消息（第 42 步）",
  entries: [
    {
      id: 29,
      at: 1766543100000,
      detail: "dispatch",
      summary: "派活（第 42 步）",
      content: "【本步：打 v0.10.3 测试包……】",
    },
  ],
});
const SCREENSHOT_BLOCKS =
  "```" + INTERACTION_CARD_LANGUAGE + "\n" + SCREENSHOT_ACTION_JSON + "\n```\n\n"
  + "```" + INTERACTION_CARD_LANGUAGE + "\n" + SCREENSHOT_MESSAGE_JSON + "\n```";

const assistant = (text: string): Message =>
  ({ role: "assistant", content: [{ type: "text", text }], timestamp: 1 });
const user = (text: string): Message =>
  ({ role: "user", content: [{ type: "text", text }], timestamp: 0 });

/** 和方案卡同一个判法：画成 pre code 且带 jishu-interaction 语言标记的、或正文里露出
 *  卡片 JSON 字段的，都算露了原生 JSON。 */
const rawCardBlocks = (container: HTMLElement) =>
  [...container.querySelectorAll("pre code")].filter(
    (el) =>
      /(^|\s)language-jishu-interaction(\s|$)/.test(
        typeof el.className === "string" ? el.className : "",
      )
      || (el.textContent || "").includes('"direction":"to_executor"')
      || (el.textContent || "").includes('"direction":"none"'),
  );

/** 会话页的组件组合（外层 LeadActionStreamShield，里面是会话页自己的插件咨询上下文；
 *  往来卡片没有「详情取得到就不画」的分支——开着就画卡）。 */
function sessionPage(
  children: React.ReactNode,
  { live = true, interactionOn = true } = {},
) {
  return render(
    <LeadActionStreamShield live={live}>
      <BlockRenderersProvider
        enabled={new Set(interactionOn ? [COMMAND_CENTER_INTERACTION_PLUGIN_ID] : [])}
      >
        {children}
      </BlockRenderersProvider>
    </LeadActionStreamShield>,
  );
}

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

describe("回放路（MessageView）里的往来卡片块", () => {
  it("截图同款的两条 JSON 都画成往来卡片：不露原生 JSON（pre code 一处都不出）", () => {
    const { container } = sessionPage(
      <MessageView
        messages={[
          user("打包并复制到文件目录"),
          assistant(SCREENSHOT_BLOCKS),
        ]}
        flat
      />,
    );
    expect(rawCardBlocks(container)).toHaveLength(0);
    const cards = container.querySelectorAll("[data-interaction-card]");
    expect(cards).toHaveLength(2);
    expect(cards[0].getAttribute("data-interaction-card")).toBe("none");
    expect(cards[0].getAttribute("data-interaction-kind")).toBe("tool");
    expect(cards[1].getAttribute("data-interaction-card")).toBe("to_executor");
    // 折叠行照 JSON 里的 title 画（后端合成好的那句）。
    expect(container.textContent).toContain("安排下一批");
    expect(container.textContent).toContain("给 Jishu Agent 发送了一条消息（第 42 步）");
    // 折叠时不露条目全文。
    expect(container.querySelector("[data-interaction-entries]")).toBeNull();
    expect(container.textContent).not.toContain("【本步：打 v0.10.3 测试包");
  });

  it("点开看每一条的内容、右上角收起；失败的结果词也照夹具显示", () => {
    const failedCard = JSON.stringify({
      v: 1,
      direction: "to_executor",
      kind: "tool",
      title: "第 5 步：跳过 · 调度动作 · 失败：这一步是人停的，要继续请人点推进",
      entries: [
        {
          id: 9,
          at: 100,
          detail: "scheduling",
          summary: "第 5 步：跳过",
          content: "不要做了",
          resultState: "failed",
          resultNote: "这一步是人停的，要继续请人点推进",
        },
      ],
    });
    const { container } = sessionPage(
      <MessageView messages={[assistant("```" + INTERACTION_CARD_LANGUAGE + "\n" + failedCard + "\n```")]} flat />,
    );
    // 折叠行带描述与结果词（后端合成的新口径）。
    expect(container.textContent).toContain("第 5 步：跳过 · 调度动作 · 失败：这一步是人停的，要继续请人点推进");
    fireEvent.click(container.querySelector("[data-interaction-expand]") as HTMLElement);
    const entries = container.querySelector("[data-interaction-entries]") as HTMLElement;
    expect(entries).not.toBeNull();
    expect(entries.textContent).toContain("不要做了");
    const result = container.querySelector("[data-interaction-result='failed']");
    expect(result).toHaveTextContent("没有做成：这一步是人停的，要继续请人点推进");
    // 右上角收起。
    fireEvent.click(collapseButton(container));
    expect(container.querySelector("[data-interaction-entries]")).toBeNull();
  });

  it("插件关了（用户在插件中心关掉「往来卡片」）：照普通代码块画（开关真实生效）", () => {
    const { container } = sessionPage(
      <MessageView messages={[assistant(SCREENSHOT_BLOCKS)]} flat />,
      { interactionOn: false },
    );
    expect(rawCardBlocks(container)).toHaveLength(2);
    expect(container.querySelector("[data-interaction-card]")).toBeNull();
  });
});

// ── 直播路：同一份文字直播里也可能画到（就地重读把读回来的消息进了列表） ────────

const sessionId = "session-interaction-card-stream";
let frameSeq = 0;
const queued = new Map<number, FrameRequestCallback>();

function runFrames() {
  const due = [...queued.values()];
  queued.clear();
  for (const frame of due) frame(0);
}

beforeEach(() => {
  frameSeq = 0;
  queued.clear();
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    queued.set(++frameSeq, cb);
    return frameSeq;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    queued.delete(id);
  });
  streamStore.drop(sessionId);
  streamStore.flushNow();
});

afterEach(() => {
  streamStore.drop(sessionId);
  vi.unstubAllGlobals();
});

describe("直播路（StreamingMessage）里的往来卡片块", () => {
  it("同款夹具在直播里也画成卡片——回放与直播两路同构，不露原生 JSON", async () => {
    const { container } = sessionPage(<StreamingMessage sessionId={sessionId} />);
    await act(async () => {
      streamStore.push(sessionId, {
        session_id: sessionId,
        event_type: "text_delta",
        data: { kind: "text_delta", delta: "安排下一批。\n\n" + SCREENSHOT_BLOCKS },
      });
      runFrames();
    });
    expect(container.textContent).toContain("安排下一批。");
    expect(rawCardBlocks(container)).toHaveLength(0);
    expect(container.querySelectorAll("[data-interaction-card]")).toHaveLength(2);
    expect(container.querySelector("[data-interaction-entries]")).toBeNull();
  });

  it("插件关了：和回放同一副面孔——按普通代码块画（不做第二套判法）", async () => {
    const { container } = sessionPage(<StreamingMessage sessionId={sessionId} />, {
      interactionOn: false,
    });
    await act(async () => {
      streamStore.push(sessionId, {
        session_id: sessionId,
        event_type: "text_delta",
        data: { kind: "text_delta", delta: SCREENSHOT_BLOCKS },
      });
      runFrames();
    });
    expect(rawCardBlocks(container)).toHaveLength(2);
    expect(container.querySelector("[data-interaction-card]")).toBeNull();
  });
});

/** 收起按钮的取法（data-interaction-expand，aria-expanded 翻转）。 */
function collapseButton(container: HTMLElement): HTMLElement {
  const button = container.querySelector('[data-interaction-expand][aria-expanded="true"]');
  expect(button).not.toBeNull();
  return button as HTMLElement;
}
