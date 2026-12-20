/**
 * 「出方案改成一段」（用户裁决 D32）——要真实模型的几条，
 * 验收标准就是下面「改之前 / 改之后」的流程与各用例的断言。
 *
 * 改之前的流程：主智能体在对话里只交验收标准，引擎再出一次「考卷」（只许输出 JSON 的那一轮）才交方案；
 * 看板表单发起在后台没有「用户那段话」，直接出考卷。改之后：两个入口都是「一段话发进主智能体会话」，
 * 主智能体在**同一轮里**把方案交上来，卡片出现，它就停。
 *
 * 覆盖什么（一律真实模型 flash；测试建的任务和项目留着）：
 * - OT-1  在会话里一句话发起（事项明确）：同一轮出方案——会话里没有「正在出方案…」分隔线、没有多出用户没打的气泡、
 *         不露内部内容；主智能体会话的落盘记录里用户消息只有那一句、没有考卷提示词；卡片 = 看板步骤；切走再回来还在；
 * - OT-2  看板表单发起：会话页签里第一句是系统整理好的那段话（目标 + 验收标准），之后和会话发起同一条路；
 * - OT-3  关掉「主智能体交动作」插件后用内置智能体在会话里发起：它走文字那条路（回复里的动作块带着完整方案），
 *         同样一轮落地（收尾把插件开回去）；
 * - OT-4  出方案途中点一次停止：不自己重来、任务停在「还没有方案」、时间线上什么都不记（和普通会话里点停止一样）；
 *         在会话里接着说一句，方案落地；
 * - OT-5  主智能体这一轮没交方案（明确叫它先不出）：不重问、不转「需要你处理」、时间线记一笔 lead_no_plan；
 * - OT-6  第三方智能体当主智能体（看板发起，选另一家可用的）：它把方案写在回答里，引擎读出来、卡片出现；
 * - OT-7  任务做完以后在会话里让主智能体给已做完的第 1 步补一句话：那一步
 *         再跑一轮把事办了，主智能体拿到的回执说的是执行者已收到（以落盘记录为准）。
 *
 * 判定以主智能体会话的落盘记录为准（readSessionUsers / 读会话命令）；界面只读采样。
 */
import { expect, readSessionUsers } from "../lib-pw.mjs";
import fs from "node:fs";
import path from "node:path";
import { openManage, settleWorkspace } from "./common-v0100.mjs";
import {
  ccRestore,
  createTask,
  ensureNotAutoRun,
  nonce,
  prepareProjects,
  showBoard,
  showChat,
  taskDetail,
  timeline,
  waitTask,
} from "./command-center.mjs";
import { finishTask } from "./seventh-feedback.mjs";
// 功能脚本（按「脚本按功能组织」的裁决）：发起任务、主智能体出方案、流式对话从 steps/ 来；
// 这条场景脚本只写怎么组合和它自己的断言。
import { getTask, leadConv, planDivider, stopButton, waitForPlan, waitLeadReply } from "../steps/lead-plan.mjs";
import { startFromConversation } from "../steps/start-task.mjs";
import { rowsOf, sendText, userBubblesOf } from "../steps/stream-chat.mjs";

const EXAM_PROMPT = "你是任务分派者";
const LANDED = "方案落地了";
const NO_PLAN_EVENT = "lead_no_plan";
const LEAKS = ["JISHU-", EXAM_PROMPT, "```jishu-plan"];

const latestCard = (ctx) => ctx.page.locator('[data-plan-card][data-plan-card-latest="true"]');

/** 主会话的方案卡收进了输入框上方的胶囊：默认折叠，点胶囊在胶囊上方展开面板。
 *  返回面板里的那张卡；面板已开着就直接给。 */
async function openLeadPlan(ctx) {
  const capsule = ctx.page.locator("[data-lead-plan-capsule]");
  await expect(capsule).toBeVisible({ timeout: 30000 });
  // 只认面板里的那张卡：方案刚落地那一拍，消息里可能短暂画着一张只有标题的卡（详情还没到），
  // 按「页面上有没有卡」判会误以为面板开着、不去点胶囊。
  // 只认「开着」的那一块（data-open="true"）：面板收起时有一段收走的动效，那半秒里它还在页面上。
  const panel = ctx.page.locator('[data-lead-plan-panel][data-open="true"]');
  if (!(await panel.count())) {
    await capsule.click();
    await expect(panel).toBeVisible({ timeout: 15000 });
  }
  return panel.locator('[data-plan-card][data-plan-card-latest="true"]');
}

/** 收起方案面板（Esc）：它开着时浮在窗口正中、接住整页的点击，看完要切页签、点别处之前先收起来。 */
async function closeLeadPlan(ctx) {
  await ctx.page.keyboard.press("Escape");
  await expect(ctx.page.locator("[data-lead-plan-panel]")).toHaveCount(0, { timeout: 5000 });
}

