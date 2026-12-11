/**
 * 功能脚本：流式对话（v0.10.1「脚本按功能组织」，2026-12-11 用户裁决：「流式对话就是一个功能脚本，可能好多场景都用到
 * 这个脚本」）。
 *
 * 只放「怎么做一件事」和落点校验：在一条会话里发一句话、看它流出来、等这一轮结束。不带用例编号，不带场景特有的断言
 * （「回复里有没有某句话」「滚动有没有被拽回」……写在场景脚本里）。不认识任务指挥台——主智能体会话的那些在
 * `lead-plan.mjs`。
 *
 * 用法（场景脚本里）：
 *   import { sendAndWaitReply, isStreaming } from "../steps/stream-chat.mjs";
 *   await sendAndWaitReply(ctx, conv, { text: "数到 20", what: "数数的回答" });
 */
import { expect } from "../lib-pw.mjs";

/** 正在输出的那几秒才有的停止钮（中英文都认）。 */
export const stopButtonOf = (conv) =>
  conv.locator('button[aria-label="停止"], button[title="停止"], button[aria-label="Stop"], button[title="Stop"]');

/** 会话里用户说的那些气泡。 */
export const userBubblesOf = (conv) => conv.locator('[data-user-message="true"]');

/** 会话里画出来的行（用户说的和助手说的都算）。 */
export const rowsOf = (conv) => conv.locator("[data-message-index]");

/** 这一轮还在输出吗（看停止钮）。 */
export const isStreaming = async (conv) => (await stopButtonOf(conv).count()) > 0;

/**
 * 这一轮说到哪了：用户气泡几个、一共几行、还在不在输出。`questionCards` 给了才看「有没有提问卡」（怎么找提问卡是
 * 会话自己的事，这里不写死）。
 */
export async function replyState(conv, { questionCards = null } = {}) {
  const users = await userBubblesOf(conv).count();
  const rows = await rowsOf(conv).count();
  const asked = questionCards !== null && (await questionCards(conv).count()) > 0;
  return { users, rows, asked, busy: (await stopButtonOf(conv).count()) > 0 };
}

/**
 * 等这一轮说完：会话里多出不是用户说的行，停止钮也没了。没等到就抛错。
 * - `stopAtQuestion`：出现提问卡也算等到（那一轮停在问题上，不等它说完）；
 * - `check`：每轮问一次，它可以抛错（场景脚本用它盯「这一轮是不是没正常收场」）。
 * 返回 { users, rows, asked, busy }（`users`、`rows` 是说之前的数）。
 */
export async function waitReply(
  ctx,
  conv,
  { budgetMs = 180000, what = "回答", stopAtQuestion = false, questionCards = null, check = null, intervalMs = 700 } = {},
) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    await ctx.app.sleep(intervalMs);
    const seen = await replyState(conv, { questionCards });
    if (stopAtQuestion && seen.asked) {
      await ctx.app.sleep(600);
      return seen;
    }
    if (seen.rows > seen.users && !seen.busy) return { ...seen, asked: false };
    if (check) await check();
  }
  throw new Error(`等了 ${Math.round(budgetMs / 1000)} 秒，会话里没有多出${what}`);
}

/** 在会话的输入框里打一句、回车发出去（和真人操作一样）。输入框还没画出来就等它。 */
export async function sendText(ctx, conv, text) {
  const input = conv.locator("textarea").first();
  await expect(input).toBeEditable({ timeout: 15000 });
  await input.fill(text);
  await input.press("Enter");
}

/** 发一句话，等这一轮说完。参数同 `waitReply`。 */
export async function sendAndWaitReply(
  ctx,
  conv,
  { text, budgetMs = 180000, what = "回答", stopAtQuestion = false, questionCards = null, check = null } = {},
) {
  await sendText(ctx, conv, text);
  return waitReply(ctx, conv, { budgetMs, what, stopAtQuestion, questionCards, check });
}
