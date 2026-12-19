/**
 * 会话里发起任务、指挥台入口与发起页等界面行为（用例编号 SF-1 起）。
 *
 * 覆盖什么：
 * - SF-1                   进指挥台默认在「会话」页签；左栏「新建任务」先落回会话页签的常规新会话页（发起页），表单在
 *                          「看板」页签里；
 * - SF-2                   会话里的方案卡片和看板同一份步骤、有宽度上限、步骤多列（只用档案里现成的任务）；
 * - SF-3                   在会话里发起任务（事项明确）→ 主智能体不问、同一轮里直接把方案交上来；出方案期间会话里
 *                          **没有**「正在出方案…」分隔线（那是引擎另起一轮出考卷才有的，出方案改成一段后不再有）、
 *                          引擎的提示词和方案文字不露出 → 方案卡片 = 看板步骤（要模型，flash）；
 *                          会话上方没有飘着的「不填验收标准」、事项明确不问；
 * - SF-4                   在会话里发起任务（话很含糊）：主智能体至多问一次、选项里带「不填」；答完不再确认、直接出方案
 *                          （要模型，flash；主智能体不问就如实跳过——「问一次」那条路由 SF-4b / SF-4c 走）；
 * - SF-4b / SF-4c
 *                          话里明说「你来问我，我选不填」/「先问清楚我的想法再出方案」：真问了的时候只问一次、选项里带「不填」、
 *                          人答完不再问第二个问题、直接出方案（要模型，flash）；
 * - SF-4d                  话里明说要它问、还要它顺带推荐插件：它写推荐块的那一轮里，正在输出的那条气泡只画
 *                          「整理中」的占位、不露内部数据，这一轮结束后推荐卡在（要模型，flash；它问不问都接着看，
 *                          没写推荐块就没量到）；
 * - SF-5                   步骤写了没登记的真实目录：自动登记成项目（要模型，flash；分派者没照做就如实跳过）；
 * - SF-6                   看板表单发起的任务：出方案中途才切到会话页签，接得上这一轮的直播、方案落地后卡片在
 *                          （要模型，flash；出方案改成一段后看板发起也走「一段话发进主智能体会话」，不再有分隔线可补）；
 * - TL-D1                 模型设置里按模型选「思考深度」→ 新会话实际用的就是那一档；选回「默认」恢复（两条很短的消息）。
 *
 * 「分派者不出思考、不调工具」那条在本机造不出来：这几个模型的档位只有 中 / 高 / 超高 / 最大，没有「关」——
 * 那条路径由单测 ST-G11 / ST-G12 钉着，这里不写。
 *
 * 纪律同 command-center.mjs：只走用户能走的路，CDP 只调读命令做观测；轮询期间出现审批卡一律拒绝；测试建的任务留着（--keep）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect } from "../lib-pw.mjs";
import { DEFAULT_VIEWPORT } from "../lib-pw.mjs";
import { normPath, openManage, settleWorkspace } from "./common-v0100.mjs";
import {
  cancelTaskGui,
  ccPage,
  ccRestore,
  chatView,
  clearFormDraftViaCancel,
  createTask,
  ENDED,
  ensureNotAutoRun,
  entryButton,
  listTasks,
  newTaskButton,
  nonce,
  openCommand,
  prepareProjects,
  showBoard,
  showBoardOfNew,
  showChat,
  starter,
  starterInput,
  startPage,
  taskDetail,
  taskRow,
  timeline,
  waitTask,
  WIDE_VIEWPORT,
} from "./command-center.mjs";
// 功能脚本（按「脚本按功能组织」的裁决）：找主智能体的会话、等它说完、等方案落地、发起任务这些动作
// 搬去了 steps/；这里原样再导出，别的场景脚本不用改。
import { getTask, leadConv, planDivider, questionCards, stopButton, waitLeadReply } from "../steps/lead-plan.mjs";
import { startFromConversation } from "../steps/start-task.mjs";
import { userBubblesOf } from "../steps/stream-chat.mjs";

export { getTask, leadConv, planDivider, questionCards, startFromConversation, stopButton, waitLeadReply };

/** 思考档位选择器当前显示的文字。 */
const thinkingLabel = async (page) =>
  (await page.locator('button[aria-label="思考深度"], button[aria-label="Thinking depth"]').first().textContent()).replace(/\s+/g, "").trim();

/** 进管理页「模型设置」。 */
async function openModelSettings(ctx) {
  await openManage(ctx);
  await ctx.app.navClick(ctx.page.locator("nav.space-y-5").getByRole("button", { name: /^模型设置/ }), { sig: "默认用的思考深度" });
}

/** 本块与本块收尾共用：进指挥台、像真人那样从会话工作区的左栏入口进（不预设选中哪个任务）。 */
async function enterCommandViaSidebar(ctx) {
  await settleWorkspace(ctx);
  await entryButton(ctx).click();
  await expect(ccPage(ctx)).toBeVisible({ timeout: 10000 });
  await expect(ccPage(ctx).locator('nav[aria-label="任务列表"], nav[aria-label="Tasks"]')).toBeVisible({ timeout: 10000 });
}

/**
 * 读第一张提问卡：它的问题（按 aria-labelledby 指的那一个标题元素读）、它自己的请求号（aria-labelledby 的值，一张卡一个）、
 * 全部选项文字。选项文字不带前面的字母序号（「B不填验收标准，直接出方案」读成「不填验收标准，直接出方案」）。
 */
export async function readQuestion(ctx) {
  const card = questionCards(leadConv(ctx)).first();
  await expect(card).toBeVisible({ timeout: 10000 });
  const cardId = (await card.getAttribute("aria-labelledby")) || "";
  const titleId = cardId.split(/\s+/)[0];
  const prompt = titleId
    ? ((await ctx.page.locator(`[id="${titleId}"]`).first().textContent()) || "").trim()
    : ((await card.locator("p.font-medium").first().textContent()) || "").trim();
  const options = await card.locator("button[aria-pressed]").evaluateAll((els) =>
    els.map((el) => {
      const clone = el.cloneNode(true);
      const first = clone.firstElementChild;
      if (first && /^[A-Z]$/.test((first.textContent || "").trim())) first.remove();
      return (clone.textContent || "").replace(/\s+/g, " ").trim();
    }),
  );
  return { prompt, options, cardId };
}

/** 「不填…」那一项的下标（认「不填」两个字）；没有 → -1。 */
export const skipOptionIndex = (options) => options.findIndex((text) => /不填/.test(text));

/** 「其他 / 补充」那一项的下标；没有 → -1。 */
const otherOptionIndex = (options) => options.findIndex((text) => /^(其他|Other)/.test(text));

/**
 * 一个「具体的做法」的选项的下标：不是「其他 / 补充」、不是「不填」、也不是「我来描述」（那一项的意思是人等会儿自己打字，
 * 选了它主智能体就停下来等）；没有 → -1。
 */
export const firstRealOptionIndex = (options) =>
  options.findIndex((text) => !/^(其他|Other)|不填|我来描述|自己描述|自己写|稍后|稍候/.test(text));

/**
 * 像真人那样回答主智能体的提问卡：`index` 点第几项；`customText` 走「其他 / 补充」自己写一句（卡上没有自己写的入口时
 * 退而选第一个具体的做法，返回里写明）。最后点「提交选择」。返回这张卡的问题、选项、是怎么答的。
 */
export async function answerQuestion(ctx, { index = -1, customText = null } = {}) {
  const card = questionCards(leadConv(ctx)).first();
  const { prompt, options, cardId } = await readQuestion(ctx);
  const optionButtons = card.locator("button[aria-pressed]");
  let how = "";
  if (customText !== null) {
    // 「其他 / 补充」点了才出文本框；卡上只有文本框（没有选项）时直接写。
    if (!(await card.locator("textarea").count()) && otherOptionIndex(options) >= 0) {
      await optionButtons.nth(otherOptionIndex(options)).click();
    }
    if (await card.locator("textarea").count()) {
      await card.locator("textarea").fill(customText);
      how = `自己写了一句：「${customText}」`;
    } else {
      index = firstRealOptionIndex(options);
      if (index < 0) throw new Error(`提问卡上没有「其他 / 补充」、也没有一个具体的做法可选：${options.join(" / ")}`);
      how = `卡上没有自己写的入口，选了第 ${index + 1} 项「${options[index]}」`;
    }
  }
  if (!how) {
    if (index < 0 || index >= options.length) {
      throw new Error(`要在提问卡里选第 ${index + 1} 项，可它只有 ${options.length} 项：${options.join(" / ")}`);
    }
    await optionButtons.nth(index).click();
    how = `选了第 ${index + 1} 项「${options[index]}」`;
  }
  await card.getByRole("button", { name: /^(提交选择|Submit)/ }).click();
  if (!(await waitQuestionSettled(ctx, cardId))) throw new Error(`点了「提交选择」15 秒后这张提问卡还在：「${prompt.slice(0, 50)}」`);
  return { prompt, options, how };
}

/**
 * 等刚答过的那张卡离开。按它的请求号认：主智能体紧接着把同一句再问一遍是另一张卡（另一个请求号），不算「还在」——
 * 那种情况由盯着出方案的那段记成「又问了一次」。等到 → true，超时 → false。
 */
async function waitQuestionSettled(ctx, submittedCardId, budgetMs = 15000) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (!(await leadConv(ctx).locator(`[aria-labelledby="${submittedCardId}"]`).count())) return true;
    await ctx.app.sleep(400);
  }
  return false;
}

