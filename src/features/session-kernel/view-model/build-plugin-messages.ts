/**
 * 给插件看的数据面投影（chat-page 的 ctxMessages 主体）：把会话消息的消息块映射成插件契约
 * （plugins/types.ts 的 PluginBlock）认识的形状。之前这段 switch 内联在页面装配层里；抽到
 * view-model 是 v0.10.1 评审·域外发现 3 的整改——投影是纯数据重组，归视图模型层，也好单测。
 *
 * 四类提示（notice）不进插件上下文：插件契约里没有能表达「提示」的块类型，投影成文本就是伪造——
 * 此前它落进 default 成了一个空文本块，统计 / 导出类插件看到的是一块空话。提示的展示归会话本体
 * （SessionNoticeLine）；要不要给插件另立契约，等有真实消费者再说。
 */

import type { PluginBlock, PluginMessage } from "../plugins/types";

/**
 * 投影认得的输入块。按结构取用——和 `@/types` 的 ContentBlock 天然兼容（每条变体都是它的结构
 * 子集，会话消息可以直传）：内核不引页面目录（§8.1 新增代码不得加重反向依赖），类型权威按 §8.4
 * 也应在内核。两边形状漂了会在调用点的类型检查上现形，跟着这里补映射即可。
 */
export type ProjectableBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: unknown; is_error?: boolean; details?: unknown }
  | {
      type: "interaction";
      prompt: string;
      options?: Array<{ option_id: string; label: string; description?: string | null }>;
      answer: string;
    }
  | { type: "phase_divider"; phase: string; title: string }
  | { type: "notice"; notice: unknown };

/** 一条会话消息投影成给插件看的一条（role 原样，块按 buildPluginBlocks 映射）。 */
export function buildPluginMessages(
  msgs: ReadonlyArray<{ role: string; content: ReadonlyArray<ProjectableBlock> }>,
): PluginMessage[] {
  return msgs.map((msg) => ({ role: msg.role, blocks: buildPluginBlocks(msg.content) }));
}

/** 消息块的投影：认识的块一一照搬；不认识的块跳过（不伪造空文本块）。 */
export function buildPluginBlocks(blocks: ReadonlyArray<ProjectableBlock>): PluginBlock[] {
  return blocks.flatMap((block): PluginBlock[] => {
    switch (block.type) {
      case "text":
        return [{ type: "text", text: block.text }];
      case "thinking":
        return [{ type: "thinking", thinking: block.thinking }];
      case "tool_use":
        return [
          {
            type: "tool_use",
            id: block.id,
            text: block.name,
            input:
              typeof block.input === "object" && block.input !== null
                ? (block.input as Record<string, unknown>)
                : {},
          },
        ];
      case "tool_result":
        return [
          {
            type: "tool_result",
            id: block.tool_use_id,
            output:
              typeof block.content === "string" ? block.content : JSON.stringify(block.content),
            isError: block.is_error ?? false,
            // 需求12：结构化 details 透传（rpiv-todo 全量任务快照等）——待办看板插件消费。
            details:
              block.details && typeof block.details === "object"
                ? (block.details as Record<string, unknown>)
                : undefined,
          },
        ];
      case "interaction":
        return [
          {
            type: "interaction",
            text: block.prompt,
            options: (block.options ?? []).map((o) => ({
              id: o.option_id,
              label: o.label,
            })),
            answer: block.answer ?? undefined,
          },
        ];
      case "phase_divider":
        return [{ type: "phase_divider", text: block.phase }];
      case "notice":
        // 四类提示没有能如实投影的契约块：跳过，不投影成空文本块（空块只会污染统计 / 导出）。
        return [];
      default:
        // 不认识的块同样跳过：宁可少一块，也不给插件一块空话；契约扩了类型在这里跟着映射。
        return [];
    }
  });
}
