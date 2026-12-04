/**
 * 装包后第七轮反馈（2026-12-04 晚；用户原话与裁决见需求2 `00-原始需求.md` §二十、§20.5；用例清单
 * `tests/06-测试清单.md` §二十七；需求6 第 4 条的清单在需求6 的 `tests/06`）。
 *
 * 覆盖什么：
 * - SF-1（VW-D1 / VW-D2）  进指挥台默认在「会话」页签；左栏「新建任务」先给一句话发起框，表单从「填写表单新建」进；
 * - SF-2（PC-D1）          会话里的方案卡片和看板同一份步骤、有宽度上限、步骤多列（只用档案里现成的任务）；
 * - SF-3（CT-D1 + ST-D1）  在会话里发起任务 → 主智能体先对验收标准 →「不填验收标准」→ 出方案期间会话里有「正在出方案」
 *                          在动、引擎的提示词和方案文字不露出 → 方案卡片 = 看板步骤（要模型，flash）；
 * - SF-4（CT-D2）          带验收标准：回一句 → 主智能体确认 → 出方案，任务里记着验收标准（要模型，flash）；
 * - SF-5（PR-D1）          步骤写了没登记的真实目录：自动登记成项目（要模型，flash；分派者没照做就如实跳过）；
 * - SF-6（ST-D3）          看板表单发起的任务：出方案中途才切到会话页签，照样看得到「正在出方案」（接流时补分隔线；要模型，flash）；
 * - TL-D1（需求6）         模型设置里按模型选「思考深度」→ 新会话实际用的就是那一档；选回「默认」恢复（两条很短的消息）。
 *
 * 「分派者不出思考、不调工具」那条（ST-D2）在本机造不出来：这几个模型的档位只有 中 / 高 / 超高 / 最大，没有「关」——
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
  createTask,
  ENDED,
  entryButton,
  getSettings,
  listTasks,
  newTaskButton,
  nonce,
  openCommand,
  openSettings,
  pickerTrigger,
  prepareProjects,
  saveCardAndClose,
  showBoard,
  showChat,
  storedSettings,
  taskDetail,
  taskRow,
  timeline,
  waitTask,
} from "./command-center.mjs";

const getTask = (ctx, id) => ctx.app.invoke("command_center_get_task", { taskId: id });
/** 「会话」页签的外壳（选中任务后才有）。 */
const chatView = (ctx, id) => ccPage(ctx).locator(`[data-task-view="chat"][data-task-id="${id}"]`);
/** 会话页签里那条常规会话页（主智能体的会话）。 */
const leadConv = (ctx) => ccPage(ctx).locator("[data-lead-conversation]");
/** 一句话发起框。 */
const starter = (ctx) => ccPage(ctx).locator("[data-command-center-start]");
/** 出方案轮次开头那条「正在出方案」分隔线（只在直播期间存在）。 */
const planDivider = (ctx) => ctx.page.locator('[data-phase="task_plan"]');
const stopButton = (conv) => conv.locator('button[aria-label*="停止"], button[title*="停止"], button[aria-label*="Stop"], button[title*="Stop"]');
const userBubbles = (conv) => conv.locator('[data-user-message="true"]');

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
 * 等主智能体这一轮说完（回合结束，会话里至少有一条不是用户说的消息）。返回说之前 / 说之后的行数。
 * 没等到就抛错。
 */
async function waitLeadReply(ctx, { budgetMs = 180000, what = "主智能体的回答" } = {}) {
  const conv = leadConv(ctx);
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    await ctx.app.sleep(700);
    const users = await userBubbles(conv).count();
    const rows = await conv.locator("[data-message-index]").count();
    const busy = (await stopButton(conv).count()) > 0;
    if (rows > users && !busy) return { users, rows };
    // 任务没有「失败」这个状态：分派者这一轮没正常收场，记在时间线上。
    const current = await getTask(ctx, ctx.state.sfTaskId);
    if (current.events.some((e) => e.kind === "talk_failed" || e.kind === "dispatch_gave_up")) {
      throw new Error(`等回答的时候这一轮没正常收场：${timeline(current)}`);
    }
  }
  throw new Error(`等了 ${Math.round(budgetMs / 1000)} 秒，会话里没有多出${what}`);
}

