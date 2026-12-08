/**
 * v0.10.1 需求1 D11 甲：四类提示在会话里怎么画——三个渲染点（流式气泡 / 回放的 MessageView / 任务面板
 * 那套 renderContentBlock）画的是同一行小字；回放时挂在哪条消息上就画在哪条下面（重启后还在）。
 * 消息的形状照后端真样本用例钉住的结构（pi_session 的 real_session_file_attaches_notices_to_their_messages），
 * 数字是真引擎录下来的那几次（探针 notices 场景）。
 */
import { beforeAll, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { streamStore } from "@/hooks/use-stream-store";
import type { StreamChunk } from "@/types";
import { renderContentBlock } from "./conversation-content";
import { MessageView } from "./message-view";
import { StreamingMessage } from "./streaming-message";

const SID = "session-notice-line";

function chunk(data: StreamChunk["data"]): StreamChunk {
  return { session_id: SID, event_type: data.kind, data };
}

/** 真会话文件读出来后的样子（去掉系统消息和没提示的那几条）。 */
const REPLAY = [
  { role: "user", content: [{ type: "text", text: "你好" }] },
  {
    role: "assistant",
    content: [
      { type: "text", text: "第一轮的回答" },
      // 两次连着的保温合成了一条
      { type: "notice", notice: { kind: "cache_warming", cost: 0.1002 } },
    ],
  },
  { role: "user", content: [{ type: "text", text: "换个模型再来一段" }] },
  {
    role: "assistant",
    content: [
      { type: "text", text: "第四轮的回答" },
      { type: "notice", notice: { kind: "cache_miss", tokens: 50_000, cost: 5, model_changed: true } },
    ],
  },
  {
    role: "assistant",
    content: [
      { type: "phase_divider", phase: "compaction", title: "上下文已压缩" },
      { type: "notice", notice: { kind: "compaction_cost", tokens: 40_024, cost: 4.0024 } },
    ],
  },
];

describe("四类提示在会话里怎么画（v0.10.1 需求1 D11 甲）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  it("直播：回复下面一行小字，写着是什么、多少", () => {
    streamStore.drop(SID);
    streamStore.start(SID, "你好");
    streamStore.push(SID, chunk({ kind: "text_delta", delta: "这一轮的回答" }));
    streamStore.push(
      SID,
      chunk({
        kind: "notice",
        notice: { kind: "cache_miss", tokens: 50_000, cost: 4.95, idle_ms: 1_215, model_changed: false },
      }),
    );
    const live = render(<StreamingMessage sessionId={SID} />);
    const line = live.container.querySelector('[data-notice="cache_miss"]');
    expect(line?.textContent).toBe("缓存未命中：50.0k 个 token 重新计费（约 $4.95）");
    live.unmount();
    streamStore.drop(SID);
  });

  it("直播：手动压缩——「已压缩」分隔线下面跟着这一行", () => {
    streamStore.drop(SID);
    streamStore.pushTracked(SID, chunk({ kind: "phase_divider", phase: "compaction", title: "上下文压缩中…" }));
    streamStore.push(SID, chunk({ kind: "phase_divider", phase: "compaction", title: "上下文已压缩" }));
    streamStore.push(SID, chunk({ kind: "notice", notice: { kind: "compaction_cost", tokens: 40_024, cost: 4.0024 } }));
    const live = render(<StreamingMessage sessionId={SID} />);
    expect(live.container.textContent).toContain("上下文已压缩");
    const line = live.container.querySelector('[data-notice="compaction_cost"]');
    expect(line?.textContent).toBe("压缩：计费 40.0k 个 token（约 $4.00）");
    live.unmount();
    streamStore.drop(SID);
  });

  it("回放：挂在哪条消息上就画在哪条下面——回复后面、分隔线下面", () => {
    render(<MessageView messages={REPLAY as never} sessionId="s1" flat />);
    const warmed = screen.getByText("缓存已保温：$0.1002");
    expect(warmed).toHaveAttribute("data-notice", "cache_warming");
    const miss = screen.getByText("切换模型后缓存未命中：50.0k 个 token 重新计费（约 $5.00）");
    expect(miss).toHaveAttribute("data-notice", "cache_miss");
    const divider = screen.getByText("上下文已压缩");
    const cost = screen.getByText("压缩：计费 40.0k 个 token（约 $4.00）");
    // 花费排在分隔线后面
    expect(divider.compareDocumentPosition(cost) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();
  });

  it("不用负边距往分隔线那边凑（回放时每一块包在 overflow-hidden 的格子里，负边距会裁掉半截）", () => {
    render(<MessageView messages={REPLAY as never} sessionId="s1" flat />);
    const cost = screen.getByText("压缩：计费 40.0k 个 token（约 $4.00）");
    expect(cost.className).not.toMatch(/(?:^|\s)-m[tlbrxy]?-/);
    cleanup();
  });

  it("任务面板那套渲染（renderContentBlock）画的也是这一行", () => {
    const { container } = render(
      <>
        {renderContentBlock({
          type: "notice",
          notice: { kind: "reasoning_drop", tokens: 1, provider: "OpenAI", noun: ["reasoning item", "reasoning items"] },
        })}
      </>,
    );
    expect(container.textContent).toBe("OpenAI 没把 1 段推理送回模型");
  });

  it("英文界面下同一行说英文", async () => {
    await i18n.changeLanguage("en");
    render(<MessageView messages={REPLAY as never} sessionId="s1" flat />);
    expect(screen.getByText("Cache warmed: $0.1002")).toBeTruthy();
    expect(screen.getByText("Cache miss after model switch: 50.0k tokens re-billed (~$5.00)")).toBeTruthy();
    expect(screen.getByText("Compaction: 40.0k tokens billed (~$4.00)")).toBeTruthy();
    cleanup();
    await i18n.changeLanguage("zh");
  });
});
