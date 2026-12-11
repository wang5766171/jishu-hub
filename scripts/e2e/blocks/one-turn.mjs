/**
 * v0.10.1 需求4 批次04「出方案改成一段」（决策清单 D32，用户 2026-12-11 裁决）——要真实模型的几条。
 * 用户原话、验收标准在 docs/v0.10.1/需求4-任务指挥台优化完善/批次/批次04-出方案改成一段/。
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
 * - OT-4  出方案途中点一次停止：不自己重来、任务停在「还没有方案」、时间线写明是点了停止；在会话里接着说一句，方案落地；
 * - OT-5  主智能体这一轮没交方案（明确叫它先不出）：不重问、不转「需要你处理」、时间线记一笔 lead_no_plan；
 * - OT-6  第三方智能体当主智能体（看板发起，选另一家可用的）：它把方案写在回答里，引擎读出来、卡片出现。
 *
 * 判定以主智能体会话的落盘记录为准（readSessionUsers / 读会话命令）；界面只读采样。
 */
import { expect, readSessionUsers } from "../lib-pw.mjs";
import { openManage, settleWorkspace } from "./common-v0100.mjs";
import {
  ccRestore,
  createTask,
  ensureNotAutoRun,
  ENDED,
  nonce,
  prepareProjects,
  showBoard,
  showChat,
  taskDetail,
  timeline,
} from "./command-center.mjs";
import { finishTask, getTask, leadConv, planDivider, startFromConversation, stopButton, waitLeadReply } from "./seventh-feedback.mjs";

const EXAM_PROMPT = "你是任务分派者";
const LANDED = "方案落地了";
const NO_PLAN_EVENT = "lead_no_plan";
const LEAKS = ["JISHU-", EXAM_PROMPT, "```jishu-plan"];

const userBubbles = (conv) => conv.locator('[data-user-message="true"]');
const cards = (ctx) => ctx.page.locator("[data-plan-card]");
const latestCard = (ctx) => ctx.page.locator('[data-plan-card][data-plan-card-latest="true"]');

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

/** 盯到方案落地（或任务停住）：期间记下有没有出现「正在出方案…」分隔线、会话里有没有露出内部内容、
 *  用户气泡最多几个；动作块有没有被当成普通代码块画出来（主智能体在回复里写动作块时，直播里应当是占位
 *  「正在读取主智能体的决定…」，不是代码块——v0.10.1 需求4 L2）。返回 { detail, sawDivider, leaks, maxUsers,
 *  rawBlocks, sawPending }。审批卡出现就拒绝。 */
async function watchUntilPlanned(ctx, taskId, { budgetMs = 300000 } = {}) {
  const conv = leadConv(ctx);
  const t0 = Date.now();
  let sawDivider = false;
  let rawBlocks = 0;
  let sawPending = false;
  const leaks = new Set();
  let maxUsers = 0;
  let detail = await getTask(ctx, taskId);
  while (Date.now() - t0 < budgetMs) {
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
    maxUsers = Math.max(maxUsers, await userBubbles(conv).count().catch(() => 0));
    if (detail.steps.length > 0 && detail.task.status !== "dispatching") break;
    if (ENDED.includes(detail.task.status) || detail.events.some((e) => e.kind === "dispatch_gave_up")) break;
    // 主智能体这一轮出错了（第三方智能体起不来、它那边的模型拒绝调用……）：方案不会来了，不用干等到时限——
    // 时间线上那一笔 talk_failed 就是原因（2026-12-11 下午 Open Code 报「身份验证失败」，第一次在这里空等了 7 分钟）。
    if (detail.steps.length === 0 && detail.events.some((e) => e.kind === "talk_failed")) break;
    await ctx.app.sleep(600);
    detail = await getTask(ctx, taskId);
  }
  return { detail, sawDivider, leaks: [...leaks], maxUsers, rawBlocks, sawPending };
}

/** 方案出来后核对：任务停在待确认方案、会话里的卡片 = 任务当前的步骤 = 看板上的步骤。 */
async function checkLanded(ctx, detail, { shotPrefix = "OT" } = {}) {
  if (detail.task.status !== "confirming" || !detail.steps.length) {
    throw new Error(`方案没有落地（状态 ${detail.task.status}）：${timeline(detail)}`);
  }
  await expect(cards(ctx)).toHaveCount(1, { timeout: 30000 });
  const latest = latestCard(ctx);
  await expect(latest).toHaveCount(1);
  await expect(latest.locator("[data-plan-card-step]")).toHaveCount(detail.steps.length);
  for (const step of detail.steps) await expect(latest.locator(`[data-plan-card-step="${step.id}"]`)).toContainText(step.title);
  await expect(planDivider(ctx)).toHaveCount(0);
  await ctx.shot(`${shotPrefix}-方案卡片-${nonce()}`);
  await showBoard(ctx);
  const detailBox = taskDetail(ctx, detail.task.id);
  await expect(detailBox.locator("li[data-step-id]")).toHaveCount(detail.steps.length, { timeout: 15000 });
  for (const step of detail.steps) await expect(detailBox.locator(`li[data-step-id="${step.id}"]`)).toContainText(step.title);
  await showChat(ctx);
  await expect(cards(ctx)).toHaveCount(1, { timeout: 30000 });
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
      const first = userBubbles(conv).first();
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
    name: "出方案途中点一次停止：不自己重来、任务停在「还没有方案」、时间线写明是点了停止；在会话里接着说一句，方案落地",
    feature: "出方案改成一段（第一次尝试没有超时，想停就停）",
    steps: "在会话里发起一个步骤多的任务 → 等主智能体开始输出 → 点一次停止 → 看十秒里有没有自己重来、任务状态、时间线 → 在会话里说「继续，现在就把方案交出来」→ 等方案落地 → 取消任务",
    expect: "点了停止之后十秒内会话里没有再自己起一轮；任务还是「待分派」、没有转「需要你处理」；时间线里有一笔写明是你点的停止；接着说一句之后方案落地、卡片 = 看板步骤",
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
      if (!detail.events.some((e) => e.kind === NO_PLAN_EVENT)) throw new Error(`时间线里没有「没交方案」那一笔：${timeline(detail)}`);
      if (!timeline(detail).includes("你点了停止")) throw new Error(`时间线没有写明是点了停止：${timeline(detail)}`);

      // 接着跟它说一句：方案落地。
      const input = conv.locator("textarea").first();
      await input.fill("继续：不用再问我，现在就把完整方案交出来。");
      await input.press("Enter");
      const resumed = await watchUntilPlanned(ctx, task.id);
      if (resumed.leaks.length) throw new Error(`会话里露出了「${resumed.leaks.join("」「")}」`);
      await checkLanded(ctx, resumed.detail, { shotPrefix: "OT4" });
      const before = await finishTask(ctx, task.id);
      return { ...plannedFacts(resumed.detail), 点停止后: "没有自己重来、任务停在还没有方案", 时间线: "写明是点了停止", 接着说一句之后: "方案落地", 收尾: `${before} → 已取消任务（数据留着）` };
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
];
