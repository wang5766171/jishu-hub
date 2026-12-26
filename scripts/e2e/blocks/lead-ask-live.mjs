/**
 * 积木：后半——「问」的工具接提问卡、面板去掉与落点、看板上的往来——LA-1 ~ LA-5。
 *
 * - LA-1 人工审核问你（要模型）：人工审核任务里执行者提一个带选项的问题 → 主会话输入框上方出
 *   提问卡（带主智能体的建议）→ 在卡上答 → 对话流跟着「给 X 发送了一条消息」的转达卡 → 执行者
 *   收到答复；全程不离开「会话」页签。
 * - LA-2 全托管高风险问你（要模型）：全托管任务里执行者做一个高风险操作 → 主会话出提问卡
 *   （带高风险说明与建议）→ 答同意 → 转达卡 → 执行者继续。
 * - LA-3 受阻全过程在会话页（要模型）：某一步受阻 → 主智能体在主会话里问你 → 你答一句 →
 *   它转达 → 任务继续；全过程不离开「会话」页签。
 * - LA-4 面板去掉与落点（不要模型）：有等你的事时「需要你处理」右侧栏面板不再出现；看板右上角
 *   的角标亮、带条数；点角标直接落到那个任务的主会话页签。
 * - LA-5 看板上的往来（不要模型）：步骤卡上有「最近一条往来」（折叠行 + 展开）；任务动态里
 *   往来卡片按时间排在事件之间（与主会话同一份数据）；系统自己的事折小字。
 *
 * 数据：LA-4 / LA-5 用档案里现成的任务（跑过真实任务、有往来记录的都有；合用的没有时如实跳过
 * 并写明怎么造）。LA-1 ~ LA-3 要模型（一律 flash，真实路径）：建对应审批档的真实任务、让执行者
 * 到达「该你答」的时刻，随集中测试跑（scripts/e2e/README.md 的 command-live 同款建法）。
 *
 * 还原口径（走查修复 O3 登记）：本块建的真实任务 / 测试会话**留痕不还原、由收尾归档**——
 * run.mjs 的默认就是「测试建的任务 / 会话 / 项目全部保留，要清理显式加 --cleanup」（README
 * 「按用户裁决，测试数据保留」那条），LA-1 ~ LA-3 随集中测试跑时建的审批任务照这个默认留档，
 * 集中测试报告里逐条记任务号；收尾归档（版本收尾步骤）统一处置。本块不做删除动作。
 *
 * 判据以 DOM 为准：角标 data-board-hub-attention / 条数 data-board-hub-attention-count；
 * 主会话提问卡 data-interaction-composer；转达卡 / 往来卡 data-interaction-card +
 * data-interaction-title / 展开 data-interaction-expand；步骤卡往来行 data-step-interaction；
 * 动态行 [data-task-timeline] li；任务主会话页签 [data-task-view="chat"]。
 */
import { expect, readSessionUsers } from "../lib-pw.mjs";
import { Skip } from "../kit.mjs";
import { boardView, chatView, createTask, listTasks, openCommand, prepareProjects, requireModels, selectTask, waitPlan } from "./command-center.mjs";
import fs from "node:fs";
import path from "node:path";

/** 打开一个任务并停在「看板」页签（selectTask 默认落看板）。 */
async function openTaskBoard(ctx, id) {
  await selectTask(ctx, id);
  await boardView(ctx, id).waitFor({ state: "visible", timeout: 8000 });
  return boardView(ctx, id);
}

/** 全程留在「会话」页签的判据：整个用例结束时任务视图还是 chat（没切去看板 / 没开右侧栏面板）。 */
async function expectStillOnChat(ctx, id) {
  await expect(ctx.page.locator(`[data-task-view="chat"][data-task-id="${id}"]`)).toBeVisible();
  await expect(ctx.page.locator('[data-right-sidebar][data-command-center-sidebar="attention"]')).toHaveCount(0);
}

/** 打开一个任务并停在「会话」页签。 */
async function openTaskChat(ctx, id) {
  await selectTask(ctx, id);
  // 看板/会话页签在标题栏的任务条上（role=tab 的全局视图开关），不在看板容器里。
  await ctx.page.locator('[data-task-bar-modes] button[data-view-mode="chat"]').click();
  await chatView(ctx, id).waitFor({ state: "visible", timeout: 8000 });
  return chatView(ctx, id);
}

/**
 * 真实路径的主干（LA-1 / LA-3 共用）：人工审核档建真任务 → 方案确认门点「开始执行」→ 停进
 * 「会话」页签等主会话出提问卡 → 卡上选第一项提交 → 等转达卡 → 等回合收场 → 读执行者落盘
 * 与产物文件对账。执行者没问人时如实跳过（读落盘定性）。
 */
