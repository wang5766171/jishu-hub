/**
 * jishu-worktree —— 会话的 Worktree 模式里给智能体的工作树工具（v0.10.2 需求16 第二步，02 第 1.3 节）。
 *
 * 开了 Worktree 模式的会话里，建树 / 换树 / 删树都经这个工具走（jishu_worktree）：hub 把树建在项目的
 * `.jishu-hub/worktrees/` 下、认得每一棵（浮层里列出来）、清理和闸门都按它管。「进入」是**本回合结束后
 * 生效、下一回合起命令在新树里跑**——回话里会写明，本轮就要在树里干活的，命令前面带 `cd <树>`。
 *
 * 只在 hub 打了标记的进程里注册（环境变量 JISHU_WORKTREE_TOOL=1，`rust:agent_runtime::hub_context_envs`
 * 只给开了 Worktree 模式的会话带）。别的进程里本文件什么都不做——它部署在智能体扩展目录里，所有会话
 * 都会加载，包括还开着的旧版本应用的新会话；旧版的 hub 没有 worktree_action 这个命令，不能让它看到
 * 一个调不通的工具。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** 工具名（hub_invoke 桥的 `worktree_action`、每回合告知里指的都是它）。 */
export const WORKTREE_TOOL = "jishu_worktree";

/** hub 给开了 Worktree 模式的会话进程打的标记（`rust:agent_runtime::hub_context_envs`）。 */
export const WORKTREE_TOOL_ENV = "JISHU_WORKTREE_TOOL";

export default function worktreeExtension(pi: ExtensionAPI): void {
  if (process.env[WORKTREE_TOOL_ENV] !== "1") return;
  pi.registerTool({
    name: WORKTREE_TOOL,
    label: "工作树",
    description:
      "管理这个会话的工作树（会话开了 Worktree 模式时可用）。树都建在项目的 .jishu-hub/worktrees/ 下，" +
      "分支和工作树目录同名。一次调用做一件事：" +
      "create（建一棵新的；起名、选基点，建完还没进去）、" +
      "list（列这个会话名下的树：路径、分支、谁在用、脏不脏）、" +
      "enter（进到一棵里干活——本回合结束后生效，下一回合起命令才在新树里跑；本轮就要在它里面干活的，命令前面带 cd）、" +
      "delete（删一棵；里面有没提交的改动会拒绝）。" +
      "要改文件之前先建一棵并 enter，别在项目主目录里改；能并行的活可以派子代理、各占一棵树；做完合回主目录所在的分支。",
    parameters: Type.Object({
      action: Type.String({
        description: "create / list / enter / delete 之一",
      }),
      name: Type.Optional(
        Type.String({
          description:
            "create：树的名字（同时也是分支名）。不给就按 wt-<会话短号>-<序号> 顺序起；给了也会带上会话前缀（wt-<会话短号>-<名字>），谁的树归谁",
        }),
      ),
      base: Type.Optional(
        Type.String({
          description: "create：从哪条分支或哪个提交拉新分支（不给 = 主目录当前的 HEAD）",
        }),
      ),
      path: Type.Optional(
        Type.String({
          description: "enter / delete：那棵工作树的路径（create 的回话、list 的清单里都有）",
        }),
      ),
    }),
    // 执行签名同 jishu-lead-action（第 5 个参数是扩展上下文，带 ui 与 sessionManager）。
    execute: async (_toolCallId, args, _signal, _onUpdate, ctx) => {
      const payload = JSON.stringify({
        command: "worktree_action",
        params: {
          session_id: ctx.sessionManager.getSessionId(),
          cwd: process.cwd(),
          ...(args ?? {}),
        },
      });
      let text: string;
      try {
        const raw = await ctx.ui.select(`\x00hub_invoke:${payload}`, ["\x00ok"]);
        const parsed = JSON.parse(String(raw)) as { success?: boolean; data?: { message?: string }; error?: string };
        text = parsed?.success === true ? (parsed.data?.message ?? "做成了。") : `没有做成：${parsed?.error ?? "引擎没有回应"}`;
      } catch (error) {
        text = `没有做成：${error instanceof Error ? error.message : String(error)}`;
      }
      return { content: [{ type: "text" as const, text }] };
    },
  });
}