/** 主智能体会话的短 id（会话头的那个）：刚建的任务要等一会儿才解析出来。 */
async function leadShortId(ctx, taskId) {
  let sid = null;
  for (let i = 0; i < 60; i++) {
    sid = (await getTask(ctx, taskId)).task.dispatcher_session_id;
    if (sid && !sid.startsWith("pending-")) return sid.slice(0, 8);
    await ctx.app.sleep(500);
  }
  throw new Error("主智能体的会话号一直没有解析出来");
}

/** 主智能体会话的落盘记录（以它为准）：用户消息几条、考卷提示词在不在、工具结果里有没有「方案落地了」。 */
function leadRecord(ctx, taskId) {
  const truth = readSessionUsers(leadShortIdSync(ctx, taskId), ctx.since, [EXAM_PROMPT, LANDED]);
  if (!truth) throw new Error("没找到主智能体会话的落盘记录");
  return truth;
}

function leadShortIdSync(ctx, taskId) {
  const sid = ctx.state.otLeadSid?.[taskId];
  if (!sid) throw new Error("先调 leadShortId");
  return sid;
}

/** 盯到方案落地（或任务停住）：等方案本身交给功能脚本 `waitForPlan`，这里只在它每次看任务之前盯着这条场景自己的东西——
 *  有没有出现「正在出方案…」分隔线、会话里有没有露出内部内容、用户气泡最多几个；动作块有没有被当成普通代码块画出来
 *  （主智能体在回复里写动作块时，直播里应当是占位「正在读取主智能体的决定…」，不是代码块——L2）。
 *  返回 { detail, sawDivider, leaks, maxUsers, rawBlocks, sawPending }。审批卡出现就拒绝。 */
async function watchUntilPlanned(ctx, taskId, { budgetMs = 300000 } = {}) {
  const conv = leadConv(ctx);
  let sawDivider = false;
  let rawBlocks = 0;
  let sawPending = false;
  const leaks = new Set();
  let maxUsers = 0;
  const detail = await waitForPlan(ctx, taskId, {
    budgetMs,
    onTick: async () => {
      const card = await ctx.app.approvalCard().catch(() => null);
      if (card) await ctx.app.clickApproval("deny", `OT:${taskId.slice(0, 6)}`).catch(() => {});
      if ((await planDivider(ctx).count()) > 0) sawDivider = true;
      const text = await conv.innerText().catch(() => "");
      for (const needle of LEAKS) if (text.includes(needle)) leaks.add(needle);
      const live = await conv
        .evaluate((root) => ({
          raw: [...root.querySelectorAll("pre code")].filter(
            (el) => /(^|\s)language-jishu-action(\s|$)/.test(typeof el.className === "string" ? el.className : "") || (el.textContent || "").includes("jishu-action"),
          ).length,
          pending: root.querySelectorAll('[data-lead-action="pending"]').length,
        }))
        .catch(() => null);
      if (live) {
        rawBlocks = Math.max(rawBlocks, live.raw);
        if (live.pending > 0) sawPending = true;
      }
      maxUsers = Math.max(maxUsers, await userBubblesOf(conv).count().catch(() => 0));
    },
  });
  return { detail, sawDivider, leaks: [...leaks], maxUsers, rawBlocks, sawPending };
}

/** 方案出来后核对：任务停在待确认方案、会话里的卡片 = 任务当前的步骤 = 看板上的步骤。 */
async function checkLanded(ctx, detail, { shotPrefix = "OT" } = {}) {
  if (detail.task.status !== "confirming" || !detail.steps.length) {
    throw new Error(`方案没有落地（状态 ${detail.task.status}）：${timeline(detail)}`);
  }
  const latest = await openLeadPlan(ctx);
  await expect(latest).toHaveCount(1);
  await expect(latest.locator("[data-plan-card-step]")).toHaveCount(detail.steps.length);
  for (const step of detail.steps) await expect(latest.locator(`[data-plan-card-step="${step.id}"]`)).toContainText(step.title);
  await expect(planDivider(ctx)).toHaveCount(0);
  await ctx.shot(`${shotPrefix}-方案卡片-${nonce()}`);
  await closeLeadPlan(ctx);
  await showBoard(ctx);
  const detailBox = taskDetail(ctx, detail.task.id);
  await expect(detailBox.locator("li[data-step-id]")).toHaveCount(detail.steps.length, { timeout: 15000 });
  for (const step of detail.steps) await expect(detailBox.locator(`li[data-step-id="${step.id}"]`)).toContainText(step.title);
  // 切回会话：方案胶囊还在（卡片收在胶囊里，切页签后回到折叠态）。
  await showChat(ctx);
  await expect(ctx.page.locator("[data-lead-plan-capsule]")).toBeVisible({ timeout: 30000 });
}

/** 插件中心里「主智能体交动作」的开关拨到指定状态（经界面；已经是这个状态就不动）。
 *  这张卡在「核心引擎」分类里——插件中心记着上次停在哪个分类，先点回核心引擎。 */
