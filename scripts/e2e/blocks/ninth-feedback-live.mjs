/**
 * 一包用户实测反馈——要真实模型的那几条（每条的编号 NF-L1 起，沿用反馈文件里的 #1 ~ #13）。
 *
 * 覆盖什么（一律真实模型；思考类的用例要模型肯输出思考，不输出就如实跳过）：
 * - NF-L1  AI 正在输出思考内容时往上滚，停在用户滚到的位置，不被拽回底部；
 * - NF-L2 思考期间连发三条引导：占位一条一条出，回合结束后三条都落进会话、各一次、按先后；
 * - NF-L3 发了两条引导之后点「停止」：引导消息自动重发并被处理（会话里有它、后面有回复），
 *                     占位清空，不会一直「思考中」；
 * - NF-L4 一轮长文流到一半点「停止」，上下文环不显示 0%；切走再切回读数一样；
 * - NF-L5 名字很短的项目（OA）标签里文字居中；回合在跑的固定标签没有高亮底，
 *                     当前标签是标签条里唯一带底色的；
 * - NF-L6 点消息里的外站链接：主窗口不跳走，右侧栏网页面板打开（面板里没有 iframe——承载在独立窗口），
 *                     工具行有地址栏 / 前进后退刷新 / 用默认浏览器打开；切会话消息照常加载；
 * - NF-L7 超长的用户消息折叠、末尾「查看完整消息」开「完整消息」浮层能看全能关；
 *                     待发送区里的超长引导只显示 3 行，同一个浮层看全；
 * - NF-L8 在会话里发起任务：那句话发出去就显示、中途不消失；方案卡片落地就出现，
 *                     会话页没有被重新挂载；切走再回来卡片还在、这句话只出现一次；
 * - NF-L9 右键取消一条没结束的任务，再右键删除它（删除前要确认，删完列表和档案里都没有了）；
 * - NF-L10 内置智能体执行一步：结果是经「上报步骤结果」的工具报上来的，步骤照常做完。
 *
 * 操作和用户一样：输入 → 回车（进待发送区）→ 点这一行上的「引导」；滚轮滚在消息区的留白上。
 * 判定以会话落盘为准（ctx.truth）；滚动位置和占位是只读采样。
 * 纪律同 conversation.mjs：每块自己建会话、自己等回合结束；测试建的会话留着（--keep）。
 * NF-L5 要已构建的 jishu-cli（用真实命令把一个名叫 OA 的目录登记成项目），没有就如实跳过。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, readSessionUsers } from "../lib-pw.mjs";
import {
  CLI_SKIP,
  cliAvailable,
  openProjectViaPlus,
  registerDisposableProject,
  restoreTabsAfterPlus,
} from "./common-v0100.mjs";
import {
  ccPage,
  ccRestore,
  createTask,
  ensureNotAutoRun,
  ENDED,
  leaveCommand,
  listTasks,
  newTaskButton,
  nonce,
  openCommand,
  prepareProjects,
  showBoard,
  showChat,
  startPage,
  starter,
  starterInput,
  taskRow,
  timeline,
  waitTask,
} from "./command-center.mjs";
import { finishTask, getTask, leadConv } from "./seventh-feedback.mjs";

/** 右键菜单里的几项：文字、是不是灰的。 */
async function menuItems(page) {
  const menu = page.locator('[role="menu"]').last();
  await expect(menu).toBeVisible({ timeout: 5000 });
  return menu.locator('[role="menuitem"]').evaluateAll((els) =>
    els.map((el) => ({
      text: (el.textContent || "").replace(/\s+/g, " ").trim(),
      disabled: el.getAttribute("aria-disabled") === "true" || el.hasAttribute("data-disabled"),
    })),
  );
}

const LONG_ASK = "请写一篇约 2500 字、分 10 个小标题的长文，介绍「软件架构演进史」。直接输出正文，不要问问题。";
const THINK_ASK = "请先进行深入、完整的思考（把推理过程想完整，不要跳步），再写一篇约 1500 字、分 8 个小标题的文章，介绍「分布式系统里的一致性模型」。直接输出正文。";

/** 新建一个测试会话（记数，供运行报告披露副作用）。
 *  一定要落在会话工作区的普通会话里：上一条用例可能停在指挥台里，那里也有输入框，会冒充常规会话的输入框——
 *  字会输进某个任务的主会话（NF-L2 就这么超时了一回）。进、出各校验一次落点。 */
async function begin(ctx) {
  if (await ccPage(ctx).count()) await leaveCommand(ctx);
  await ctx.app.ensureWorkspace();
  if (await ccPage(ctx).count()) throw new Error("还在指挥台里：这条用例要的是普通会话，字会输进任务的主会话");
  await ctx.app.closeGuideCards();
  await ctx.app.newConversation();
  if (await ccPage(ctx).count()) throw new Error("新对话开在了指挥台里，不是普通会话");
  ctx.state.sessionsCreated += 1;
  ctx.since = Date.now();
}

/** 发出消息并确认回合真的启动；没启动 = 模型不可用 → 跳过。 */
async function sendTurn(ctx, text) {
  const { app, page } = ctx;
  if (ctx.state.modelOk === false) ctx.skip("模型不可用（本轮已判定：发送后回合未启动）");
  await app.send(text);
  const started = await page.locator('button[title="停止"]').first().waitFor({ state: "visible", timeout: 15000 }).then(() => true, () => false);
  if (!started) {
    ctx.state.modelOk = false;
    ctx.skip("模型不可用：发送后 15 秒内回合未启动（请检查模型配置 / 网络）");
  }
  ctx.state.modelOk = true;
}

async function finishTurn(ctx, { turnBudget = 120000, idleBudget = 120000 } = {}) {
  const turn = await ctx.app.waitTurn({ budgetMs: turnBudget });
  const idle = await ctx.app.waitIdle(4000, idleBudget);
  if (!turn.done || !idle.idle) throw new Error("回合未在时限内结束");
  return turn;
}

/** 消息区现状（只读）：回合在不在跑、思考块在不在、消息区滚动位置、滚轮该落的位置。 */
async function scrollState(page) {
  return page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const think = q('[class*="message-thinking-bg"]');
    // 滚动区 = 消息区：直播气泡和落定的消息列表都在它里面。新会话的第一轮还没有落定的消息（没有 .message-stream），
    // 先认会话页主区那一层的父级；认不到再从消息列往上找能滚的那一层。
    const scope = q('[data-turn-scope="main"]');
    const col = q(".message-stream > div.mx-auto");
    let sc = scope ? scope.parentElement : null;
    if (!sc && col) {
      sc = col.parentElement;
      while (sc && !/auto|scroll/.test(getComputedStyle(sc).overflowY)) sc = sc.parentElement;
    }
    const rect = sc ? sc.getBoundingClientRect() : null;
    return {
      stop: !!q('button[title="停止"]:not([disabled])'),
      thinkLen: think ? (think.textContent || "").length : 0,
      // 量整个滚动区：直播里还没落定的那一轮在消息列表外面，回合结束后才换进消息列表。
      // 只取一次 .length（曾经对长度又取了一次，量出来永远是 undefined，NF-L4 回回判成「流得太快」）。
      textLen: (sc ? sc.textContent || "" : q(".message-stream")?.textContent || "").length,
      // 离底距离 = 还能往下滚多少；0 就是在底部
      fromBottom: sc ? sc.scrollHeight - sc.scrollTop - sc.clientHeight : null,
      wheelAt: rect ? { x: Math.round(rect.left + 14), y: Math.round(rect.top + rect.height / 2) } : null,
    };
  });
}

/** 等思考块出现（模型肯输出思考才有）；超时返回 false。 */
async function waitThinking(ctx, timeoutMs = 40000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const s = await scrollState(ctx.page);
    if (s.thinkLen > 0) return true;
    if (!s.stop) return false;
    await ctx.app.sleep(200);
  }
  return false;
}

/** 带「已引导」标记的占位，连文字一起（流内已注入的那条标「流内」）。 */
async function pendingSteers(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll("span")]
      .filter((s) => (s.textContent || "").trim() === "已引导")
      .map((b) => {
        const wrap = b.closest('[data-user-message="true"]');
        return (wrap ? "" : "流内：") + (wrap?.textContent || "已引导").replace("用户", "").replace("已引导", "").trim();
      }),
  );
}

