/**
 * 功能脚本：主智能体出方案（v0.10.1「脚本按功能组织」，2026-12-11 用户裁决）。
 *
 * 只放「怎么做一件事」和落点校验：读任务详情、找主智能体的会话、等它这一轮说完、等方案落地或任务停住。场景自己的断言
 * （卡片 = 看板步骤、有没有露出内部内容、有没有多出用户没打的气泡……）写在场景脚本里（`blocks/one-turn.mjs`、
 * `blocks/seventh-feedback.mjs`）。
 *
 * 从 `blocks/seventh-feedback.mjs` 抽出来的；那边把这些名字原样再导出，老的场景脚本不用改。
 */
import { ENDED, ccPage } from "../blocks/command-center.mjs";
import { stopButtonOf, waitReply } from "./stream-chat.mjs";

/** 读任务详情（任务状态、步骤、时间线上的事件）。 */
export const getTask = (ctx, id) => ctx.app.invoke("command_center_get_task", { taskId: id });

/** 会话页签里那条常规会话页（主智能体的会话）。 */
export const leadConv = (ctx) => ccPage(ctx).locator("[data-lead-conversation]");

/** 主智能体向人提问时输入框上方那张卡（等待您的选择）：容器的 aria-labelledby 是 `interaction-<请求号>`（一张卡一个号）。 */
export const questionCards = (conv) => conv.locator('[aria-labelledby^="interaction-"]');

/** 引擎另起一轮出考卷时开头那条「正在出方案」分隔线（只在直播期间存在）。 */
export const planDivider = (ctx) => ctx.page.locator('[data-phase="task_plan"]');

/** 会话里的停止钮（正在输出的那几秒才有）。 */
export const stopButton = (conv) => stopButtonOf(conv);

/**
 * 等主智能体这一轮说完（回合结束，会话里至少有一条不是用户说的消息）。返回说之前 / 说之后的行数。
 * `stopAtQuestion`：主智能体向人提问时也算等到——那一轮停在问题上，不等它说完。
 * 任务没有「失败」这个状态：主智能体这一轮没正常收场，记在时间线上——等的时候见到就抛错（`taskId` 不给就取
 * `ctx.state.sfTaskId`，由发起任务的功能脚本记下的）。
 */
export async function waitLeadReply(ctx, { budgetMs = 180000, what = "主智能体的回答", stopAtQuestion = false, taskId = null } = {}) {
  const id = taskId ?? ctx.state.sfTaskId;
  return waitReply(ctx, leadConv(ctx), {
    budgetMs,
    what,
    stopAtQuestion,
    questionCards,
    check: id
      ? async () => {
          const current = await getTask(ctx, id);
          const failed = current.events.filter((e) => e.kind === "talk_failed" || e.kind === "dispatch_gave_up");
          if (failed.length) throw new Error(`等回答的时候这一轮没正常收场：${failed.map((e) => e.text).join("；")}`);
        }
      : null,
  });
}

/** 方案落地了：有了步骤，任务也不在「分派中」。 */
export const planLanded = (detail) => detail.steps.length > 0 && detail.task.status !== "dispatching";

/**
 * 任务停住了：结束了（已完成 / 已取消……），或者引擎放弃了，或者还没有方案时这一轮出了错。
 * 最后那一种不等了就对——第三方智能体起不来、它那边的模型拒绝调用……方案不会来了，时间线上那一笔 `talk_failed`
 * 就是原因（2026-12-11 下午 Open Code 报「身份验证失败」，第一次空等了 7 分钟）。有了步骤之后出错不算停住。
 */
export const planStopped = (detail) =>
  ENDED.includes(detail.task.status) ||
  detail.events.some((e) => e.kind === "dispatch_gave_up" || (e.kind === "talk_failed" && detail.steps.length === 0));

/**
 * 等主智能体把方案交上来，或者任务停住（见 `planLanded` / `planStopped`）。每 0.7 秒看一次；`onTick` 每次看之前调一次
 * （场景脚本用它盯着别的东西：分隔线、泄漏、多出来的用户气泡）。返回最后的任务详情——超时也返回当时的详情，由调用方判。
 */
export async function waitForPlan(ctx, taskId, { budgetMs = 300000, onTick = null } = {}) {
  const deadline = Date.now() + budgetMs;
  let detail = await getTask(ctx, taskId);
  while (Date.now() < deadline) {
    if (onTick) await onTick(detail);
    if (planLanded(detail) || planStopped(detail)) break;
    await ctx.app.sleep(700);
    detail = await getTask(ctx, taskId);
  }
  return detail;
}
