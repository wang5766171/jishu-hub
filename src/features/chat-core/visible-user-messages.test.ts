/**
 * 前后端对账：哪些用户消息不该显示（D9，v0.10.1 需求6 评审修复）。
 *
 * 「哪些用户消息不该显示」这条规则有两份：会话页这份（`visible-user-messages.ts`）与聚合会话
 * 后端那份（`src-tauri/src/session_handoff/read.rs`）——聚合会话的下标体系靠两边一致。
 * 这里读共享样例 `visible-user-messages.fixture.json` 断言这份的结论；后端有一份对应用例读
 * 同一个文件。改规则时两份一起改、样例一起改，对不上就在这两处红灯。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ContentBlock, Message } from "@/types";
import { filterInvisibleUserMessages } from "./visible-user-messages";

const repoRoot = join(__dirname, "..", "..", "..");
const fixture = JSON.parse(
  readFileSync(join(repoRoot, "src", "features", "chat-core", "visible-user-messages.fixture.json"), "utf-8"),
) as {
  messages: { role: string; blocks: Array<{ type: string; text?: string; content?: string }> }[];
  visible: number[];
};

const toMessage = (entry: { role: string; blocks: Array<{ type: string; text?: string; content?: string }> }): Message => ({
  role: entry.role,
  timestamp: null,
  content: entry.blocks.map((block): ContentBlock => {
    if (block.type === "text") return { type: "text", text: block.text ?? "" };
    if (block.type === "tool_result") return { type: "tool_result", tool_use_id: "t", content: block.content ?? "" };
    throw new Error(`样例里不认识的块类型 ${String(block.type)}（两边的规则都要能构造它才对得上）`);
  }) as Message["content"],
});

describe("前后端对账：哪些用户消息不该显示（D9）", () => {
  it("同一份样例，会话页这份规则与后端 read.rs 的结论一致", () => {
    const messages = fixture.messages.map(toMessage);
    const kept = filterInvisibleUserMessages(messages);
    // filter 保留原对象的引用：按引用找回原下标，和样例里记的结论对。
    const visible: number[] = [];
    messages.forEach((message, index) => {
      if (kept.includes(message)) visible.push(index);
    });
    expect(visible).toEqual(fixture.visible);
  });
});