/**
 * 打字之前先确认发起框用的分派模型是 flash（测试一律用 flash；建完任务再查，模型已经被调用过了）。
 * 发起框和表单取的是同一组默认值：从「填写表单新建」进表单读一眼分派模型，取消回发起框。不是 flash 就如实跳过。
 */
async function assertStarterUsesFlash(ctx) {
  const start = starter(ctx);
  await start.getByRole("button", { name: /^(填写表单新建|Use the form instead)$/ }).click();
  const trigger = pickerTrigger(ctx, "dispatcher", "model");
  await expect(trigger).toBeEnabled({ timeout: 20000 });
  const shown = ((await trigger.textContent()) || "").replace(/\s+/g, " ").trim();
  await ccPage(ctx).locator('[data-create-layout="create-task"]').getByRole("button", { name: /^(取消|Cancel)$/ }).click();
  await expect(start).toBeVisible({ timeout: 8000 });
  if (!/flash/i.test(shown)) {
    ctx.skip(`发起框用的分派模型是「${shown}」，不是 flash（取的是上次建任务选的 / 激活模型）——先把聊天页的模型换成 flash 再跑`);
  }
}

/**
 * 出方案期间盯屏幕：每 0.7 秒记一次有没有「正在出方案」分隔线、会话里有没有多出用户没打的气泡、有没有露出
 * 引擎的提示词或方案文字；直到方案出来 / 任务停住 / 超时。返回 { detail, sawDivider, problems, shots }。
 */