async function setLeadActionPlugin(ctx, enabled) {
  const { page } = ctx;
  await openManage(ctx);
  await ctx.app.navClick(page.getByRole("button", { name: "插件中心", exact: true }), { sig: "插件" });
  await page.getByRole("button", { name: /^核心引擎/ }).first().click().catch(() => {});
  await ctx.app.sleep(600);
  const card = page
    .getByText("主智能体交动作", { exact: true })
    .first()
    .locator("xpath=ancestor::*[contains(@class,'rounded-lg')][1]");
  await expect(card, "「主智能体交动作」的卡").toBeVisible({ timeout: 15000 });
  const sw = card.getByRole("switch");
  await expect(sw).toHaveCount(1);
  if ((await sw.getAttribute("aria-checked")) !== String(enabled)) {
    await sw.click();
    await expect(sw).toHaveAttribute("aria-checked", String(enabled), { timeout: 20000 });
  }
  await ctx.shot(`OT-主智能体交动作-${enabled ? "开" : "关"}-${nonce()}`);
  await settleWorkspace(ctx);
  await ctx.app.ensureWorkspace();
}

function plannedFacts(detail) {
  return {
    任务: detail.task.id.slice(0, 8),
    状态: detail.task.status,
    方案步骤: detail.steps.map((s) => s.title),
  };
}