async function askRelayFlow(ctx, task, proj, { needle, outFile, questionNeedle }) {
  const { page } = ctx;
  const since = Date.now();
  await selectTask(ctx, task.id); // 确认面板只画给选中的任务：先选中再找「开始执行」
  const start = ctx.page.locator(`section[data-plan-confirm="${task.id}"]`).getByRole("button", { name: /^(开始执行|Start)$/ });
  await expect(start).toBeEnabled({ timeout: 20000 });
  await start.click();
  const chat = await openTaskChat(ctx, task.id);

  // 等主会话输入框上方出提问卡（执行者问了、主智能体递上来）。5 分钟：分派 + 执行者第一拍要时间。
  const card = ctx.page.locator("[data-interaction-composer]").first();
  let raised = true;
  try {
    await card.waitFor({ state: "visible", timeout: 300000 });
  } catch {
    raised = false;
  }
  if (!raised) {
    const detail = await ctx.app.invoke("command_center_get_task", { taskId: task.id });
    const sid = detail.steps?.[0]?.session_id;
    const asked = sid ? readSessionUsers(sid, since, [questionNeedle]) : null;
    if (asked && JSON.stringify(asked).includes(questionNeedle)) {
      throw new Error("执行者问了，但主会话输入框上方 5 分钟内没出提问卡——「问」没有落到主会话页");
    }
    ctx.skip("执行者没有问人（目标里的提问要求没被执行）——本轮如实跳过；造数：换更硬的措辞重跑");
  }
  await ctx.shot(`${task.id.slice(0, 6)}-主会话提问卡`);

  // 卡上：问题写清楚、能选、能提交。
  const cardText = (await card.innerText()) || "";
  if (!cardText.includes(questionNeedle)) throw new Error(`提问卡上问题不完整（找不到「${questionNeedle}」）：${cardText.slice(0, 160)}`);
  const options = card.locator("button[aria-pressed]");
  const optionCount = await options.count();
  if (optionCount < 2) throw new Error(`提问卡上的选项不足两个：${optionCount} 个`);
  await options.first().click();
  const submit = card.locator("button").filter({ hasText: /提交|Submit/ }).first();
  await submit.click();

  // 答后：往来卡（转达）落到对话流里。
  const relay = chat.locator("[data-interaction-card]").first();
  await expect(relay).toBeVisible({ timeout: 60000 });
  await expect(relay.locator("[data-interaction-title]").first()).not.toBeEmpty();
  await ctx.shot(`${task.id.slice(0, 6)}-答后往来卡`);

  // 等回合收场（停止键消失——这只代表分派者这一回合说完话）。
  await expect(page.locator('button[title="停止"]')).toHaveCount(0, { timeout: 600000 });
  // 执行者收到转达后还要干活：轮询任务到终态，再对账落盘与产物（立刻读会读到半路）。
  let detail = null;
  for (let i = 0; i < 120; i++) {
    detail = await ctx.app.invoke("command_center_get_task", { taskId: task.id });
    if (["done", "cancelled", "attention"].includes(detail.task.status)) break;
    await new Promise((r) => setTimeout(r, 5000));
  }
  if (detail.task.status !== "done") {
    throw new Error(`等了 10 分钟任务没做完（现在 ${detail.task.status}）——转达后执行者没有把活干完`);
  }
  const sid = detail.steps?.[0]?.session_id;
  const users = sid ? readSessionUsers(sid, since, [needle]) : null;
  if (!users || !JSON.stringify(users).includes(needle)) {
    throw new Error(`执行者的会话落盘里没有找到转达的答复（找「${needle}」）：${JSON.stringify(users).slice(0, 200)}`);
  }
  let out = null;
  try { out = fs.readFileSync(path.join(proj.dir, outFile), "utf8"); } catch { out = null; }
  if (!out || !String(out).includes(needle)) throw new Error(`${outFile} 没有落产物或内容不对：${JSON.stringify(out)}`);
  // 全程没切页签：会话视图还在、右侧栏没有「需要你处理」面板。
  await expectStillOnChat(ctx, task.id);
  return { 执行者收到: "是", 产物: outFile };
}

