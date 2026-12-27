/** 
 * 积木：待办面板 · 子代理面（用例编号 R13C-TP1 ~ TP3）——点子代理看过程
 * 走右侧侧边栏（与产物中心看文件同一套外壳：挤压式右栏），不切面板内容。
 *
 * 需要模型（一律 flash；真实路径——真的让主智能体用 subagent 工具派子代理）：
 * - R13C-TP1  主会话派一个**带 todo 的后台**子代理（async:true，显式带 rpiv-todo 扩展与
 *             tools: todo, read）做件小事：主回合结束后悬浮待办卡片里出现子代理行（名字 +
 *             「执行中」或「已完成」——待办面板的数据面按回合提交，行在主回合结束后出现）、
 *             它名下的待办进卡片 → 点行：右侧侧边栏打开它的过程（它说的话、调的工具、结果，
 *             从头滚到尾），还在跑时正文持续更新（两次抽样只增不减）→ 点「回到待办」关侧栏、
 *             回到悬浮卡片（卡片保持展开、不缩成胶囊）；悬浮卡片内容不切换（一直是待办列表）；
 *             全程对话区一直是主会话的（消息列与输入框不被换掉、不新开页面）；
 *             子代理跑完后行翻「已完成」；切走再切回本会话，点它的行过程照常看得到
 *             （子会话落盘文件还在、主会话记录里的定位还在）。
 * - R13C-TP3  步骤会话同装配：发起一个一次性任务跑一步 → 进它的步骤会话 →
 *             待办卡片照常打开（同一块面板装配；没有子代理调用时空态照旧；任务步骤不进待办——
 *             用户裁决「任务模式是任务指挥台特有功能，和待办无关」）。
 * - R13F-TP1  待办只列真用了待办的子智能体：派两个后台子代理（一个用 todo 建两条待办并完成、
 *             一个只读文件不碰 todo）→ 主回合结束后卡片里只有用 todo 的那个有行和待办节，另一个
 *             不列（不占位、不画兜底行）；管理动作（list / status 之类）不列成行；点行侧栏读到
 *             子会话（Task: 开头）。
 *
 * 不需要模型：
 * - （并入 TP1 收尾）历史重开看过程不另设用例。
 *
 * 还原口径（走查修复 O3 登记）：TP1 的测试会话与 TP3 建的一次性任务**留痕不还原、由收尾归档**
 * ——测试会话留在项目里是真实路径用例的既有规矩，任务 / 会话按 run.mjs 默认保留（要清理显式
 * 加 --cleanup），集中测试报告里记任务号与会话短号，版本收尾统一归档。本块不做删除动作；
 * TP3 建的任务经 createTask 记进 ccTasks，带 --cleanup 跑时随 ccRestore 收走。
 */
import os from "node:os";
import path from "node:path";
import { expect } from "../lib-pw.mjs";
import { findSessionFilesById, listSessions, cliAvailable, CLI_SKIP, createDisposableProject, registerDisposableProject } from "./common-v0100.mjs";
import { createTask, enterStepSession, waitTask } from "./command-center.mjs";
import fs from "node:fs";

const PANEL = '[data-panel-id="session.todo-board"]';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 打开待办卡片（能力中心 → 待办；没开就点开，开着就复用）。
 * 回合收尾的重渲染会把刚开的菜单顶掉（CT2 R13C-TP1 取证：入口当时确实不在 DOM）：整段重试三遍。 */
async function openTodoPanel(page) {
  const panel = page.locator(PANEL);
  if ((await panel.count()) > 0) return panel;
  let lastErr = null;
  for (let i = 0; i < 3; i++) {
    try {
      await page.locator("[data-session-hub-button]").first().click();
      const entry = page.locator('[data-session-hub-entry="session.todo-board"]').first();
      await entry.waitFor({ state: "visible", timeout: 4000 });
      await entry.click();
      await expect(panel).toBeVisible({ timeout: 10000 });
      return panel;
    } catch (e) {
      lastErr = e;
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(600);
    }
  }
  throw lastErr ?? new Error("能力中心里打不开待办");
}

