/**
 * jishu-step-result —— 任务指挥台的执行者「上报步骤结果」的工具（2026-12-10 第四个测试包反馈第 5 条，
 * 用户：「怎么还有这种STEP_RESULT: done 、STEP_RESULT: blocked 明文输出结果的要求，应该是通过内部工具通信」；
 * 裁决：只有内置的 jishu agent 用内部工具上报步骤结果，其它智能体照旧在会话内容里明文上报）。
 *
 * 执行者做完一步：先用普通文字把做了什么、改了哪些文件、怎么验证的写给人看，再调用 jishu_step_result
 * 上报结果——status 填 done（本步骤已完成）或 blocked（无法继续、需要有人决定；reason 写清楚缺什么、
 * 要谁决定什么）。结果经 hub_invoke 桥交给引擎（rust:pi_rpc_runtime/hub_invoke.rs 的 step_result →
 * rust:command_center/service.rs 的 record_step_tool_result），引擎据此收场，不再要求回复的最后一行
 * 是 STEP_RESULT 行。
 *
 * 只在 hub 打了标记的进程里注册（环境变量 JISHU_STEP_RESULT_TOOL=1，rust:agent_runtime::hub_context_envs
 * 给项目目录里的会话带——任务步骤在项目里跑，主智能体工作目录不带；标记按目录给、不按智能体认，同主智能体
 * 「交动作」工具的标记）。这个文件只部署进声明了 STEP_RESULT_TOOL 能力位的通道（今天只有内置 jishu agent）
 * 的扩展目录，别家智能体的进程根本不装载它。执行者收到的指令里写哪种收尾方式，由 hub 按同一个能力位和
 * 这个扩展开没开决定（rust:command_center/service.rs 的 step_report）——用户关了这个扩展，指令里就不再
 * 叫它调这个工具。是不是任务步骤的会话、这一轮还在不在跑，由 hub 按会话号查，这里不判。
 *
 * 内置 jishu agent 在项目里的**普通对话**也看得到这个工具（标记是按进程给的，分不出哪一条会话是步骤）。
 * 所以两处措辞刻意收着：① 说明里写明「只有指令里叫你用这个工具时才调用」；② 说明里的收尾办法
 * （工具报错重试一次，仍不成就改在回复的最后一行单独成行写 STEP_RESULT）和给执行者的指令
 * （rust:command_center/prompts.rs）是同一句——两处同句同改，模型在哪一侧看到的都是同一种收尾方式。
 * 普通对话里误调了工具，hub 回一句「不需要上报」（不按报错处理），模型照常回答，不会走到收尾办法那一步。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** 工具名（rust:command_center/talk.rs 的 STEP_RESULT_TOOL、服务层的接收与测试都认它）。 */
export const STEP_RESULT_TOOL = "jishu_step_result";

/** hub 给内置 jishu agent 项目目录里的会话打的标记（rust:agent_runtime::hub_context_envs）。 */
export const STEP_RESULT_TOOL_ENV = "JISHU_STEP_RESULT_TOOL";

export default function stepResultExtension(pi: ExtensionAPI): void {
  if (process.env[STEP_RESULT_TOOL_ENV] !== "1") return;
  pi.registerTool({
    name: STEP_RESULT_TOOL,
    label: "上报步骤结果",
    description:
      "把一个任务步骤的执行结果上报给任务引擎（任务指挥台的步骤执行者专用）。只有收到的指令里叫你用 jishu_step_result 上报结果时才调用——" +
      "普通对话不是在执行任务步骤，不要调用。先用普通文字说明你做了什么、改了哪些文件、怎么验证的（这部分是给人看的），" +
      "再用这个工具上报结果，一次调用报一条：status 填 done（本步骤已完成）或 blocked（无法继续、需要有人决定，" +
      "reason 写清楚缺什么、要谁决定什么）。工具报错时重试一次；仍不成就改在回复的最后一行单独成行写 STEP_RESULT: done 或 STEP_RESULT: blocked — <原因>。",
    parameters: Type.Object({
      status: Type.String({ description: "结果：done（本步骤已完成）或 blocked（无法继续、需要有人决定）" }),
      reason: Type.Optional(Type.String({ description: "blocked 时必给：缺什么、要谁决定什么。done 时不填" })),
    }),
    // 执行签名同 plugin-invoke（第 5 个参数是扩展上下文，带 ui 与 sessionManager）。
    execute: async (_toolCallId, args, _signal, _onUpdate, ctx) => {
      const payload = JSON.stringify({
        command: "step_result",
        params: { session_id: ctx.sessionManager.getSessionId(), result: args ?? {} },
      });
      let text: string;
      try {
        const raw = await ctx.ui.select(`\x00hub_invoke:${payload}`, ["\x00ok"]);
        const parsed = JSON.parse(String(raw)) as { success?: boolean; data?: { message?: string }; error?: string };
        text = parsed?.success === true ? (parsed.data?.message ?? "已上报。") : `没有报上：${parsed?.error ?? "引擎没有回应"}`;
      } catch (error) {
        text = `没有报上：${error instanceof Error ? error.message : String(error)}`;
      }
      return { content: [{ type: "text" as const, text }] };
    },
  });
}
