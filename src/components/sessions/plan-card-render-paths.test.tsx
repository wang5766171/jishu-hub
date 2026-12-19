/**
 * 主会话里的方案卡片块（```jishu-plan）不露原始 JSON——直播与回放两条路都要有用例
 * （v0.10.2 派单：方案落地后消息中间有时出现一个深色代码框，里面是方案的原始 JSON）。
 *
 * 这种代码块不是模型写的——读分派者会话时数据层把最后一版落了地的方案换成这一条
 * （`rust:command_center/talk.rs` 的 `project_lead_engine_turns`）。同一份消息文字
 * 两个渲染者都可能画：回放（`message-view.tsx` 的 `TextBlock`）和直播
 * （`streaming-message.tsx` 的 `StreamingMessage`——就地重读把磁盘上的半截带回来、
 * 停止后的本地提交把读回来的那份进了列表，见 `streaming-code-block-override.tsx`
 * 头注释的既定约束：直播与回放必须同构，只挂一边另一边会按默认画法把不该露的块
 * 画出来）。
 *
 * 判法与 `message-view-lead-action.test.tsx` 同款：凡是画成 pre code 且带着
 * jishu-plan 语言标记（或正文里露出方案 JSON 的字段）的，都算「被当成普通代码块
 * 画了出来」。该画什么以 02 的设计为准：任务详情取得到就什么都不画（方案在
 * 输入框上方的胶囊里），取不到照旧画卡片——两边的判法是同一份（插件咨询点）。
 */
