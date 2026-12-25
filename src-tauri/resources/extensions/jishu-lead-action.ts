/**
 * jishu-lead-action —— 任务指挥台的主智能体「交动作」的工具（v0.10.0 需求2，装包后产物中心里多出
 * `…/command-center/dispatcher/nul` 的处置；用户 2026-12-05 选定「给它一个交动作的工具」）。
 *
 * 来由：以前主智能体要让引擎做事，是在回复的最后写一个 ```jishu-action 代码块。带着工具的模型会把
 * 「输出一个代码块，语言标记写 jishu-action」执行成调用写文件的工具——把动作 JSON 写进名叫
 * `jishu-action` / `nul` 的文件，或者往 `nul` 写一个占位内容（12-05 实测旧说明 46 次里 8 次；改了说明
 * 仍有约 3%）。它想用工具交，就给它一个对的工具：调用 `jishu_action`，动作经 hub_invoke 桥交给引擎
 * （`rust:pi_rpc_runtime/hub_invoke.rs` 的 `lead_action`），不再要求它在回复里写代码块。
 *
 * 只在 hub 打了标记的进程里注册（环境变量 JISHU_LEAD_ACTION_TOOL=1，`rust:agent_runtime::hub_context_envs`
 * 只给主智能体工作目录里的会话带）。别的进程里本文件什么都不做——它部署在智能体扩展目录里，所有会话
 * 都会加载，包括还开着的旧版本应用的新会话；旧版的 hub 没有 lead_action 这个命令，不能让它的主智能体
 * 看到一个调不通的工具。是不是这个任务的主智能体会话、动作认不认得，由 hub 按会话号查，这里不判。
 *
 * v0.10.2 需求15 批次02：九个调度动作（look / continue / hold / release / skip / retry / move /
 * add_step / edit_step）按 `JISHU_LEAD_ACTIONS=2` 出两版说明和参数（见 [`LEAD_ACTIONS_ENV`]）——
 * 只在支持新动作的 hub 拉起的进程里出现，旧 hub 看到的和旧版一字不差。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** 工具名（`rust:command_center/talk.rs` 的 `LEAD_ACTION_TOOL`、读会话时的投影、测试都认它）。 */
export const LEAD_ACTION_TOOL = "jishu_action";

/** hub 给主智能体工作目录里的会话打的标记（`rust:agent_runtime::hub_context_envs`）。 */
export const LEAD_ACTION_TOOL_ENV = "JISHU_LEAD_ACTION_TOOL";

/**
 * hub 给主智能体进程的「九个调度动作」版本开关（v0.10.2 需求15 批次02，`rust:agent_runtime::hub_context_envs`
 * 只在支持新动作的 hub 拉起的主智能体工作目录进程里设成 2）。九种动作只在 =2 时写进说明和参数：
 * 还开着的旧版本应用的主智能体进程不带它，看到的说明、能交的参数和旧版完全一样——旧引擎解析不了这九种，
 * 给了它只会照着交、交了报错。不设 = 只认 plan / instruct / replan / add_batch。
 */
export const LEAD_ACTIONS_ENV = "JISHU_LEAD_ACTIONS";

/**
 * hub 给主智能体进程的「tag 动作」开关（v0.10.3 需求3 批次04，`rust:agent_runtime::hub_context_envs`
 * 只在支持给智能体贴标签的 hub 拉起的主智能体工作目录进程里设成 1）。tag 是 v0.10.3 需求1 的动作
 * （话术 `task-talk-executors` 教过「交一个 type 为 "tag" 的动作」、引擎解析与落账都在），但参数表
 * 一直没暴露它——话术说的、工具给不了。开关不并进 `LEAD_ACTIONS_ENV`：那个 =2 在还开着的 v0.10.2
 * 应用上也设，而它的引擎不认 tag（「不能让旧版看到调不通的工具」同门口径）。生产上 hub 两个开关
 * 一起设，本文件的参数表按各自开关拼。
 */
export const LEAD_TAG_ENV = "JISHU_LEAD_TAG";

