/**
 * 给插件看的数据面投影（chat-page 的 ctxMessages 主体；抽成纯函数是
 * v0.10.1 评审·域外发现 3 的整改）：守的是投影的形状——认识的块一一照搬；
 * **四类提示（notice）不进插件上下文**：插件契约（PluginBlock）里没有能表达
 * 「提示」的块类型，投影成别的都是伪造——此前它落进 default 成了空文本块，
 * 统计 / 导出类插件看到的是一块空话。
 */
import { describe, expect, it } from "vitest";
import { buildPluginMessages, type ProjectableBlock } from "./build-plugin-messages";

const msg = (role: string, blocks: ProjectableBlock[]) => ({ role, content: blocks });

describe("buildPluginMessages：消息块投影成给插件看的消息", () => {
  it("认识的块一一照搬：text / thinking / tool_use / tool_result / interaction / phase_divider", () => {
    const [out] = buildPluginMessages([
      msg("assistant", [
        { type: "text", text: "正文" },
        { type: "thinking", thinking: "思考" },
        { type: "tool_use", id: "t1", name: "read_file", input: { path: "a.md" } },
        { type: "tool_result", tool_use_id: "t1", content: "文本结果", is_error: true, details: { tasks: [] } },
        { type: "tool_result", tool_use_id: "t2", content: { raw: 1 } },
        {
          type: "interaction",
          prompt: "要继续吗",
          options: [{ option_id: "yes", label: "继续", description: "接着干" }],
          answer: "yes",
        },
        { type: "phase_divider", phase: "compaction", title: "上下文压缩中…" },
      ]),
    ]);
    expect(out?.role).toBe("assistant");
    expect(out?.blocks).toEqual([
      { type: "text", text: "正文" },
      { type: "thinking", thinking: "思考" },
      { type: "tool_use", id: "t1", text: "read_file", input: { path: "a.md" } },
      { type: "tool_result", id: "t1", output: "文本结果", isError: true, details: { tasks: [] } },
      { type: "tool_result", id: "t2", output: '{"raw":1}', isError: false },
      { type: "interaction", text: "要继续吗", options: [{ id: "yes", label: "继续" }], answer: "yes" },
      { type: "phase_divider", text: "compaction" },
    ]);
  });

  it("tool_use 的 input 不是对象时给 {}；tool_result 的 details 不是对象就不带", () => {
    const [out] = buildPluginMessages([
      msg("assistant", [
        { type: "tool_use", id: "t3", name: "run", input: "not-an-object" },
        { type: "tool_result", tool_use_id: "t3", content: [1, 2], details: "no" },
      ]),
    ]);
    expect(out?.blocks).toEqual([
      { type: "tool_use", id: "t3", text: "run", input: {} },
      { type: "tool_result", id: "t3", output: "[1,2]", isError: false },
    ]);
  });

  it("四类提示（notice）不进插件上下文：不投影成任何块，前后的块照旧", () => {
    const [out] = buildPluginMessages([
      msg("assistant", [
        { type: "text", text: "正文" },
        { type: "notice", notice: { kind: "cache_miss", tokens: 2, cost: 0.1 } },
        { type: "text", text: "后续" },
      ]),
    ]);
    expect(out?.blocks).toEqual([{ type: "text", text: "正文" }, { type: "text", text: "后续" }]);
  });

  it("多条消息各投影各的：role 原样、块的顺序不变", () => {
    const out = buildPluginMessages([
      msg("user", [{ type: "text", text: "问题" }]),
      msg("assistant", [{ type: "text", text: "答案" }]),
    ]);
    expect(out).toEqual([
      { role: "user", blocks: [{ type: "text", text: "问题" }] },
      { role: "assistant", blocks: [{ type: "text", text: "答案" }] },
    ]);
  });
});