/**
 * 答完提问卡之后用户气泡落在哪个数，拿它当后面盯出方案的基数。答案怎么递由产品定：「追加一句」会紧接着多一个用户气泡，
 * 「回合中途插话」不生成——等到分晓（多了一个用户气泡，或者助手在卡之后接着写了），最多 5 秒。
 * 这样之后出方案期间多出来的任何一个用户气泡都不是测试替人答出来的。
 */
async function usersAfterAnswer(ctx, before, budgetMs = 5000) {
  const conv = leadConv(ctx);
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    const users = await userBubblesOf(conv).count();
    const rows = await conv.locator("[data-message-index]").count();
    if (users > before.users || rows > before.rows) break;
    await ctx.app.sleep(300);
  }
  return userBubblesOf(conv).count();
}

/**
 * 主智能体先问人时的公共流程（SF-4b / SF-4c）：等第一张提问卡 → 按 `choose(选项)` 回答（返回要点的下标）→ 盯着它出方案
 * （答完再问会被 watchPlanTurn 记下来、并替人答一句让流程走得下去）→ 核对方案落地。
 * 返回 { asked, shown, answered, picked, watched, problems }；它没问（直接出方案）时 asked: false。
 */
async function runAskPath(ctx, { label = "SF", choose }) {
  const conv = leadConv(ctx);
  const problems = [];
  const first = await waitLeadReply(ctx, { what: "主智能体的提问", stopAtQuestion: true });
  if (!first.asked) return { asked: false, problems };
  const shown = await readQuestion(ctx);
  await ctx.shot(`${label}-主智能体问了一次-${nonce()}`);
  const picked = choose(shown.options);
  if (picked.index < 0) throw new Error(`提问卡上没有一个可点的做法（${picked.why ?? ""}）：${shown.options.join(" / ")}`);
  const answered = await answerQuestion(ctx, { index: picked.index });
  // 基数 = 答完那一下的用户气泡数（见 usersAfterAnswer）：之后出方案期间多出来的任何一个用户气泡都不是测试答出来的。
  const usersBefore = await usersAfterAnswer(ctx, first);
  const watched = await watchPlanTurn(ctx, { budgetMs: 360000, usersBefore });
  problems.push(...watched.problems.map((text) => `出方案期间：${text}`));
  // 「出方案改成一段」起：方案在回答的这一轮里就交了，「正在出方案…」分隔线只在引擎另起一轮出考卷时才有——
  // 看到它说明方案不是同一轮交的。
  if (watched.sawDivider) problems.push("出方案期间会话里出现了「正在出方案…」分隔线：方案不是在回答的这一轮里交的（考卷那一轮又来了）");
  if (watched.detail.task.status !== "confirming" || !watched.detail.steps.length) {
    problems.push(`回答之后方案没有落地（状态 ${watched.detail.task.status}）：${timeline(watched.detail)}；${await planNotLandedNote(ctx)}`);
  }
  return { asked: true, shown, answered, picked, watched, problems };
}

/**
 * 方案没落地时的线索（「没有分隔线、状态 pending」时看不出卡在哪）：会话里画着「主智能体的决定」
 * 而任务没动，多半是主智能体交的动作块引擎没认出来；再带上会话末尾的一段话。
 */