export const oneTurnCases = [
  {
    id: "OT-1",
    name: "在会话里一句话发起：主智能体同一轮就把方案交上来——没有考卷那一轮、不露内部内容，卡片 = 看板步骤，切走再回来还在",
    feature: "出方案改成一段（会话发起）",
    steps: "左栏「新建任务」→ 新会话页打一句事项明确的话 → 回车 → 盯着会话到方案落地（看有没有「正在出方案…」分隔线、有没有多出用户气泡、有没有露出内部内容）→ 看方案卡片 → 切到看板再切回 → 读主智能体会话的落盘记录 → 取消任务",
    expect: "出方案期间没有「正在出方案…」分隔线、没有多出用户没打的气泡、没有露出引擎提示词；方案落地后会话里有一张卡片，步骤 = 看板；切走再回来卡片还在；主智能体会话的落盘记录里用户消息只有那一句、没有考卷提示词、工具结果里有「方案落地了」",
    needs: "model",
    timeoutMs: 900000,
    restore: async (ctx) => {
      try {
        return await ccRestore(ctx);
      } finally {
        ctx.state.otLeadSid = {};
      }
    },
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-ot1-");
      const tag = nonce();
      const goal = `在项目「${proj.name}」里只做一件事：在根目录新建 ot1-${tag}.txt，内容一行 hi。不要创建别的文件。（e2e ${tag}）`;
      ctx.since = Date.now();
      const task = await startFromConversation(ctx, goal);
      (ctx.state.otLeadSid ??= {})[task.id] = await leadShortId(ctx, task.id);
      const watched = await watchUntilPlanned(ctx, task.id);
      if (watched.sawDivider) throw new Error("同一轮出方案期间出现了「正在出方案…」分隔线：考卷那一轮又来了");
      if (watched.leaks.length) {
        await ctx.shot(`OT1-露出内部内容-${tag}`);
        throw new Error(`会话里露出了「${watched.leaks.join("」「")}」`);
      }
      if (watched.maxUsers > 1) throw new Error(`会话里多出用户没打的气泡（最多 ${watched.maxUsers} 个）`);
      await checkLanded(ctx, watched.detail, { shotPrefix: "OT1" });

      const record = leadRecord(ctx, task.id);
      if (record.rawUsers.length !== 1) {
        throw new Error(`主智能体会话里落盘了 ${record.rawUsers.length} 条用户消息（应当只有那一句）：${record.rawUsers.map((u) => u.slice(0, 40)).join(" | ")}`);
      }
      if (record.found[EXAM_PROMPT].user) throw new Error("主智能体会话里出现了考卷提示词");
      if (!record.found[LANDED].tool) throw new Error("主智能体没经工具交方案（工具结果里没有「方案落地了」）");
      const before = await finishTask(ctx, task.id);
      return { ...plannedFacts(watched.detail), 用户消息: record.rawUsers.length, 工具结果里的落地回执: record.found[LANDED].tool, 收尾: `${before} → 已取消任务（数据留着）` };
    },
  },
  {
    id: "OT-2",
    name: "看板表单发起：会话页签里第一句是系统整理好的那段话（目标 + 验收标准），之后和会话发起同一条路",
    feature: "出方案改成一段（看板发起）",
    steps: "新建任务表单填目标、验收标准 → 开始任务 → 切到会话页签看第一句 → 盯到方案落地 → 看卡片 → 读落盘记录 → 取消任务",
    expect: "会话页签里第一句用户消息是「请安排这个任务。要做成什么：…验收标准：…」；主智能体会话的落盘记录里用户消息只有那一句、没有考卷提示词；方案一轮落地、卡片 = 看板步骤",
    needs: "model",
    timeoutMs: 900000,
    restore: async (ctx) => {
      try {
        return await ccRestore(ctx);
      } finally {
        ctx.state.otLeadSid = {};
      }
    },
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-ot2-");
      const tag = nonce();
      const goal = `在项目「${proj.name}」里只做一件事：在根目录新建 ot2-${tag}.txt，内容一行 hi。不要创建别的文件。`;
      const acceptance = "项目根目录多出这一个文件，内容是 hi，没有别的改动";
      ctx.since = Date.now();
      const task = await createTask(ctx, { goal, acceptance, scope: [proj.name], tier: "全托管", autoRun: false });
      await showChat(ctx);
      const conv = leadConv(ctx);
      const first = userBubblesOf(conv).first();
      await expect(first, "会话页签里第一句是整理好的那段话").toContainText("请安排这个任务", { timeout: 30000 });
      await expect(first).toContainText(goal);
      await expect(first).toContainText(`验收标准：${acceptance}`);
      await expect(first).not.toContainText("JISHU-");
      await ctx.shot(`OT2-看板发起的第一句-${tag}`);
      (ctx.state.otLeadSid ??= {})[task.id] = await leadShortId(ctx, task.id);
      const watched = await watchUntilPlanned(ctx, task.id);
      if (watched.sawDivider) throw new Error("同一轮出方案期间出现了「正在出方案…」分隔线：考卷那一轮又来了");
      if (watched.leaks.length) throw new Error(`会话里露出了「${watched.leaks.join("」「")}」`);
      if (watched.maxUsers !== 1) throw new Error(`会话里的用户消息应当只有一句（读到 ${watched.maxUsers} 句）`);
      await checkLanded(ctx, watched.detail, { shotPrefix: "OT2" });
      const record = leadRecord(ctx, task.id);
      if (record.rawUsers.length !== 1) throw new Error(`主智能体会话里落盘了 ${record.rawUsers.length} 条用户消息（应当只有那一句）`);
      if (record.found[EXAM_PROMPT].user) throw new Error("主智能体会话里出现了考卷提示词");
      if (!record.found[LANDED].tool) throw new Error("主智能体没经工具交方案");
      const before = await finishTask(ctx, task.id);
      return { ...plannedFacts(watched.detail), 第一句: "请安排这个任务…（目标 + 验收标准）", 用户消息: record.rawUsers.length, 收尾: `${before} → 已取消任务（数据留着）` };
    },
  },
  {
    id: "OT-3",
    name: "关掉「主智能体交动作」插件后用内置智能体在会话里发起：它走文字那条路（动作块里带着完整方案），同样一轮落地",
    feature: "出方案改成一段（插件关了走文字逻辑）",
    steps: "插件中心把「主智能体交动作」关掉 → 回会话工作区 → 在会话里一句话发起 → 盯到方案落地 → 读落盘记录（没有工具调用、动作块里带 steps）→ 取消任务 → 把插件开回去",
    expect: "主智能体不调工具，在回复最后写动作块，动作块里带着 steps；方案一轮落地、卡片 = 看板步骤；收尾插件是开着的",
    needs: "model",
    timeoutMs: 900000,
    restore: async (ctx) => {
      try {
        return await ccRestore(ctx);
      } finally {
        ctx.state.otLeadSid = {};
      }
    },
    run: async (ctx) => {
      await setLeadActionPlugin(ctx, false);
      try {
        await ctx.app.ensureWorkspace();
        await ensureNotAutoRun(ctx);
        const [proj] = await prepareProjects(ctx, "e2e-ot3-");
        const tag = nonce();
        const goal = `在项目「${proj.name}」里只做一件事：在根目录新建 ot3-${tag}.txt，内容一行 hi。不要创建别的文件。（e2e ${tag}）`;
        ctx.since = Date.now();
        const task = await startFromConversation(ctx, goal);
        (ctx.state.otLeadSid ??= {})[task.id] = await leadShortId(ctx, task.id);
        const watched = await watchUntilPlanned(ctx, task.id);
        if (watched.sawDivider) throw new Error("插件关着，文字这条路也出现了「正在出方案…」分隔线：说明没走同一轮");
        if (watched.leaks.length) throw new Error(`会话里露出了「${watched.leaks.join("」「")}」`);
        // 写动作块的那种智能体：直播里动作块不该按代码块原样画出来（应当是占位「正在读取主智能体的决定…」）。
        if (watched.rawBlocks > 0) throw new Error(`直播里动作块被当成普通代码块画了出来（最多同时 ${watched.rawBlocks} 块）`);
        await checkLanded(ctx, watched.detail, { shotPrefix: "OT3" });
        const record = readSessionUsers(ctx.state.otLeadSid[task.id], ctx.since, [EXAM_PROMPT]);
        if (record.rawUsers.length !== 1) throw new Error(`主智能体会话里落盘了 ${record.rawUsers.length} 条用户消息（应当只有那一句）`);
        if (record.found[EXAM_PROMPT].user) throw new Error("主智能体会话里出现了考卷提示词");
        if (record.tools.some((t) => t.name === "jishu_action")) throw new Error("插件关着，主智能体却调了 jishu_action");
        const block = record.assistantFull.find((text) => text.includes("jishu-action")) ?? "";
        if (!/"steps"\s*:/.test(block)) throw new Error("主智能体的动作块里没有带 steps");
        const before = await finishTask(ctx, task.id);
        return { ...plannedFacts(watched.detail), 工具调用: 0, 动作块带方案: true, 动作块按代码块画出来: 0, 看到占位: watched.sawPending, 用户消息: record.rawUsers.length, 收尾: `${before} → 已取消任务（数据留着）；插件已开回` };
      } finally {
        await setLeadActionPlugin(ctx, true);
      }
    },
  },
  {
    id: "OT-4",
    name: "出方案途中点一次停止：不自己重来、任务停在「还没有方案」、时间线上什么都不记；在会话里接着说一句，方案落地",
    feature: "出方案改成一段（第一次尝试没有超时，想停就停；点了停止的样子和普通会话一样）",
    steps: "在会话里发起一个步骤多的任务 → 等主智能体开始输出 → 点一次停止 → 看十秒里有没有自己重来、任务状态、时间线、任务面板顶上的状态行 → 在会话里说「继续，现在就把方案交出来」→ 等方案落地 → 取消任务",
    expect: "点了停止之后十秒内会话里没有再自己起一轮；任务还是「待分派」、没有转「需要你处理」；时间线上没有多出任何一笔（没有「没交方案」、没有「没有正常结束」）、任务面板顶上没有状态行；接着说一句之后方案落地、卡片 = 看板步骤",
    needs: "model",
    timeoutMs: 900000,
    restore: async (ctx) => {
      try {
        return await ccRestore(ctx);
      } finally {
        ctx.state.otLeadSid = {};
      }
    },
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-ot4-");
      const tag = nonce();
      const goal =
        `给项目「${proj.name}」补一套入门文档，分四步做，每步一个文件：README（项目是什么）、安装步骤、常用命令、目录结构说明；` +
        `每个文件写三小节。先想清楚再交方案。（e2e ${tag}）`;
      ctx.since = Date.now();
      const task = await startFromConversation(ctx, goal);
      const conv = leadConv(ctx);
      await expect(stopButton(conv).first(), "主智能体开始输出").toBeVisible({ timeout: 90000 });
      await ctx.app.sleep(1500);
      const current = await getTask(ctx, task.id);
      if (current.steps.length > 0) ctx.skip("没赶上点停止（方案已经落地了）");
      await stopButton(conv).first().click();
      await expect(stopButton(conv)).toHaveCount(0, { timeout: 30000 });
      await ctx.shot(`OT4-点了停止-${tag}`);
      let restarted = false;
      for (let i = 0; i < 14; i++) {
        await ctx.app.sleep(700);
        if ((await stopButton(conv).count()) > 0) restarted = true;
      }
      if (restarted) throw new Error("点了停止之后会话里又自己起了一轮");
      const detail = await getTask(ctx, task.id);
      if (detail.task.status !== "pending") throw new Error(`点了停止之后任务状态是「${detail.task.status}」，应当停在还没有方案：${timeline(detail)}`);
      // 点了停止：时间线上什么都不记（没有「没交方案」那一笔、没有「没有正常结束」那一笔），任务面板顶上也没有状态行。
      if (detail.events.some((e) => e.kind === NO_PLAN_EVENT || e.kind === "talk_failed" || e.text.includes("点了停止"))) {
        throw new Error(`点了停止之后时间线上多出了记录：${timeline(detail)}`);
      }
      await expect(ctx.page.locator("[data-plan-status]")).toHaveCount(0);

      // 接着跟它说一句（功能脚本：流式对话）：方案落地。
      await sendText(ctx, conv, "继续：不用再问我，现在就把完整方案交出来。");
      const resumed = await watchUntilPlanned(ctx, task.id);
      if (resumed.leaks.length) throw new Error(`会话里露出了「${resumed.leaks.join("」「")}」`);
      await checkLanded(ctx, resumed.detail, { shotPrefix: "OT4" });
      const before = await finishTask(ctx, task.id);
      return { ...plannedFacts(resumed.detail), 点停止后: "没有自己重来、任务停在还没有方案、时间线上什么都不记", 接着说一句之后: "方案落地", 收尾: `${before} → 已取消任务（数据留着）` };
    },
  },
  {
    id: "OT-5",
    name: "主智能体这一轮没交方案：不重问、不转「需要你处理」，时间线记一笔，任务停在「还没有方案」",
    feature: "出方案改成一段（没交方案不重问）",
    steps: "在会话里发起任务，话里明确叫它这一轮先不出方案、只回一句话 → 等这一轮结束 → 看任务状态、时间线、会话里有没有自己再来一轮 → 取消任务",
    expect: "这一轮结束后任务还是「待分派」、没有转「需要你处理」；时间线里有一笔 lead_no_plan（写着可能在等你回答）；没有考卷那一轮",
    needs: "model",
    timeoutMs: 600000,
    restore: ccRestore,
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-ot5-");
      const tag = nonce();
      const goal =
        `之后要在项目「${proj.name}」的根目录新建 ot5-${tag}.txt（内容一行 hi）。` +
        `但这一轮先不要出方案、也不要交任何动作、也不要调用任何工具，只回复两个字：收到。（e2e ${tag}）`;
      const task = await startFromConversation(ctx, goal);
      const conv = leadConv(ctx);
      // 等这一轮说完（回合结束、会话里至少有一条不是用户说的消息）。
      await waitLeadReply(ctx, { budgetMs: 180000, what: "主智能体这一轮" });
      await ctx.app.sleep(6000);
      if ((await stopButton(conv).count()) > 0) throw new Error("这一轮结束后会话里又自己起了一轮（重问了）");
      const detail = await getTask(ctx, task.id);
      if (detail.steps.length > 0) ctx.skip("主智能体没有照「这一轮先不出方案」做，造不出前提");
      if (detail.task.status !== "pending") throw new Error(`任务状态是「${detail.task.status}」，应当还停在还没有方案：${timeline(detail)}`);
      if (!detail.events.some((e) => e.kind === NO_PLAN_EVENT)) throw new Error(`时间线里没有「没交方案」那一笔：${timeline(detail)}`);
      await ctx.shot(`OT5-没交方案-${tag}`);
      const before = await finishTask(ctx, task.id);
      return { 任务: task.id.slice(0, 8), 状态: detail.task.status, 时间线那一笔: detail.events.find((e) => e.kind === NO_PLAN_EVENT)?.text ?? "", 收尾: `${before} → 已取消任务（数据留着）` };
    },
  },
  {
    id: "OT-6",
    name: "第三方智能体当主智能体（看板发起）：它把方案写在回答里，引擎读出来、卡片出现",
    feature: "出方案改成一段（没适配插件的智能体走文字）",
    steps: "新建任务表单：分派者选另一家可用的智能体 → 开始任务 → 切到会话页签 → 等方案落地 → 读会话：用户消息只有整理好的那一句、没有工具调用、卡片在 → 取消任务",
    expect: "方案一轮落地；会话里没有考卷提示词、没有工具调用；卡片 = 看板步骤",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-ot6-");
      const agents = (await ctx.app.invoke("command_center_agents")).filter((a) => a.usable && a.id !== "jishu-self");
      if (!agents.length) ctx.skip("没有第二个可用的智能体：没法让第三方当主智能体");
      // 先挑谁：运行器用 JISHU_HANDOFF_TARGET 点名的优先（逗号隔开、按先后；交接类场景包同一个约定——有的机器上
      // 某一家「装着」但起不来，清单上还列着它能选）；没点名就用清单里的第一家。
      const named = String(process.env.JISHU_HANDOFF_TARGET ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      const agent = named.map((id) => agents.find((a) => a.id === id)).find(Boolean) ?? agents[0];
      const tag = nonce();
      const goal = `在项目「${proj.name}」里只做一件事：在根目录新建 ot6-${tag}.txt，内容一行 hi。不要创建别的文件。`;
      const acceptance = "项目根目录多出这一个文件，内容是 hi，没有别的改动";
      const task = await createTask(ctx, { goal, acceptance, scope: [proj.name], tier: "全托管", autoRun: false, dispatcherAgent: agent.id });
      await showChat(ctx);
      const watched = await watchUntilPlanned(ctx, task.id, { budgetMs: 420000 });
      if (watched.sawDivider) throw new Error("第三方当主智能体也出现了「正在出方案…」分隔线：没走同一轮");
      await checkLanded(ctx, watched.detail, { shotPrefix: "OT6" });
      const lead = await ctx.app.invoke("command_center_lead_session", { taskId: task.id });
      const messages = await ctx.app.invoke("get_session_messages", {
        agentId: lead.agent_id,
        sessionId: lead.session_id,
        encodedName: lead.project_encoded,
      });
      const users = messages.filter((m) => m.role === "user" && m.content.some((c) => c.type === "text" && (c.text || "").trim()));
      const hasCard = messages.some((m) => m.role === "assistant" && m.content.some((c) => c.type === "text" && (c.text || "").startsWith("```jishu-plan")));
      const toolCalls = messages.flatMap((m) => m.content.filter((c) => c.type === "tool_use").map((c) => c.name));
      if (users.length !== 1) throw new Error(`主智能体会话里读出 ${users.length} 条用户消息（应当只有整理好的那一句）`);
      if (toolCalls.includes("jishu_action")) throw new Error("第三方智能体调了 jishu_action");
      if (!hasCard) throw new Error("读会话里没有方案卡片");
      const before = await finishTask(ctx, task.id);
      return { ...plannedFacts(watched.detail), 主智能体: agent.label ?? agent.id, 用户消息: users.length, 卡片: "在", 收尾: `${before} → 已取消任务（数据留着）` };
    },
  },
  {
    id: "OT-7",
    name: "任务做完以后在会话里让主智能体给第 1 步的执行者补一句话：做完的步骤再跑一轮把事办了，回执照实际结果说",
    feature: "做完的步骤也能补话",
    steps: "看板表单建一个一步的小任务 → 点「开始执行」→ 等它做完 → 会话页签里跟主智能体说「第 1 步做完了，请把这件事转给第 1 步的执行者」→ 等主智能体回话 → 盯着任务：第 1 步再跑一轮、又做完 → 读文件 → 读主智能体会话里这次调用的工具结果",
    expect: "第 1 步已经「已完成」也能补话：时间线上有「主会话让步骤 1…接着做」（lead_action，与九个调度动作同一种记法），步骤回到运行中、再做完；文件里多了那一行；主智能体拿到的回执是「已交给引擎：第 1 步…的执行者已收到这句话」，不是拒绝",
    needs: "model",
    timeoutMs: 1500000,
    restore: ccRestore,
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      const [proj] = await prepareProjects(ctx, "e2e-ot7-");
      const tag = nonce();
      const file = `ot7-${tag}.txt`;
      const filePath = path.join(proj.dir, file);
      const read = () => (fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : null);
      const goal = `在项目「${proj.name}」里只做一件事：在根目录新建 ${file}，内容一行 first。不要创建别的文件。（e2e ${tag}）`;
      const task = await createTask(ctx, { goal, scope: [proj.name], tier: "全托管", start: true, autoRun: false });
      const first = await waitTask(ctx, task.id, (d) => d.task.status === "done", { budgetMs: 600000 });
      if (first.timedOut || first.detail.task.status !== "done") throw new Error(`任务没有做完（状态 ${first.detail.task.status}）：${timeline(first.detail)}`);
      const step = first.detail.steps[0];
      if (step?.status !== "completed") throw new Error(`第 1 步没有做完（${step?.status}）：${timeline(first.detail)}`);
      if ((read() ?? "").trim() !== "first") throw new Error(`第 1 步做完以后文件不对：${JSON.stringify(read())}`);

      // 多出来的事：在会话里跟主智能体说，让它转给第 1 步的执行者（那一步已经做完）。
      await showChat(ctx);
      const conv = leadConv(ctx);
      await expect(conv.locator("textarea").first()).toBeEditable({ timeout: 20000 });
      // 会话页刚挂上来那一下就回车，那句话会没发出去（12-15 第一次跑抓到：任务刚做完就切过来、立刻打字回车，
      // 会话记录里没有这条用户消息）。等它挂稳再发；发出去要看到自己的气泡，看不到当场判红，别干等。
      await ctx.app.sleep(2500);
      const usersBefore = await userBubblesOf(conv).count();
      const rowsBefore = await rowsOf(conv).count();
      const since = Date.now();
      await sendText(
        ctx,
        conv,
        `第 1 步已经做完了，现在多一件事：请在 ${file} 里再加一行 second（first 那行留着、不要建别的文件）。请用 jishu_action 把这句话转给第 1 步的执行者去改，你自己不要动文件。（e2e ${tag}）`,
      );
      await expect(userBubblesOf(conv), "那句话没发出去（会话里没有多出用户气泡）").toHaveCount(usersBefore + 1, { timeout: 20000 });
      // 等主智能体这一轮说完：多出它说的一行、停止钮没了。现成的 waitLeadReply 只看「有不是用户说的行、没在输出」，
      // 对一个已经有回复的会话当场就放行——这里自己盯。
      const replyBy = Date.now() + 180000;
      let replied = false;
      while (Date.now() < replyBy) {
        await ctx.app.sleep(1000);
        const nowDetail = await getTask(ctx, task.id);
        if (nowDetail.events.some((e) => e.kind === "talk_failed")) throw new Error(`主智能体这一轮没正常收场：${timeline(nowDetail)}`);
        if ((await rowsOf(conv).count()) >= rowsBefore + 2 && (await stopButton(conv).count()) === 0) {
          replied = true;
          break;
        }
      }
      if (!replied) throw new Error(`等了 3 分钟，主智能体没有回这句话（行数 ${rowsBefore} → ${await rowsOf(conv).count()}）`);
      // 盯任务：补话那一笔出现 → 第 1 步回到运行中 → 再做完。任务此刻已经「已完成」，waitTask 会当场返回，这里自己盯。
      const t0 = Date.now();
      let detail = await getTask(ctx, task.id);
      let sawInstruct = false;
      let sawRunning = false;
      let finalText = read();
      while (Date.now() - t0 < 600000) {
        detail = await getTask(ctx, task.id);
        if (detail.events.some((e) => e.kind === "lead_action" && (e.text ?? "").includes("接着做："))) sawInstruct = true;
        if (detail.steps[0]?.status === "running") sawRunning = true;
        finalText = read();
        if (sawInstruct && sawRunning && detail.task.status === "done" && (finalText ?? "").includes("second")) break;
        if (detail.events.some((e) => e.kind === "talk_failed")) throw new Error(`主智能体这一轮没正常收场：${timeline(detail)}`);
        await ctx.app.sleep(3000);
      }
      if (!sawInstruct) throw new Error(`等了 10 分钟，时间线上没有「主会话让步骤 1…接着做」（主智能体没把话转过去，或引擎没做）：${timeline(detail)}`);
      if (!sawRunning) throw new Error("补话之后第 1 步没有回到运行中");
      if (detail.task.status !== "done" || detail.steps[0].status !== "completed") {
        throw new Error(`补话之后任务没有再做一遍做完（任务 ${detail.task.status}，第 1 步 ${detail.steps[0].status}）：${timeline(detail)}`);
      }
      if (!finalText || !/^first\r?\nsecond/m.test(finalText)) throw new Error(`补话之后文件不对：${JSON.stringify(finalText)}`);
      await ctx.shot(`OT7-做完的步骤补话之后-${tag}`);
      // 主智能体拿到的回执（以落盘记录为准）：说的是执行者已收到，不是拒绝。
      const sid = (await getTask(ctx, task.id)).task.dispatcher_session_id;
      const record = readSessionUsers(sid.slice(0, 8), since, ["已收到这句话", "没有第", "没收到这句话"]);
      if (!record.found["已收到这句话"]?.tool) {
        throw new Error(`主智能体会话的工具结果里没有「执行者已收到这句话」：${JSON.stringify(record.tools).slice(0, 600)}`);
      }
      if (record.found["没有第"]?.tool || record.found["没收到这句话"]?.tool) {
        throw new Error(`主智能体拿到的回执说的是没做成：${JSON.stringify(record.tools).slice(0, 600)}`);
      }
      const instruct = detail.events.find((e) => e.kind === "lead_action" && (e.text ?? "").includes("接着做："));
      return {
        任务: task.id.slice(0, 8),
        第一步: step.title,
        补话那一笔: instruct?.text ?? "",
        文件: (finalText ?? "").trim().split(/\r?\n/),
        回执: "执行者已收到这句话",
        收尾: "任务和一次性项目留着",
      };
    },
  },
  {
    id: "OT-8",
    name: "在发起页选「分步指定执行者」一句话发起：建出来的是分步指定的任务，方案出来后会话里的方案卡每一步都带执行者选择",
    feature: "发起页的「执行设置」· 分步指定执行者（会话模式对齐看板）",
    steps: "准备一次性项目 → 左栏「新建任务」→ 发起页点「执行设置」选「分步指定执行者」（「方案出来后直接开始执行」灰着）→ 打一句事项明确的话回车 → 等方案落地 → 看会话里的方案卡：每一步后面有执行者选择、选着发起时定的那个执行者 → 取消任务",
    expect: "建出来的任务是分步指定；任务停在待确认方案（没有直接开始）；方案卡上的步骤数 = 看板上的步骤数，每一步带执行者选择，默认选着发起时的执行者",
    needs: "model",
    timeoutMs: 900000,
    restore: async (ctx) => {
      try {
        return await ccRestore(ctx);
      } finally {
        ctx.state.otLeadSid = {};
      }
    },
    // 判别线：建出来的任务不是分步指定 / 方案没落地 / 方案卡上有哪一步没有执行者选择 / 哪一步默认选的不是发起时的执行者 —— 会红
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-ot8-");
      const tag = nonce();
      const goal = `在项目「${proj.name}」里只做一件事：在根目录新建 ot8-${tag}.txt，内容一行 hi。不要创建别的文件。（e2e ${tag}）`;
      ctx.since = Date.now();
      const task = await startFromConversation(ctx, goal, { perStep: true });
      const watched = await watchUntilPlanned(ctx, task.id);
      if (watched.sawDivider) throw new Error("同一轮出方案期间出现了「正在出方案…」分隔线：卷轴那一轮又来了");
      await checkLanded(ctx, watched.detail, { shotPrefix: "OT8" });
      if (watched.detail.task.executor_mode !== "per_step") {
        throw new Error(`建出来的任务不是分步指定（executor_mode=${watched.detail.task.executor_mode}）`);
      }
      // 会话里的方案卡：每一步固定「执行智能体」「模型」两栏，选着发起时定的那个执行者
      const latest = await openLeadPlan(ctx);
      const pickers = latest.locator("[data-plan-card-executor-picker]");
      await expect(pickers).toHaveCount(watched.detail.steps.length, { timeout: 30000 });
      const shown = (await pickers.allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim());
      const defaults = new Set(shown);
      if (defaults.size !== 1) throw new Error(`方案卡上各步默认选的执行者不一样：${JSON.stringify(shown)}`);
      const [only] = defaults;
      if (!only || /选择|默认执行者$/.test(only) && !/Agent|Code|Claude|Codex|opencode/i.test(only)) {
        throw new Error(`方案卡上每一步的执行者选择里没有选着一个具体的执行者：「${only}」`);
      }
      await ctx.shot(`OT8-方案卡每一步带执行者选择-${tag}`);
      await closeLeadPlan(ctx);
      const before = await finishTask(ctx, task.id);
      return {
        执行者方式: watched.detail.task.executor_mode,
        步骤数: watched.detail.steps.length,
        每一步的执行者选择: only,
        状态: "停在待确认方案，没有直接开始",
        收尾: `${before} → 已取消任务（数据和一次性项目留着）`,
      };
    },
  },
];
