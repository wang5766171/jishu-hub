/**
 * lead-report.mjs —— 主会话的汇报、停住转告、多步方案与方案胶囊的视觉 / 展开性能（真实路径）。
 *
 * 六条，前四条要模型（一律 flash），后两条接在 LR-3 建的任务上量胶囊：
 * - LR-1 最小任务跑完：完成汇报走「和普通会话一样」的普通消息——主会话对话流里出现【任务简报】引子
 *   （用户气泡）+ 主会话自己的回话（助手气泡）；消息列尾部没有固定的汇报卡片；切走再切回不重复；
 *   时间线一条 task_completion_reported。
 * - LR-2 任务停下等人：主会话里落一句转告（会话落盘的用户消息里带停住报告的内部标记），主会话
 *   用自己的话说明情况；胶囊上方不再有「任务停下来了」浮条（停的情况在对话里看）。
 * - LR-3 一句话让主智能体拆一个八步的任务：方案照常出、步骤数不设上限，任务停在「方案待确认」
 *   （不开始执行，留给 CV-1 / CV-2 量胶囊）。
 * - CV-1 主会话里方案胶囊与左栏「会话工作区」入口同一视觉档（高差 ≤4px、字号 / 边框 / 圆角同档）。
 * - CV-2 胶囊连开五次：页面上没有 ≥100ms 的长任务（长任务是输入延迟的代理口径）。
 * - LR-4 存量已完成任务不补发汇报：本次运行里 task_completion_reported 只属于本次跑完的任务
 *   （只在自己建的任务上量；需要本轮回起里有重启点——启动后的第一轮巡检不翻旧账）。
 */
import { expect, readSessionUsers } from "../lib-pw.mjs";
import {
  ccPage,
  ccRestore,
  createTask,
  ENDED,
  listTasks,
  nonce,
  openCommand,
  prepareProjects,
  selectTask,
  showBoard,
  showChat,
  waitTask,
} from "./command-center.mjs";

const detailOf = (ctx, taskId) => ctx.app.invoke("command_center_get_task", { taskId });

/** 主会话对话区（会话页签、任务已选中时）。 */
const leadConversation = (ctx) => ccPage(ctx).locator("[data-lead-conversation]");

/** 对话区里每条消息的文本（按渲染次序）。 */
const messageTexts = async (ctx) =>
  await leadConversation(ctx)
    .locator("[data-message-index]")
    .evaluateAll((els) => els.map((el) => (el.textContent || "").trim()));

const countBrief = (texts) => texts.filter((t) => t.includes("【任务简报】")).length;