import i18n from "@/i18n";
import { act, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/types";
import { streamStore } from "@/hooks/use-stream-store";
import { MessageView } from "./message-view";
import { StreamingMessage } from "./streaming-message";
import { BlockRenderersProvider } from "@/features/session-kernel/plugins/mounts/use-block-renderers";
import {
  COMMAND_CENTER_PLAN_CARD_PLUGIN_ID,
  PLAN_CARD_LANGUAGE,
} from "@/features/session-kernel/plugins/builtin/command-center-plan-card";
import { LeadActionStreamShield } from "@/features/command-center/lead-action-stream";
import { LeadTaskContext } from "@/features/command-center/components/plan-card";

vi.mock("@/components/file-viewer", () => ({
  useFileViewer: () => ({ openViewer: vi.fn() }),
}));
vi.mock("@/lib/dev-log", () => ({ devLog: vi.fn() }));

/** 读会话时数据层合成的那一条（plan_adopted 记录 + `latest: true`，紧凑单行 JSON——截图里深色代码框的原文）。 */
const CARD_JSON =
  '{"adjusted":false,"batch_no":1,"handed":{"tool_call_id":"call-lead-1"},'
  + '"latest":true,"plan":{"title":"给登录页加验证码","steps":['
  + '{"id":"s1","title":"加验证码","instruction":"在登录页接入验证码","project":"D:/p","depends_on":[]}]}}';
const CARD_BLOCK = "```" + PLAN_CARD_LANGUAGE + "\n" + CARD_JSON + "\n```";

const assistant = (text: string): Message =>
  ({ role: "assistant", content: [{ type: "text", text }], timestamp: 1 });
const user = (text: string): Message =>
  ({ role: "user", content: [{ type: "text", text }], timestamp: 0 });

/** 和真机用例同一个判法（message-view-lead-action.test.tsx 的 rawActionBlocks）：画成 pre code
 *  且带 jishu-plan 语言标记的、或正文里露出方案 JSON 字段的，都算露了原始 JSON。 */
const rawPlanBlocks = (container: HTMLElement) =>
  [...container.querySelectorAll("pre code")].filter(
    (el) =>
      /(^|\s)language-jishu-plan(\s|$)/.test(typeof el.className === "string" ? el.className : "")
      || (el.textContent || "").includes('"latest":true')
      || (el.textContent || "").includes('"adjusted":false'),
  );

/** 主会话那一页的组件组合（`LeadConversation` 挂的：外层 LeadActionStreamShield，里面
 *  LeadTaskContext，再里面是会话页自己的插件咨询上下文）。detailReady = 任务详情取得到。 */
function leadPage(
  children: React.ReactNode,
  { live = true, planCardOn = true, detailReady = true } = {},
) {
  return render(
    <LeadActionStreamShield live={live}>
      <LeadTaskContext.Provider value={{ taskId: "task-1", taskStatus: "confirming", detailReady }}>
        <BlockRenderersProvider enabled={new Set(planCardOn ? [COMMAND_CENTER_PLAN_CARD_PLUGIN_ID] : [])}>
          {children}
        </BlockRenderersProvider>
      </LeadTaskContext.Provider>
    </LeadActionStreamShield>,
  );
}

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

describe("回放路（MessageView）里的方案卡片块", () => {
  it("任务详情取得到：这块什么都不画（方案在输入框上方的胶囊里），原始 JSON 不以代码框露出", () => {
    const { container } = leadPage(
      <MessageView
        messages={[user("给登录页加验证码"), assistant("好，我来出方案。"), assistant(CARD_BLOCK), assistant("等你确认后开始执行。")]}
        flat
      />,
    );
    expect(rawPlanBlocks(container)).toHaveLength(0);
    // 详情取得到：插件渲染件返回 null——卡片不出现（不是「画了个空卡」）。
    expect(container.querySelector("[data-plan-card]")).toBeNull();
  });

  it("任务详情取不到（不在指挥台里 / 任务已删）：照旧画卡片，也不露原始 JSON", () => {
    const { container } = leadPage(
      <MessageView
        messages={[user("给登录页加验证码"), assistant(CARD_BLOCK)]}
        flat
      />,
      { detailReady: false },
    );
    expect(rawPlanBlocks(container)).toHaveLength(0);
    expect(container.querySelector("[data-plan-card][data-plan-card-latest='true']")).not.toBeNull();
  });

  it("插件关了（用户在插件中心关掉「方案卡片」）：两边同一个判法——按普通代码块画（插件开关真实生效）", () => {
    const { container } = leadPage(
      <MessageView messages={[assistant(CARD_BLOCK)]} flat />,
      { planCardOn: false },
    );
    expect(rawPlanBlocks(container)).toHaveLength(1);
  });
});

// ── 直播路：同一份文字直播里也可能画到 ────────────────────────────────────
// （就地重读把磁盘上的半截带了回来、停止后的本地提交把读回来的那份进了列表——
//  两个渲染者可能先后画同一条文字；StreamingPre 也必须走插件咨询点。）

const sessionId = "session-plan-card-stream";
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

describe("直播路（StreamingMessage）里的方案卡片块", () => {
  it("任务详情取得到：交给会话插件——不露原始 JSON（pre code 一处都不出）", async () => {
    const { container } = leadPage(<StreamingMessage sessionId={sessionId} />);
    await act(async () => {
      streamStore.push(sessionId, {
        session_id: sessionId,
        event_type: "text_delta",
        data: {
          kind: "text_delta",
          delta: "好，我来出方案。\n\n" + CARD_BLOCK + "\n\n等你确认后开始执行。",
        },
      });
      runFrames();
    });
    // 正文照常画全（块被接管不吞掉前后的文字）。
    expect(container.textContent).toContain("等你确认后开始执行。");
    expect(rawPlanBlocks(container)).toHaveLength(0);
    expect(container.querySelector("[data-plan-card]")).toBeNull();
  });

  it("任务详情取不到：照回放同一个判法——画卡片，不露原始 JSON", async () => {
    const { container } = leadPage(<StreamingMessage sessionId={sessionId} />, { detailReady: false });
    await act(async () => {
      streamStore.push(sessionId, {
        session_id: sessionId,
        event_type: "text_delta",
        data: { kind: "text_delta", delta: CARD_BLOCK },
      });
      runFrames();
    });
    expect(rawPlanBlocks(container)).toHaveLength(0);
    expect(container.querySelector("[data-plan-card][data-plan-card-latest='true']")).not.toBeNull();
  });

  it("插件关了：和回放同一副面孔——按普通代码块画（不做第二套判法）", async () => {
    const { container } = leadPage(<StreamingMessage sessionId={sessionId} />, { planCardOn: false });
    await act(async () => {
      streamStore.push(sessionId, {
        session_id: sessionId,
        event_type: "text_delta",
        data: { kind: "text_delta", delta: CARD_BLOCK },
      });
      runFrames();
    });
    expect(rawPlanBlocks(container)).toHaveLength(1);
  });
});

describe("两路同构：同一个 jishu-plan 块画出来一样", () => {
  it("详情取得到：两边都是什么都不画（不留代码块外壳孤零零的复制按钮）", async () => {
    // 回放：读回来的消息里带着卡片那一条。
    const replay = leadPage(
      <MessageView
        messages={[user("给登录页加验证码"), assistant(CARD_BLOCK), assistant("等你确认后开始执行。")]}
        flat
      />,
    );
    // 直播：同一条文字在直播里画（就地重读带回来的那份、本地提交进了列表的，都是这一条）。
    const streaming = leadPage(<StreamingMessage sessionId={sessionId} />);
    await act(async () => {
      streamStore.push(sessionId, {
        session_id: sessionId,
        event_type: "text_delta",
        data: { kind: "text_delta", delta: "好，我来出方案。\n\n" + CARD_BLOCK },
      });
      runFrames();
    });
    for (const view of [replay, streaming]) {
      expect(rawPlanBlocks(view.container), "原始 JSON 不以代码框露出").toHaveLength(0);
      expect(view.container.querySelector("[data-plan-card]"), "方案在胶囊里，块上不画卡").toBeNull();
      // 「什么都不画」是真的什么都不画——不把外壳（右下角复制按钮）孤零零留在原地。
      expect(view.container.querySelector("[data-code-block-shell]")).toBeNull();
    }
  });

  it("详情取不到：两边都照旧画卡片", async () => {
    const replay = leadPage(<MessageView messages={[assistant(CARD_BLOCK)]} flat />, { detailReady: false });
    const streaming = leadPage(<StreamingMessage sessionId={sessionId} />, { detailReady: false });
    await act(async () => {
      streamStore.push(sessionId, {
        session_id: sessionId,
        event_type: "text_delta",
        data: { kind: "text_delta", delta: CARD_BLOCK },
      });
      runFrames();
    });
    for (const view of [replay, streaming]) {
      expect(rawPlanBlocks(view.container)).toHaveLength(0);
      expect(view.container.querySelector("[data-plan-card][data-plan-card-latest='true']")).not.toBeNull();
    }
  });
});