/** 像用户一样发一条引导：输入 → 回车（进待发送区）→ 点这一行上的「引导」。 */
async function steer(ctx, text) {
  const { app, page } = ctx;
  await app.type(text);
  await app.composer().press("Enter");
  const row = page.locator("[data-staged-message]").last();
  await expect(row).toBeVisible({ timeout: 5000 });
  await row.getByRole("button", { name: "引导", exact: true }).click();
}

/** 等某条引导的占位出现（最多 waitMs）；返回等到的占位清单。 */
async function waitPending(ctx, wanted, waitMs = 5000) {
  const end = Date.now() + waitMs;
  let seen = [];
  while (Date.now() < end) {
    seen = await pendingSteers(ctx.page);
    if (wanted.every((w) => seen.some((p) => p.includes(w)))) return seen;
    await ctx.app.sleep(150);
  }
  return seen;
}

async function stopTurn(ctx) {
  const { page } = ctx;
  if (await ctx.app.turnActive()) {
    await page.locator('button[title="停止"]:not([disabled])').first().click({ timeout: 5000 }).catch(() => {});
    await ctx.app.sleep(1500);
  }
}

async function ringTitle(page) {
  return page.evaluate(() => document.querySelector('button[title^="上下文已用"]')?.getAttribute("title") ?? null);
}

/** 一条引导文字在会话落盘的 user 行里出现几次（行文字截到 40 字，所以拿开头一段去对）。 */
function userRowCounts(timeline, texts) {
  return texts.map((t) => {
    const head = t.slice(0, 10);
    return timeline.filter((row) => row.role === "user" && row.text.includes(head)).length;
  });
}