export default function leadActionExtension(pi: ExtensionAPI): void {
  if (process.env[LEAD_ACTION_TOOL_ENV] !== "1") return;
  const scheduling = process.env[LEAD_ACTIONS_ENV] === "2";
  const tagging = process.env[LEAD_TAG_ENV] === "1";
  pi.registerTool({
    name: LEAD_ACTION_TOOL,
    label: "交给引擎的动作",
    description:
      "把一件事交给任务引擎去做（任务指挥台的主智能体专用）。先用普通文字把你的判断写给用户看，再用这个工具交动作；" +
      "不要把动作写进文件，也不要在回复里输出 jishu-action 代码块。一次调用交一个动作：" +
      "plan（任务还没有方案时：验收标准 + 完整方案一次交齐，带 acceptance、title、steps；" +
      "用户选了「不填」时 acceptance 给空字符串）、" +
      "instruct（给某一步补一句话，step 写步骤序号或方案里的步骤 id）、" +
      "replan（调整还没开始的步骤、增删步骤、改依赖）、add_batch（给当前任务安排下一批）" +
      (scheduling
        ? "、" +
          "look（看一步或整个任务的现状：状态、最近在干什么、执行者最近说的话；先看再动手）" +
          "、continue（让停着的这一步接着跑，可以带一句话；想让某一步的执行者接着做，或者给它带一句话——包括这一步已经做完、要它再补一件事：用 continue，把那句话写进 text；这件事不需要新增步骤或批次）" +
          "、hold（先放一放：暂缓这一步，轮到它也不开跑）" +
          "、release（放出来：回到排队中）" +
          "、skip（不做这一步：跳过）" +
          "、retry（重跑这一步：清掉重来，接着原来的会话）" +
          "、move（调顺序：挪到某一步的前面 / 后面）" +
          "、add_step（加一步：不带 after_step 接在最后；写 session 沿用某一步的会话）" +
          "、edit_step（改一步：只改给的字段）" +
          (tagging ? "、tag（给智能体贴标签：agent 写智能体 id、tag 写标签名）" : "") +
          "。小的调度用这些当场做、当场回执；改任务方向、大批重排照旧走 replan。"
        : "。"),
    parameters: Type.Object({
      // type 不设必填：只带 acceptance 就是 plan、只带 step 和 text 就是 instruct、只带 title 和 steps
      // 也是 plan，hub 那边会补上类型（`rust:command_center/talk.rs` 的 normalize_lead_tool_action）。
      // 12-05 实机 12 次里 1 次它漏了 type，必填时参数校验直接把它挡回去、它得再交一遍。
      type: Type.Optional(
        Type.String({
          description: scheduling
            ? `动作类型：plan / instruct / replan / add_batch / look / continue / hold / release / skip / retry / move / add_step / edit_step${
                tagging ? " / tag" : ""
              } 之一（只带 acceptance、只带 step 和 text、或只带 title 和 steps 时可以不写；replan、add_batch${
                tagging ? "、tag" : ""
              }和九个调度动作要写明）`
            : "动作类型：plan / instruct / replan / add_batch 之一（只带 acceptance、只带 step 和 text、或只带 title 和 steps 时可以不写；replan 和 add_batch 要写明）",
        }),
      ),
      acceptance: Type.Optional(Type.String({ description: "plan：你定的验收标准（用户选了「不填」就给空字符串）" })),
      title: Type.Optional(
        Type.String({
          description:
            "plan：这份方案的标题（任务的标题会换成它）；add_step：新步骤的标题；edit_step：这一步改成的新标题",
        }),
      ),
      steps: Type.Optional(Type.Array(
        Type.Object({
          id: Type.Optional(Type.String({ description: "步骤 id（这份方案里唯一；不填按顺序补 s1、s2…）" })),
          title: Type.Optional(Type.String({ description: "这一步的标题" })),
          instruction: Type.String({ description: "这一步要执行者做什么（必填，写清楚做到什么程度）" }),
          project: Type.Optional(Type.String({ description: "在哪一个项目里做（可用项目清单里的，或本机存在的目录的完整路径）" })),
          depends_on: Type.Optional(Type.Array(Type.String(), { description: "依赖的步骤 id（这一步要等它们做完）" })),
          agent: Type.Optional(Type.String({ description: "这一步用哪个智能体（可用智能体清单里的；不填用默认）" })),
          // v0.10.2 需求16：开了 Worktree 模式的任务，每一步的工作树标注。旧 hub 的引擎对步骤里
          // 多出来的字段不报错（serde 默认忽略），旧扩展配新 hub / 新扩展配旧 hub 都不炸。
          worktree: Type.Optional(
            Type.String({
              description:
                "这一步的工作树（任务开了 Worktree 模式才认）：不写或 \"own\" = 独占一棵；" +
                "\"share:<名字>\" = 和同名的步骤共用一棵；\"\" = 不用工作树、直接在项目目录里做" +
                "（只给确实该在主检出做的那一步用，比如最后的集成与合并）",
            }),
          ),
          // 下面五个字段话术都教过、引擎的 PlanStep（reply_parse.rs）也收得下，参数表一直没声明——
          // 方案经工具一次交齐时它们就被吞了（v0.10.3 需求3 批次04 对照表 #2 ~ #4；批次02 只修了
          // 回复侧）。描述逐字对齐 split-rules 规则6 / 7 与 task-agents 的口径。
          session: Type.Optional(
            Type.String({
              description:
                "沿用某一步的会话：写那一步的序号，或本方案里已有步骤的 id；写 \"new\" 或不写 = 新会话。" +
                "只有接着前面做、且不换执行者的步骤才写；沿用要求同一个项目、同一个执行者、那一步不在跑",
            }),
          ),
          provider: Type.Optional(
            Type.String({
              description:
                "用户点名这一步用哪个服务商（provider）——与 model 成对写；没点名的步骤不要写（照任务的模型跑）；" +
                "只写一半、或写了那家执行者没有的模型，整份方案会被退回",
            }),
          ),
          model: Type.Optional(
            Type.String({
              description:
                "用户点名这一步用哪个模型（模型 id）——与 provider 成对写；没点名的步骤不要写（照任务的模型跑）；" +
                "只写一半、或写了那家执行者没有的模型，整份方案会被退回",
            }),
          ),
          role: Type.Optional(
            Type.String({
              description:
                "这一步担的角色（【执行者推荐】里的角色名）——照用户点名或「以后都找谁」配的才写；没把握就不写（引擎按推荐记）",
            }),
          ),
          agent_source: Type.Optional(
            Type.String({
              description:
                "这次分派怎么定的：\"named\" 你点名的 / \"previous\" 按你以前说的 / \"recommended\" 按推荐的；没把握就不写",
            }),
          ),
        }),
        { description: "plan：方案的步骤（带了它引擎就当场校验落地，不再请你出方案；每一步必须带 instruction）" },
      )),
      step: Type.Optional(
        Type.String({
          description: scheduling
            ? "instruct / continue / hold / release / skip / retry / move / edit_step：步骤序号，或方案里的步骤 id"
            : "instruct：步骤序号，或方案里的步骤 id",
        }),
      ),
      text: Type.Optional(
        Type.String({
          description: scheduling
            ? "instruct / continue：给这一步执行者补的一句话 / 让停着的这一步接着跑时捎的话"
            : "instruct：给这一步执行者补的一句话",
        }),
      ),
      instruction: Type.Optional(
        Type.String({
          description: scheduling
            ? "replan / add_batch / add_step / edit_step：怎么调整还没开始的步骤 / 这一批要做什么 / 新步骤要执行者做什么 / 这一步改成做什么"
            : "replan / add_batch：怎么调整还没开始的步骤 / 这一批要做什么",
        }),
      ),
      // 下面这些字段只有开了九个调度动作的 hub（JISHU_LEAD_ACTIONS=2）才给——旧 hub 的引擎解析不了它们，
      // 参数里出现只会让它照着交、交了报错。不设开关时参数表和旧版一字不差。
      ...(scheduling
        ? {
            direction: Type.Optional(
              Type.String({ description: "move：up（往前挪一位）/ down（往后挪一位）/ to（挪到 target_step 那一步的后面）" }),
            ),
            target_step: Type.Optional(Type.String({ description: "move（direction=to）：目标步骤的序号或 id" })),
            after_step: Type.Optional(Type.String({ description: "add_step：新的一步插在这一步后面；不给就接在最后" })),
            // v0.10.3 需求3 批次04：话术 task-talk-how-to-answer 教过「写 "session": 3 让新步骤
            // 沿用第 3 步的会话」、引擎的 AddStep 解析（lead_actions.rs）与五条件校验都在，
            // 参数表一直没有——话术承诺的能力被工具层吞了，本批补上（对照表 #1，主修）。
            session: Type.Optional(
              Type.String({
                description:
                  "add_step：让新步骤沿用某一步的会话——写那一步的序号（如 \"3\"）或方案里的步骤 id；" +
                  "接着那一步做、不换执行者时才写；被沿用那一步要已经开跑过、同一个项目、同一个执行者、现在不在跑（不满足时回执会说原因）",
              }),
            ),
            project: Type.Optional(
              Type.String({ description: "add_step / edit_step：这一步在哪个项目里做（可用项目清单里的，或本机存在的目录的完整路径）" }),
            ),
            agent: Type.Optional(
              Type.String({
                description:
                  "add_step / edit_step：这一步用哪个智能体；edit_step 写 null = 改回默认执行者" +
                  (tagging ? "；tag：要贴标签的智能体 id" : ""),
              }),
            ),
            provider: Type.Optional(Type.String({ description: "add_step / edit_step：这一步用哪个服务商；edit_step 写 null = 清掉（跟着项目 / 默认走）" })),
            model: Type.Optional(Type.String({ description: "add_step / edit_step：这一步用哪个模型；edit_step 写 null = 清掉（跟着服务商默认走）" })),
            depends_on: Type.Optional(
              Type.Array(Type.String(), { description: "edit_step：这一步改成依赖哪些步骤（步骤序号或 id）；不填 = 不改" }),
            ),
          }
        : {}),
      // tag 动作的参数（v0.10.3 需求1 的动作、需求3 批次04 补进工具面）：只在支持贴标签的 hub
      // （JISHU_LEAD_TAG=1）给——还开着的 v0.10.2 应用设了 JISHU_LEAD_ACTIONS 但引擎不认 tag。
      ...(tagging
        ? {
            tag: Type.Optional(
              Type.String({
                description: "tag：要给智能体贴的标签名（你按这件事起；意思一样的沿用已有标签的名字）",
              }),
            ),
          }
        : {}),
    }),
    // 执行签名同 plugin-invoke（第 5 个参数是扩展上下文，带 ui 与 sessionManager）。
    // toolCallId 随 params 一起交给 hub（plan_adopted 记录里的 handed 靠它认卡片画在哪条
    // 消息后面，`rust:command_center/talk.rs`）。
    execute: async (toolCallId, args, _signal, _onUpdate, ctx) => {
      const payload = JSON.stringify({
        command: "lead_action",
        params: { session_id: ctx.sessionManager.getSessionId(), tool_call_id: toolCallId, action: args ?? {} },
      });
      let text: string;
      try {
        const raw = await ctx.ui.select(`\x00hub_invoke:${payload}`, ["\x00ok"]);
        const parsed = JSON.parse(String(raw)) as { success?: boolean; data?: { message?: string }; error?: string };
        text = parsed?.success === true ? (parsed.data?.message ?? "已交给引擎。") : `没有交上：${parsed?.error ?? "引擎没有回应"}`;
      } catch (error) {
        text = `没有交上：${error instanceof Error ? error.message : String(error)}`;
      }
      return { content: [{ type: "text" as const, text }] };
    },
  });
}