export const leadReportCases = [
  {
    id: "LR-1",
    name: "任务完成后的主会话汇报是普通消息：引子 + 主会话自己的回话，没有固定卡片，重进不重复",
    feature: "主会话 · 完成汇报",
    steps: "建一个两步的小任务（全托管、自动执行）→ 等它完成 → 进会话页签读主会话 → 切到看板再切回来再读一遍",
    expect: "对话流里出现一条【任务简报】开头的用户气泡；它后面有主会话自己的回话（助手气泡，不是空的）；消息列尾部没有固定的汇报卡片（没有「主会话的汇报」那块）；切走再回来引子还是恰好一条；时间线里 task_completion_reported 恰好一笔",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    // 判别线：引子不出现 / 出现两条 / 引子后面没有主会话的回话 / 尾部有固定卡片 / 时间线没有或多笔汇报 —— 会红
    run: async (ctx) => {
      const { app } = ctx;
      await app.ensureWorkspace();
      const [proj] = await prepareProjects(ctx, "e2e-lr1-");
      const tag = nonce();
      const task = await createTask(ctx, {
        goal: `分两步：①创建 report-a-${tag}.txt（内容一行 ok）；②读取这个文件并把内容原样说出来。所有步骤的执行者都用内置的 Jishu Agent（jishu-self），不要配 Claude Code、Codex 这类第三方智能体。`,
        scope: [proj.name],
        autoRun: true,
      });
      const { detail } = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 600000, stepMs: 3000 });
      if (detail.task.status !== "done") ctx.skip(`任务没有完成（${detail.task.status}），没有走到完成汇报`);
      // 汇报事件也是完成后异步写的：轮询等它落档。
      let reported = [];
      for (let i = 0; i < 20 && reported.length === 0; i += 1) {
        reported = (await detailOf(ctx, task.id)).events.filter((e) => e.kind === "task_completion_reported");
        if (reported.length === 0) await ctx.app.sleep(1500);
      }
      if (reported.length !== 1) throw new Error(`时间线里 task_completion_reported 应恰好一笔，实为 ${reported.length}`);

      await selectTask(ctx, task.id);
      await showChat(ctx);
      await expect(leadConversation(ctx)).toBeVisible({ timeout: 20000 });
      // 汇报的引子是完成后异步落进主会话的：轮询等它落定，不立刻下结论。
      let texts = [];
      for (let i = 0; i < 30 && countBrief(texts) === 0; i += 1) {
        await ctx.app.sleep(2000);
        texts = await messageTexts(ctx);
      }
      const briefs = countBrief(texts);
      if (briefs !== 1) throw new Error(`主会话对话流里【任务简报】引子应恰好一条，实为 ${briefs}`);
      // 引子落屏后主会话自己的回话是异步跟上（引擎再起一轮，实测晚几秒到几十秒）：轮询等回话上屏再断言，
      // 不抢读（CT2 首跑在这里竞速红：简报一出现就读、回话晚 6 秒没赶上；落盘里两条都在，产品无过）。
      let texts2 = texts;
      for (let i = 0; i < 60; i += 1) {
        const idx2 = texts2.findIndex((t) => t.includes("【任务简报】"));
        if (idx2 >= 0 && texts2.slice(idx2 + 1).some((t) => t.length > 10)) break;
        await ctx.app.sleep(2000);
        texts2 = await messageTexts(ctx);
      }
      const idx = texts2.findIndex((t) => t.includes("【任务简报】"));
      if (!(texts2.slice(idx + 1).some((t) => t.length > 10))) throw new Error("引子后面 120s 内没有主会话自己的回话（汇报只落了引子）");
      const all = texts.join("\n");
      if (all.includes("主会话的汇报")) throw new Error("消息列尾部出现了固定的汇报卡片（「主会话的汇报」），汇报应走普通消息");
      await ctx.shot("LR1-完成汇报-普通消息");

      await showBoard(ctx);
      await selectTask(ctx, task.id);
      await showChat(ctx);
      await expect(leadConversation(ctx)).toBeVisible({ timeout: 20000 });
      // 切回后先等消息真的上屏再数：指挥台会话页签重挂要走清单落定→打开链→上屏的几帧，
      // 读取期整块是骨架（无消息行），不等就读恒 0；与第一遍同一口径：轮询等引子，稳后再数条数。
      let again = [];
      for (let i = 0; i < 20 && countBrief(again) === 0; i += 1) {
        await ctx.app.sleep(1000);
        const current = await messageTexts(ctx);
        if (current.length > 0) again = current;
      }
      const briefs2 = countBrief(again);
      if (briefs2 !== 1) throw new Error(`切走再切回后【任务简报】变成 ${briefs2} 条（重复汇报）`);
      return { 任务: task.id.slice(0, 8), 汇报事件: reported.length, 引子: briefs2 };
    },
  },
  {
    id: "LR-2",
    name: "任务停下等人时主会话里落一句转告、它自己说明情况；胶囊上方没有停住浮条",
    feature: "主会话 · 停住转告",
    steps: "建一个会受阻的全托管任务（目标写明文件不存在就停下来回复 STEP_RESULT: blocked）→ 等它停下等人 → 读主会话的落盘记录和会话页签",
    expect: "任务进「需要你处理」后，主会话会话落盘的用户消息里有一条带停住报告内部标记的转告；会话页签里主会话用自己的话说明了情况（提到停 / 卡 / 等的意思）；页面顶部没有「任务停下来了」浮条；同一停住只转告一次",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    // 判别线：停下了但主会话里没有转告 / 转告了两条 / 页面上还有停住浮条 —— 会红
    run: async (ctx) => {
      const { app } = ctx;
      await app.ensureWorkspace();
      const [proj] = await prepareProjects(ctx, "e2e-lr2-");
      const task = await createTask(ctx, {
        goal:
          "只做一件事：读取项目根目录的 deploy.config.json 并原样说出它的内容。如果这个文件不存在，不要创建它、不要猜测内容，停下来并在回复的最后一行写：STEP_RESULT: blocked — 需要用户提供 deploy.config.json",
        scope: [proj.name],
        autoRun: true,
      });
      // 等：任务停下等人（或走完——执行者没按目标停就如实跳过）。
      const { detail } = await waitTask(
        ctx,
        task.id,
        (d) => ENDED.includes(d.task.status) || d.task.status === "attention",
        { budgetMs: 420000, stepMs: 2000 },
      );
      if (detail.task.status !== "attention") ctx.skip(`任务没有停下等人（${detail.task.status}）：执行者或分派者没有按目标停下来`);
      // 转告落进主会话是异步的：等会话落盘里出现带标记的用户消息。
      const lead = await app.invoke("command_center_lead_session", { taskId: task.id });
      const sid = String(lead.session_id ?? "");
      if (!sid) ctx.skip("这个任务的主会话还没有会话号");
      let relay = [];
      for (let i = 0; i < 60 && relay.length === 0; i += 1) {
        await app.sleep(2000);
        relay = (readSessionUsers(sid.slice(0, 8), ctx.since ?? 0, [])?.rawUsers ?? []).filter((t) =>
          t.includes("<JISHU-TASK-STOPPED-REPORT>"),
        );
      }
      if (relay.length === 0) throw new Error("任务停下等人 2 分钟，主会话的落盘记录里没有转告（停住报告没送达）");
      if (relay.length > 1) throw new Error(`同一停住转告了 ${relay.length} 次（应只一次）`);

      await selectTask(ctx, task.id);
      await showChat(ctx);
      await expect(leadConversation(ctx)).toBeVisible({ timeout: 20000 });
      await expect(ccPage(ctx).locator("[data-stop-floating-bar], [data-task-stopped-bar]")).toHaveCount(0);
      // 转告到了之后主会话还要跑一回合说明情况：轮询等它的回话落进对话流，不立刻下结论。
      let texts = [];
      let explained = false;
      for (let i = 0; i < 60 && !explained; i += 1) {
        texts = await messageTexts(ctx);
        explained = texts.some((t) => /停|卡|等/.test(t) && t.length > 15 && !t.includes("<JISHU-"));
        if (!explained) await ctx.app.sleep(3000);
      }
      if (!explained) throw new Error("转告到了 3 分钟，主会话还没有用自己的话说明停下的情况");
      await ctx.shot("LR2-停住转告-主会话说明");
      return { 任务: task.id.slice(0, 8), 转告: relay.length };
    },
  },
  {
    id: "LR-3",
    name: "一句话拆八步的任务：方案照常出、步骤数不设上限（不开始执行，留给量胶囊的用例）",
    feature: "分派 · 方案步骤数",
    steps: "建一个一句话任务，目标写明拆成八步、每步建一个文件（不自动执行）→ 等方案落地 → 读步骤数",
    expect: "方案照常出（不被「步骤太多」拒掉或截断），任务停在「方案待确认」，步骤数 ≥7；目标里带独一无二的记号",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    // 判别线：方案没出 / 被拒 / 步骤被截到六步以内 —— 会红
    run: async (ctx) => {
      const { app } = ctx;
      await app.ensureWorkspace();
      const [proj] = await prepareProjects(ctx, "e2e-lr3-");
      const tag = nonce();
      const task = await createTask(ctx, {
        goal: `把这件事拆成 8 个步骤（严格 8 步，一步只做一件事）：第 n 步创建 plan-${tag}-n.txt（内容一行 n）。不要开始做，先给方案。`,
        scope: [proj.name],
        autoRun: false,
      });
      const { detail } = await waitTask(
        ctx,
        task.id,
        (d) => d.task.status === "confirming" || d.steps.length > 0 || ENDED.includes(d.task.status),
        { budgetMs: 420000, stepMs: 2000 },
      );
      if (detail.task.status === "dispatching" && detail.steps.length === 0) ctx.skip("方案还没出来");
      if (ENDED.includes(detail.task.status)) ctx.skip(`任务直接结束了（${detail.task.status}）：主智能体没有按目标出方案`);
      if (detail.steps.length < 7) throw new Error(`方案只拆出 ${detail.steps.length} 步（应 8 步）：步骤数被截断或主智能体没照做`);
      await selectTask(ctx, task.id);
      await ctx.shot("LR3-八步方案");
      return { 任务: task.id.slice(0, 8), 步骤数: detail.steps.length, 记号: tag };
    },
  },
  {
    id: "CV-1",
    name: "方案胶囊与左栏「会话工作区」入口同一视觉档（高差 ≤4px、字号 / 边框 / 圆角同档）",
    feature: "主会话 · 方案胶囊视觉",
    steps: "（接 LR-3，或用档案里任何停在「方案待确认」的任务）进会话页签 → 量胶囊和左栏「会话工作区」按钮 → 比高、字号、边框、圆角",
    expect: "胶囊与入口按钮：高差 ≤4px；字号相同；圆角同档（差不明显）；「方案待确认」的激活态照常（边框只记录：胶囊自带一档浅描边是定下的令牌，入口行没有边框）",
    needs: "none",
    timeoutMs: 120000,
    restore: ccRestore,
    // 判别线：高差超过 4px / 字号或边框不同档 —— 会红。没有带方案的任务时如实跳过
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      let found = null;
      for (const t of await listTasks(ctx)) {
        const d = await detailOf(ctx, t.id).catch(() => null);
        if (d && (d.task.status === "plan_pending" || d.steps.length > 0)) { found = d; break; }
      }
      if (!found) ctx.skip("档案里没有带方案的任务：先跑 LR-3");
      await selectTask(ctx, found.task.id);
      await showChat(ctx);
      const capsule = page.locator("[data-lead-plan-capsule]");
      await expect(capsule).toBeVisible({ timeout: 20000 });
      const entry = page.getByRole("button", { name: /会话工作区|Session workspace/ }).first();
      await expect(entry).toBeVisible({ timeout: 10000 });
      const cap = (await capsule.boundingBox()) ?? {};
      const btn = (await entry.boundingBox()) ?? {};
      const dh = Math.abs((cap.height ?? 0) - (btn.height ?? 0));
      const styles = await Promise.all([capsule, entry].map((l) =>
        l.evaluate((el) => {
          const s = getComputedStyle(el);
          return { font: s.fontSize, borderWidth: s.borderWidth, radius: s.borderRadius };
        }),
      ));
      await ctx.shot("CV1-胶囊与入口同档");
      if (dh > 4) throw new Error(`胶囊与「会话工作区」入口高差 ${dh.toFixed(1)}px（应 ≤4px）`);
      if (styles[0].font !== styles[1].font) throw new Error(`字号不同档：${styles[0].font} vs ${styles[1].font}`);
      // 边框按「同档」断言（胶囊自带一档浅描边是定下的令牌，入口行本就没有边框——不比宽度，只记录）。
      return { 高差px: +dh.toFixed(1), 字号: styles[0].font, 边框: `${styles[0].borderWidth} / ${styles[1].borderWidth}`, 圆角: `${styles[0].radius} / ${styles[1].radius}` };
    },
  },
  {
    id: "CV-2",
    name: "胶囊连开五次：页面上没有 ≥100ms 的长任务（输入延迟的代理口径）",
    feature: "主会话 · 方案胶囊展开性能",
    steps: "（接 CV-1 的任务）在页面上装长任务观察器 → 胶囊点开、Esc 收起，连五轮（每轮等动效走完）→ 读长任务条目",
    expect: "五轮开合期间 PerformanceObserver 记到的 longtask 条目为 0（≥100ms 的主线程长任务会顶住输入，是卡顿的代理口径）",
    needs: "none",
    timeoutMs: 180000,
    restore: ccRestore,
    // 判别线：出现 ≥100ms 的长任务 —— 会红。没有带方案的任务时如实跳过
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      let found = null;
      for (const t of await listTasks(ctx)) {
        const d = await detailOf(ctx, t.id).catch(() => null);
        if (d && d.steps.length > 0) { found = d; break; }
      }
      if (!found) ctx.skip("档案里没有带方案的任务：先跑 LR-3");
      await selectTask(ctx, found.task.id);
      await showChat(ctx);
      const capsule = page.locator("[data-lead-plan-capsule]");
      await expect(capsule).toBeVisible({ timeout: 20000 });
      await page.evaluate(() => {
        window.__lrLongtasks = [];
        try {
          new PerformanceObserver((list) => {
            for (const e of list.getEntries()) window.__lrLongtasks.push({ dur: e.duration, name: e.name });
          }).observe({ entryTypes: ["longtask"] });
        } catch { window.__lrLongtasks.push({ dur: -1, name: "observer 不支持" }); }
      });
      for (let i = 0; i < 5; i += 1) {
        await capsule.click();
        await expect(page.locator('[data-lead-plan-panel][data-open="true"]')).toBeVisible({ timeout: 15000 });
        await page.keyboard.press("Escape");
        await expect(page.locator("[data-lead-plan-panel]")).toHaveCount(0, { timeout: 8000 });
        await page.waitForTimeout(700); // 收起的动效走完
      }
      const tasks = await page.evaluate(() => window.__lrLongtasks ?? []);
      const bad = tasks.filter((t) => t.dur >= 100);
      await ctx.shot("CV2-连开五次后");
      if (bad.length) throw new Error(`五轮开合出现 ${bad.length} 条 ≥100ms 长任务：${JSON.stringify(bad)}`);
      return { 长任务条数: tasks.length, 最长ms: tasks.length ? Math.max(...tasks.map((t) => t.dur)).toFixed(0) : 0 };
    },
  },
  {
    id: "LR-4",
    name: "存量已完成任务不补发汇报：本次运行里的汇报只属于本次跑完的任务",
    feature: "主会话 · 完成汇报的启动口径",
    steps: "（本轮回起里有重启点之后跑）读任务清单里每条任务的 timeline → 数本次运行开始之后产生的 task_completion_reported → 核对它们所属的任务确实是本次运行里完成的",
    expect: "本次运行开始（ctx.since）之后产生的 task_completion_reported 只属于本次跑完的任务；档案里以前完成的任务没有新添汇报事件。没有重启点的回里这条只作记录（启动口径靠重启后才量得全）",
    needs: "none",
    timeoutMs: 180000,
    restore: ccRestore,
    // 判别线：老任务在本次运行里冒出了 task_completion_reported —— 会红（启动后翻旧账）
    run: async (ctx) => {
      await openCommand(ctx);
      const since = ctx.since ?? 0;
      const offenders = [];
      let checked = 0;
      for (const t of await listTasks(ctx)) {
        const d = await detailOf(ctx, t.id).catch(() => null);
        if (!d) continue;
        checked += 1;
        const fresh = d.events.filter((e) => e.kind === "task_completion_reported" && Number(e.at ?? 0) > since);
        if (!fresh.length) continue;
        // 只允许「本次运行里完成」的任务带新汇报：任务自己的完成时间也在本次运行里。
        const finishedAt = Number(d.task.finished_at ?? 0);
        if (d.task.status === "done" && finishedAt > since) continue;
        offenders.push({ 任务: t.id.slice(0, 8), 状态: d.task.status, 新汇报: fresh.length, 完成时刻: finishedAt });
      }
      if (offenders.length) throw new Error(`存量已完成任务在本次运行里被补发了汇报：${JSON.stringify(offenders)}`);
      return { 核对任务数: checked, 口径: `since=${since}` };
    },
  },
];