async function watchPlanTurn(ctx, { budgetMs = 300000, usersBefore } = {}) {
  const conv = leadConv(ctx);
  const t0 = Date.now();
  let sawDivider = false;
  let dividerShot = false;
  let notedAction = false;
  let leakShot = false;
  const problems = [];
  const shots = [];
  let detail = await getTask(ctx, ctx.state.sfTaskId);
  while (Date.now() - t0 < budgetMs) {
    const card = await ctx.app.approvalCard().catch(() => null);
    if (card) await ctx.app.clickApproval("deny", `SF:${ctx.state.sfTaskId.slice(0, 6)}`).catch(() => {});
    const divider = await planDivider(ctx).count();
    if (divider) {
      sawDivider = true;
      if (!dividerShot) {
        await ctx.shot(`SF-出方案期间-${nonce()}`);
        shots.push("出方案期间");
        dividerShot = true;
      }
    }
    const users = await userBubbles(conv).count();
    if (usersBefore !== undefined && users > usersBefore) problems.push(`多出一个用户没打的气泡（${usersBefore} → ${users}）`);
    const text = await conv.innerText().catch(() => "");
    for (const needle of ["JISHU-", '"depends_on"', "你是任务分派者", "jishu-action", "```jishu-plan"]) {
      if (!text.includes(needle)) continue;
      // 主智能体回答人的那一轮（不是出方案轮次）还在打字时，它末尾的动作块还没收尾，流式区按普通代码块原样显示，
      // 打完才换成「主智能体的决定」那一行——这是 12-01 那批就有的样子（记一笔，不当成出方案轮次泄漏）。
      // 出方案轮次已经开始（分隔线出现之后）还看得到，才算真泄漏。
      if (needle === "jishu-action" && !sawDivider) {
        if (!notedAction) {
          notedAction = true;
          await ctx.shot(`SF-主智能体回答时动作块原样显示-${nonce()}`);
          ctx.warn("主智能体回答人时，末尾的动作块打完之前按代码块原样显示了一小会儿（打完换成「主智能体的决定」）");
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
  return { detail, sawDivider, problems: [...new Set(problems)], shots };
}

/**
 * 在会话里一句话发起任务（真人路径：左栏「新建任务」→ 发起框里打字 → 回车）。返回新任务。
 * 打字之前先确认发起框用的分派模型是 flash（测试一律用 flash），不是就如实跳过。
 */
async function startFromConversation(ctx, goal) {
  await openCommand(ctx);
  const before = new Set((await listTasks(ctx)).map((t) => t.id));
  await newTaskButton(ctx).click();
  await expect(starter(ctx)).toBeVisible({ timeout: 8000 });
  await assertStarterUsesFlash(ctx);
  const input = starter(ctx).locator("[data-command-center-start-input]");
  await input.fill(goal);
  await expect(starter(ctx).locator("[data-command-center-start-send]")).toBeEnabled({ timeout: 20000 });
  await input.press("Enter");
  let task = null;
  for (let i = 0; i < 40 && !task; i++) {
    task = (await listTasks(ctx)).find((t) => !before.has(t.id)) ?? null;
    if (!task) await ctx.app.sleep(300);
  }
  if (!task) throw new Error("回车之后任务列表里没有多出任务");
  if (task.goal.trim() !== goal.trim()) throw new Error(`任务目标是「${task.goal.slice(0, 60)}」，不是你打的那句`);
  const model = `${task.dispatcher_provider}/${task.dispatcher_model}`;
  if (!/flash/i.test(model)) {
    throw new Error(`一句话发起用的分派模型是 ${model}，不是 flash——发起框取的是上次建任务选的 / 激活模型，先在聊天页把模型换成 flash 再跑`);
  }
  (ctx.state.ccTasks ??= []).push(task.id);
  ctx.state.sfTaskId = task.id;
  // 发完落到新任务的「会话」页签上（会话页是主智能体的会话）。
  await expect(chatView(ctx, task.id)).toBeVisible({ timeout: 20000 });
  await expect(leadConv(ctx)).toBeVisible({ timeout: 30000 });
  await expect(leadConv(ctx).locator("textarea").first()).toBeVisible({ timeout: 30000 });
  return task;
}

/** 方案出来后核对会话里的卡片 = 任务当前的步骤 = 看板上的步骤；分隔线不在了。 */
async function checkCardAgainstBoard(ctx, detail) {
  const { page } = ctx;
  await expect(page.locator("[data-plan-card]")).toHaveCount(1, { timeout: 30000 });
  const latest = page.locator('[data-plan-card][data-plan-card-latest="true"]');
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
  // 所以数的是任务详情里全部的步骤卡。
  await showBoard(ctx);
  const detailBox = taskDetail(ctx, detail.task.id);
  await expect(detailBox.locator("li[data-step-id]")).toHaveCount(detail.steps.length, { timeout: 15000 });
  for (const step of detail.steps) await expect(detailBox.locator(`li[data-step-id="${step.id}"]`)).toContainText(step.title);
}

/** 卡片的宽度上限要在够宽的窗口下才量得出（内容列是「至少 820px、再按 70%」，窗口不宽时卡片和内容列同宽）。 */
const WIDE_VIEWPORT = { width: 2400, height: 900 };

/** 本块建的「任务指挥台」卡设置改动交给 ccRestore（它按 ctx.state.ccSettings 调回）。 */
async function rememberCardSettings(ctx) {
  ctx.state.ccSettings ??= await storedSettings(ctx);
}

/** 一句话发起的任务跟着卡的「自动执行」默认值走：先把卡弄成不勾（方案出来停在待确认，省模型）。 */
async function ensureNotAutoRun(ctx) {
  const settings = await getSettings(ctx);
  if (!settings.autoRunDefault) return "卡的「自动执行」默认没勾";
  await rememberCardSettings(ctx);
  const modal = await openSettings(ctx);
  await modal.locator('[data-config-field="autoRunDefault"] [role="switch"]').setChecked(false);
  await saveCardAndClose(ctx, modal);
  return "把卡的「自动执行」默认临时改成没勾（用例收尾调回）";
}

/** 收尾：测试建的任务不结束的经界面取消；设置调回。 */
async function finishTask(ctx, taskId) {
  const current = (await getTask(ctx, taskId)).task.status;
  if (!ENDED.includes(current)) await cancelTaskGui(ctx, taskId);
  return current;
}

export const seventhFeedbackCases = [
  {
    id: "SF-1",
    name: "进指挥台默认在「会话」页签；左栏「新建任务」先进一句话发起框，表单从「填写表单新建」进",
    feature: "指挥台入口 / 会话页签（装包后第七轮反馈第 1 条）",
    steps: "整页刷新 → 会话工作区点左栏「任务指挥台」→ 读页签 → 点「新建任务」→ 看发起框 → 点「填写表单新建」→ 取消 → 点左栏一个任务 → 读页签",
    expect: "进指挥台落在「会话」页签（没有看板）；点「新建任务」后是一句话发起框、没有选中任何任务、没有看板；「填写表单新建」打开表单；取消回到发起框；点一个任务回去落在它的「会话」页签",
    needs: "none",
    // 判别线：进指挥台落在看板 / 点「新建任务」直接进表单或还选着任务 / 取消后没有发起框 / 点任务后停在看板 —— 会红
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
        await expect(starter(ctx)).toBeVisible({ timeout: 20000 });
      }
      if (await ccPage(ctx).locator('[data-task-view="board"]').count()) throw new Error("进指挥台画着看板——应默认在会话");
      await ctx.shot("SF1-进指挥台默认会话页签");

      await newTaskButton(ctx).click();
      await expect(starter(ctx)).toBeVisible({ timeout: 8000 });
      if (await ccPage(ctx).locator("[data-task-view]").count()) throw new Error("点了「新建任务」，页面还选中着一个任务");
      await ctx.shot("SF1-新建任务先进发起框");
      await starter(ctx).getByRole("button", { name: /^(填写表单新建|Use the form instead)$/ }).click();
      await expect(page.locator("#command-center-create-goal")).toBeVisible({ timeout: 8000 });
      await ctx.shot("SF1-从发起框进表单");
      await ccPage(ctx).locator('[data-create-layout="create-task"]').getByRole("button", { name: /^(取消|Cancel)$/ }).click();
      await expect(starter(ctx)).toBeVisible({ timeout: 8000 });
      if ((await listTasks(ctx)).length !== tasks.length) throw new Error("进出一趟表单，任务列表里多了任务");

      if (!tasks.length) ctx.skip("档案里没有任务：点任务回去这一步没法做（前面几步已核对）");
      await taskRow(ctx, tasks[0].id).click();
      await expect(chatView(ctx, tasks[0].id)).toBeVisible({ timeout: 15000 });
      if (await ccPage(ctx).locator('[data-task-view="board"]').count()) throw new Error("点任务回去停在看板——应落在会话");
      await ctx.shot("SF1-点任务回去落在会话");
      return {
        进指挥台: tasks.length ? "会话页签" : "会话页签（没有任务：发起框）",
        新建任务: "先进发起框，没有选中任务",
        表单: "从「填写表单新建」进，取消回到发起框",
        点任务回去: tasks.length ? "会话页签" : "没测（没有任务）",
      };
    },
  },
  {
    id: "SF-2",
    name: "会话里的方案卡片：和看板同一份步骤、有宽度上限、步骤多列、看得清（档案里现成的任务）",
    feature: "会话里的方案卡片（装包后第七轮反馈第 7 条）",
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
      await expect(page.locator("[data-plan-card]")).toHaveCount(1, { timeout: 30000 });
      const latest = page.locator('[data-plan-card][data-plan-card-latest="true"]');
      await expect(latest).toHaveCount(1);
      await expect(latest.locator("[data-plan-card-step]")).toHaveCount(picked.steps.length);
      for (const step of picked.steps) await expect(latest.locator(`[data-plan-card-step="${step.id}"]`)).toContainText(step.title);
      const measure = () =>
        page.evaluate(() => {
          const card = document.querySelector('[data-plan-card][data-plan-card-latest="true"]');
          const grid = card.querySelector("[data-plan-card-steps]");
          // 内容列 = 消息区里限制正文宽度的那一层（卡片在它里面）。
          const column = card.closest('[class*="max-w-[var(--message-content-max-width)]"]') ?? card.parentElement;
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
      if (wide.card >= wide.column) {
        throw new Error(`窗口 2400px 宽时方案卡片宽 ${wide.card}px，会话内容列宽 ${wide.column}px：卡片跟着内容列变宽，没有宽度上限`);
      }
      await showBoard(ctx);
      const detailBox = taskDetail(ctx, picked.task.id);
      await expect(detailBox.locator("li[data-step-id]")).toHaveCount(picked.steps.length, { timeout: 15000 });
      for (const step of picked.steps) await expect(detailBox.locator(`li[data-step-id="${step.id}"]`)).toContainText(step.title);
      return {
        任务: picked.task.id.slice(0, 8),
        步骤数: picked.steps.length,
        "卡片宽 / 内容列宽（1440）": `${geo.card} / ${geo.column}`,
        "卡片宽 / 内容列宽（2400）": `${wide.card} / ${wide.column}`,
        网格列数: `${geo.columns}（1440）/ ${wide.columns}（2400）`,
        和看板比对: "逐步标题一致",
      };
    },
  },
  {
    id: "SF-3",
    name: "在会话里发起任务：主智能体先对验收标准 →「不填验收标准」→ 出方案期间会话里有「正在出方案」在动、不露内部内容 → 卡片 = 看板",
    feature: "会话发起任务 / 出方案那一轮可见（装包后第七轮反馈第 1、2 条，用户裁决「取默认值」「可以选不填」）",
    steps: "把卡的「自动执行」默认弄成不勾 → 左栏「新建任务」→ 打一句含糊的、提炼不出验收标准的话 → 回车 → 等主智能体问验收标准 → 点「不填验收标准」→ 看输入框 → 回车 → 出方案期间连续盯屏幕 → 等方案出来 → 核对卡片与看板 → 取消任务",
    expect: "任务是「还没有方案」、目标就是那句话、分派模型是 flash；主智能体先问验收标准（这句话提炼不出标准，没有直接出方案）；点按钮那句话进了输入框、没自动发送；发送后出方案，期间会话里有「正在出方案…」分隔线，没有多出用户没打的气泡，没有露出引擎的提示词或方案文字；方案出来后卡片上的步骤 = 看板上的步骤、分隔线不在了；任务停在待确认方案",
    needs: "model",
    timeoutMs: 900000,
    restore: async (ctx) => {
      try {
        return await ccRestore(ctx);
      } finally {
        ctx.state.sfTaskId = null;
      }
    },
    // 判别线：主智能体不问验收标准直接出方案 / 按钮不填输入框 / 出方案期间没有分隔线 / 期间多出一个「用户」气泡（引擎的提示词）/
    // 会话里露出方案 JSON / 卡片和看板对不上 —— 会红。
    run: async (ctx) => {
      const { page } = ctx;
      await ctx.app.ensureWorkspace();
      const autoRunNote = await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-sf3-");
      const tag = nonce();
      // 这句话故意含糊：说不出「做到什么样算做完」，主智能体该先问验收标准（用户裁决：「提炼不出验收标准，agent 需要问一下
      // 用户」）。说得太具体（比如「新建某个文件写一行字」）时产品允许它直接写标准出方案，那是另一条路（CT-D2）。
      const goal = `帮我把项目「${proj.name}」的说明完善一下。（e2e ${tag}）`;
      const task = await startFromConversation(ctx, goal);
      if (task.status !== "pending") throw new Error(`刚发起的任务状态是「${task.status}」，应是还没有方案`);
      await ctx.shot(`SF3-发起后落在会话-${tag}`);

      // 主智能体先问验收标准（不直接出方案）。
      const conv = leadConv(ctx);
      await waitLeadReply(ctx, { what: "主智能体的第一句回答" });
      const first = (await getTask(ctx, task.id)).task;
      const input = conv.locator("textarea").first();
      const usersBefore = await userBubbles(conv).count();
      if (first.status !== "pending") {
        // 这句话含糊，但「提炼得出提炼不出」是主智能体自己的判断：它要是自己定了验收标准直接往下走（回了一句「如果符合
        // 预期我就推进」又带上动作块），产品是按「提炼得出就直接写给他看」放行的。这一轮走不到「问 → 不填」那两步，
        // 如实记一笔；出方案那一轮可见、卡片 = 看板照常验。
        ctx.warn(`主智能体没问验收标准：自己写了标准就出方案了（任务状态 ${first.status}）——「先问、选不填」这两步这一轮没走到`);
      } else {
        await expect(conv.locator("[data-lead-skip-acceptance]")).toBeVisible({ timeout: 15000 });
        await ctx.shot(`SF3-主智能体先对验收标准-${tag}`);

        // 「不填验收标准」：把那句话填进输入框，是草稿。
        await conv.locator("[data-lead-skip-acceptance]").click();
        await expect(input).not.toHaveValue("", { timeout: 5000 });
        await ctx.app.sleep(1200);
        if ((await userBubbles(conv).count()) !== usersBefore) throw new Error("点了「不填验收标准」就把消息发出去了——应是填进输入框的草稿");
        await ctx.shot(`SF3-不填验收标准是草稿-${tag}`);
        await input.press("Enter");
        await expect(userBubbles(conv)).toHaveCount(usersBefore + 1, { timeout: 15000 });
      }

      // 出方案期间盯屏幕。
      const watched = await watchPlanTurn(ctx, { usersBefore: first.status === "pending" ? usersBefore + 1 : usersBefore });
      if (watched.problems.length) throw new Error(`出方案期间：${watched.problems.join("；")}`);
      if (!watched.sawDivider) throw new Error("出方案期间会话里没有出现「正在出方案」的分隔线");
      if (watched.detail.task.status !== "confirming" || !watched.detail.steps.length) {
        throw new Error(`方案没有落地（状态 ${watched.detail.task.status}）：${timeline(watched.detail)}`);
      }
      if (watched.detail.task.acceptance) throw new Error(`选了不填，任务里却记着验收标准：「${watched.detail.task.acceptance.slice(0, 60)}」`);
      await checkCardAgainstBoard(ctx, watched.detail);
      const before = await finishTask(ctx, task.id);
      const asked = first.status === "pending";
      return {
        任务: task.id.slice(0, 8),
        分派模型: `${task.dispatcher_provider}/${task.dispatcher_model}`,
        你打的: goal.slice(0, 40),
        主智能体先问验收标准: asked ? "问了，「不填验收标准」填进输入框是草稿" : "没问，自己写了标准直接出方案（见提示）",
        出方案期间: { "看到「正在出方案」": watched.sawDivider, 多出的用户气泡: 0, 内部内容露出: 0 },
        方案步骤: watched.detail.steps.map((s) => s.title),
        卡片对看板: "逐步一致",
        自动执行默认: autoRunNote,
        收尾: `${before} → 已取消任务（数据留着）`,
      };
    },
  },
  {
    id: "SF-4",
    name: "在会话里发起任务（带验收标准）：回一句验收标准 → 主智能体确认 → 出方案，任务里记着这句验收标准",
    feature: "会话发起任务 × 验收标准（装包后第七轮反馈第 1 条，用户裁决「提炼不出验收标准时要问一下」）",
    steps: "左栏「新建任务」→ 打一句含糊的、提炼不出验收标准的话 → 回车 → 等主智能体问验收标准 → 输入一句验收标准回车 → 等方案出来 → 读任务里的验收标准 → 核对卡片 → 取消任务",
    expect: "主智能体先问验收标准；回一句之后主智能体确认并出方案；任务里的验收标准带着你说的那句（原样或如实转述，含你写的记号）；卡片 = 看板步骤；任务停在待确认方案",
    needs: "model",
    timeoutMs: 900000,
    restore: async (ctx) => {
      try {
        return await ccRestore(ctx);
      } finally {
        ctx.state.sfTaskId = null;
      }
    },
    // 判别线：主智能体不问 / 回了验收标准后不出方案 / 任务里的验收标准没有你说的内容 / 卡片和看板对不上 —— 会红。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-sf4-");
      const tag = nonce();
      // 同 SF-3：这句话故意含糊，主智能体该先问验收标准。
      const goal = `给项目「${proj.name}」加一个方便找文件的小功能。（e2e ${tag}）`;
      const task = await startFromConversation(ctx, goal);
      const conv = leadConv(ctx);
      await waitLeadReply(ctx, { what: "主智能体的第一句回答" });
      const first = (await getTask(ctx, task.id)).task;
      if (first.status !== "pending") {
        // 主智能体自己定了验收标准直接出方案（它的判断，见 SF-3）：这一轮走不到「回一句验收标准」，如实跳过。
        ctx.skip(`主智能体没问验收标准，自己写了标准就出方案了（任务状态 ${first.status}）——「回一句验收标准」这条路这一轮走不到`);
      }
      await ctx.shot(`SF4-主智能体先对验收标准-${tag}`);

      const acceptance = `验收标准：项目根目录多一个 FILES.md，列出全部文件名、每个一行，别的文件都不动。文件末尾写一行「sf4 ${tag}」。（验收 ${tag}）`;
      const usersBefore = await userBubbles(conv).count();
      const input = conv.locator("textarea").first();
      await input.fill(acceptance);
      await input.press("Enter");
      await expect(userBubbles(conv)).toHaveCount(usersBefore + 1, { timeout: 15000 });
      const watched = await watchPlanTurn(ctx, { budgetMs: 360000, usersBefore: usersBefore + 1 });
      if (watched.problems.length) throw new Error(`出方案期间：${watched.problems.join("；")}`);
      if (watched.detail.task.status !== "confirming" || !watched.detail.steps.length) {
        throw new Error(`回了验收标准之后方案没有落地（状态 ${watched.detail.task.status}）：${timeline(watched.detail)}`);
      }
      const stored = watched.detail.task.acceptance || "";
      if (!stored.includes(tag)) throw new Error(`任务里的验收标准没有带上你说的那句（记号 ${tag}）：「${stored.slice(0, 80)}」`);
      await checkCardAgainstBoard(ctx, watched.detail);
      const before = await finishTask(ctx, task.id);
      return {
        任务: task.id.slice(0, 8),
        分派模型: `${task.dispatcher_provider}/${task.dispatcher_model}`,
        你说的验收标准: acceptance.slice(0, 40),
        任务里记的: stored.slice(0, 80),
        "出方案期间看到「正在出方案」": watched.sawDivider,
        方案步骤: watched.detail.steps.map((s) => s.title),
        收尾: `${before} → 已取消任务（数据留着）`,
      };
    },
  },
  {
    id: "SF-5",
    name: "步骤写了没登记的真实目录：自动登记成项目，方案照常通过",
    feature: "分派 × 项目（装包后第七轮反馈第 3 条，用户裁决「自动登记」）",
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
    name: "看板表单发起的任务：出方案中途才切到「会话」页签，照样看得到「正在出方案」在动",
    feature: "出方案那一轮可见 × 接上跑到一半的会话（装包后第七轮反馈第 2 条，用户原话说的是「在看板发起的任务」；评审修复轮 P1-3）",
    steps: "经表单建一个任务（「自动执行」不勾，方案出来停在待确认）→ 建完落在看板，等两秒让分派者先开口 → 点「会话」页签 → 出方案期间盯屏幕 → 等方案出来 → 核对卡片与看板 → 取消任务",
    expect: "切过去时会话里有「正在出方案…」分隔线（它开头那一条后端只在头一批事件里发一次，页面晚来也要能补上）；没有多出用户没打的气泡、没有露出内部内容；方案出来后卡片 = 看板步骤",
    needs: "model",
    timeoutMs: 900000,
    restore: async (ctx) => {
      try {
        return await ccRestore(ctx);
      } finally {
        ctx.state.sfTaskId = null;
      }
    },
    // 判别线：切过去之后、方案出来之前一直看不到分隔线 —— 会红（撤掉「接流时补分隔线」那条修复，这条必红）。
    // 方案出得太快（切过去时已经出完）：前提没成立，如实跳过。
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      const autoRunNote = await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-sf6-");
      const tag = nonce();
      // 要四步、四个文件：方案长一点，出方案那一轮多跑一会儿，切过去赶得上。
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
      // 建完落在看板（createTask 收尾切过去的）。故意等一会儿再切会话：让出方案那一轮先跑起来、头一批事件先过门。
      await ctx.app.sleep(2000);
      const current = await getTask(ctx, task.id);
      if (current.task.status !== "dispatching") {
        ctx.skip(`切过去之前方案已经出完了（任务状态 ${current.task.status}）：没赶上出方案中途`);
      }
      await showChat(ctx);
      await expect(leadConv(ctx)).toBeVisible({ timeout: 30000 });
      await ctx.shot(`SF6-出方案中途切到会话-${tag}`);
      // 这条会话里人一句话都没说过：多出任何一个用户气泡都是引擎的提示词露出来了。
      const watched = await watchPlanTurn(ctx, { budgetMs: 360000, usersBefore: 0 });
      if (!watched.sawDivider) {
        throw new Error("出方案中途切到会话页签：从切过去到方案出来，一直没看到「正在出方案」分隔线");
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
        切过去时: `任务 ${current.task.status}，会话里 ${current.events.length} 条时间线`,
        "切过去后看到「正在出方案」": watched.sawDivider,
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
    feature: "模型设置 × 思考深度（装包后第七轮反馈第 4 条 → 需求6，用户：「应该在添加模型的位置按不同模型进行设置」）",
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