export const ninthFeedbackLiveCases = [
  {
    id: "NF-L1",
    name: "AI 输出思考内容时往上滚，停在滚到的位置，不被拽回底部",
    feature: "消息区 · 流式输出时的贴底跟随（反馈 #7）",
    steps: "新对话 → 一轮长回答（留出可以往上滚的历史）→ 再发一轮「先深入思考再写长文」→ 等思考块出现 → 在消息区的留白处往上滚 1200px，2.5 秒里每 100ms 量一次离底距离 → 回到底部，再连滚三格（300px）量一次 → 停掉这一轮",
    expect: "两次上滚之后视图都停在用户滚到的位置：2.5 秒里没有任何一次回到离底 2px 以内（改前是 100 ~ 240ms 之后被拽回底部）",
    needs: "model",
    timeoutMs: 300000,
    restore: async (ctx) => stopTurn(ctx),
    run: async (ctx) => {
      const { app, page } = ctx;
      await begin(ctx);
      await sendTurn(ctx, LONG_ASK);
      await finishTurn(ctx, { turnBudget: 180000 });
      await sendTurn(ctx, THINK_ASK);
      if (!(await waitThinking(ctx))) ctx.skip("模型这一次没有输出思考内容（20 ~ 40 秒内没出现思考块），这条没量到");
      await app.sleep(2500);

      /** 从底部往上滚 dy，然后量 2.5 秒：返回每个采样时刻的离底距离（px）。 */
      const scrollUpAndWatch = async (dy) => {
        const before = await scrollState(page);
        if (!before.stop) return { skipped: "回合已经结束，量不到流式期间" };
        await page.mouse.move(before.wheelAt.x, before.wheelAt.y);
        await page.mouse.wheel(0, 20000);
        await app.sleep(600);
        await page.mouse.wheel(0, dy);
        const samples = [];
        for (let i = 0; i < 25; i++) {
          await app.sleep(100);
          const s = await scrollState(page);
          samples.push(Math.round(s.fromBottom));
        }
        return { scrolled: dy, samples, stillStreaming: (await scrollState(page)).stop };
      };
      const big = await scrollUpAndWatch(-1200);
      const small = await scrollUpAndWatch(-300);
      await ctx.shot("NF-L1-思考时上滚之后");
      const bad = [];
      const runs = /** @type {[string, { skipped?: string; samples: number[]; stillStreaming: boolean }][]} */ ([
        ["上滚 1200px", big],
        ["连滚三格", small],
      ]);
      for (const [label, r] of runs) {
        if (r.skipped) {
          bad.push(`${label}：${r.skipped}`);
          continue;
        }
        // 头两个采样是滚动落定本身，从第 3 个起算
        const later = r.samples.slice(2);
        if (later.some((d) => d <= 2)) bad.push(`${label}：上滚之后被拽回了底部（离底距离：${r.samples.join(",")}）`);
        if (!r.stillStreaming) ctx.warn(`${label}：量到后面回合已经结束，后半段采样说明的不是流式期间`);
      }
      if (bad.length) throw new Error(bad.join("；"));
      return { "上滚 1200px": big, "连滚三格": small };
    },
  },
  {
    id: "NF-L2",
    name: "思考期间连发三条引导：占位逐条出现，回合结束后三条都落进会话、各一次、按先后",
    feature: "引导消息 · 回合结束时不再丢中间那条（反馈 #6 之 1）",
    steps: "新对话 → 一轮长回答 → 「先深入思考再写长文」→ 等思考块出现 → 依次发三条引导（每条核占位多了一个、文字对得上）→ 等回合结束 → 以会话落盘为准核三条各出现一次、先后顺序对",
    expect: "占位 1 → 2 → 3；落盘里三条引导各出现一次、按发送的先后；改前是中间那条消失",
    needs: "model",
    timeoutMs: 480000,
    restore: async (ctx) => stopTurn(ctx),
    run: async (ctx) => {
      const { app } = ctx;
      await begin(ctx);
      await sendTurn(ctx, LONG_ASK);
      await finishTurn(ctx, { turnBudget: 180000 });
      await sendTurn(ctx, THINK_ASK);
      if (!(await waitThinking(ctx))) ctx.skip("模型这一次没有输出思考内容，这条没量到");
      const marks = ["引导甲", "引导乙", "引导丙"];
      const seen = [];
      for (const mark of marks) {
        await steer(ctx, `${mark}：在回答最前面加一行「收到${mark}」。`);
        seen.push(await waitPending(ctx, [mark]));
      }
      await ctx.shot("NF-L2-思考时发了三条引导");
      const bad = [];
      seen.forEach((pending, i) => {
        if (!pending.some((p) => p.includes(marks[i]))) bad.push(`第 ${i + 1} 条（${marks[i]}）的占位没有出现：${JSON.stringify(pending)}`);
      });
      // 回合可能自己接着起了后续轮（剩下的引导被补投 / 重发），一律等它彻底停
      await app.waitTurn({ budgetMs: 360000 });
      await app.waitIdle(6000, 360000);
      const truth = await ctx.truth(ctx.since);
      if (!truth) throw new Error("读不到这条会话的落盘内容");
      const counts = userRowCounts(truth.timeline, marks);
      const positions = marks.map((mark) => truth.timeline.findIndex((row) => row.role === "user" && row.text.includes(mark)));
      if (counts.some((n) => n !== 1)) bad.push(`落盘里三条引导出现的次数是 ${counts.join(" / ")}（应各 1 次）`);
      if (positions.some((p) => p < 0) || !(positions[0] < positions[1] && positions[1] < positions[2])) bad.push(`落盘里的先后不对：${JSON.stringify(positions)}`);
      if (bad.length) throw new Error(bad.join("；"));
      return { 占位: seen, 落盘出现次数: counts, 落盘位置: positions };
    },
  },
  {
    id: "NF-L3",
    name: "发了两条引导之后点「停止」：引导消息自动重发并被处理",
    feature: "引导消息 · 停止之后的收口（反馈 #6 之 2）",
    steps: "新对话 → 一轮长回答 → 「先深入思考再写长文」→ 等思考块出现 → 连发两条引导 → 点「停止」→ 最多等 150 秒：占位清空、会话落盘里有这两条引导、后面跟着助手的回复、回合最终停得下来",
    expect: "停止之后两条引导都没有消失：落盘的 user 行里有它们（各出现一次），之后有助手回复；占位清空；最后停止钮不在（不会一直「思考中」）。改前是占位挂 20 秒没人处理",
    needs: "model",
    timeoutMs: 420000,
    restore: async (ctx) => stopTurn(ctx),
    run: async (ctx) => {
      const { app, page } = ctx;
      await begin(ctx);
      await sendTurn(ctx, LONG_ASK);
      await finishTurn(ctx, { turnBudget: 180000 });
      await sendTurn(ctx, THINK_ASK);
      if (!(await waitThinking(ctx))) ctx.skip("模型这一次没有输出思考内容，这条没量到");
      const marks = ["引导丁", "引导戊"];
      await steer(ctx, `${marks[0]}：在回答最前面加一行「收到${marks[0]}」。`);
      await waitPending(ctx, [marks[0]]);
      await steer(ctx, `${marks[1]}：在回答最前面加一行「收到${marks[1]}」。`);
      await waitPending(ctx, [marks[0], marks[1]]);
      await page.locator('button[title="停止"]:not([disabled])').first().click();
      await ctx.shot("NF-L3-点停止之后");

      // 等它被处理：占位清空，并且落盘里两条引导后面有助手回复
      const deadline = Date.now() + 150000;
      let truth = null;
      let answered = false;
      while (Date.now() < deadline) {
        await app.sleep(1500);
        truth = await ctx.truth(ctx.since);
        const last = truth ? Math.max(...marks.map((m) => truth.timeline.findLastIndex((row) => row.role === "user" && row.text.includes(m)))) : -1;
        answered = last >= 0 && truth.timeline.slice(last + 1).some((row) => row.role === "assistant");
        if (answered && (await pendingSteers(page)).length === 0 && !(await app.turnActive())) break;
      }
      await app.waitIdle(5000, 180000);
      truth = await ctx.truth(ctx.since);
      const counts = userRowCounts(truth?.timeline ?? [], marks);
      const lastUser = truth ? Math.max(...marks.map((m) => truth.timeline.findLastIndex((row) => row.role === "user" && row.text.includes(m)))) : -1;
      const replyAfter = truth && lastUser >= 0 ? truth.timeline.slice(lastUser + 1).find((row) => row.role === "assistant")?.text ?? null : null;
      const pendingAfter = await pendingSteers(page);
      const stillRunning = await app.turnActive();
      const bad = [];
      if (counts.some((n) => n !== 1)) bad.push(`停止之后落盘里两条引导出现的次数是 ${counts.join(" / ")}（应各 1 次）`);
      if (!replyAfter) bad.push("落盘里这两条引导后面没有助手的回复（没有被处理）");
      if (pendingAfter.length > 0) bad.push(`处理完之后还留着 ${pendingAfter.length} 个「已引导」占位`);
      if (stillRunning) bad.push("回合一直没停下来（停止钮还在）");
      await ctx.shot("NF-L3-被处理之后");
      if (bad.length) throw new Error(bad.join("；"));
      return { 落盘出现次数: counts, 引导后面的回复: replyAfter, 占位: pendingAfter.length };
    },
  },
  {
    id: "NF-L11",
    name: "停止的那一下正好来一条引导：带「已引导」的标回显、之后被处理",
    feature: "引导消息 · 到达与停止同一瞬的收口（需求1 评审遗留第 22 条）",
    steps:
      "新对话 → 一轮长回答 → 「先深入思考再写长文」→ 等思考块出现 → 把引导打进输入框回车（进待发送区，先不点「引导」）→ 「停止」和这一行上的「引导」同一拍点下去 → 最多等 150 秒：这一条的「已引导」占位出现过、落盘里有这条引导（一次）、后面跟着助手回复、占位清空、回合停得下来",
    expect:
      "这条引导按引导收场，不当普通消息：回显带「已引导」的标（改前登记被清、不带标），落盘 user 行里它出现一次、之后有助手回复；占位清空；不会一直「思考中」。点晚了（回合已经彻底收口才点「引导」）它走普通发送那条路、没有标——那种算没钉到这个瞬间，如实报",
    needs: "model",
    timeoutMs: 420000,
    restore: async (ctx) => stopTurn(ctx),
    run: async (ctx) => {
      const { app, page } = ctx;
      await begin(ctx);
      await sendTurn(ctx, LONG_ASK);
      await finishTurn(ctx, { turnBudget: 180000 });
      await sendTurn(ctx, THINK_ASK);
      if (!(await waitThinking(ctx))) ctx.skip("模型这一次没有输出思考内容，这条没量到");
      const mark = "引导庚";
      const text = `${mark}：在回答最前面加一行「收到${mark}」。`;
      // 先把话打进待发送区（还没发出去），「停止」和「引导」才有得同一拍点。
      await app.type(text);
      await app.composer().press("Enter");
      const row = page.locator("[data-staged-message]").last();
      await expect(row).toBeVisible({ timeout: 5000 });
      const stopButton = page.locator('button[title="停止"]:not([disabled])').first();
      await expect(stopButton).toBeVisible({ timeout: 5000 });
      // 同一拍点下：引导正好落在停止收口的窗口里（改前这一瞬到达的引导被当普通消息）。
      await Promise.all([stopButton.click(), row.getByRole("button", { name: "引导", exact: true }).click()]);
      await ctx.shot("NF-L11-停止与引导同一拍之后");

      // 等它被处理：这一条的「已引导」占位出现过（带标回显）、落盘里它后面有助手回复。
      const deadline = Date.now() + 150000;
      let truth = null;
      let answered = false;
      let sawBadge = false;
      while (Date.now() < deadline) {
        await app.sleep(1500);
        if ((await pendingSteers(page)).some((p) => p.includes(mark))) sawBadge = true;
        truth = await ctx.truth(ctx.since);
        const last = truth ? truth.timeline.findLastIndex((row2) => row2.role === "user" && row2.text.includes(mark)) : -1;
        answered = last >= 0 && truth.timeline.slice(last + 1).some((row2) => row2.role === "assistant");
        if (answered && (await pendingSteers(page)).length === 0 && !(await app.turnActive())) break;
      }
      await app.waitIdle(5000, 180000);
      truth = await ctx.truth(ctx.since);
      const counts = userRowCounts(truth?.timeline ?? [], [mark]);
      const lastUser = truth ? truth.timeline.findLastIndex((row2) => row2.role === "user" && row2.text.includes(mark)) : -1;
      const replyAfter = truth && lastUser >= 0 ? truth.timeline.slice(lastUser + 1).find((row2) => row2.role === "assistant")?.text ?? null : null;
      const pendingAfter = await pendingSteers(page);
      const stillRunning = await app.turnActive();
      const bad = [];
      if (!sawBadge) bad.push("没采到这一条的「已引导」占位：它没带标回显（当普通消息发了，或没钉到停止的瞬间）");
      if (counts.some((n) => n !== 1)) bad.push(`落盘里这条引导出现的次数是 ${counts.join(" / ")}（应 1 次）`);
      if (!replyAfter) bad.push("落盘里这条引导后面没有助手的回复（没有被处理）");
      if (pendingAfter.length > 0) bad.push(`处理完之后还留着 ${pendingAfter.length} 个「已引导」占位`);
      if (stillRunning) bad.push("回合一直没停下来（停止钮还在）");
      await ctx.shot("NF-L11-被处理之后");
      if (bad.length) throw new Error(bad.join("；"));
      return { 带标回显: sawBadge, 落盘出现次数: counts, 引导后面的回复: replyAfter, 占位: pendingAfter.length };
    },
  },
  {
    id: "NF-L4",
    name: "一轮长文流到一半点「停止」，上下文环不显示 0%",
    feature: "上下文环 · 中止的回合不报「窗口 − 0」（反馈 #10）",
    steps: "新对话 → 发一轮长文 → 等正文流出来（消息区文字超过 600 字）→ 点「停止」→ 3 秒后读环 → 切到别的会话、再按暗号搜回来，再读环",
    expect: "停止之后环要么不画（这条会话还没有可报的用量），要么读数大于 0%；不能是「上下文已用 0%」。切走再切回读数一样。改前是立刻变成 0% 且一直是 0%",
    needs: "model",
    timeoutMs: 240000,
    restore: async (ctx) => stopTurn(ctx),
    run: async (ctx) => {
      const { app, page } = ctx;
      // 这条用例每跑一次就多一条同题的长文会话，自动生成的标题一模一样——切走再切回时按标题点开会分不清是哪一条。
      // 给这一条带个暗号，回来时按暗号搜出来再点。
      const token = `nfl4-${Math.random().toString(36).slice(2, 8)}`;
      await begin(ctx);
      await sendTurn(ctx, `${LONG_ASK}\n（备注 ${token}：正文里不用提到这个备注。）`);
      // 等正文流出来。停止钮消失和「消息换进消息列表」可能差一两拍：钮先没了、文字还没换进来——所以文字够长了就记住，
      // 钮没了再等 3 秒才认输（第一遍就因为这一两拍误判成「流得太快」跳过了）。
      const end = Date.now() + 60000;
      let streamed = false;
      let idleSince = null;
      while (Date.now() < end && !streamed) {
        const s = await scrollState(page);
        if (s.textLen > 600) {
          streamed = true;
          break;
        }
        if (!s.stop) {
          idleSince ??= Date.now();
          if (Date.now() - idleSince > 3000) break;
        } else {
          idleSince = null;
        }
        await app.sleep(300);
      }
      if (!streamed) ctx.skip("这一轮流得太快，没等到正文超过 600 字就结束了，这条没量到");
      const during = await ringTitle(page);
      await page.locator('button[title="停止"]:not([disabled])').first().click();
      await app.sleep(3000);
      const afterStop = await ringTitle(page);
      await ctx.shot("NF-L4-点停止之后的环");
      const title = (await app.sessionHeader())?.title;
      const idBefore = (await app.sessionHeader())?.id;
      // 先切到别的会话：挑一条标题独一无二的（同名的点开会分不清是哪一条）。
      const titles = title ? (await app.listSessionTitles(50)) : [];
      const other = titles.find((t) => t && t !== title && titles.filter((x) => x.startsWith(t)).length === 1) ?? null;
      let afterBack = null;
      if (idBefore && other) {
        await app.openSession({ title: other });
        // 切回来：按暗号搜（搜索结果行带着命中的那一段），双击它进入会话——单击只打开搜索态（只画命中行、
        // 搜索框不清空），双击才是「进入会话」：整份会话都画出来、搜索框清空。
        const search = app.sidebar().locator("input").first();
        await search.fill(token);
        const hit = app.sidebar().locator("button.flex-col.items-start").filter({ hasText: token });
        await expect(hit).toHaveCount(1, { timeout: 8000 });
        await hit.first().dblclick();
        // sessionHeader() 是异步的：回调里要先等它回来再取 id（直接在 Promise 上取 .id 永远是 undefined）
        await expect.poll(async () => (await app.sessionHeader())?.id, { timeout: 8000 }).toBe(idBefore);
        await expect(search).toHaveValue("", { timeout: 5000 });
        await app.sleep(1500);
        afterBack = await ringTitle(page);
      }
      const percent = (t) => (t ? Number((t.match(/(\d+)%/) ?? [])[1] ?? NaN) : null);
      const bad = [];
      if (afterStop !== null && !(percent(afterStop) > 0)) bad.push(`停止之后环显示「${afterStop}」`);
      if (afterBack !== null && afterBack !== afterStop) bad.push(`切走再切回，环从「${afterStop}」变成了「${afterBack}」`);
      if (bad.length) throw new Error(bad.join("；"));
      return { 流式中: during, 停止后: afterStop, 切回来: afterBack };
    },
  },
  {
    id: "NF-L5",
    name: "短名项目的标签文字居中；回合在跑的固定标签没有高亮底",
    feature: "标题栏项目标签（反馈 #1、#2）",
    steps: "在当前项目里发一轮长回答（让它处在「回合在跑」）→ 用真实命令把一个名叫 OA 的目录登记成项目 → 经标题栏「+」把 OA 开成当前标签 → 量 OA 标签里那两个字的中心和标签的中心 → 等原来那个项目的固定标签亮起蓝点 → 读它的底色和当前标签的底色 → 收尾：回到原来的项目、关掉 OA 的标签、停掉那一轮",
    expect: "OA 标签（当前标签）里文字的中心和标签中心相差不超过 1.5px；回合在跑的固定标签没有铺底色（透明）、蓝点还在；当前标签有底色——标签条里只有它带底色",
    needs: "model",
    timeoutMs: 300000,
    restore: async (ctx) => {
      await stopTurn(ctx);
      try {
        return await restoreTabsAfterPlus(ctx);
      } catch (e) {
        ctx.warn(`标签没收回去：${e?.message || e}`);
        return "标签没收回原样";
      }
    },
    run: async (ctx) => {
      const { app, page } = ctx;
      if (!cliAvailable()) ctx.skip(CLI_SKIP);
      await app.ensureWorkspace();
      const home = await app.currentProjectName();
      if (!home) ctx.skip("读不到当前项目");
      await begin(ctx);
      await sendTurn(ctx, LONG_ASK);

      // 短名项目：目录就叫 OA（真实命令往里面发一条消息，产品的项目扫描就认得它）
      const dir = path.join(process.env.JISHU_E2E_PROJECTS_DIR || path.join(os.homedir(), ".jishu-hub-e2e-projects"), "OA");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "README.md"), "# OA\n\n自动化测试登记的短名项目（量标签文字居中的那一条）。\n");
      await registerDisposableProject(ctx, { name: "OA", dir }, { what: "短名标签用例" });
      // 命令行登记的项目要刷新一下项目清单才进「+」菜单（同用户点侧栏的刷新）。
      await page.locator('button[title="刷新列表"], button[title="Refresh list"]').first().click({ timeout: 5000 });
      await app.sleep(800);
      await openProjectViaPlus(ctx, "OA");

      /** 标签条上的每个标签：名字、是不是当前标签、灯、标签中心、文字（字形本身）的中心、底色。 */
      const measureTabs = () =>
        page.evaluate(() =>
          [...document.querySelectorAll("[data-project-tab]")].map((tab) => {
            const text = tab.querySelector("span.truncate");
            const rect = tab.getBoundingClientRect();
            // 文字的那一层 span 是撑满的，量它没有意义——量字形本身
            let textCenterX = null;
            if (text && text.firstChild) {
              const range = document.createRange();
              range.selectNodeContents(text);
              const tr = range.getBoundingClientRect();
              textCenterX = tr.width > 0 ? tr.left + tr.width / 2 : null;
            }
            return {
              name: (text?.textContent || "").trim(),
              current: !tab.hasAttribute("draggable"),
              light: tab.getAttribute("data-light"),
              tabCenterX: rect.left + rect.width / 2,
              textCenterX,
              width: Math.round(rect.width * 10) / 10,
              background: getComputedStyle(tab).backgroundColor,
            };
          }),
        );
      // 「回合在跑」由后端轮询报上来，等它亮
      let tabs = [];
      for (let i = 0; i < 40; i++) {
        tabs = await measureTabs();
        if (tabs.some((t) => t.name === home && t.light === "running")) break;
        await app.sleep(500);
      }
      await ctx.shot("NF-L5-短名标签与进行中的固定标签");
      const oa = tabs.find((t) => t.name === "OA");
      const running = tabs.find((t) => t.name === home);
      const bad = [];
      if (!oa || !oa.current) bad.push(`没找到作为当前标签的 OA：${JSON.stringify(tabs.map((t) => [t.name, t.current]))}`);
      if (oa?.textCenterX == null || oa?.tabCenterX == null) bad.push("量不到 OA 标签里文字的位置");
      else if (Math.abs(oa.textCenterX - oa.tabCenterX) > 1.5) bad.push(`OA 的文字中心和标签中心差了 ${Math.round(Math.abs(oa.textCenterX - oa.tabCenterX) * 10) / 10}px`);
      if (!running) bad.push(`标签条上没有原来那个项目「${home}」的固定标签`);
      if (running && running.light !== "running") bad.push(`「${home}」的标签没有亮起进行中的蓝点（灯：${running.light}）`);
      const painted = (bg) => bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent";
      if (running && painted(running.background)) bad.push(`回合在跑的固定标签铺了底色 ${running.background}`);
      if (oa && !painted(oa.background)) bad.push(`当前标签（OA）没有底色 ${oa.background}`);
      const paintedTabs = tabs.filter((t) => painted(t.background));
      if (paintedTabs.length !== 1) bad.push(`标签条里带底色的标签有 ${paintedTabs.length} 个（应只有当前标签）：${JSON.stringify(paintedTabs.map((t) => t.name))}`);
      if (bad.length) throw new Error(bad.join("；"));
      return {
        OA: { 标签中心: Math.round(oa.tabCenterX * 10) / 10, 文字中心: Math.round(oa.textCenterX * 10) / 10, 标签宽: oa.width },
        进行中的固定标签: { 灯: running.light, 底色: running.background },
        当前标签底色: oa.background,
      };
    },
  },
  {
    id: "NF-L6",
    name: "点消息里的外站链接：主窗口不跳走，右侧栏网页面板打开（v0.10.3 需求29 批次03：独立窗口承载，面板里无 iframe）",
    feature: "外站链接的落点（反馈 #11；需求29 批次03 按参考实现重做成独立 WebviewWindow，用户裁决恢复应用内显示）",
    steps: "新对话 → 让模型在回复里只写一个指向 https://example.com/ 的链接 → 等链接出来 → 记下主窗口地址 → 点它 → 主窗口地址没变；右侧栏出现网页面板（[data-web-panel]），面板里有地址栏 / 前进 / 后退 / 刷新 / 用默认浏览器打开，没有 iframe（承载在独立窗口，DOM 里看不到）；切到别的会话再切回，消息流正常加载；收起面板，输入框还在，会话照常能用",
    expect: "点了链接之后主窗口地址不变；右侧栏网页面板出现、地址栏显示该地址、没有 iframe；切会话后消息流有内容（批次01 子 webview 回归「切会话不加载」的冒烟）；收起后面板消失、输入框可见。注：本用例不点「用默认浏览器打开」（会真的拉起系统浏览器，那条路由组件用例盯）",
    needs: "model",
    timeoutMs: 180000,
    restore: async (ctx) => stopTurn(ctx),
    run: async (ctx) => {
      const { app, page } = ctx;
      const target = "https://example.com/";
      // 面板开着切会话再切回时按暗号搜回来：同题的会话每次跑都会多一条，标题一样。
      const token = `nfl6-${Math.random().toString(36).slice(2, 8)}`;
      await begin(ctx);
      await sendTurn(ctx, `请在回复里只写一个 Markdown 链接，链接文字是「示例站点」，地址是 ${target} ，不要加别的文字。（备注 ${token}：正文里不用提到这个备注。）`);
      const link = page.locator(`.message-stream a[href="${target}"]`).first();
      await link.waitFor({ state: "visible", timeout: 60000 }).catch(() => null);
      if (!(await link.count())) ctx.skip("模型没有按要求给出这个链接，这条没量到");
      const before = await page.evaluate(() => window.location.href);
      await link.click();
      // 独立窗口承载：面板出现、没有 iframe（原生窗口不在 DOM 里）；主窗口不导航。
      await app.sleep(1200);
      const panel = page.locator("[data-web-panel]");
      await panel.first().waitFor({ state: "visible", timeout: 5000 }).catch(() => null);
      const panelCount = await panel.count();
      const iframeCount = await page.locator("[data-web-panel] iframe").count();
      const address = await page.locator('[data-web-panel-address=""]').inputValue().catch(() => "");
      const hasOpenExternal = await page.locator('[data-web-panel] [data-web-panel-open-external=""]').count();
      const after = await page.evaluate(() => window.location.href);
      await ctx.shot("NF-L6-外站链接进右侧栏网页面板");
      // 面板开着切会话再切回：消息流要正常加载（批次01 回归的冒烟）。先切到别的会话，再按暗号搜回来
      const streamBefore = await page.locator(".message-stream").first().innerText().catch(() => "");
      const idBefore = (await app.sessionHeader())?.id;
      const title = (await app.sessionHeader())?.title;
      const titles = title ? await app.listSessionTitles(50) : [];
      const other = titles.find((t) => t && t !== title && titles.filter((x) => x.startsWith(t)).length === 1) ?? null;
      let streamAfter = "";
      if (idBefore && other) {
        await app.openSession({ title: other });
        await app.sleep(800);
        const search = app.sidebar().locator("input").first();
        await search.fill(token);
        const hit = app.sidebar().locator("button.flex-col.items-start").filter({ hasText: token });
        await expect(hit).toHaveCount(1, { timeout: 8000 });
        await hit.first().dblclick();
        await expect.poll(async () => (await app.sessionHeader())?.id, { timeout: 8000 }).toBe(idBefore);
        await app.sleep(1500);
        streamAfter = await page.locator(".message-stream").first().innerText().catch(() => "");
      } else {
        ctx.skip("没有第二条可切的会话，切会话那一步没量到");
      }
      await expect(app.composer()).toBeVisible({ timeout: 5000 });
      // 收起面板：外壳消失、输入框还在
      await page.locator('[data-web-panel] [data-right-sidebar-collapse=""]').first().click().catch(() => null);
      await app.sleep(500);
      const panelAfterCollapse = await panel.count();
      const bad = [];
      if (after !== before) bad.push(`主窗口地址从 ${before} 变成了 ${after}`);
      if (!panelCount) bad.push("右侧栏没有出现网页面板");
      if (iframeCount) bad.push(`面板里出现了 iframe（${iframeCount} 个，承载应在独立窗口）`);
      if (address !== target) bad.push(`地址栏显示的是「${address}」，应为 ${target}`);
      if (!hasOpenExternal) bad.push("面板上没有「用默认浏览器打开」入口");
      if (!streamBefore || !streamAfter) bad.push("面板开着时切会话再切回，消息流为空（切会话不加载的回归）");
      if (panelAfterCollapse) bad.push("收起后面板还在");
      if (bad.length) throw new Error(bad.join("；"));
      return { 主窗口地址: after, 面板: "出现（独立窗口承载，无 iframe）", 地址栏: address, 切会话后消息流: "有内容" };
    },
  },
  {
    id: "NF-L7",
    name: "超长的用户消息折叠、「完整消息」浮层能看全能关；待发送区里的超长消息只显示 3 行",
    feature: "用户气泡与待发送引导区的折叠（反馈 #9）",
    steps: "新对话 → 发一条 40 行的长消息（让它逐行回答，回合会持续一会儿）→ 发出去之后：这条气泡是折叠的，限高不超过 4 行半，末尾有「查看完整消息」→ 点它弹出「完整消息」浮层，正文里有最后一行 → 用右上角的关闭钮关掉，气泡还是折叠的 → 回合还在跑的时候往待发送区再放一条 40 行的：只显示 3 行（限高不超过 3 行半），有同一个入口 → 点开浮层、按 Esc 关掉 → 删掉这条待发送的 → 停掉回合",
    expect: "长消息气泡折叠、入口在、限高约 4 行；浮层标题是「完整消息」、正文完整；关掉之后气泡仍折叠；不超长的消息没有入口；待发送区的长消息折叠到 3 行、同一个浮层能看全；引擎收到的长消息和输入的一致",
    needs: "model",
    timeoutMs: 240000,
    restore: async (ctx) => {
      for (let i = 0; i < 4 && (await ctx.page.locator("[data-staged-message]").count()); i++) {
        await ctx.page.locator("[data-staged-message]").first().locator('button[title="删除"]').click().catch(() => {});
        await ctx.app.sleep(250);
      }
      await stopTurn(ctx);
    },
    run: async (ctx) => {
      const { app, page } = ctx;
      const lines = (prefix) => Array.from({ length: 40 }, (_, i) => `${prefix}第 ${i + 1} 行：这一行是用来把消息撑长的文字，没有别的意思。`).join("\n");
      const longMessage = `${lines("甲")}\n最后一行甲：请针对上面每一行各回一句话。`;
      const longStaged = lines("乙");
      await begin(ctx);
      await sendTurn(ctx, longMessage);
      // 发出去的内容和输入的一致（折叠只是显示上的事）：读会话落盘里的第一条用户消息。
      const sentRaw = ((await ctx.truth(ctx.since).catch(() => null))?.rawUsers ?? [])[0] ?? null;

      const dialog = () => page.locator('[role="dialog"][aria-label="完整消息"]');
      /** 折叠容器和它的限高（按行高折成「几行」）。 */
      const folded = (scope) =>
        scope.evaluate((root) => {
          const clamp = root.querySelector('[data-user-fold="folded"]');
          if (!clamp) return null;
          const content = clamp.firstElementChild;
          const lineHeight = parseFloat(getComputedStyle(content).lineHeight) || parseFloat(getComputedStyle(content).fontSize) * 1.5;
          return { heightPx: clamp.clientHeight, lines: Math.round((clamp.clientHeight / lineHeight) * 100) / 100, entry: !!root.querySelector("[data-user-fold-entry]") };
        });

      // 发出去的那条长消息：气泡折叠 + 入口。回合还在跑时它是直播气泡（在消息列表外面），回合结束才换进消息列表——
      // 不限定在消息列表里找，整页找第一处折叠的就是它（这一刻会话里只有这一条长消息）。
      // 量的外层 = 折叠容器的上一层（入口和折叠容器是它里面并排的两个）；page.evaluate 不带参数，不能拿 page 当外层。
      const bubble = page.locator('[data-user-fold="folded"]').first().locator("xpath=..");
      await expect(bubble.locator('[data-user-fold="folded"]').first()).toBeVisible({ timeout: 15000 });
      const bubbleFold = await folded(bubble);
      const entriesBefore = await page.locator("[data-user-fold-entry]").count();
      await bubble.locator("[data-user-fold-entry]").first().click();
      await expect(dialog()).toBeVisible({ timeout: 5000 });
      const bodyText = await dialog().locator("[data-full-message-body]").innerText();
      await ctx.shot("NF-L7-完整消息浮层");
      await dialog().locator('button[aria-label="关闭"]').click();
      await expect(dialog()).toHaveCount(0, { timeout: 5000 });
      const stillFolded = await bubble.locator('[data-user-fold="folded"]').count();

      // 待发送区里的长消息（回合还在跑的时候回车才是放进待发送区）
      const stagedRow = page.locator("[data-staged-message]").last();
      let stagedFold = null;
      let stagedDialogBody = null;
      if (await app.turnActive()) {
        await app.type(longStaged);
        await app.composer().press("Enter");
        await expect(stagedRow).toBeVisible({ timeout: 5000 });
        stagedFold = await folded(stagedRow);
        if (stagedFold?.entry) {
          await stagedRow.locator("[data-user-fold-entry]").first().click();
          await expect(dialog()).toBeVisible({ timeout: 5000 });
          stagedDialogBody = await dialog().locator("[data-full-message-body]").innerText();
          await page.keyboard.press("Escape");
          await expect(dialog()).toHaveCount(0, { timeout: 5000 });
        }
        await ctx.shot("NF-L7-待发送区的长消息只显示三行");
        await stagedRow.locator('button[title="删除"]').click().catch(() => {});
      } else {
        ctx.warn("量到待发送区那一步时回合已经结束，回车会直接发出去——这一步没量到");
      }

      const bad = [];
      if (!bubbleFold) bad.push("长消息的气泡没有折叠");
      else {
        if (bubbleFold.lines > 4.5) bad.push(`长消息气泡的限高是 ${bubbleFold.lines} 行（应不超过 4 行半）`);
        if (!bubbleFold.entry) bad.push("长消息气泡末尾没有「查看完整消息」");
      }
      if (!bodyText.includes("最后一行甲")) bad.push("「完整消息」浮层的正文里没有最后一行（看不全）");
      if (stillFolded < 1) bad.push("关掉浮层之后气泡不再折叠");
      if (entriesBefore !== 1) bad.push(`页面上「查看完整消息」的入口有 ${entriesBefore} 个（这一条会话里应只有那条长消息有）`);
      if (sentRaw !== null && !sentRaw.includes(longMessage)) bad.push("引擎收到的长消息和输入的不一致（折叠改了发出去的内容）");
      if (stagedFold) {
        if (stagedFold.lines > 3.5) bad.push(`待发送区的长消息限高是 ${stagedFold.lines} 行（应不超过 3 行半）`);
        if (!stagedFold.entry) bad.push("待发送区的长消息没有看全的入口");
        if (stagedDialogBody !== null && !stagedDialogBody.includes("第 40 行")) bad.push("待发送区那条在浮层里看不全");
      }
      if (bad.length) throw new Error(bad.join("；"));
      return { 气泡: bubbleFold, 浮层里有最后一行: bodyText.includes("最后一行甲"), 引擎收到的内容: sentRaw === null ? "没读到会话落盘" : "和输入一致", 待发送区: stagedFold ?? "没量到" };
    },
  },
  {
    id: "NF-L8",
    name: "在会话里发起任务：那句话发出去就显示、中途不消失；方案卡片落地就出现、切走再回来还在",
    feature: "会话发起任务 / 方案卡片（反馈 #3、#4）",
    steps: "「自动执行」弄成不勾 → 左栏「新建任务」→ 在新会话页打一句事项明确的话 → 回车，从这一刻起每 50 毫秒看一次这句话在屏幕上看不看得见（发起页顶上、主区、任务的会话页三处都算）→ 等方案出来（期间每 0.4 秒看一次任务的会话页里这句话在不在、真的会话页有没有被重新挂载）→ 看方案卡片 → 切到看板再切回会话，卡片还在、这句话只出现一次 → 取消任务",
    expect: "回车之后 1 秒内这句话就出现在屏幕上（不等后端把任务建出来），从出现到方案落地一帧都不消失、也不同时出现两份；进到真的会话页以后交接前后位置不跳；方案落地时真的会话页没有被重新挂载（不像整页刷新；发起中那一屏换成真的会话页是设计内的）；会话里有一张方案卡片；切走再回来卡片还在、这句话只出现一次",
    needs: "model",
    timeoutMs: 900000,
    restore: async (ctx) => {
      try {
        return await ccRestore(ctx);
      } finally {
        ctx.state.nfl8TaskId = null;
      }
    },
    run: async (ctx) => {
      const { app } = ctx;
      await app.ensureWorkspace();
      await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-nfl8-");
      const tag = nonce();
      const goal =
        `在项目「${proj.name}」的 docs 目录下写一份小说设定文档 novel-plan.md：一共 10 章，每章列出 3 个情节点，每个情节点 2 到 3 句话；` +
        `只要这一个文件，不要别的。（e2e ${tag}）`;
      await openCommand(ctx);
      const before = new Set((await listTasks(ctx)).map((t) => t.id));
      await newTaskButton(ctx).click();
      await expect(startPage(ctx)).toBeVisible({ timeout: 8000 });
      const input = starterInput(ctx);
      await expect(input).toBeEditable({ timeout: 15000 });
      await input.fill(goal);
      const send = starter(ctx).getByRole("button", { name: /^(发送|Send)$/ });
      await expect(send).toBeEnabled({ timeout: 20000 });
      // 页内采样器（只读）：从按下回车那一刻起每 50 毫秒看一次这句话在屏幕上看不看得见。发起那一次和普通发送
      // 同一条路：这句话是直播里的用户气泡，按发起的先后出现在三个位置——发起页
      // （任务还没建出来）、主区（任务的会话页还没挂上来）、任务的会话页里——三处都算「看得见」。只数任务的
      // 会话页会把「后端建任务的那一两秒」记成「这句话要等几秒才出现」。
      await ctx.page.evaluate((needle) => {
        const visible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (r.width < 8 || r.height < 8) return false;
          const cs = getComputedStyle(el);
          return cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0";
        };
        const has = (root, sel) =>
          root ? [...root.querySelectorAll(sel)].filter(visible).some((n) => (n.textContent || "").includes(needle)) : false;
        const st = { enterAt: null, firstAt: null, gaps: 0, samples: 0, byPlace: {}, timer: null, stopped: false };
        window.__nfl8 = st;
        document.addEventListener(
          "keydown",
          (e) => {
            if (e.key === "Enter" && st.enterAt === null) st.enterAt = performance.now();
          },
          true,
        );
        const sample = () => {
          if (st.stopped || st.enterAt === null) return;
          const now = performance.now();
          const places = {
            start: has(document.querySelector("[data-command-center-start]"), '[data-user-message="true"]'),
            main: has(document.querySelector("[data-command-center-main]"), '[data-user-message="true"]'),
            chat: has(document.querySelector('[data-task-view="chat"]'), '[data-user-message="true"]'),
          };
          st.samples += 1;
          if (places.start || places.main || places.chat) {
            if (st.firstAt === null) st.firstAt = Math.round(now - st.enterAt);
            for (const [place, seen] of Object.entries(places)) {
              if (seen && st.byPlace[place] === undefined) st.byPlace[place] = Math.round(now - st.enterAt);
            }
          } else if (st.firstAt !== null) st.gaps += 1;
        };
        st.timer = setInterval(sample, 50);
      }, tag);
      const t0 = Date.now();
      await input.press("Enter");

      /** 这句话此刻在会话页签里有几处、头一处的位置、头一处是不是「先画的那一份」。直播里的用户气泡、
       *  页面从磁盘读出来的那一份都算。只数最外层：先画的那一份外面有容器、里面的气泡带同一个标记，
       *  连里面的一起数会把它数成两份。*/
      const textSeen = async () => {
        const view = ccPage(ctx).locator('[data-task-view="chat"]').first();
        if (!(await view.count())) return { hits: 0, top: null, echo: false, inChatPage: false, inRealPage: false };
        return view.evaluate((root, needle) => {
          // 真的会话页：会话号到了以后挂上来的那一栏。「pending」是主智能体的会话还没建出来时照会话页的样子画的那一屏
          const inRealPage = !!root.querySelector('[data-lead-conversation]:not([data-lead-conversation="pending"])');
          const marks = '[data-lead-first-message], [data-user-message="true"]';
          const nodes = [...root.querySelectorAll(marks)]
            .filter((n) => (n.textContent || "").includes(needle))
            .filter((n) => !n.parentElement?.closest(marks));
          const first = nodes[0];
          if (!first) return { hits: 0, top: null, echo: false, inChatPage: false, inRealPage };
          return {
            hits: nodes.length,
            top: Math.round(first.getBoundingClientRect().top),
            echo: first.hasAttribute("data-lead-first-message"),
            inChatPage: !!first.closest("[data-lead-conversation]"),
            inRealPage,
          };
        }, tag);
      };
      let firstSeenMs = null;
      let firstTop = null;
      for (let i = 0; i < 150 && firstSeenMs === null; i++) {
        const seen = await textSeen();
        if (seen.hits > 0) {
          firstSeenMs = Date.now() - t0;
          firstTop = seen.top;
        } else await app.sleep(100);
      }
      let task = null;
      for (let i = 0; i < 40 && !task; i++) {
        task = (await listTasks(ctx)).find((t) => !before.has(t.id)) ?? null;
        if (!task) await app.sleep(300);
      }
      if (!task) throw new Error("回车之后任务列表里没有多出任务");
      (ctx.state.ccTasks ??= []).push(task.id);
      ctx.state.nfl8TaskId = task.id;
      await ctx.shot(`NF-L8-刚发起时这句话就在-${tag}`);

      // 等方案出来：期间盯着这句话在不在、真的会话页有没有被重新挂载
      const conv = leadConv(ctx);
      /** 真的会话页（会话号到了以后挂上来的那一栏）。发起中那一屏照会话页的样子画，会话号到了按设计换成它——
       *  记号只做在它上面：换上来以后到方案落地，页面不该再被重新挂载。 */
      const realConv = ccPage(ctx).locator('[data-lead-conversation]:not([data-lead-conversation="pending"])');
      let marked = false;
      let markKept = true;
      let gaps = 0;
      let doubles = 0;
      let samples = 0;
      // 真的会话页里，先画的那份在消息列表第一行的位置，和它换成读出来的那一份时的位置（交接是原位替换，比的是这两个）。
      // 发起中那一屏不作数（会话头矮一截）；方案流出来以后消息列跟着往下滚，那时的位置也不作数。
      let inListTop = null;
      let handoffTop = null;
      let detail = await getTask(ctx, task.id);
      const deadline = Date.now() + 300000;
      while (Date.now() < deadline && !(detail.steps.length > 0 && detail.task.status !== "dispatching")) {
        samples += 1;
        if (firstSeenMs !== null) {
          // 只读采样：这句话一处都没有 = 空了一下；两处同时有 = 重复。交接应落在同一次渲染里，两种都不该出现。
          const seen = await textSeen();
          if (seen.hits === 0) gaps += 1;
          if (seen.hits > 1) doubles += 1;
          if (seen.inRealPage && seen.hits > 0) {
            if (seen.echo && inListTop === null) inListTop = seen.top;
            if (!seen.echo && inListTop !== null && handoffTop === null) handoffTop = seen.top;
          }
        }
        if (!marked) {
          // 在会话页里面最外层的那个节点上做个记号：页面被重新挂载，记号就没了
          marked = await realConv
            .evaluate((el) => {
              const child = el.firstElementChild;
              if (!child) return false;
              child.setAttribute("data-nfl8-mark", "1");
              return true;
            })
            .catch(() => false);
        } else if (markKept) {
          markKept = await realConv.evaluate((el) => !!el.querySelector("[data-nfl8-mark]")).catch(() => false);
        }
        await app.sleep(400);
        detail = await getTask(ctx, task.id);
      }
      if (!detail.steps.length) throw new Error(`等了 5 分钟方案没出来：${detail.task.status}`);
      // 方案卡收进了输入框上方的胶囊：看胶囊在不在、点开看得到那张卡。
      const capsule = ctx.page.locator("[data-lead-plan-capsule]");
      await expect(capsule).toBeVisible({ timeout: 15000 });
      await capsule.click();
      const card = ctx.page.locator('[data-plan-card][data-plan-card-latest="true"]');
      await expect(card).toBeVisible({ timeout: 15000 });
      const echoGone = (await ccPage(ctx).locator("[data-lead-first-message]").count()) === 0;
      const countText = () =>
        conv.evaluate((root, needle) => {
          const marks = '[data-lead-first-message], [data-user-message="true"]';
          return [...root.querySelectorAll(marks)].filter((n) => (n.textContent || "").includes(needle) && !n.parentElement?.closest(marks)).length;
        }, tag);
      const userHits = await countText();
      await ctx.shot(`NF-L8-方案卡片在会话里-${tag}`);
      // 采样器记到方案落地为止（后面切到看板，这句话本来就不在屏幕上）
      const launch = await ctx.page.evaluate(() => {
        const st = window.__nfl8;
        if (!st) return null;
        st.stopped = true;
        clearInterval(st.timer);
        return { enterToVisibleMs: st.firstAt, gaps: st.gaps, samples: st.samples, byPlace: st.byPlace };
      });

      // 切到看板再切回会话（面板开着切页签前先收：浮层盖着顶上的任务条）
      await ctx.page.keyboard.press("Escape");
      await showBoard(ctx);
      await showChat(ctx);
      await expect(ctx.page.locator("[data-lead-plan-capsule]")).toBeVisible({ timeout: 20000 });
      const userHitsAfter = await countText();
      await ctx.shot(`NF-L8-切回来胶囊还在-${tag}`);
      await finishTask(ctx, task.id);

      const bad = [];
      if (firstSeenMs === null) bad.push("回车之后 15 秒内，这句话都没有进到任务的会话页里");
      if (!launch || launch.enterToVisibleMs === null || launch.enterToVisibleMs === undefined) {
        bad.push("回车之后直到方案落地，屏幕上一直没出现这句话");
      } else if (launch.enterToVisibleMs > 1000) {
        bad.push(`回车之后这句话等了 ${launch.enterToVisibleMs} 毫秒才出现在屏幕上（应在 1 秒内）`);
      }
      if (launch?.gaps > 0) bad.push(`从出现到方案落地，这句话在屏幕上消失了 ${launch.gaps} 次（共看了 ${launch.samples} 次）`);
      if (gaps > 0) bad.push(`等方案期间任务的会话页里这句话消失了 ${gaps} 次（共看了 ${samples} 次）`);
      if (doubles > 0) bad.push(`等方案期间这句话同时出现了两份（${doubles} 次，共看了 ${samples} 次）`);
      if (inListTop !== null && handoffTop !== null && Math.abs(handoffTop - inListTop) > 8)
        bad.push(`真的会话页里交接前后这句话的位置跳了 ${handoffTop - inListTop} 像素（先画的在 ${inListTop}，读到的在 ${handoffTop}）`);
      if (marked && !markKept) bad.push("方案出来前后，会话页被重新挂载过（整页刷新的样子）");
      if (!echoGone) bad.push("页面读到的消息里已经有这句话，发出去先画的那一份还没摘掉（会重复）");
      if (userHits !== 1) bad.push(`会话里这句话出现了 ${userHits} 次（应 1 次）`);
      if (userHitsAfter !== 1) bad.push(`切走再回来，这句话出现了 ${userHitsAfter} 次（应 1 次）`);
      if (bad.length) throw new Error(bad.join("；"));
      return {
        任务: task.id.slice(0, 8),
        "回车到屏幕上看见这句话（毫秒）": launch?.enterToVisibleMs ?? "没量到",
        这句话在三处各是回车后多久出现的: launch?.byPlace ?? null,
        "从出现到方案落地": { 看了几次: launch?.samples ?? 0, 消失了几次: launch?.gaps ?? 0 },
        "进到任务的会话页（毫秒）": firstSeenMs,
        "等方案期间": {
          看了几次: samples,
          消失了几次: gaps,
          同时两份的次数: doubles,
          这句话的位置: { 会话页挂上之前: firstTop, 真的会话页里先画的: inListTop ?? "没量到（挂上时已经读到了）", 换成读到的: handoffTop ?? "没量到" },
          真的会话页重新挂载过: marked ? !markKept : "没标上，没量到",
        },
        方案步骤: detail.steps.map((s) => s.title.slice(0, 24)),
        收尾: "已取消任务（数据留着）",
      };
    },
  },
  {
    id: "NF-L9",
    name: "右键取消一条没结束的任务，再右键删除它（删除前要确认，删完列表和档案里都没有了）",
    feature: "任务列表的右键菜单（反馈 #12）",
    steps: "经表单建一个任务（不自动执行）→ 等方案出来、任务停在待确认方案 → 右键它：「取消任务」和「删除任务」都可以点 → 点取消，读回已取消 → 再右键：「删除任务」可以点 → 点删除 → 弹出确认 → 确认 → 这条任务从列表里消失、档案里也查不到",
    expect: "没结束的任务「取消任务」和「删除任务」都可以点（直接删没结束的会先取消再删除，那条路由别的用例验；这条走先取消再删）；取消之后删除有二次确认；确认后列表和档案里都没有它了",
    needs: "model",
    timeoutMs: 600000,
    restore: async (ctx) => ccRestore(ctx),
    run: async (ctx) => {
      const { page } = ctx;
      await ctx.app.ensureWorkspace();
      const tag = nonce();
      const task = await createTask(ctx, {
        goal: `只在项目根目录下建一个空文件 e2e-nfl9-${tag}.txt，别的什么都不做。`,
        scope: [],
        tier: "全托管",
        autoRun: false,
      });
      (ctx.state.ccTasks ??= []).push(task.id);
      const planned = await waitTask(ctx, task.id, (d) => d.steps.length > 0 && d.task.status !== "dispatching", { budgetMs: 300000, stepMs: 1000 });
      if (planned.timedOut || planned.detail.task.status !== "confirming") {
        ctx.skip(`方案没落地或任务状态是「${planned.detail.task.status}」，造不出「没结束、也没在跑」的任务`);
      }

      // 没结束：取消可以点，删除也可以点
      await taskRow(ctx, task.id).click({ button: "right" });
      let items = await menuItems(page);
      const itemsBeforeCancel = items;
      await ctx.shot(`NF-L9-没结束任务的右键菜单-${tag}`);
      const cancel1 = items.find((i) => i.text.startsWith("取消任务"));
      const del1 = items.find((i) => i.text.startsWith("删除任务"));
      const bad = [];
      if (!cancel1 || cancel1.disabled) bad.push(`没结束的任务，「取消任务」不可以点：${JSON.stringify(items)}`);
      if (!del1 || del1.disabled) bad.push(`没结束的任务，「删除任务」不可以点：${JSON.stringify(items)}`);
      if (bad.length) throw new Error(bad.join("；"));
      await page.getByRole("menuitem", { name: /^取消任务/ }).click();
      await expect
        .poll(async () => (await getTask(ctx, task.id).catch(() => null))?.task.status ?? null, { timeout: 20000 })
        .toBe("cancelled");
      // 档案里已经是「已取消」不等于列表挪完了：这一行要从「进行中」挪到「已结束」，列表重排的那一下会把
      // 正开着的右键菜单带走（12-11 回归里红过一次：第二次右键之后 5 秒菜单没出现）。等界面上的行归到
      // 「已结束」那一组再右键。
      await expect(taskRow(ctx, task.id).locator("xpath=ancestor::section[@data-task-group][1]"), "取消后这一行归到「已结束」").toHaveAttribute(
        "data-task-group",
        "ended",
        { timeout: 15000 },
      );

      // 已取消：取消是灰的、删除可以点
      await taskRow(ctx, task.id).click({ button: "right" });
      items = await menuItems(page);
      const bad2 = [];
      const cancel2 = items.find((i) => i.text.startsWith("取消任务"));
      const del2 = items.find((i) => i.text.startsWith("删除任务"));
      if (!cancel2 || !cancel2.disabled) bad2.push(`已取消的任务，「取消任务」居然还可以点：${JSON.stringify(items)}`);
      if (!del2 || del2.disabled) bad2.push(`已取消的任务，「删除任务」不可以点：${JSON.stringify(items)}`);
      if (bad2.length) throw new Error(bad2.join("；"));
      await page.getByRole("menuitem", { name: /^删除任务/ }).click();
      const confirm = page.getByRole("dialog").filter({ hasText: "删除这个任务" }).last();
      await expect(confirm).toBeVisible({ timeout: 5000 });
      await ctx.shot(`NF-L9-删除前的确认-${tag}`);
      await confirm.getByRole("button", { name: /^删除$/ }).click();
      await expect
        .poll(async () => (await listTasks(ctx)).some((t) => t.id === task.id), { timeout: 10000 })
        .toBe(false);
      const archived = await getTask(ctx, task.id).then(
        (d) => (d && d.task ? "档案里还查得到" : null),
        () => null,
      );
      await ctx.shot(`NF-L9-删掉之后-${tag}`);
      if (archived) throw new Error(archived);
      ctx.state.ccTasks = (ctx.state.ccTasks ?? []).filter((id) => id !== task.id);
      return {
        任务: task.id.slice(0, 8),
        取消前菜单: itemsBeforeCancel.map((i) => `${i.text}（${i.disabled ? "灰" : "可点"}）`),
        取消后菜单: items.map((i) => `${i.text}（${i.disabled ? "灰" : "可点"}）`),
        确认弹窗: "有",
        删之后: "列表和档案里都没有了",
      };
    },
  },
  {
    id: "NF-L10",
    name: "内置智能体执行一步：结果是经工具上报的，步骤照常做完",
    feature: "执行者结果的上报通道（反馈 #5）",
    steps: "经表单建一个任务（执行者是内置智能体、勾自动执行）：在一次性项目的根目录下建一个空文件 → 等任务做完 → 看这一步会话的落盘记录：有没有调用上报结果的工具、有没有报错、给执行者的指令里还要不要它在回复最后一行写 STEP_RESULT",
    expect: "任务和这一步都做完；这一步的会话记录里有「上报步骤结果」的工具调用且没有报错；给执行者的指令不再要求「回复的最后一行必须是 STEP_RESULT 行」",
    needs: "model",
    timeoutMs: 600000,
    restore: async (ctx) => ccRestore(ctx),
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      const [proj] = await prepareProjects(ctx, "e2e-nfl10-");
      const tag = nonce();
      const since = Date.now();
      const task = await createTask(ctx, {
        goal: `在项目「${proj.name}」的根目录下建一个空文件 e2e-${tag}.txt，别的什么都不做。`,
        scope: [proj.name],
        tier: "全托管",
        autoRun: true,
        start: true,
      });
      const done = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 300000, stepMs: 2000 });
      const detail = done.detail;
      const step = detail.steps[0];
      const bad = [];
      if (detail.task.status !== "done") bad.push(`任务最后的状态是「${detail.task.status}」：${timeline(detail)}`);
      if (!step) bad.push("方案里一步都没有");
      else if (step.status !== "completed") bad.push(`这一步的状态是「${step.status}」：${timeline(detail)}`);
      let tools = [];
      let firstPrompt = "";
      if (step?.session_id) {
        // 认会话记录要用完整的会话号：UUID v7 的前 8 位是时间，同一时刻建的几条会话（这个任务的步骤、主智能体）会撞。
        const truth = readSessionUsers(step.session_id, since);
        tools = truth?.tools ?? [];
        firstPrompt = truth?.users?.[0] ?? "";
      }
      const reported = tools.filter((t) => t.name === "jishu_step_result");
      if (step?.session_id && !reported.length) bad.push(`这一步的会话记录里没有调用「上报步骤结果」的工具（调用过的工具：${tools.map((t) => t.name).join("、") || "没有"}）`);
      if (reported.some((t) => t.isError)) bad.push("「上报步骤结果」的工具调用报错了");
      if (firstPrompt && !firstPrompt.includes("jishu_step_result")) bad.push("给执行者的指令里没有让它用工具上报");
      if (firstPrompt.includes("回复的最后一行必须是下面两行之一")) bad.push("给内置智能体的指令里还在要求「回复最后一行必须是 STEP_RESULT 行」");
      await ctx.shot(`NF-L10-任务做完-${tag}`);
      if (bad.length) throw new Error(bad.join("；"));
      return {
        任务: task.id.slice(0, 8),
        执行者: `${step.executor_provider ?? ""}/${step.executor_model ?? ""}`,
        这一步: step.status,
        "上报结果的工具调用": reported.length,
        "指令里还在要求写 STEP_RESULT 行": firstPrompt.includes("回复的最后一行必须是下面两行之一"),
        收尾: "任务做完了（数据和它建的文件留着）",
      };
    },
  },
];
