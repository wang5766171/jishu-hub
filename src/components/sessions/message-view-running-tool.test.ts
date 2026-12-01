/**
 * 回放里「还没有结果的工具调用」——v0.10.0（2026-12-01 公司实测「任务中的步骤会自己停……会话已经
 * 结束了，实际也没有完成」）。步骤会话是引擎在后台发起的，人点进去时它发出的两条命令一直没返回：
 * 磁盘上最后一条助手消息里挂着两条没有结果的调用。原先一律按成功摆出来，看不出它们还挂着——
 * 页面看着像执行者自己停了。回合在进行中时按「运行中」呈现；回合不在跑时口径不变。
 */
import { describe, expect, it } from "vitest";

import type { Message } from "@/types";
import { buildRenderItemsForMessages } from "./message-view";

type ResultMap = Map<string, { output: string; details?: Record<string, unknown> }>;

const toolUse = (id: string): Message => ({
  role: "assistant",
  timestamp: null,
  content: [{ type: "tool_use", id, name: "bash", input: { command: "mvn test" } }],
});
const toolResult = (id: string, isError = false): Message => ({
  role: "user",
  timestamp: null,
  content: [{ type: "tool_result", tool_use_id: id, content: isError ? "BUILD FAILURE" : "ok", is_error: isError }],
});
const toolCalls = (item: ReturnType<typeof buildRenderItemsForMessages>[number]) =>
  item.kind === "tool-group" ? item.calls : [];

describe("回放里还没有结果的工具调用", () => {
  it("回合在进行中：按「运行中」呈现", () => {
    const [item] = buildRenderItemsForMessages([toolUse("call-1")], [0], new Map(), new Set(), true);
    expect(toolCalls(item)[0]).toMatchObject({ status: "running", output: undefined });
  });

  it("回合不在跑：口径不变（照旧按成功，不改旧会话的呈现）", () => {
    const [legacy] = buildRenderItemsForMessages([toolUse("call-1")], [0], new Map(), new Set());
    expect(toolCalls(legacy)[0].status).toBe("success");
    const [explicitOff] = buildRenderItemsForMessages([toolUse("call-1")], [0], new Map(), new Set(), false);
    expect(toolCalls(explicitOff)[0].status).toBe("success");
  });

  it("已有结果的调用不受影响：成功照旧成功、失败照旧失败", () => {
    const messages = [toolUse("call-ok"), toolUse("call-bad"), toolResult("call-ok"), toolResult("call-bad", true)];
    const results: ResultMap = new Map([
      ["call-ok", { output: "ok" }],
      ["call-bad", { output: "BUILD FAILURE" }],
    ]);
    // 两条调用在助手行（第 0、1 条消息），结果在其后的用户行里
    const [item] = buildRenderItemsForMessages(messages, [0, 1], results, new Set(["call-bad"]), true);
    expect(toolCalls(item).map((call) => call.status)).toEqual(["success", "error"]);
  });

  it("同一轮里：跑完的有结果、没跑完的没有——只有后者按「运行中」", () => {
    const messages = [
      { ...toolUse("call-done"), content: [
        ...toolUse("call-done").content,
        { type: "tool_use" as const, id: "call-hung", name: "bash", input: { command: "curl admin/api" } },
      ] } as Message,
      toolResult("call-done"),
    ];
    const results: ResultMap = new Map([["call-done", { output: "ok" }]]);
    const [item] = buildRenderItemsForMessages(messages, [0], results, new Set(), true);
    expect(toolCalls(item).map((call) => [call.id ?? "", call.status])).toEqual([
      ["call-done", "success"],
      ["call-hung", "running"],
    ]);
  });
});