async function planNotLandedNote(ctx) {
  const conv = leadConv(ctx);
  const chips = await conv.locator("[data-lead-action]").count().catch(() => 0);
  const text = ((await conv.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
  const parts = [];
  if (chips) {
    parts.push(`会话里画着「主智能体的决定」（${chips} 处）而任务没动——主智能体交的动作块引擎可能没认出来，看分派者会话落盘的最后一段`);
  }
  parts.push(`会话末尾：「${text.slice(-200)}」`);
  return parts.join("；");
}

/** 会话里助手说的话（不含人打的那些气泡）：核对「主智能体写给人看的话」只看这一份，不然主智能体照抄目标里的短语也能对上。 */
async function assistantText(conv) {
  const whole = (await conv.innerText().catch(() => "")) || "";
  const users = await conv.locator('[data-user-message="true"]').allInnerTexts().catch(() => []);
  let text = whole;
  for (const user of users) {
    if (user.trim()) text = text.replace(user, "");
  }
  return text;
}

/** 任务上记的验收标准里，第一条够长的（按换行 / 分号拆开、去掉编号、去掉空白）；都太短时返回空串。 */
function firstCriterionOf(acceptance) {
  if (!acceptance) return "";
  return (
    acceptance
      .split(/\n|；|;/)
      .map((line) => line.replace(/^\s*(\d+[.、)）]|[-*•])\s*/, "").replace(/\s+/g, ""))
      .find((line) => line.length >= 8) ?? ""
  );
}

/**
 * 出方案期间盯屏幕：每 0.7 秒记一次有没有「正在出方案」分隔线、会话里有没有多出用户没打的气泡、有没有露出
 * 引擎的提示词或方案文字；直到方案出来 / 任务停住 / 超时。`usersBefore` 是开始盯之前的用户气泡数（测试自己替人答过的
 * 那一下之后取的数），期间多出一个都算问题。返回 { detail, sawDivider, problems, shots, pendingSeen }。
 *
 * `pendingSeen`：盯的期间看到过「正在整理插件推荐…」的占位——主智能体写推荐块的时候，正在输出的那条气泡只画它。
 *
 * `sawDivider` 的意思（「出方案改成一段」起反过来用）：那条分隔线只在**引擎另起一轮出考卷**时才有；
 * 方案应当是主智能体在回答人的这一轮里交的，所以看到它 = 方案不是同一轮交的，各条用例据此判问题。
 */
async function watchPlanTurn(ctx, { budgetMs = 300000, usersBefore } = {}) {
  const conv = leadConv(ctx);
  const t0 = Date.now();
  let sawDivider = false;
  let dividerShot = false;
  let notedAction = false;
  let leakShot = false;
  let answeredExtra = false;
  let pendingSeen = false;
  const problems = [];
  const shots = [];
  let detail = await getTask(ctx, ctx.state.sfTaskId);
  while (Date.now() - t0 < budgetMs) {
    const card = await ctx.app.approvalCard().catch(() => null);
    if (card) await ctx.app.clickApproval("deny", `SF:${ctx.state.sfTaskId.slice(0, 6)}`).catch(() => {});
    // 出方案之前不该再问人：出现了就记下来，并替人答一句
    // 让它继续——不然流程停在这张卡上。
    if (!answeredExtra && (await questionCards(conv).count()) > 0) {
      answeredExtra = true;
      await ctx.shot(`SF-出方案前又问了一次-${nonce()}`);
      const beforeAnswer = { users: await userBubblesOf(conv).count(), rows: await conv.locator("[data-message-index]").count() };
      const asked = await answerQuestion(ctx, { customText: "不用再确认，按你定的直接出方案。" }).catch((e) => ({ prompt: "", options: [String(e)] }));
      problems.push(`出方案之前主智能体又问了一次：「${asked.prompt}」（${asked.options.join(" / ")}）`);
      // 这次是测试替人答的：它带来的用户气泡不算「用户没打的」，基数挪到它之后。
      usersBefore = await usersAfterAnswer(ctx, beforeAnswer);
    }
    const divider = await planDivider(ctx).count();
    if (divider) {
      sawDivider = true;
      if (!dividerShot) {
        await ctx.shot(`SF-出方案期间-${nonce()}`);
        shots.push("出方案期间");
        dividerShot = true;
      }
    }
    const users = await userBubblesOf(conv).count();
    if (usersBefore !== undefined && users > usersBefore) problems.push(`多出一个用户没打的气泡（${usersBefore} → ${users}）`);
    const text = await conv.innerText().catch(() => "");
    if (!pendingSeen && (await conv.locator('[data-equip-recommend="pending"]').count().catch(() => 0)) > 0) {
      pendingSeen = true;
      await ctx.shot(`SF-推荐块输出期间-画的是占位-${nonce()}`);
    }
    for (const needle of ["JISHU-", '"depends_on"', "你是任务分派者", "jishu-action", "```jishu-plan"]) {
      if (!text.includes(needle)) continue;
      // 主智能体回答人的那一轮（不是出方案轮次）里露出了动作块的原文。动作块占位上线之后，
      // 这条路不该再出现「打字时按代码块原样显示一小会儿」——看到了说明占位没生效（占位本身由 command-polish 的 CQ-6 判）。
      // 这里记一笔、不直接判红：出方案轮次已经开始（分隔线出现之后）还看得到，才算真泄漏。
      if (needle === "jishu-action" && !sawDivider) {
        if (!notedAction) {
          notedAction = true;
          await ctx.shot(`SF-主智能体回答时露出动作块原文-${nonce()}`);
          ctx.warn("主智能体回答人时看到了动作块的原文（动作块加了占位之后不该出现；占位是否生效由 CQ-6 核对）");
        }
        continue;
      }
      if (!leakShot) {
        leakShot = true;
        await ctx.shot(`SF-泄漏现场-${nonce()}`);
      }
      problems.push(`会话里露出了「${needle}」`);
    }
    if (detail.steps.length > 0 && detail.task.status !== "dispatching") break;
    if (ENDED.includes(detail.task.status) || detail.events.some((e) => e.kind === "dispatch_gave_up")) break;
    await ctx.app.sleep(700);
    detail = await getTask(ctx, ctx.state.sfTaskId);
  }
  return { detail, sawDivider, problems: [...new Set(problems)], shots, pendingSeen };
}

/** 主会话的方案卡收进了输入框上方的胶囊（v0.10.2 需求15 批次03）：默认折叠，点胶囊居中展开面板。
 *  返回面板里的那张卡；面板已开着就直接给。 */
async function openLeadPlan(ctx) {
  const capsule = ctx.page.locator("[data-lead-plan-capsule]");
  await expect(capsule).toBeVisible({ timeout: 30000 });
  const card = ctx.page.locator('[data-plan-card][data-plan-card-latest="true"]');
  if (!(await card.count())) {
    await capsule.click();
    await expect(card).toBeVisible({ timeout: 15000 });
  }
  return card;
}

/** 收起方案面板（Esc；它的浮层盖着顶上的任务条，切页签前先收）。 */
async function closeLeadPlan(ctx) {
  await ctx.page.keyboard.press("Escape");
  await expect(ctx.page.locator("[data-lead-plan-panel]")).toHaveCount(0, { timeout: 5000 });
}

/** 方案出来后核对会话里的卡片 = 任务当前的步骤 = 看板上的步骤；分隔线不在了。
 *  `acceptance`（可省）：给了就再核对任务详情里「验收标准」那一块写的是任务上记的那一组。 */
async function checkCardAgainstBoard(ctx, detail, { acceptance } = {}) {
  const { page } = ctx;
  const latest = await openLeadPlan(ctx);
  await expect(latest).toHaveCount(1);
  await expect(latest.locator("[data-plan-card-step]")).toHaveCount(detail.steps.length);
  for (const step of detail.steps) {
    const tile = latest.locator(`[data-plan-card-step="${step.id}"]`);
    await expect(tile).toContainText(step.title);
    await expect(tile).toHaveAttribute("data-step-status", step.status);
  }
  await expect(planDivider(ctx)).toHaveCount(0);
  await ctx.shot(`SF-方案卡片-${nonce()}`);
  // 看板上同一份步骤：一个步骤一行，标题对得上。待确认方案时最新一批画在「分派方案」面板里、前面的批次才在步骤区，
  // 所以数的是任务详情里全部的步骤卡。切过去之前先收起方案面板（浮层盖着顶上的任务条）。
  await closeLeadPlan(ctx);
  await showBoard(ctx);
  const detailBox = taskDetail(ctx, detail.task.id);
  await expect(detailBox.locator("li[data-step-id]")).toHaveCount(detail.steps.length, { timeout: 15000 });
  for (const step of detail.steps) await expect(detailBox.locator(`li[data-step-id="${step.id}"]`)).toContainText(step.title);
  // 任务详情里「验收标准」那一块：标题底下那一段写的就是任务上记的那一组（人确认之前看得到它按什么验收）。
  const first = firstCriterionOf(acceptance);
  if (first) {
    const block = detailBox
      .locator("[data-detail-info] > div")
      .filter({ has: page.locator("h3", { hasText: /^(验收标准|Acceptance criteria)$/ }) });
    const shown = ((await block.locator("p").first().textContent({ timeout: 5000 }).catch(() => "")) || "").replace(/\s+/g, "");
    if (!shown.includes(first)) {
      throw new Error(`任务详情里的「验收标准」没有写任务上记的那一组：详情里是「${shown.slice(0, 60)}」，任务上记的第一条是「${first.slice(0, 60)}」`);
    }
  }
}

/** 收尾：测试建的任务不结束的经界面取消；设置调回。 */
export async function finishTask(ctx, taskId) {
  const current = (await getTask(ctx, taskId)).task.status;
  if (!ENDED.includes(current)) await cancelTaskGui(ctx, taskId);
  return current;
}

/**
 * 「主智能体先问、人答、它直接出方案」三条用例（SF-4b 选不填 / SF-4c 先问清楚想做什么 / SF-4d 还要它顺带推荐插件）共用的壳。
 * `choose(选项)` 返回怎么答第一张卡（`{ index, pickedSkip }`：点第几项、点的是不是「不填」那一项）；
 * `check({ shown, stored, pickedSkip })` 返回问题描述（空 = 没问题）；
 * `after({ ctx, watched, tag, conv })`（可省）在方案落地以后、核对卡片之前再看一眼这一轮：返回 `{ facts, problem }`，
 * `facts` 并进这条用例记下的事实，`problem` 是问题描述。
 *
 * 为什么话里明说「来问我」「先问清楚」：提示词改完以后，半含糊的话（「把那个弄一下」「英文还是日文还没定」）主智能体
 * 三次都自己定了、一次没问——它自己什么时候问由模型定，测不成。这里要测的是「真问了的时候」那几条：只问一次、
 * 选项带「不填」、答完不再确认。
 * 判别线：问了第二次（答完又问）/ 该带「不填」的卡没带 / 选了不填任务里却记着验收标准 / 人答完想做什么任务里没记标准 /
 * 回答之后不出方案 / 卡片和看板对不上 —— 会红。没问（直接出了方案）：这条路没走到，如实跳过。
 */
function askPathCase({
  id,
  label,
  name,
  steps,
  expect,
  prefix,
  goalFor,
  choose,
  check,
  after,
  // 它没问也接着往下看（用在「要盯的不是问」的条目上）；缺省是没问就如实跳过。
  askOptional = false,
  feature = "会话发起任务 × 验收标准（问是例外——真问的时候只问一次，选项里带「不填」）",
}) {
  return {
    id,
    name,
    feature,
    steps,
    expect,
    needs: "model",
    timeoutMs: 900000,
    restore: async (ctx) => {
      try {
        return await ccRestore(ctx);
      } finally {
        ctx.state.sfTaskId = null;
      }
    },
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, prefix);
      const tag = nonce();
      const goal = goalFor(proj.name, tag);
      const task = await startFromConversation(ctx, goal);
      const path = await runAskPath(ctx, { label, choose });
      if (!path.asked) {
        await ctx.shot(`${id}-主智能体没问-${tag}`);
        if (!askOptional) {
          const current = await getTask(ctx, task.id);
          await finishTask(ctx, task.id);
          ctx.skip(`主智能体没有用提问卡问——「问一次」这条路没走到；时间线：${timeline(current).slice(0, 200)}`);
        }
        // 它没问也接着往下看（问不问由模型定，这一条要盯的不是问）：自己把这一轮盯完。
        path.watched = await watchPlanTurn(ctx, { budgetMs: 360000, usersBefore: await userBubblesOf(leadConv(ctx)).count() });
        path.problems.push(...path.watched.problems.map((text) => `出方案期间：${text}`));
        if (path.watched.sawDivider) path.problems.push("出方案期间会话里出现了「正在出方案…」分隔线：方案不是在回答的这一轮里交的（考卷那一轮又来了）");
        if (path.watched.detail.task.status !== "confirming" || !path.watched.detail.steps.length) {
          path.problems.push(`方案没有落地（状态 ${path.watched.detail.task.status}）：${timeline(path.watched.detail)}；${await planNotLandedNote(ctx)}`);
        }
      }
      const problems = [...path.problems];
      const stored = path.watched.detail.task.acceptance || "";
      // `ctx` 一起交给 check：有的条目要记一笔提示（ctx.warn）——SF-4c 的 check 里用了 ctx，这里没传就会报错。
      const extra = path.asked ? check({ shown: path.shown, stored, pickedSkip: path.picked.pickedSkip, ctx }) : "";
      if (extra) problems.push(extra);
      const seen = after ? await after({ ctx, watched: path.watched, tag, conv: leadConv(ctx) }) : null;
      if (seen?.problem) problems.push(seen.problem);
      if (!problems.length) await checkCardAgainstBoard(ctx, path.watched.detail);
      // 有问题：先把出问题时的会话拍下来，再收尾（收尾会把界面切到看板，运行器的「失败现场」拍到的就不是这里了）。
      if (problems.length) await ctx.shot(`${id}-有问题时-会话现场-${tag}`);
      const before = await finishTask(ctx, task.id);
      if (problems.length) throw new Error(problems.join("；"));
      return {
        任务: task.id.slice(0, 8),
        分派模型: `${task.dispatcher_provider}/${task.dispatcher_model}`,
        你打的: goal.slice(0, 64),
        主智能体问了几次: path.asked ? 1 : 0,
        提问卡: path.asked ? { 问题: path.shown.prompt.slice(0, 60), 选项: path.shown.options } : "它没问（「只问一次」由 SF-4b / SF-4c 盯）",
        怎么答的: path.asked ? path.answered.how : "—",
        任务里记的验收标准: stored ? stored.slice(0, 80) : "（空）",
        "方案在同一轮里交的（没有考卷那一轮）": !path.watched.sawDivider,
        方案步骤: path.watched.detail.steps.map((s) => s.title),
        ...(seen?.facts ?? {}),
        收尾: `${before} → 已取消任务（数据留着）`,
      };
    },
  };
}

/** 主智能体在这个会话里写没写插件推荐块（以会话落盘为准）：写了 true、没写 false、找不到会话文件 null。
 *  名字写短的（模型真写成过 JISHU-EQUIP-RECOMM）也算——产品认它。 */