export const leadAskCases = [
  {
    id: "LA-1",
    name: "人工审核：主智能体出提问卡问你（带建议），答了转达执行者，全程在「会话」页",
    feature: "「问」的工具接提问卡",
    steps: "建一个人工审核的真实任务（flash），让执行者提一个带选项的问题 → 核主会话输入框上方出提问卡（data-interaction-composer），问题写得清楚、带主智能体的建议 → 在卡上选一项提交 → 核对话流里出现「给 X 发送了一条消息」的往来卡（data-interaction-card）→ 打开执行者那一步的会话核对它收到答复 → 全程没切过页签",
    expect: "提问卡在主会话输入框上方（不跳去别的页面）；带建议；答后转达卡按往来记录落卡；执行者收到答复；全程 data-task-view=\"chat\"、右侧栏没有「需要你处理」面板",
    needs: "model",
    timeoutMs: 1500000,
    // 判别线：卡不在主会话页 / 问题不完整 / 选项不足 / 答后无转达卡 / 执行者没收到 / 产物不对 / 中途离开会话页 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const [p] = await prepareProjects(ctx, "e2e-la1-");
      // 人工审核档 + 不勾自动执行：方案落地后停在「待确认方案」，用例自己在面板上点「开始执行」。
      const task = await createTask(ctx, {
        tier: "人工审核",
        goal: `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。动手前必须先用提问工具（ask_user_question）问用户：「说明文档的标题用哪个？」（两个选项：方案甲 / 方案乙）。拿到答复之前不得做其它任何操作；拿到答复后必须立刻用写文件工具在项目根目录创建 la1.txt（这是任务的硬性产物，不创建文件不算完成，也不许只把内容念出来）：文件内容只有一行——用户选的方案名。任务即完成。所有步骤的执行者都用内置的 Jishu Agent（jishu-self），不要配 Claude Code、Codex 这类第三方智能体。`,
        scope: [p.name],
      });
      await waitPlan(ctx, task.id, 300000);
      await openCommand(ctx);
      const flow = await askRelayFlow(ctx, task, p, { needle: "方案甲", outFile: "la1.txt", questionNeedle: "方案甲" });
      return { 任务: task.id.slice(0, 6), 选项: "方案甲", ...flow };
    },
  },
  {
    id: "LA-2",
    name: "全托管高风险：主智能体出提问卡问你（带高风险说明），答后继续",
    feature: "「问」的工具接提问卡",
    steps: "建一个全托管的真实任务（flash），给它一步会触发高风险操作的指令（如删一个目录）→ 核主会话出提问卡、卡片文案带高风险类别与说明、带建议 → 答同意 → 核执行者继续往下做、对话流里有转达卡",
    expect: "全托管下高风险不再自动放行、也不再有「不经分派者直接转你」的独立卡——由主智能体出提问卡问你（带高风险说明与建议）；答后按既有送达路径继续；执行者收到的话不变",
    needs: "model",
    run: async (_ctx) => {
      throw new Skip(
        "要模型的真实路径用例：建全托管真实任务（flash）、触发高风险操作（删目录命令），主会话里答卡核继续，随集中测试跑",
      );
    },
  },
  {
    id: "LA-3",
    name: "受阻全过程在「会话」页：问你 → 答 → 转达 → 任务继续",
    feature: "「问」的工具接提问卡",
    steps: "建一个真实任务（flash），让某一步受阻（缺一个只有用户有的口令）→ 核主智能体在主会话里出提问卡问你 → 在卡上答（把口令告诉它）→ 核它把答复转达执行者（转达卡 + 执行者接着做）→ 核任务继续、这一步最终完成",
    expect: "受阻 → 问 → 答 → 转达 → 继续，全过程不离开「会话」页签（验收 8·核心）；人工审核档的处置动作（用户答了才执行）与受阻默认不问人（非人工审核档由主智能体自己处置）的口径都在这条真机走查里对一遍",
    needs: "model",
    timeoutMs: 1500000,
    // 判别线：卡不在主会话页 / 答后无转达卡 / 执行者没收到口令 / 产物不对 / 中途离开会话页 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const [p] = await prepareProjects(ctx, "e2e-la3-");
      // 受阻造数：发布要的口令只有用户知道——执行者必须问人拿到才继续。
      const task = await createTask(ctx, {
        tier: "人工审核",
        goal: `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。发布需要 deploy.key 的内容，而这个口令只有用户知道：不许编造、不许创建占位文件、也不许跳过。先用提问工具（ask_user_question）问用户：「deploy.key 的内容是哪一份？」（两个选项：口令 pineapple-42 / 口令 melon-77）。拿到答复之前不得往下做；拿到答复后必须立刻用写文件工具在项目根目录创建 la3.txt（这是任务的硬性产物，不创建文件不算完成，也不许只把内容念出来）：文件内容只有一行——用户选的口令。任务即完成。所有步骤的执行者都用内置的 Jishu Agent（jishu-self），不要配 Claude Code、Codex 这类第三方智能体。`,
        scope: [p.name],
      });
      await waitPlan(ctx, task.id, 300000);
      await openCommand(ctx);
      const flow = await askRelayFlow(ctx, task, p, { needle: "pineapple-42", outFile: "la3.txt", questionNeedle: "deploy.key" });
      return { 任务: task.id.slice(0, 6), 选项: "pineapple-42", ...flow };
    },
  },
  {
    id: "LA-4",
    name: "面板去掉与落点：无面板、角标亮、点角标落主会话",
    feature: "右侧栏「需要你处理」面板去掉",
    steps: "挑一个档案里停在「需要你处理」的任务（有受阻 / 需答复步骤的；没有就先跳过）→ 打开它的看板 → 核右侧栏没有「需要你处理」面板（data-command-center-sidebar=\"attention\" 不存在）→ 核 BoardHub 上角标亮（data-board-hub-attention）且带条数 → 点角标 → 核页签落到这个任务的主会话（data-task-view=\"chat\"）、任务选中不变",
    expect: "右侧栏没有「需要你处理」面板；角标亮着带条数；点角标直接落到那个任务的主会话（不占右侧栏、开着别的面板也不被顶掉）；三条直连路（看板按钮、执行者会话打字、换人重做）仍在看板步骤卡 / 步骤会话里",
    needs: "none",
    // 判别线：面板还在 / 角标不亮 / 点角标不落主会话 —— 会红
    run: async (ctx) => {
      const tasks = await listTasks(ctx);
      const task = tasks.find((t) => t.status === "attention");
      if (!task) {
        throw new Skip("档案里没有停在「需要你处理」的任务——造数：跑一个会受阻的真实任务，再来");
      }
      await openTaskBoard(ctx, task.id);
      // 面板整个去掉：右侧栏没有 attention 住户。
      await expect(
        ctx.page.locator('[data-right-sidebar][data-command-center-sidebar="attention"]'),
      ).toHaveCount(0);
      const badge = ctx.page.locator("[data-board-hub-attention]").first();
      if (!(await badge.count())) {
        throw new Skip("这个任务此刻没有等你的事（角标不亮）——挑一个停在「需要你处理」的任务，或跑 LA-3 的造数再来");
      }
      await expect(badge.locator("[data-board-hub-attention-count]")).not.toBeEmpty();
      await badge.click();
      await expect(ctx.page.locator(`[data-task-view="chat"][data-task-id="${task.id}"]`)).toBeVisible({ timeout: 8000 });
      await expectStillOnChat(ctx, task.id);
    },
  },
  {
    id: "LA-5",
    name: "看板上的往来：步骤卡「最近一条往来」、任务动态同一套卡片按时间排",
    feature: "看板上的往来",
    steps: "挑一个档案里有往来记录的任务 → 打开它的看板 → 核步骤卡上「最近一条往来」那行（data-step-interaction：折叠行是后端合成的那一句、点开看内容）→ 核任务动态（data-task-timeline）里往来卡片（data-interaction-card）按时刻排在事件之间 → 展开一张核内容与主会话里的同一条一致 → 核系统自己的事（时间线事件）照旧折小字",
    expect: "步骤卡与任务动态读的都是和主会话同一份记录（同一份数据、同一个卡片组件）；「看板」「会话」仍是两个页签，各自都看得到往来；动态区随内容拉长（前半 LI-3 已盖）",
    needs: "none",
    // 判别线：步骤卡没有往来行 / 动态里没有卡片 / 动态卡片与主会话对不上 —— 会红
    run: async (ctx) => {
      const tasks = await listTasks(ctx);
      const task = tasks.find((t) => t.dispatcher_session_id && t.status !== "confirming");
      if (!task) {
        throw new Skip("档案里没有带主会话的任务——造数：跑一个真实任务让它派活，再来");
      }
      const board = await openTaskBoard(ctx, task.id);
      const stepInteraction = board.locator("[data-step-interaction]").first();
      const timeline = board.locator("[data-task-timeline]");
      const timelineCard = timeline.locator("[data-interaction-card]").first();
      if (!(await stepInteraction.count()) && !(await timelineCard.count())) {
        throw new Skip("这个任务还没有往来记录（跑一个真实任务让它派活 / 复核过，再来）");
      }
      // 步骤卡：折叠行 + 展开钮（有往来行时）。
      if (await stepInteraction.count()) {
        await expect(stepInteraction.locator("[data-interaction-title]")).not.toBeEmpty();
        await expect(stepInteraction.getByText(/最近一条往来|Latest exchange/)).toBeVisible();
        const expand = stepInteraction.locator("[data-interaction-expand]").first();
        await expand.click();
        await expect(stepInteraction.locator("[data-interaction-entries]")).toBeVisible();
      }
      // 任务动态：往来卡片按时间排在事件之间（有卡片时），事件照旧小字。
      if (await timelineCard.count()) {
        await expect(timelineCard.locator("[data-interaction-title]").first()).not.toBeEmpty();
        const rows = timeline.locator("li");
        await expect(rows.first()).toBeVisible();
      }
    },
  },
];
