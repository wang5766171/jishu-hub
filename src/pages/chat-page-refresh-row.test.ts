/**
 * 单行「刷新会话」只换这一行的消息，不动它的最后活跃时间。
 *
 * 最后活跃时间决定这一行排在哪个分区。右键「刷新会话」只是把磁盘上的消息重新读一遍，不是一次对话——
 * 把最后活跃时间写成「现在」，几周前的旧会话刷新一下就会挪进「今天」。行为由场景包 req10-live 的 RQ10-2
 * 在真实应用上验（挑一条不在「今天」的会话刷新，看它留在原分区）；这里守的是实现：刷新那条路上不许
 * 再出现给 last_active 赋值。
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const source = fs.readFileSync(path.resolve(__dirname, "chat-page.tsx"), "utf-8").replace(/\r\n/g, "\n");

describe("单行「刷新会话」不打扰分区", () => {
  it("handleRefreshSession 只给这一行补消息，不写 last_active", () => {
    const start = source.indexOf("const handleRefreshSession = useCallback(");
    expect(start, "找不到 handleRefreshSession").toBeGreaterThan(-1);
    const body = source.slice(start, source.indexOf("\n  const handleFloatSession", start));
    expect(body).toContain("patchSessionRow(sessionId, { messages: visibleMessages })");
    expect(body).not.toMatch(/last_active/);
  });
});