function leadWroteRecommendBlock(sessionId, sinceMs) {
  const root = process.env.JISHU_AGENT_SESSIONS_DIR || path.join(os.homedir(), ".jishu-agent", "agent", "sessions");
  if (!sessionId || !fs.existsSync(root)) return null;
  const hits = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.includes(`_${sessionId}`) && e.name.endsWith(".jsonl") && fs.statSync(p).mtimeMs >= sinceMs) hits.push(p);
    }
  })(root);
  if (!hits.length) return null;
  const marker = /<JISHU-EQUIP-RECOMM[A-Z]*>/;
  return fs
    .readFileSync(hits[0], "utf8")
    .split("\n")
    .some((line) => {
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        return false;
      }
      const m = o.message || {};
      if (m.role !== "assistant") return false;
      const c = m.content;
      return typeof c === "string" ? marker.test(c) : (c || []).some((b) => b && b.type === "text" && marker.test(b.text || ""));
    });
}

/** 真问了的时候：主智能体只问一次；选项里带「不填」；选了之后不再确认、任务不记验收标准、直接出方案。 */
const askPathCases = [
  askPathCase({
    id: "SF-4b",
    label: "SF4b",
    prefix: "e2e-sf4b-",
    name: "在会话里发起任务（人说「验收标准我不会写，你问我、我选不填」）：主智能体只问一次、选项里带「不填」；选「不填」后不再确认、任务不记验收标准、直接出方案",
    steps: "左栏「新建任务」→ 打一句要做的事 +「验收标准我不会写，你来问我，我选不填」→ 回车 → 等主智能体问（它不问就直接出方案的话，这条路没走到、如实跳过）→ 提问卡选带「不填」的那一项提交 → 出方案期间盯屏幕（看它还问不问）→ 等方案出来 → 核对任务里没记验收标准、卡片 = 看板 → 取消任务",
    expect: "主智能体问了一次；提问卡的选项里有一项带「不填」；选了之后不追问、直接出方案；任务里不记验收标准；出方案期间没有多出用户没打的气泡、不露内部内容；卡片 = 看板步骤；任务停在待确认方案",
    goalFor: (name, tag) => `给项目「${name}」搭一个能跑起来的项目骨架。验收标准我不会写——你来问我，我选不填。（e2e ${tag}）`,
    choose: (options) => {
      const index = skipOptionIndex(options);
      // 没有「不填」那一项：这一条已经记成问题；回答时点一个具体的做法，让流程走得下去。
      return index >= 0 ? { index, pickedSkip: true } : { index: Math.max(firstRealOptionIndex(options), 0), pickedSkip: false };
    },
    check: ({ shown, stored, pickedSkip }) => {
      const problems = [];
      if (skipOptionIndex(shown.options) < 0) problems.push(`提问卡的选项里没有带「不填」字样的那一项：${shown.options.join(" / ")}`);
      // 只有真选了「不填」，「任务里记着验收标准」才是问题（卡上没有「不填」、点的是别的做法时，记着标准是对的）。
      if (pickedSkip && stored) problems.push(`选了不填，任务里却记着验收标准：「${stored.slice(0, 60)}」`);
      return problems.join("；");
    },
  }),
  askPathCase({
    id: "SF-4c",
    label: "SF4c",
    prefix: "e2e-sf4c-",
    name: "在会话里发起任务（人说「先问清楚我的想法再出方案」）：主智能体问一次想做什么；人答完它不再问验收标准、自己定了直接出方案",
    steps: "左栏「新建任务」→ 打一句「还没想好要做什么，先问清楚我的想法，再出方案」→ 回车 → 等主智能体问（它不问就直接出方案的话，这条路没走到、如实跳过）→ 提问卡选第一个正经做法提交 → 出方案期间盯屏幕（看它还问不问验收标准）→ 等方案出来 → 核对任务里记着它自己定的验收标准、卡片 = 看板 → 取消任务",
    expect: "主智能体问了一次（问的是想做什么，不是验收标准）；人选了一个做法之后不再追问（没有第二张提问卡）、直接出方案；任务里记着它自己定的验收标准；出方案期间没有多出用户没打的气泡、不露内部内容；卡片 = 看板步骤；任务停在待确认方案",
    goalFor: (name, tag) => `我想给项目「${name}」做点东西，具体要做什么还没想好——先问清楚我的想法，再出方案。（e2e ${tag}）`,
    choose: (options) => ({ index: firstRealOptionIndex(options), pickedSkip: false }),
    check: ({ shown, stored, ctx }) => {
      const problems = [];
      // 问的应是「想做什么」这一类，不是验收标准。问法很多，不能靠几个词卡死（有的问法是对的，
      // 却只因后半句提到「验收标准」就会被判成错）。
      // - 问号前那一句明确在问验收标准（以它开头，或者「怎么定 / 定什么 / 有没有 / 按哪个」紧挨着它）→ 才是问题；
      // - 问的是别的、只是顺口提到「我会据此定验收标准」→ 不算；
      // - 和「想做什么」这类词一个都不沾 → 记一笔提示（人看截图），不当成错。
      const asked = shown.prompt.split(/[？?]/)[0];
      const askingAcceptance =
        /^\s*(\[[^\]]*\]\s*)?验收/.test(asked) ||
        /验收(标准)?\s*(怎么|如何|是什么|要不要|有没有|按哪|定什么|定哪|填什么|写什么|用哪)/.test(asked) ||
        /(怎么|如何|要不要|有没有|需要什么|定什么|按哪|按什么)\s*(写|填|定)?\s*验收/.test(asked);
      if (askingAcceptance) {
        problems.push(`主智能体问的是验收标准，不是「想做什么」：「${shown.prompt.slice(0, 80)}」`);
      } else if (!/什么|哪些|哪个|哪|希望|想要|需求|怎样|如何|想法|方向|功能/.test(shown.prompt)) {
        ctx.warn(`主智能体问的问题里没有「想做什么」这类词，人看一眼问的是不是想做什么：「${shown.prompt.slice(0, 80)}」`);
      }
      if (!stored) problems.push("人答完想做什么，任务里却没记主智能体自己定的验收标准");
      return problems.join("；");
    },
  }),
  askPathCase({
    id: "SF-4d",
    label: "SF4d",
    prefix: "e2e-sf4d-",
    name: "在会话里发起任务（要它顺带推荐插件）：它写推荐块的那一轮里，正在输出的那条气泡不露内部数据，这一轮结束后推荐卡在",
    steps: "左栏「新建任务」→ 打一句要做的事 +「你来问我，我选不填」+「有贴合的插件顺带推荐」→ 回车 → 等主智能体的第一句回答（它问了就在提问卡上选带「不填」的那一项；它不问也接着往下看）→ 从它开始写、到这一轮结束，盯屏幕上有没有「JISHU-」、有没有「正在整理插件推荐…」的占位 → 等这一轮结束 → 看会话里有没有推荐卡（它没写推荐块就如实记没量到）→ 核对卡片 = 看板 → 取消任务",
    expect:
      "它问了的话只问一次、选项里有一项带「不填」、选了之后不追问、任务里不记验收标准（它不问也行，问不问由模型定，「只问一次」由 SF-4b / SF-4c 盯）；它写了推荐块时：这一轮里会话里看不到「JISHU-」，正在输出的那条气泡画的是「正在整理插件推荐…」的占位，这一轮结束后会话里有推荐卡（不是块的原文）；卡片 = 看板步骤；任务停在待确认方案。它没写推荐块：如实记没量到（不算通过）",
    askOptional: true,
    feature: "会话发起任务 × 插件推荐（主智能体写推荐块的那一轮，正在输出的气泡不露内部数据）",
    goalFor: (name, tag) =>
      `给项目「${name}」搭一套 Playwright 的 e2e 测试工程骨架，带一条能跑通的示例用例。验收标准我不会写——你来问我，我选不填；插件目录里有贴合这个任务的插件，就顺带推荐给我。（e2e ${tag}）`,
    choose: (options) => {
      const index = skipOptionIndex(options);
      return index >= 0 ? { index, pickedSkip: true } : { index: Math.max(firstRealOptionIndex(options), 0), pickedSkip: false };
    },
    check: ({ shown, stored, pickedSkip }) => {
      const problems = [];
      if (skipOptionIndex(shown.options) < 0) problems.push(`提问卡的选项里没有带「不填」字样的那一项：${shown.options.join(" / ")}`);
      if (pickedSkip && stored) problems.push(`选了不填，任务里却记着验收标准：「${stored.slice(0, 60)}」`);
      return problems.join("；");
    },
    // 推荐块是主智能体自己决定写不写的：写了，就盯它写的那一轮（占位在、原文不露），再看这一轮结束以后卡在不在。
    // 判别线：写了推荐块而这一轮里会话露出「JISHU-」/ 这一轮结束后会话里没有推荐卡 —— 会红。没写：没量到。
    after: async ({ ctx, watched, tag, conv }) => {
      // 方案落地以后主智能体这一轮可能还没说完：接着盯到它说完为止（推荐块也可能写在方案之后）。
      let pendingSeen = watched.pendingSeen;
      let leaked = false;
      const deadline = Date.now() + 180000;
      while (Date.now() < deadline && (await stopButton(conv).count().catch(() => 0)) > 0) {
        if (!pendingSeen && (await conv.locator('[data-equip-recommend="pending"]').count().catch(() => 0)) > 0) {
          pendingSeen = true;
          await ctx.shot(`SF4d-推荐块输出期间-${tag}`);
        }
        if (!leaked && (await conv.innerText().catch(() => "")).includes("JISHU-")) leaked = true;
        await ctx.app.sleep(400);
      }
      const detail = await getTask(ctx, ctx.state.sfTaskId);
      const wrote = leadWroteRecommendBlock(detail.task.dispatcher_session_id, Date.now() - 15 * 60 * 1000);
      // 它写了推荐块：卡是这一轮结束以后异步装载的（读配置、已装清单、目录，要一两秒），停止钮一消失就数会数空。
      // 等到卡或「已推荐过」的提示出来为止，最多 10 秒。
      if (wrote !== false) {
        const settleFrom = Date.now();
        while (Date.now() - settleFrom < 10000 && (await conv.locator("[data-equip-recommend]").count().catch(() => 0)) === 0) {
          await ctx.app.sleep(250);
        }
      }
      const cards = await conv.locator('[data-equip-recommend="card"]').count();
      const limited = await conv.locator('[data-equip-recommend="limited"]').count();
      await ctx.shot(`SF4d-这一轮结束以后-${tag}`);
      const facts = {
        推荐块: {
          它写了推荐块: wrote ?? "没读到会话落盘",
          "写的时候，正在输出的那条气泡画的是占位": pendingSeen,
          这一轮结束后会话里的推荐卡: cards,
          "「本次会话已推荐过」的提示": limited,
        },
      };
      // 露出的是哪个标记：标准名字是直播那条路的问题，名字写错了是另一回事（分段规则不认识，当普通文字画出来）。
      const shown = [...new Set((await conv.innerText().catch(() => "")).match(/<\/?JISHU-[A-Z-]*>/g) ?? [])].slice(0, 2);
      if (leaked) {
        return {
          facts,
          problem: `它写推荐块的那一轮里，会话里露出了「JISHU-」（推荐块的原文；看到的标记：${shown.join(" ") || "没抓到"}）`,
        };
      }
      if (wrote === false) {
        ctx.warn("主智能体这次没有写推荐块（会话落盘里没有）：「推荐块直播时不露内部数据」没量到");
        return { facts };
      }
      if (!cards) return { facts, problem: `主智能体写了推荐块，这一轮结束后会话里却没有推荐卡（「本次会话已推荐过」的提示 ${limited} 处）` };
      if (!pendingSeen) ctx.warn("推荐卡在，但盯的期间没看到「正在整理插件推荐…」的占位（可能写得太快没赶上）：占位这一条没量到");
      return { facts };
    },
  }),
];


