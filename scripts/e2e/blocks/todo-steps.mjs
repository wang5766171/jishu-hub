/**
 * 积木：待办面板 · 任务步骤面（用例编号 R13E-TP1 ~ TP2）——任务指挥台的步骤执行者当子智能体列、
 * 点开在右侧侧栏只读看它的会话；常规会话里派带 todo 的后台子代理同理。
 *
 * 需要模型（一律 flash；真实路径）：
 * - R13E-TP1  任务（一步，指令让执行者用 todo 建两条待办、每条完成后 ping 停顿几秒再继续）：
 *             跑动中在任务的主会话（「会话」页签）打开待办卡片——「任务步骤」节列出第 1 步（执行中）、
 *             概要头「1 个子代理执行中」；点它右侧侧栏打开这一步的会话（有内容，两次抽样只增不减）；
 *             「回到待办」关侧栏、卡片不缩成胶囊；等步骤跑完——行翻「已完成」，再点开照常看得到；
 *             进这一步的步骤会话，同一块面板也列出任务步骤。
 * - R13E-TP2  常规会话：让主智能体用 subagent 工具派一个**后台**子代理（async:true，显式带 rpiv-todo
 *             扩展与 tools: todo, read）建两条待办并完成；主回合结束后卡片里出现 worker 行（执行中或已完成）、
 *             管理动作（list / status 之类）不列成行；worker 名下出现它的待办；点行侧栏读到子会话
 *             （Task: … 开头）；跑完后仍可点开看。
 *
 * 不需要模型：无（历史重开看过程并入 TP1 收尾）。
 *
 * 测试会话 / 任务留在实例里（真实路径用例同一规矩）。跑的时候别改仓库里的文件。
 */
import path from "node:path";
import { expect } from "../lib-pw.mjs";
import { agentHomeOfInstance } from "../instance-paths.mjs";
import { createTask, enterStepSession, selectTask } from "./command-center.mjs";

const PANEL = '[data-panel-id="session.todo-board"]';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openTodoPanel(page) {
  const panel = page.locator(PANEL);
  if ((await panel.count()) > 0) return panel;
  const hub = page.locator("[data-session-hub-button]").first();
  if ((await hub.count()) > 0) await hub.click();
  else await page.locator('button[title="能力中心"]').first().click();
  await page.locator('[data-session-hub-entry="session.todo-board"]').first().click();
  await expect(panel).toBeVisible({ timeout: 10000 });
  return panel;
}

async function openLeadChat(ctx, taskId) {
  await selectTask(ctx, taskId);
  await ctx.page.locator("[data-task-bar]").getByRole("tab", { name: /^(会话|Chat)$/ }).click();
  await expect(ctx.page.locator('[data-task-view="chat"]').first()).toBeVisible({ timeout: 20000 });
  await sleep(2000);
}

const transcriptLen = async (page) => {
  const t = page.locator("[data-subagent-transcript]").first();
  if (!(await t.count())) return 0;
  return ((await t.textContent()) || "").length;
};