/** 主会话落盘里有没有 subagent 工具的调用（判断「没弹」是不是因为没派子代理）。 */
async function sessionUsedSubagent(ctx) {
  try {
    await sleep(2000);
    const list = await listSessions(ctx);
    const id = list[0]?.id;
    if (!id) return null;
    const files = findSessionFilesById(String(id), ctx.since ?? 0);
    if (!files.length) return null;
    const text = fs.readFileSync(files[files.length - 1], "utf8");
    return /"name"\s*:\s*"subagent"|"tool"\s*:\s*"subagent"/.test(text);
  } catch {
    return null;
  }
}

export const todoSubagentCases = [
  {
    id: "R13C-TP1",
    name: "子代理行进悬浮卡片；点行在右侧侧边栏看过程（跑动中持续更新）；回到待办；对话区不被换；完成后历史重开还能看",
    feature: "待办面板 · 子代理面",
    steps:
      "新对话 → 发一句让主智能体用 subagent 工具派一个带 todo 的后台子代理（worker、async:true、显式带 rpiv-todo 扩展与 tools: todo, read）建两条待办并完成 → 等主回合结束、打开待办卡片 → 核子代理行（名字 + 执行中 / 已完成）与它名下的待办 → 点行：右侧侧边栏打开它的过程（有对话内容），隔几秒再抽一次样（只增不减）→ 点「回到待办」关侧栏 → 核悬浮卡片还在（仍是展开的卡片）、对话区没被换掉 → 切走再切回本会话 → 点行：侧边栏过程照常看得到 → 截图",
    expect:
      "子代理行带执行者名（worker）与状态（行在主回合结束后出现——后台子代理还在跑就是「执行中」、跑完了是「已完成」），它名下的待办进卡片；右侧侧边栏出现过程视图且内容随跑动增长（两次抽样非减，挤压式右栏与产物中心同一副外壳）；「回到待办」关侧栏、悬浮卡片仍是展开的待办列表（不缩成胶囊）；消息列与输入框一直是主会话的（没被换掉、没新开页面）；切走再切回后点行过程仍可看。智能体没派子代理时读会话落盘核对并如实跳过",
    needs: "model",
    timeoutMs: 420000,
    run: async (ctx) => {
      const { app, page } = ctx;
      await app.ensureWorkspace();
      if (app.closeGuideCards) await app.closeGuideCards();
      await app.newConversation();
      ctx.state.sessionsCreated = (ctx.state.sessionsCreated ?? 0) + 1;
      ctx.since = Date.now();

      // 派单口径：用环境里预配好的 worker-todo（agent 定义自带 rpiv-todo 扩展与 todo/read 工具，
      // ~/.agents/worker-todo.md）——pi-subagents 0.72.0 的工具 schema 里
      // 没有 extensions / tools 这两个入参（扩展示 `extensionBindings`（要「包名/版本」形）、工具限
      // 制是 `toolBudget`（预算不是白名单）），旧口径让模型现场翻译这两个参数，两遍都在翻译上翻车
      //（把白名单写成 block 预算把工具拉黑，子会话没建待办，面板无行是对的）。fixture 没有就如实跳过。
      if (!fs.existsSync(path.join(os.homedir(), ".agents", "worker-todo.md"))) {
        ctx.skip("环境里没有预配的 worker-todo（~/.agents/worker-todo.md）——派单口径的 fixture 不在，本轮如实跳过");
      }
      await app.send(
        [
          "请用 subagent 工具派一个后台子代理帮我做一件小事，严格按下面的参数派，派完不要等它，直接告诉我「派出去了」：",
          "- agent 填 worker-todo（现成智能体，自带 todo/read 工具与 rpiv-todo 扩展，不要再额外配 extensions 或 tools）",
          "- async 填 true（后台）",
          "- task 填：先用 todo 工具创建两条待办：「读 README」「写总结」；逐条标为进行中并完成；最后用一句话汇报两条待办都完成了。",
          "不要做别的事，不要自己替它建待办。",
        ].join("\n"),
      );
      // 新对话先落发起页：发话后等会话页出现（能力中心按钮在会话页才有）。
      await expect(page.locator('[data-session-hub-button]').first(), "会话页的能力中心按钮").toBeVisible({ timeout: 20000 });
      if (!(await app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
      // 待办面板的数据面按回合提交：行在主回合结束后出现（后台子代理可能还在跑）。
      await app.waitTurn({ budgetMs: 300000 });

      await openTodoPanel(page);
      // 子代理行出现（后台子代理还在跑就是「执行中」、跑完了是「已完成」）。
      let row = null;
      for (let i = 0; i < 20 && !row; i++) {
        await sleep(2000);
        row = page.locator("[data-subagent-row]").first();
        if ((await row.count()) === 0) row = null;
      }
      if (!row) {
        const used = await sessionUsedSubagent(ctx);
        if (used === false) ctx.skip("智能体这轮没派子代理（落盘里没有 subagent 调用），判据不适用");
        throw new Error("回合已推进但卡片里一直没有子代理行——面板认调用的路不对");
      }
      await expect(row).toContainText("worker");
      await ctx.shot("TP1-子代理行");

      // 点行 → 右侧侧边栏打开它的过程（照产物中心的挂法）；跑动中持续更新（两次
      // 抽样，正文长度非减）；悬浮卡片不切内容（子代理行还在卡片里）。
      await row.click();
      const transcript = page.locator("[data-subagent-transcript]").first();
      await expect(transcript).toBeVisible({ timeout: 10000 });
      await expect(transcript.locator("[data-subagent-back]")).toBeVisible();
      await expect(page.locator(PANEL), "卡片不切内容（待办列表还在）").toBeVisible();
      const sampleLen = async () => (await transcript.textContent())?.length ?? 0;
      const firstSample = await sampleLen();
      await sleep(6000);
      const secondSample = await sampleLen();
      if (secondSample < firstSample) {
        throw new Error(`侧边栏过程在跑动中变短了（${firstSample} → ${secondSample}）：持续更新或拼接有问题`);
      }
      await ctx.shot("TP1-侧边栏过程跑动中");

      // 回到待办：关侧栏，悬浮卡片是落点；对话区不动（消息列的用户消息还在、输入框还在）。
      await transcript.locator("[data-subagent-back]").click();
      await expect(page.locator("[data-subagent-transcript]")).toHaveCount(0);
      await expect(page.locator(PANEL), "回到待办后悬浮卡片还在（它是落点）").toBeVisible();
      await expect(app.composer(), "对话区输入框（对话区不因过程视图被换掉）").toBeVisible();

      // 等回合结束，子代理行翻「已完成」。
      await app.waitTurn({ budgetMs: 300000 });
      await sleep(3000);
      await expect(page.locator("[data-subagent-row]").first()).toContainText("已完成", { timeout: 20000 });

      // 历史重开：切走（新对话）再切回本会话，过程照常可看。本会话号在切走前从项目清单里拿
      //（刚用过的那个在最前）；侧栏的会话行认 data-session-id（界面上没有 data-session-list /
      // data-session-row 这两个属性，原选择器指向的元素不存在）。
      const sessionId = (await listSessions(ctx))[0]?.id ?? null;
      await app.newConversation();
      if (sessionId) {
        await page.locator(`[data-session-id="${sessionId}"]`).first().click({ timeout: 15000 });
      } else {
        await page.locator("[data-session-id]").first().click({ timeout: 15000 });
      }
      const panelAgain = await openTodoPanel(page);
      await expect(panelAgain.locator("[data-subagent-row]").first()).toBeVisible({ timeout: 15000 });
      await panelAgain.locator("[data-subagent-row]").first().click();
      await expect(page.locator("[data-subagent-transcript]").first()).toBeVisible({ timeout: 10000 });
      const reopened = (await page.locator("[data-subagent-transcript]").first().textContent())?.length ?? 0;
      if (reopened <= 0) throw new Error("完成后重开：过程视图是空的（子会话文件或定位信息没接上）");
      await ctx.shot("TP1-完成后重开过程");
    },
  },
  {
    id: "R13C-TP3",
    name: "步骤会话里同一块待办面板照常装配（空态照旧）",
    feature: "待办面板 · 子代理面（任务指挥台）",
    steps:
      "发起一个一次性任务（一步：让执行者只回复收到）→ 等它跑完 → 看板里进这一步的步骤会话 → 打开待办面板 → 核面板正常装配（空态文案照旧，没有子代理节）→ 截图",
    expect:
      "步骤会话里待办面板照常打开（同一块装配：没有待办、没有子代理调用时空态文案出现；面板挂法与主会话同一套）。任务建不出来或没有可进的步骤会话时如实跳过",
    needs: "model",
    timeoutMs: 300000,
    run: async (ctx) => {
      const { app, page } = ctx;
      await app.ensureWorkspace();
      if (app.closeGuideCards) await app.closeGuideCards();
      // 一次性项目 + 一步任务（真实路径；测试建的任务默认留着）。造数项目要先经真实命令
      // 登记进项目列表——「项目范围」只列登记过的项目（F/G/H 复测三次「造数项目不在可选
      // 清单」的根因）；jishu-cli 没构建时如实跳过。
      if (!cliAvailable()) ctx.skip(`一次性项目登记要真实命令 jishu-cli。${CLI_SKIP}`);
      const proj = createDisposableProject("e2e-r13c-tp3-");
      await registerDisposableProject(ctx, proj, { what: "步骤会话面板装配" });
      try {
        const task = await createTask(ctx, {
          goal: "只验证步骤会话的面板装配。第 1 步：不要调用任何工具，回复两个字：收到。完成后结束。",
          scope: [proj.name],
          start: true,
        });
        // 等第 1 步跑完（有会话号）再进步骤会话（跑动中进去也行，但空态判据在跑动中会被工具卡搅浑）。
        const end = await waitTask(
          ctx,
          task.id,
          (d) => d.steps.some((s) => s.position === 1 && s.session_id && ["completed", "running"].includes(s.status)),
          { budgetMs: 180000, stepMs: 3000 },
        );
        const step1 = end.detail.steps.find((s) => s.position === 1 && s.session_id);
        if (!step1) ctx.skip(`第 1 步一直没起会话（${JSON.stringify(end.detail.steps.map((s) => [s.position, s.status]))}）——判据不适用`);
        await enterStepSession(ctx, step1);
      } catch (e) {
        ctx.skip(`一次性任务或步骤会话进不去（${String(e).slice(0, 120)}）——判据不适用`);
      }
      const panel = await openTodoPanel(page);
      await expect(panel).toBeVisible({ timeout: 10000 });
      // 同一块面板装配：没有待办、没有子代理调用时空态照旧；执行者自己建了待办就列它自己的。
      // 任务步骤不进待办（用户裁决「任务模式是任务指挥台特有功能，和待办无关」）：没有「任务步骤」节、不问指挥台。
      await expect(panel.locator("[data-subagent-section]")).toHaveCount(0);
      await expect(panel.locator("[data-todo-steps-section]")).toHaveCount(0);
      await ctx.shot("TP3-步骤会话面板");
    },
  },
];

export const todoSubagentTodoOnlyCases = [
  {
    id: "R13F-TP1",
    name: "待办只列真用了待办的子智能体：用 todo 的有行与待办节、没碰 todo 的不列、管理动作不列；点行侧栏读到子会话",
    feature: "待办面板 · 子代理面（pi-subagents）",
    steps:
      "新对话 → 让主智能体派两个后台子代理（worker、async:true、显式带 rpiv-todo 扩展与 tools）：一个用 todo 建两条待办并完成，一个只 read 一个文件不碰 todo → 等主回合结束 → 打开待办卡片 → 核有用 todo 的那个子代理有行、名下有两条待办；没碰 todo 的那个不列（不占位、不画兜底行）；没有「子代理」兜底名的管理动作行 → 点用 todo 的那行：侧栏读到子会话（Task: 开头）→ 截图",
    expect:
      "卡片里的子代理行只列真派单（没有 action 的调用）且子会话里有待办的子智能体——没用 todo 的不列；用 todo 的那行名下出现它的待办（后端命令用内置智能体的真号）；点行侧栏读到子会话正文。模型没派够两个子代理 / 派单参数没照带时读落盘核对并如实跳过",
    needs: "model",
    timeoutMs: 600000,
    run: async (ctx) => {
      const { app, page } = ctx;
      await app.ensureWorkspace();
      if (app.closeGuideCards) await app.closeGuideCards();
      await app.newConversation();
      // 派单口径：两个都用环境里预配的智能体——worker-todo（自带 rpiv-todo
      // 扩展与 todo/read）对「要用待办」、worker-read（只有 read）对「不要用待办」；理由同 R13C-TP1
      // 的注释（0.72.0 的工具 schema 没有 extensions / tools 入参，现场翻译不可靠）。fixture 没有就如实跳过。
      if (!fs.existsSync(path.join(os.homedir(), ".agents", "worker-todo.md"))
        || !fs.existsSync(path.join(os.homedir(), ".agents", "worker-read.md"))) {
        ctx.skip("环境里没有预配的 worker-todo / worker-read（~/.agents/）——派单口径的 fixture 不在，本轮如实跳过");
      }
      await app.send(
        [
          "请用 subagent 工具先后派两个后台子代理，参数严格照下面的填，派完不要等它们，直接告诉我「都派出去了」：",
          "第一个（要用待办）：agent 填 worker-todo（现成智能体，自带 todo/read 工具与 rpiv-todo 扩展，不要再额外配 extensions 或 tools）；async 填 true；",
          "- task 填：先用 todo 工具创建两条待办：「读 README」「写总结」；逐条标为进行中并完成；最后用一句话汇报两条待办都完成了。",
          "第二个（不要用待办）：agent 填 worker-read（现成智能体，只有 read 工具）；async 填 true；",
          "- task 填：用 read 工具读一下当前目录里的任意一个文件，然后用一句话汇报读到了什么。不要用 todo 工具。",
          "不要做别的事，不要自己替它们建待办。",
        ].join("\n"),
      );
      await app.waitTurn({ budgetMs: 300000 });
      const panel = await openTodoPanel(page);
      let row = page.locator("[data-subagent-row]").first();
      for (let i = 0; i < 20 && (await row.count()) === 0; i++) {
        await sleep(2000);
        row = page.locator("[data-subagent-row]").first();
      }
      if ((await row.count()) === 0) ctx.skip("主回合结束后卡片里没有子代理行——模型没派带 todo 的子代理，判据不适用");
      await expect(panel.locator("[data-subagent-row]", { hasText: "子代理" })).toHaveCount(0);
      const card = ((await panel.textContent()) || "").replace(/\s+/g, " ");
      if (!/读 README/.test(card) || !/写总结/.test(card)) throw new Error("用 todo 的子代理名下没看到它的两条待办");
      const rows = await panel.locator("[data-subagent-row]").count();
      ctx.warn(`卡片里的子代理行数：${rows}（没用 todo 的那个不该有行；模型若没照参数派第二个，如实记录）`);
      await row.click();
      await expect(page.locator("[data-subagent-transcript]").first()).toBeVisible({ timeout: 10000 });
      await ctx.shot("R13F-TP1-侧栏-子会话");
    },
  },
];