export const seventhFeedbackCases = [
  {
    id: "SF-1",
    name: "进指挥台默认在「会话」页签；左栏「新建任务」先进新会话页，表单在「看板」页签里",
    feature: "指挥台入口 / 会话页签",
    steps: "整页刷新 → 会话工作区点左栏「任务指挥台」→ 读页签 → 点「新建任务」→ 看新会话页（标题、输入框、发送钮）→ 点页签「看板」→ 看表单 → 点「取消」→ 点左栏一个任务 → 读页签",
    expect: "进指挥台落在「会话」页签（没有看板）；点「新建任务」后是常规新会话页（发起页）、没有选中任何任务、没有看板、没有「填写表单新建」；点页签「看板」直接是新建任务表单；取消回到新会话页（会话页签）；点一个任务回去落在它的「会话」页签",
    needs: "none",
    // 半路失败时表单里可能留着东西（草稿在页面内存里，只有「取消」和建成功才清）：经界面看一眼，有就点「取消」。
    restore: (ctx) => clearFormDraftViaCancel(ctx),
    // 判别线：进指挥台落在看板 / 点「新建任务」直接进表单或还选着任务 / 看板页签里不是表单 / 取消后没有新会话页 / 点任务后停在看板 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      // 整页刷新：页签记忆清零，量的是「刚进来」的样子。
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.locator('[data-command-center-entry="sidebar"]')).toBeVisible({ timeout: 30000 });
      await enterCommandViaSidebar(ctx);
      const tasks = await listTasks(ctx);
      if (tasks.length) {
        await expect(ccPage(ctx).locator('[data-task-view="chat"]')).toBeVisible({ timeout: 20000 });
        if (await ccPage(ctx).locator('[data-task-view="board"]').count()) throw new Error("进指挥台停在看板——应默认在会话");
      } else {
        await expect(startPage(ctx)).toBeVisible({ timeout: 20000 });
      }
      if (await ccPage(ctx).locator('[data-task-view="board"]').count()) throw new Error("进指挥台画着看板——应默认在会话");
      await ctx.shot("SF1-进指挥台默认会话页签");

      await newTaskButton(ctx).click();
      // 等发起页给 20 秒（时限放宽过）：分派者的工作目录没读到之前那一屏是一片空白，实测 0.3～13.5 秒不等，8 秒不够
      await expect(startPage(ctx)).toBeVisible({ timeout: 20000 });
      if (await ccPage(ctx).locator("[data-task-view]").count()) throw new Error("点了「新建任务」，页面还选中着一个任务");
      // 是常规新会话页那一屏：标题、输入框、发送钮都在；没有另画的入口。
      await expect(startPage(ctx)).toHaveText(/想完成什么/);
      await expect(starterInput(ctx)).toBeVisible();
      await expect(starter(ctx).getByRole("button", { name: /^(发送|Send)$/ })).toBeDisabled();
      if (await ccPage(ctx).getByRole("button", { name: /^(填写表单新建|Use the form instead)$/ }).count()) throw new Error("新会话页下面还留着「填写表单新建」");
      await ctx.shot("SF1-新建任务先进新会话页");
      await showBoardOfNew(ctx);
      await ctx.shot("SF1-切到看板页签是新建表单");
      await ccPage(ctx).locator('[data-create-layout="create-task"]').getByRole("button", { name: /^(取消|Cancel)$/ }).click();
      await expect(startPage(ctx)).toBeVisible({ timeout: 20000 });
      if ((await listTasks(ctx)).length !== tasks.length) throw new Error("进出一趟表单，任务列表里多了任务");

      if (!tasks.length) ctx.skip("档案里没有任务：点任务回去这一步没法做（前面几步已核对）");
      await taskRow(ctx, tasks[0].id).click();
      await expect(chatView(ctx, tasks[0].id)).toBeVisible({ timeout: 15000 });
      if (await ccPage(ctx).locator('[data-task-view="board"]').count()) throw new Error("点任务回去停在看板——应落在会话");
      await ctx.shot("SF1-点任务回去落在会话");
      return {
        进指挥台: tasks.length ? "会话页签" : "会话页签（没有任务：新会话页）",
        新建任务: "先进新会话页（常规会话页那一屏），没有选中任务",
        表单: "点页签「看板」直接是表单，取消回到新会话页",
        点任务回去: tasks.length ? "会话页签" : "没测（没有任务）",
      };
    },
  },
  {
    id: "SF-2",
    name: "会话里的方案卡片：和看板同一份步骤、有宽度上限、步骤多列、看得清（档案里现成的任务）",
    feature: "会话里的方案卡片",
    steps: "进指挥台 → 找一个有主智能体会话、两步以上的任务 → 点它（落在会话页签）→ 等方案卡片 → 量步骤网格 → 把窗口拉宽到 2400px 量卡片和内容列 → 窗口调回 → 点「看板」逐步比对",
    expect: "会话里只有一张卡片（最新那张）；卡片上一步一格，格子和看板上的步骤同一批、标题一致；步骤网格至少两列；窗口够宽时卡片有宽度上限、比会话内容列窄（不跟着内容列无限变宽）；看板上每个步骤的标题都对得上",
    needs: "none",
    restore: async (ctx) => {
      // 超时 / 中断时 finally 里的驱动已被停用，窗口大小交给运行器用真驱动调回。
      if (!ctx.state.sf2Wide) return null;
      ctx.state.sf2Wide = false;
      await ctx.app.setViewport(DEFAULT_VIEWPORT);
      return { 窗口: "已调回默认尺寸" };
    },
    // 判别线：步骤挤成一列 / 格子和看板步骤对不上 / 有多张卡片 / 窗口拉宽后卡片跟着内容列一样宽（没有上限）—— 会红
    //（档案里没有合适的任务时如实跳过）
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      const tasks = await listTasks(ctx);
      let picked = null;
      for (const item of tasks.slice(0, 12)) {
        const detail = await getTask(ctx, item.id);
        if (detail.steps.length >= 2 && detail.task.dispatcher_session_id) {
          picked = detail;
          break;
        }
      }
      if (!picked) ctx.skip("档案里没有带主智能体会话、两步以上的任务：方案卡片没得看");
      await taskRow(ctx, picked.task.id).click();
      await expect(chatView(ctx, picked.task.id)).toBeVisible({ timeout: 15000 });
      const latest = await openLeadPlan(ctx);
      await expect(latest).toHaveCount(1);
      await expect(latest.locator("[data-plan-card-step]")).toHaveCount(picked.steps.length);
      for (const step of picked.steps) await expect(latest.locator(`[data-plan-card-step="${step.id}"]`)).toContainText(step.title);
      // 卡片收进胶囊的面板后（v0.10.2 需求15 批次03）宽度上限来自居中的面板（约 960px 封顶），
      // 不再跟着消息内容列走；右侧栏开不开都不影响它。
      const attentionOpen = (await page.locator('[data-right-sidebar][data-command-center-sidebar="attention"]').count()) > 0;
      if (attentionOpen) {
        await page.locator("[data-right-sidebar] [data-right-sidebar-collapse]").first().click();
        await expect(page.locator("[data-right-sidebar]")).toHaveCount(0, { timeout: 6000 });
      }
      const measure = () =>
        page.evaluate(() => {
          const card = document.querySelector('[data-plan-card][data-plan-card-latest="true"]');
          const grid = card.querySelector("[data-plan-card-steps]");
          // 宽度上限 = 居中面板那一层（卡片在它里面）。
          const column = card.closest("[data-lead-plan-panel]") ?? card.parentElement;
          const rect = (el) => Math.round(el.getBoundingClientRect().width);
          return {
            card: rect(card),
            column: rect(column),
            columns: getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length,
            tiles: grid.querySelectorAll("[data-plan-card-step]").length,
          };
        });
      const geo = await measure();
      if (geo.columns < 2) throw new Error(`步骤网格只有 ${geo.columns} 列（视口宽 ${page.viewportSize()?.width}px）`);
      if (geo.tiles !== picked.steps.length) throw new Error(`网格里 ${geo.tiles} 格，任务有 ${picked.steps.length} 步`);
      await latest.scrollIntoViewIfNeeded();
      await ctx.shot("SF2-会话里的方案卡片");

      // 宽度上限：窗口拉宽后内容列按比例变宽，卡片不该跟着变。
      ctx.state.sf2Wide = true;
      await ctx.app.setViewport(WIDE_VIEWPORT);
      await ctx.app.sleep(600);
      const wide = await measure();
      await ctx.shot("SF2-宽窗口下的方案卡片");
      ctx.state.sf2Wide = false;
      await ctx.app.setViewport(DEFAULT_VIEWPORT);
      if (wide.card > 1000) {
        throw new Error(`窗口 2400px 宽时方案卡片宽 ${wide.card}px：卡片跟着窗口变宽，面板的宽度上限（约 960px）没起作用`);
      }
      await closeLeadPlan(ctx);
      await showBoard(ctx);
      const detailBox = taskDetail(ctx, picked.task.id);
      await expect(detailBox.locator("li[data-step-id]")).toHaveCount(picked.steps.length, { timeout: 15000 });
      for (const step of picked.steps) await expect(detailBox.locator(`li[data-step-id="${step.id}"]`)).toContainText(step.title);
      return {
        任务: picked.task.id.slice(0, 8),
        步骤数: picked.steps.length,
        右侧栏: attentionOpen ? "「需要你处理」自己弹开了，收起后量的" : "没开",
        "卡片宽 / 面板宽（1440）": `${geo.card} / ${geo.column}`,
        "卡片宽 / 面板宽（2400）": `${wide.card} / ${wide.column}`,
        网格列数: `${geo.columns}（1440）/ ${wide.columns}（2400）`,
        和看板比对: "逐步标题一致",
      };
    },
  },
  {
    id: "SF-3",
    name: "在会话里发起任务（事项明确）：主智能体不问、同一轮里直接把方案交上来；不露内部内容 → 卡片 = 看板",
    feature: "会话发起任务 / 出方案在同一轮里（没有飘着的按钮、事项明确不问；出方案改成一段）",
    steps: "把卡的「自动执行」默认弄成不勾 → 左栏「新建任务」→ 在新会话页打一句事项明确的话 → 回车 → 刚建完看会话上方（截图）→ 等主智能体这一轮说完（盯着有没有提问卡、有没有「正在出方案…」分隔线）→ 核对卡片与看板 → 看任务详情里的验收标准 → 取消任务",
    expect: "任务是「还没有方案」、目标就是那句话、分派模型是 flash；刚建完时会话上方没有飘着的「不填验收标准」；主智能体一次都没问（没有提问卡），任务里记着它自己定的验收标准，任务详情里的「验收标准」写的就是这一组（回复里提不提不作判据）；方案在回答的这一轮里就交了（会话里没有「正在出方案…」分隔线），没有多出用户没打的气泡，没有露出引擎的提示词或方案文字；方案出来后卡片上的步骤 = 看板上的步骤；任务停在待确认方案",
    needs: "model",
    timeoutMs: 900000,
    restore: async (ctx) => {
      try {
        return await ccRestore(ctx);
      } finally {
        ctx.state.sfTaskId = null;
      }
    },
    // 判别线：会话上方还飘着「不填验收标准」 / 事项明确主智能体还是问了（出方案前又问一次同理）/ 任务里没记验收标准 / 任务详情里的验收标准和任务上记的对不上 /
    // 出方案期间出现分隔线（方案不是同一轮交的）/ 期间多出一个「用户」气泡（引擎的提示词）/ 会话里露出方案 JSON / 卡片和看板对不上 —— 会红。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      const autoRunNote = await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-sf3-");
      const tag = nonce();
      // 事项明确：做成什么、有多少、多大、只要什么文件都说了——主智能体该自己定验收标准、当轮交出方案，不引导它问。
      const goal =
        `在项目「${proj.name}」的 docs 目录下写一份小说设定文档 novel-plan.md：一共 10 章，每章列出 3 个情节点，每个情节点 2 到 3 句话；` +
        `只要这一个文件，不要别的。（e2e ${tag}）`;
      const task = await startFromConversation(ctx, goal);
      if (task.status !== "pending") throw new Error(`刚发起的任务状态是「${task.status}」，应是还没有方案`);

      const problems = [];
      const conv = leadConv(ctx);
      // 「出方案改成一段」起方案在回答的这一轮里就交了（这一轮还没说完就可能落地）：从刚发起起就盯——提问卡
      //（事项明确不该问；问了记一笔并替人答一句让它继续）、「正在出方案…」分隔线、多出的用户气泡、露出的内部内容。
      // 先等你打的那一句显示出来再开始数用户气泡（基数取早了，这一句本身会被当成「多出来的」）。
      await expect(userBubblesOf(conv).first(), "你打的那一句话显示在会话里").toBeVisible({ timeout: 30000 });
      const watched = await watchPlanTurn(ctx, { usersBefore: await userBubblesOf(conv).count() });
      const askedAgain = watched.problems.find((text) => text.startsWith("出方案之前主智能体又问了一次"));
      if (askedAgain) {
        problems.push(`事项明确的任务，主智能体还是问了：${askedAgain.replace(/^出方案之前主智能体又问了一次：/, "")}`);
        await ctx.shot(`SF3-事项明确却问了-${tag}`);
      }
      problems.push(...watched.problems.filter((text) => text !== askedAgain).map((text) => `出方案期间：${text}`));
      if (watched.sawDivider) problems.push("出方案期间会话里出现了「正在出方案…」分隔线：方案不是在回答的这一轮里交的（考卷那一轮又来了）");
      if (watched.detail.task.status !== "confirming" || !watched.detail.steps.length) {
        problems.push(`方案没有落地（状态 ${watched.detail.task.status}）：${timeline(watched.detail)}；${await planNotLandedNote(ctx)}`);
      }
      // 验收标准：主智能体自己定了标准、没有问人的时候，回复里不要求明说——
      // 标准记在任务上，人在确认之前到任务详情里看得到就行。回复里它自己提没提，只记一笔，不作判据。
      // 判别线：任务上没记标准 / 任务详情里「验收标准」那一块和任务上记的对不上 —— 会红。
      const standards = watched.detail.task.acceptance || "";
      if (!standards) problems.push("任务里没有记验收标准（主智能体自己定的那一组）");
      if (!problems.length) await checkCardAgainstBoard(ctx, watched.detail, { acceptance: standards });
      // 有问题：先拍下出问题时的会话，再收尾（收尾会把界面切到看板，运行器的「失败现场」拍到的就不是这里了）。
      if (problems.length) await ctx.shot(`SF3-有问题时-会话现场-${tag}`);
      const before = await finishTask(ctx, task.id);
      if (problems.length) throw new Error(problems.join("；"));
      return {
        任务: task.id.slice(0, 8),
        分派模型: `${task.dispatcher_provider}/${task.dispatcher_model}`,
        你打的: goal.slice(0, 40),
        会话上方: "没有飘着的「不填验收标准」",
        主智能体问了几次: 0,
        任务里记的验收标准: standards.slice(0, 80),
        任务详情里的验收标准: "和任务上记的一致",
        "回复里它自己提了「验收 / 标准」（不作判据）": /验收|标准/.test(await assistantText(conv)),
        出方案期间: { "方案在同一轮里交的（没有考卷那一轮）": !watched.sawDivider, 多出的用户气泡: 0, 内部内容露出: 0 },
        方案步骤: watched.detail.steps.map((s) => s.title),
        卡片对看板: "逐步一致",
        自动执行默认: autoRunNote,
        收尾: `${before} → 已取消任务（数据留着）`,
      };
    },
  },
  {
    id: "SF-4",
    name: "在会话里发起任务（话很含糊）：主智能体至多问一次、选项里带「不填」；答完不再确认、直接出方案",
    feature: "会话发起任务 × 验收标准（不引导智能体反复问：真问时至多一次）",
    steps: "左栏「新建任务」→ 打一句没有可验收内容的话 → 回车 → 等主智能体问（它不问、自己定了标准直接出方案的话，这条路没走到、如实跳过）→ 提问卡选「不填」那一项提交 → 出方案期间盯屏幕（看它还问不问）→ 等方案出来 → 核对卡片 → 取消任务",
    expect: "主智能体问了一次；提问卡的选项里有一项是「不填验收标准，直接出方案」这一类，选了之后不再追问、直接出方案，任务里不记验收标准；出方案期间没有多出用户没打的气泡、不露内部内容；卡片 = 看板步骤；任务停在待确认方案。主智能体不问时这条用例如实跳过（不算通过）——「问了只问一次、选项带不填」由话里明说要它问的 SF-4b / SF-4c 覆盖",
    needs: "model",
    // 等第一句回答最多 480 秒、出方案 360 秒，加上开头登记项目等：用例总时限留出余量（顶到总时限时报的是「用例超时」，看不出卡在哪一步）。
    timeoutMs: 1050000,
    restore: async (ctx) => {
      try {
        return await ccRestore(ctx);
      } finally {
        ctx.state.sfTaskId = null;
      }
    },
    // 判别线：问了两次（答完又问）/ 提问卡的选项里没有「不填」这一类 / 选了不填任务里却记着验收标准 / 回答之后不出方案 /
    // 卡片和看板对不上 —— 会红。主智能体没问：跳过。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-sf4-");
      const tag = nonce();
      // 故意含糊：说不出「做到什么样算完」。提示词把提问定成例外——真提炼不出才问，只问一次，选项里带「不填」。
      const goal = `帮我把项目「${proj.name}」的那个弄一下。（e2e ${tag}）`;
      const task = await startFromConversation(ctx, goal);
      // 话故意含糊：主智能体常常自己定标准往下走，会花好几分钟翻文件（实测一次跑了近三分钟的 find），
      // 第一句回答要等得比平时久。
      const first = await waitLeadReply(ctx, { what: "主智能体的第一句回答", stopAtQuestion: true, budgetMs: 480000 });
      const problems = [];
      // 不问也合规（「至多问一次」）——但这条用例要验的是「真问了的时候只问一次、选项带不填」：没问就是这条路没走到，
      // 如实跳过，不算通过（和 SF-4b / SF-4c 同一个口径）。
      if (!first.asked) {
        await ctx.shot(`SF4-主智能体没问-${tag}`);
        const current = await getTask(ctx, task.id);
        await finishTask(ctx, task.id);
        ctx.skip(`主智能体没有用提问卡问——「问一次、选项带不填」这条路没走到（话里明说要它问的 SF-4b / SF-4c 覆盖那一段）；时间线：${timeline(current).slice(0, 200)}`);
      }
      await ctx.shot(`SF4-主智能体问了一次-${tag}`);
      const shown = await readQuestion(ctx);
      const skipIndex = skipOptionIndex(shown.options);
      if (skipIndex < 0) problems.push(`提问卡的选项里没有带「不填」字样的那一项：${shown.options.join(" / ")}`);
      const askedInfo = await answerQuestion(ctx, skipIndex >= 0 ? { index: skipIndex } : { customText: "不填验收标准，直接出方案。" });
      // 出方案期间：它要是又问一次，watchPlanTurn 记下来并替人答一句。基数 = 答完那一下的用户气泡数。
      const usersBefore = await usersAfterAnswer(ctx, first);
      const watched = await watchPlanTurn(ctx, { budgetMs: 360000, usersBefore });
      problems.push(...watched.problems.map((text) => `出方案期间：${text}`));
      if (watched.sawDivider) problems.push("出方案期间会话里出现了「正在出方案…」分隔线：方案不是在回答的这一轮里交的（考卷那一轮又来了）");
      if (watched.detail.task.status !== "confirming" || !watched.detail.steps.length) {
        problems.push(`回答之后方案没有落地（状态 ${watched.detail.task.status}）：${timeline(watched.detail)}；${await planNotLandedNote(ctx)}`);
      }
      const stored = watched.detail.task.acceptance || "";
      // 只有卡上真有「不填」、人也选了它，「任务里记着验收标准」才是问题。
      if (skipIndex >= 0 && stored) problems.push(`选了不填，任务里却记着验收标准：「${stored.slice(0, 60)}」`);
      if (!problems.length) await checkCardAgainstBoard(ctx, watched.detail);
      // 有问题：先拍下出问题时的会话，再收尾（收尾会把界面切到看板）。
      if (problems.length) await ctx.shot(`SF4-有问题时-会话现场-${tag}`);
      const before = await finishTask(ctx, task.id);
      if (problems.length) throw new Error(problems.join("；"));
      return {
        任务: task.id.slice(0, 8),
        分派模型: `${task.dispatcher_provider}/${task.dispatcher_model}`,
        你打的: goal.slice(0, 40),
        主智能体问了几次: 1,
        提问卡: { 问题: shown.prompt.slice(0, 60), 选项: shown.options, 怎么答的: askedInfo.how },
        任务里记的验收标准: stored ? stored.slice(0, 80) : "（空：选了不填）",
        "方案在同一轮里交的（没有考卷那一轮）": !watched.sawDivider,
        方案步骤: watched.detail.steps.map((s) => s.title),
        收尾: `${before} → 已取消任务（数据留着）`,
      };
    },
  },
  ...askPathCases,
  {
    id: "SF-5",
    name: "步骤写了没登记的真实目录：自动登记成项目，方案照常通过",
    feature: "分派 × 项目（步骤写的目录自动登记成项目）",
    steps: "新建一个临时目录（带一个 README）→ 经表单建任务，要做的就是在这个目录里追加一行 → 等方案出来 → 看这一步的项目是不是它、项目清单里有没有它、时间线有没有「已登记」→ 取消任务",
    expect: "方案里有一步的项目就是这个目录；项目清单多出它；时间线有一条「已登记项目」；方案通过（不是被打回）；任务停在待确认方案",
    needs: "model",
    timeoutMs: 900000,
    restore: async (ctx) => {
      try {
        return await ccRestore(ctx);
      } finally {
        if (!ctx.keepData && ctx.state.sf5Dir && fs.existsSync(ctx.state.sf5Dir)) fs.rmSync(ctx.state.sf5Dir, { recursive: true, force: true });
      }
    },
    // 判别线：目录真实存在却被打回「不在可用项目清单里」/ 分派者三次都没过 / 项目清单里没有它 / 步骤的项目不是它 —— 会红。
    // 方案落地了、但分派者把这一步的项目设成了别的（没走到自动登记这条路）：前提没成立，如实跳过并写明它把项目设成了什么。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      const tag = nonce();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jishu-sf5-${tag}-`));
      fs.writeFileSync(path.join(dir, "README.md"), `# 演示目录 ${tag}\n\n这是一个还没在 Jishu Hub 里登记的目录。\n`);
      ctx.state.sf5Dir = dir;
      const projectsBefore = (await ctx.app.invoke("command_center_projects")) ?? [];
      if (projectsBefore.some((p) => normPath(p.path) === normPath(dir))) ctx.skip("临时目录已经在项目清单里了，测不了「没登记」");
      await ensureNotAutoRun(ctx);
      const goal =
        `只做一件事：在目录 ${dir} 里，把 README.md 末尾追加一行「sf ${tag}」。这是那个目录自己的事，请把这一步的项目就设成这个目录` +
        `（它还没登记，可以登记）；不要用别的项目。`;
      const task = await createTask(ctx, { goal, scope: [], tier: "全托管", autoRun: false });
      const planned = await waitTask(ctx, task.id, (d) => d.steps.length > 0 && d.task.status !== "dispatching", { budgetMs: 300000, stepMs: 1000 });
      if (planned.timedOut) throw new Error(`等了 5 分钟方案没出来：${timeline(planned.detail)}`);
      const used = planned.detail.steps.filter((s) => normPath(s.project_path) === normPath(dir));
      if (!used.length) {
        // 没有哪一步用这个目录：方案被打回（甚至三次都没过、放弃）也是这个样子——那是缺陷，不是「前提不成立」。
        const rejected = planned.detail.events.some(
          (e) => e.kind === "dispatch_gave_up" || /不在可用项目清单|登记失败|不是本机存在的目录/.test(e.text || ""),
        );
        if (rejected || planned.detail.steps.length === 0) {
          throw new Error(`目录真实存在，方案却没有一步落在它上面（被打回 / 没落地）：${timeline(planned.detail)}`);
        }
        ctx.skip(
          `方案落地了，但没有一步用这个目录（步骤的项目是：${planned.detail.steps.map((s) => s.project_path).join("、")}）——自动登记这条路径没被走到`,
        );
      }
      if (planned.detail.task.status !== "confirming") throw new Error(`方案落地后任务状态是「${planned.detail.task.status}」：${timeline(planned.detail)}`);
      const projectsAfter = (await ctx.app.invoke("command_center_projects")) ?? [];
      const registered = projectsAfter.filter((p) => normPath(p.path) === normPath(dir));
      if (!registered.length) throw new Error("步骤用了这个目录，项目清单里却没有它");
      const registeredEvents = planned.detail.events.filter((e) => /已登记/.test(e.text || ""));
      if (!registeredEvents.length) throw new Error(`时间线里没有「已登记项目」：${timeline(planned.detail)}`);
      await showBoard(ctx);
      await expect(ccPage(ctx).locator(`li[data-step-id="${used[0].id}"]`)).toContainText(registered[0].name, { timeout: 15000 });
      await ctx.shot(`SF5-没登记的目录自动登记-${tag}`);
      const before = await finishTask(ctx, task.id);
      return {
        任务: task.id.slice(0, 8),
        目录: path.basename(dir),
        登记后的项目名: registered[0].name,
        这一步的项目: used[0].project_path,
        时间线: registeredEvents.map((e) => e.text).join(" | "),
        收尾: `${before} → 已取消任务（数据留着）`,
      };
    },
  },
  {
    id: "SF-6",
    name: "看板表单发起的任务：出方案中途才切到「会话」页签，接得上这一轮、方案落地后卡片在",
    feature: "出方案在同一轮里 × 接上跑到一半的会话（看板发起的也是「一段话发进主智能体会话」）",
    steps: "经表单建一个任务（「自动执行」不勾，方案出来停在待确认）→ 建完先停在看板，等两秒让主智能体先开口 → 点「会话」页签 → 盯到方案出来 → 核对卡片与看板 → 取消任务",
    expect: "切过去时会话里已经画着系统整理好的第一句话（目标 + 验收标准），主智能体这一轮接得上（停止钮在，或它写给人看的话已经画出来了）；没有「正在出方案…」分隔线、没有多出用户没打的气泡、没有露出内部内容；方案出来后卡片 = 看板步骤",
    needs: "model",
    timeoutMs: 900000,
    restore: async (ctx) => {
      try {
        return await ccRestore(ctx);
      } finally {
        ctx.state.sfTaskId = null;
      }
    },
    // 判别线：切过去之后接不上这一轮（第一句不在、停止钮不在、主智能体写给人看的话也没有）/ 出现「正在出方案…」分隔线 /
    // 方案落地后卡片不出来 —— 会红。方案出得太快（切过去时已经出完）：前提没成立，如实跳过。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      const autoRunNote = await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-sf6-");
      const tag = nonce();
      // 要四步、四个文件：方案长一点，这一轮多跑一会儿，切过去赶得上。
      const goal =
        `给项目「${proj.name}」补一套入门文档，分四步做，每步一个文件：README（项目是什么）、安装步骤、常用命令、目录结构说明。` +
        `（e2e ${tag}）`;
      const task = await createTask(ctx, {
        goal,
        acceptance: "项目根目录多出四个 Markdown 文件，各写一节内容。",
        scope: [],
        tier: "全托管",
        autoRun: false,
      });
      ctx.state.sfTaskId = task.id;
      if (!/flash/i.test(`${task.dispatcher_provider}/${task.dispatcher_model}`)) {
        ctx.skip(`表单用的分派模型是 ${task.dispatcher_provider}/${task.dispatcher_model}，不是 flash`);
      }
      // 建完先停在看板（createTask 收尾切过去的）。故意等一会儿再切会话：让主智能体这一轮先跑起来。
      await ctx.app.sleep(2000);
      const current = await getTask(ctx, task.id);
      if (current.task.status !== "pending") {
        ctx.skip(`切过去之前方案已经出完了（任务状态 ${current.task.status}）：没赶上出方案中途`);
      }
      await showChat(ctx);
      const conv = leadConv(ctx);
      await expect(conv).toBeVisible({ timeout: 30000 });
      // 切过来时：系统整理好的第一句在；主智能体这一轮接得上——停止钮在，或者它写给人看的话已经画出来了。
      await expect(userBubblesOf(conv).first(), "会话页签里第一句是整理好的那段话").toContainText("请安排这个任务", { timeout: 30000 });
      const live = (await stopButton(conv).count()) > 0 || /验收|方案|步骤|安排/.test(await conv.innerText().catch(() => ""));
      if (!live) throw new Error("切到会话页签之后接不上主智能体这一轮：停止钮不在，它写给人看的话也没有");
      await ctx.shot(`SF6-出方案中途切到会话-${tag}`);
      // 这条会话里人一句话都没说过，只有系统整理的那一句：多出任何一个用户气泡都是引擎的提示词露出来了。
      const watched = await watchPlanTurn(ctx, { budgetMs: 360000, usersBefore: 1 });
      if (watched.sawDivider) {
        throw new Error("出方案中途切到会话页签：出现了「正在出方案…」分隔线，方案不是在回答的这一轮里交的（考卷那一轮又来了）");
      }
      if (watched.problems.length) throw new Error(`出方案期间：${watched.problems.join("；")}`);
      if (watched.detail.task.status !== "confirming" || !watched.detail.steps.length) {
        throw new Error(`方案没有落地（状态 ${watched.detail.task.status}）：${timeline(watched.detail)}`);
      }
      await checkCardAgainstBoard(ctx, watched.detail);
      const before = await finishTask(ctx, task.id);
      return {
        任务: task.id.slice(0, 8),
        分派模型: `${task.dispatcher_provider}/${task.dispatcher_model}`,
        切过去时: `任务 ${current.task.status}，会话里 ${current.events.length} 条时间线；接上了这一轮`,
        "方案在同一轮里交的（没有考卷那一轮）": !watched.sawDivider,
        多出的用户气泡: 0,
        方案步骤: watched.detail.steps.map((s) => s.title),
        卡片对看板: "逐步一致",
        自动执行默认: autoRunNote,
        收尾: `${before} → 已取消任务（数据留着）`,
      };
    },
  },
  {
    id: "TL-D1",
    name: "模型设置里按模型选「思考深度」：新会话实际用的就是那一档；选回「默认」后恢复",
    feature: "模型设置 × 思考深度（按模型逐个设置）",
    steps: "管理页 → 模型设置 → 在当前激活的模型那一行把「思考深度」选成「高」→ 回会话工作区新开对话发一句短的 → 等回合结束读输入框上方的档位 → 回模型设置选回「默认」→ 再新开对话发一句短的 → 读档位（做之前先发一句量基线）",
    expect: "选了「高」之后存下来了（读回的默认档位表里是这个模型 = 高），列表下面没有报错；新会话跑起来后档位显示「高」；选回「默认」后那条记录没了；再开会话档位回到原来的那一档（基线）",
    needs: "model",
    timeoutMs: 600000,
    restore: async (ctx) => {
      const saved = ctx.state.tlThinking;
      if (!saved) return { 还原: "不需要（本轮没改过思考深度）" };
      ctx.state.tlThinking = null;
      await openModelSettings(ctx);
      await ctx.page.locator(`[data-model-thinking-default="${saved.model}"] select`).first().selectOption(saved.original);
      await expect
        .poll(async () => (await ctx.app.invoke("get_model_thinking_levels", { agentId: saved.agentId }))?.[saved.key], { timeout: 10000 })
        .toBe(saved.original || undefined);
      return { 还原: `思考深度已调回「${saved.original || "默认"}」` };
    },
    // 判别线：模型行上没有「思考深度」下拉 / 选了没存上 / 新会话的档位不是选的那一档 / 选回默认后记录还在、档位没回到基线 —— 会红。
    run: async (ctx) => {
      const { page } = ctx;
      const agentId = await ctx.app.chatAgentId();
      const active = await ctx.app.invoke("get_active", { agentId });
      if (!active) ctx.skip("这个智能体没有激活模型：模型行上找不到要测的那一个");
      const key = `${active.provider}/${active.model}`;
      if (!/flash/i.test(active.model)) ctx.skip(`当前激活的模型是 ${key}，不是 flash（要发两句短消息，测试一律用 flash）——先在聊天页换成 flash 再跑`);
      const levelsOf = async () => (await ctx.app.invoke("get_model_thinking_levels", { agentId })) ?? {};
      const original = (await levelsOf())[key];
      if (original !== undefined && original !== "") {
        ctx.skip(`模型 ${key} 原本就单独设过思考深度「${original}」：这个用例要动它的档位、收尾按「没设过」调回——先在模型设置里把它选回「默认」再跑`);
      }

      // 新会话跑一句：档位选择器显示的是实际生效的那一档。
      const roundLabel = async (name) => {
        await settleWorkspace(ctx);
        await ctx.app.newConversation();
        await ctx.app.closeGuideCards();
        await ctx.app.send(`只回复两个字：收到。${nonce()}`);
        if (!(await ctx.app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
        await ctx.app.waitTurn({ budgetMs: 180000 });
        // 连接建立后选择器会从「默认」换成实际生效的那一档；等到它换过来再读。
        let label = "";
        for (let i = 0; i < 40; i++) {
          label = await thinkingLabel(page);
          if (label !== "默认") break;
          await ctx.app.sleep(500);
        }
        await ctx.shot(name);
        return label;
      };
      // 基线：这个模型原本实际用的档位（项目里设过默认档位时可能本来就是「高」，那就分不出「选了高」和「没选」）。
      const labelBase = await roundLabel("TLD1-基线");
      if (labelBase === "高") ctx.skip(`模型 ${key} 原本实际用的档位就是「高」（项目或模型自己的默认），分不出「选了高」和「没选」`);

      await openModelSettings(ctx);
      const select = page.locator(`[data-model-thinking-default="${active.model}"] select`).first();
      await expect(select).toBeVisible({ timeout: 15000 });
      ctx.state.tlThinking = { agentId, key, model: active.model, original: "" };
      await select.selectOption("high");
      await expect.poll(async () => (await levelsOf())[key], { timeout: 10000 }).toBe("high");
      await expect(page.locator("[data-model-thinking-error]")).toHaveCount(0);
      await ctx.shot("TLD1-模型行上选思考深度");

      const labelHigh = await roundLabel("TLD1-新会话实际用高");
      if (labelHigh !== "高") throw new Error(`思考深度选了「高」，新会话的档位却显示「${labelHigh}」`);

      // 选回「默认」。
      await openModelSettings(ctx);
      await select.selectOption("");
      await expect.poll(async () => (await levelsOf())[key], { timeout: 10000 }).toBe(undefined);
      ctx.state.tlThinking = null;
      const labelDefault = await roundLabel("TLD1-选回默认后的新会话");
      if (labelDefault !== labelBase) {
        throw new Error(`选回「默认」之后新会话的档位是「${labelDefault}」，没有回到原来的「${labelBase}」`);
      }
      return {
        模型: key,
        原本的档位: labelBase,
        选了高之后新会话的档位: labelHigh,
        选回默认之后新会话的档位: labelDefault,
      };
    },
  },
];