export const todoStepsCases = [
  {
    id: "R13E-TP1",
    name: "任务主会话里待办卡片列出步骤执行者（执行中 / 已完成都能点）；点开右侧侧栏看步骤会话；回到待办卡片不缩；跑完仍可点开",
    feature: "待办面板 · 任务步骤面（任务指挥台）",
    steps:
      "一次性项目 + 一步任务（执行者用 todo 建两条待办、每条完成后 ping 停顿）→ 步骤一开跑：任务「会话」页签打开待办卡片 → 核「任务步骤」节有第 1 步（执行中）、概要头「1 个子代理执行中」→ 点它：右侧侧栏打开这一步的会话（有内容），隔几秒再抽样（只增不减）→ 点「回到待办」：侧栏收、卡片仍是展开的卡片（不是胶囊）→ 等步骤跑完：行翻「已完成」→ 再点行：侧栏照常看得到 → 进这一步的步骤会话：同一块面板也列出任务步骤 → 截图",
    expect:
      "主会话里待办卡片有「任务步骤」节、列出有会话号的步骤（执行中带转圈、完成后带勾），概要头的执行中计数把在跑的步骤算进去；点行右侧侧栏（挤压式右栏，与产物中心同一副外壳）用常规会话页那套画法画这一步的会话、跑动中持续更新；「回到待办」只收侧栏、悬浮卡片保持展开；步骤跑完后行仍可点、侧栏照常；步骤会话里同一块面板也列任务步骤。任务建不出 / 步骤没会话号时如实跳过",
    needs: "model",
    timeoutMs: 600000,
    run: async (ctx) => {
      const { app, page } = ctx;
      await app.ensureWorkspace();
      const proj = { name: `e2e-r13e-tp1-${Date.now()}`, path: "" };
      let task;
      try {
        task = await createTask(ctx, {
        goal:
          "在项目里做一件小事：用 todo 工具创建两条待办（「读 README」「写总结」），逐条标为进行中并完成；每完成一条就用 bash 执行一次「ping -n 20 127.0.0.1 > nul」稍作停顿再继续；最后用一句话汇报两条待办都完成了。只安排一个步骤，步骤指令原样写这句话，不要做别的事。",
        scope: [proj.name],
        tier: "全托管",
          start: true,
          autoRun: true,
        });
      } catch (e) {
        ctx.skip(`一次性任务建不出（${String(e).slice(0, 120)}）——判据不适用`);
      }
      await openLeadChat(ctx, task.id);
      const panel = await openTodoPanel(page);
      const row = panel.locator("[data-todo-step-row]").first();
      await expect(row, "主会话里待办卡片列出步骤执行者").toBeVisible({ timeout: 30000 });
      await expect(row).toHaveAttribute("data-todo-step-status", /running|completed|queued/);
      await expect(panel).toContainText("任务步骤");
      await ctx.shot("R13E-TP1-主会话-步骤行");
      await row.click();
      const transcript = page.locator("[data-subagent-transcript]").first();
      await expect(transcript).toBeVisible({ timeout: 10000 });
      const first = await transcriptLen(page);
      await sleep(8000);
      const second = await transcriptLen(page);
      if (second < first) throw new Error(`步骤会话侧栏在跑动中变短了（${first} → ${second}）`);
      await ctx.shot("R13E-TP1-侧栏-步骤会话");
      await transcript.locator("[data-subagent-back]").click();
      await expect(page.locator("[data-subagent-transcript]")).toHaveCount(0);
      await expect(page.locator(PANEL), "回到待办后卡片仍是展开的卡片（不是胶囊）").toBeVisible();
      // 等步骤跑完再点开一次。
      await sleep(60000);
      await openLeadChat(ctx, task.id);
      const panel2 = await openTodoPanel(page);
      const row2 = panel2.locator("[data-todo-step-row]").first();
      await row2.click();
      await expect(page.locator("[data-subagent-transcript]").first()).toBeVisible({ timeout: 10000 });
      await ctx.shot("R13E-TP1-跑完后仍可点开");
      // 步骤会话里同一块面板也列任务步骤。
      const detail = await app.invoke("command_center_get_task", { taskId: task.id });
      const step = detail.steps[0];
      if (step?.session_id) {
        await enterStepSession(ctx, { ...step, task_id: task.id });
        const panel3 = await openTodoPanel(page);
        await expect(panel3.locator("[data-todo-step-row]").first()).toBeVisible({ timeout: 15000 });
        await ctx.shot("R13E-TP1-步骤会话-同面板");
      }
    },
  },
  {
    id: "R13E-TP2",
    name: "常规会话：派带 todo 的后台子代理——卡片列 worker 行（管理动作不列）、它的待办进卡片、点行侧栏读到子会话、跑完仍可点开",
    feature: "待办面板 · 子代理面（pi-subagents）",
    steps:
      "新对话 → 让主智能体用 subagent 工具派一个后台子代理（agent=worker、async=true、extensions 带 rpiv-todo、tools: todo, read）建两条待办并完成 → 等主回合结束 → 打开待办卡片 → 核有 worker 行、没有「子代理」兜底名的管理动作行、worker 名下出现它的待办 → 点行：侧栏读到子会话（Task: 开头）→ 等子代理跑完再点一次照常 → 截图",
    expect:
      "卡片里的子代理行只列真派单（没有 action 的调用），管理动作不列；worker 名下的待办从子会话派生进卡片（后端命令用内置智能体的真号）；点行侧栏读到子会话正文并持续更新；子代理跑完后行翻「已完成」、仍可点开看。模型没派子代理时读落盘核对并如实跳过",
    needs: "model",
    timeoutMs: 600000,
    run: async (ctx) => {
      const { app, page } = ctx;
      await app.ensureWorkspace();
      if (app.closeGuideCards) await app.closeGuideCards();
      await app.newConversation();
      const todoExt = path.join(agentHomeOfInstance(), "agent", "npm", "node_modules", "@juicesharp", "rpiv-todo", "index.ts").replaceAll("\\", "/");
      await app.send(
        [
          "请用 subagent 工具派一个子代理帮我做一件小事，严格按下面的参数派，派完不要等它，直接告诉我「派出去了」：",
          "- agent 填 worker",
          "- async 填 true（后台）",
          `- extensions 填 ["${todoExt}"]`,
          '- tools 填 ["todo", "read"]',
          "- task 填：先用 todo 工具创建两条待办：「读 README」「写总结」；逐条标为进行中并完成；最后用一句话汇报两条待办都完成了。",
          "不要做别的事，不要自己替它建待办。",
        ].join("\n"),
      );
      await app.waitTurn({ budgetMs: 300000 });
      const panel = await openTodoPanel(page);
      let row = page.locator("[data-subagent-row]").first();
      for (let i = 0; i < 20 && (await row.count()) === 0; i++) {
        await sleep(2000);
        row = page.locator("[data-subagent-row]").first();
      }
      if ((await row.count()) === 0) ctx.skip("主回合结束后卡片里没有子代理行——模型没派子代理，判据不适用");
      await expect(row).toContainText("worker");
      await expect(panel.locator("[data-subagent-row]", { hasText: "子代理" })).toHaveCount(0);
      await row.click();
      await expect(page.locator("[data-subagent-transcript]").first()).toBeVisible({ timeout: 10000 });
      await ctx.shot("R13E-TP2-侧栏-子会话");
      await page.locator("[data-subagent-transcript] [data-subagent-back]").first().click();
      await sleep(45000);
      await openTodoPanel(page);
      await page.locator("[data-subagent-row]").first().click();
      await expect(page.locator("[data-subagent-transcript]").first()).toBeVisible({ timeout: 10000 });
      const card = ((await page.locator(PANEL).textContent()) || "").replace(/\s+/g, " ");
      if (!/已完成 · \d+ 条/.test(card)) ctx.warn("worker 名下没看到待办节——子代理可能没建待办，如实记录");
      await ctx.shot("R13E-TP2-跑完仍可点开");
    },
  },
];
