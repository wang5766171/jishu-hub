/**
 * 任务指挥台上的一批界面调整。
 *
 * 覆盖什么：
 * - ON-1  看板右上角的设置钮直达插件中心「任务指挥台」卡的设置页；
 * - ON-2  新建任务的默认值跟着那张卡走（「自动执行」默认勾不勾、默认智能体是内置的 jishu agent）；
 * - ON-3  同一件事不在一处以上重复显示；
 * - ON-4  看板上点产物 = 右侧栏里打开会话页那一个产物中心；
 * - ON-6a / ON-6b  应用重启后正在执行的步骤标「已打断」等人处理、不自动重跑（两半之间要重启开发实例，做法同 SK-CM-6a / 6b）。
 *   复核与否由分派者自己决定、自动处置有次数上限：这两条的真实路径由模型自由发挥，不设可判定的通过条件，
 *   只由 Rust 单测钉着（`tests/execution.rs` / `tests/auto_handle.rs`），这里不重复。
 *
 * 能力中心贴右上角在 FB-26 里（`command-center-feedback.mjs`）；「任务指挥台」卡的六项在 CC-7 里。
 */
import fs from "node:fs";
import path from "node:path";
import { expect, readSessionUsers } from "../lib-pw.mjs";
import {
  ccPage,
  ccRestore,
  createTask,
  ENDED,
  getSettings,
  listTasks,
  LONG_GOAL,
  nonce,
  openCommand,
  openCreateForm,
  openSettings,
  pickerTrigger,
  prepareProjects,
  saveCardAndClose,
  selectTask,
  setCommandCenterSettings,
  showBoard,
  storedSettings,
  taskDetail,
  timeline,
  waitTask,
} from "./command-center.mjs";

const CC_PLUGIN = "session.command-center";
/** 「任务指挥台」卡的六个设置项（键 = 存进 plugins-config.json 的名字，顺序 = 表单里的先后）。 */
const CC_KEYS = [
  "stuckThresholdMinutes",
  "maxAutoHandles",
  "maxParallelSteps",
  "autoRunDefault",
  "defaultTier",
  "dispatchTimeoutSecs",
];
/** 「上次建任务选的」记在浏览器存储里的键。 */
const LAST_SELECTION_KEY = "jishu-hub.command-center.last-selection.v1";
/** 内置智能体（候选清单里带 builtin 标志的那个）。 */
const BUILTIN_AGENT = "jishu-self";

const detailOf = (ctx, taskId) => ctx.app.invoke("command_center_get_task", { taskId });
/** 公共右侧栏的外壳：kind = attention | 插件 id。 */
const rightShell = (ctx, kind) =>
  ctx.page.locator(`[data-right-sidebar][data-command-center-sidebar="${kind}"], [data-right-sidebar][data-sidebar-plugin="${kind}"]`);

/** 右侧栏开着就收起（点外壳上的收起钮）——量东西、开别的面板之前先让它空出来。 */
async function collapseRightShell(ctx) {
  const { page } = ctx;
  for (let i = 0; i < 2 && (await page.locator("[data-right-sidebar]").count()); i++) {
    await page.locator("[data-right-sidebar] [data-right-sidebar-collapse]").first().click();
    await expect(page.locator("[data-right-sidebar]")).toHaveCount(0, { timeout: 6000 });
    await ctx.app.sleep(400);
  }
}

/** 读卡上某一项目现在的值（已存的没有 = 默认）。运行前存着的那份记进 ctx.state.ccSettings，ccRestore 调回。 */
async function rememberSettings(ctx) {
  ctx.state.ccSettings ??= await storedSettings(ctx);
  return getSettings(ctx);
}

/**
 * 经插件中心「任务指挥台」卡改几项并保存（布尔 = 开关、数字 = 数字框、别的 = 下拉）。返回保存后生效的设置。
 */
async function setCardValues(ctx, values) {
  await rememberSettings(ctx);
  const modal = await openSettings(ctx);
  for (const [key, value] of Object.entries(values)) {
    const field = modal.locator(`[data-config-field="${key}"]`);
    if (typeof value === "boolean") await field.locator('[role="switch"]').setChecked(value);
    else if (typeof value === "number") await field.locator("input").fill(String(value));
    else await field.locator("select").selectOption(value);
  }
  await saveCardAndClose(ctx, modal);
  return getSettings(ctx);
}

/** 打开新建表单、等两组选择器就绪。返回读默认值用的几个定位。 */
async function openFormReady(ctx) {
  await openCreateForm(ctx);
  await expect(pickerTrigger(ctx, "dispatcher", "agent")).toBeEnabled({ timeout: 20000 });
  await expect(pickerTrigger(ctx, "executor", "agent")).toBeEnabled({ timeout: 20000 });
  const form = ccPage(ctx).locator('[data-create-layout="create-task"]');
  return {
    agentValue: (role) => pickerTrigger(ctx, role, "agent").getAttribute("data-value"),
    tier: (label) => form.getByRole("radio", { name: label, exact: true }),
    autoRun: form.locator("input[data-create-auto-run]"),
    cancel: () => form.getByRole("button", { name: /^(取消|Cancel)$/ }).click(),
  };
}

export const notesCases = [
  {
    id: "ON-1",
    name: "看板右上角的设置钮直达插件中心「任务指挥台」卡的设置页",
    feature: "看板 / 插件中心",
    steps: "进指挥台选一个任务 → 看板右上角点设置钮 → 看打开了什么 → 关掉",
    expect: "点的是看板右上角那一排里的设置钮；打开的是插件中心的详情弹窗、直接落在「设置」页签；卡里恰好六项（卡住时间 / 自动处置次数 / 同时执行步骤数 / 自动执行默认勾选 / 默认审批方式 / 等分派者时间）；此时已经不在指挥台页",
    needs: "none",
    restore: ccRestore,
    // 判别线：没有设置钮 / 点了还停在指挥台 / 弹窗落在「概览」页签 / 卡里的项和六项对不上 —— 会红（档案里没有任务时如实跳过）
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      const tasks = await listTasks(ctx);
      if (!tasks.length) ctx.skip("档案里没有任务：看板右上角那一排要选中任务才画");
      await selectTask(ctx, tasks[0].id);
      const modal = await openSettings(ctx, { fromBoard: true });
      const keys = await modal.locator("[data-config-field]").evaluateAll((els) => els.map((el) => el.getAttribute("data-config-field")));
      if (JSON.stringify(keys) !== JSON.stringify(CC_KEYS)) throw new Error(`卡里的设置项不对：${JSON.stringify(keys)}`);
      if (await ccPage(ctx).count()) throw new Error("点了看板的设置钮，页面还停在指挥台");
      await expect(page.locator(`[data-plugin-card="${CC_PLUGIN}"]`)).toHaveCount(1, { timeout: 8000 });
      await ctx.shot("ON1-看板设置钮直达任务指挥台卡");
      await page.keyboard.press("Escape");
      await expect(modal).toHaveCount(0, { timeout: 5000 });
      return { 任务: tasks[0].id.slice(0, 8), 卡里的项: keys };
    },
  },
  {
    id: "ON-2",
    name: "新建任务的默认值跟着「任务指挥台」卡走：分派者、执行者都是内置智能体；默认审批方式与「自动执行」默认勾不勾取卡里的设置",
    feature: "新建任务 / 插件中心",
    steps: "收起「上次建任务选的」→ 卡里把默认审批方式改成智能审核、「自动执行」默认勾选打开 → 打开新建表单读默认值 → 取消 → 卡里改回全托管、不勾 → 再打开表单读 → 取消 → 放回「上次选的」",
    expect: "两次打开表单：分派者、执行者都是内置智能体；审批方式与「自动执行」的勾选和卡里的设置一致；改了卡里的设置立刻生效（不用重启）",
    needs: "none",
    restore: async (ctx) => {
      try {
        return await ccRestore(ctx);
      } finally {
        if (ctx.state.on2LastSelection !== undefined) {
          await ctx.page
            .evaluate(([k, v]) => (v === null ? window.localStorage.removeItem(k) : window.localStorage.setItem(k, v)), [LAST_SELECTION_KEY, ctx.state.on2LastSelection])
            .catch(() => {});
          delete ctx.state.on2LastSelection;
        }
      }
    },
    // 判别线：分派者或执行者默认不是内置智能体 / 表单里的档位或勾选和卡里的设置对不上 / 改了卡里的设置表单没跟着变 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      // 「上次建任务选的」会盖过默认值：这条用例看的是默认，先收起来，用例结束放回去。
      ctx.state.on2LastSelection = await page.evaluate((k) => window.localStorage.getItem(k), LAST_SELECTION_KEY);
      await page.evaluate((k) => window.localStorage.removeItem(k), LAST_SELECTION_KEY);

      const facts = {};
      for (const [want, tierLabel, checked] of [
        [{ defaultTier: "smart_review", autoRunDefault: true }, "智能审核", true],
        [{ defaultTier: "full_auto", autoRunDefault: false }, "全托管", false],
      ]) {
        const applied = await setCardValues(ctx, want);
        if (applied.defaultTier !== want.defaultTier || applied.autoRunDefault !== want.autoRunDefault) {
          throw new Error(`卡里的设置没保存成功：${JSON.stringify(applied)}`);
        }
        const form = await openFormReady(ctx);
        const dispatcher = await form.agentValue("dispatcher");
        const executor = await form.agentValue("executor");
        if (dispatcher !== BUILTIN_AGENT || executor !== BUILTIN_AGENT) {
          throw new Error(`分派者 / 执行者的默认不是内置智能体：${dispatcher} / ${executor}（应为 ${BUILTIN_AGENT}）`);
        }
        await expect(form.tier(tierLabel)).toHaveAttribute("aria-checked", "true");
        await expect(form.autoRun).toBeChecked({ checked });
        await ctx.shot(`ON2-新建任务默认值-${tierLabel}`);
        facts[`${tierLabel} / 自动执行${checked ? "勾" : "不勾"}`] = `分派者 ${dispatcher}，执行者 ${executor}，表单里就是这一档、自动执行${checked ? "勾着" : "没勾"}`;
        await form.cancel();
        await expect(ccPage(ctx).locator('[data-create-layout="create-task"]')).toHaveCount(0, { timeout: 8000 });
      }
      return facts;
    },
  },
  {
    id: "ON-3",
    name: "同一件事不写两遍：任务标题与状态、需要你处理、批次状态、步骤的项目与执行者",
    feature: "看板 / 任务条 / 能力中心（同一件事不重复显示）",
    steps: "挑一个有步骤的任务（优先项目范围只有一个项目的）→ 选它 → 逐处数：标题栏任务条上的内容（有无任务名）与「需要你处理」、看板正文里有没有标题、能力中心按钮报不报数、批次标题行的状态徽标、步骤卡的「项目：」「执行：」",
    expect: "任务条上没有任务名（只显示任务概览——状态 + 进度），看板正文也没有标题那一行；任务状态是「需要你处理」时任务条上这四个字只出一次；能力中心按钮上不报「还有几件要处理」；最新一批不画状态徽标、前面的批次照画；项目范围只有一个项目时步骤卡不写「项目：」，项目名在看板里只出现一次；步骤用的就是任务定格的智能体和模型时步骤卡不写「执行：」，不一样的照写",
    needs: "none",
    restore: ccRestore,
    // 判别线：看板正文里又写了任务标题 / 任务条上「需要你处理」出现两次 / 能力中心按钮报了数 / 最新一批带着状态徽标 /
    // 单项目任务的步骤卡各写一遍「项目：」/ 和任务定格的一样的步骤卡仍写「执行：」 —— 会红（档案里没有带步骤的任务时如实跳过）
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      const tasks = await listTasks(ctx);
      const withSteps = [];
      let single = null;
      for (const t of tasks) {
        const d = await detailOf(ctx, t.id).catch(() => null);
        if (!d || !d.steps.length) continue;
        withSteps.push(d);
        if (!single && d.task.project_scope.length === 1) single = d;
      }
      const picked = single ?? withSteps[0] ?? null;
      if (!picked) ctx.skip("档案里没有带步骤的任务：没有可以逐处数的看板");
      await selectTask(ctx, picked.task.id);
      const board = taskDetail(ctx, picked.task.id);
      await expect(board.locator("li[data-step-id]").first()).toBeVisible({ timeout: 15000 });
      await collapseRightShell(ctx).catch(() => {});
      const bad = [];
      const facts = {};

      // 1) 标题：任务条上没有任务名（上方只显示任务概览——状态 + 进度，任务名在会话里已经有了）；
      //    看板正文里也没有标题那一行（原来画成 h2）。
      const barTextForTitle = (await page.locator("[data-task-bar]").textContent().catch(() => "")) || "";
      if (barTextForTitle.includes(picked.task.title))
        bad.push(`任务条上还有任务名「${picked.task.title}」——上方应只显示任务概览（状态 + 进度）`);
      const titleRows = await board.locator("h2").count();
      if (titleRows) bad.push(`看板正文里还有 ${titleRows} 行大标题（任务标题不该在这里再写一遍）`);
      facts["任务标题"] = "任务条与看板正文都不显示（在左栏任务列表和会话里）";

      // 2) 任务状态是「需要你处理」时，任务条上这四个字只出一次；能力中心按钮不报数。
      const barText = (await page.locator("[data-task-bar]").textContent().catch(() => "")) || "";
      const mentions = barText.split("需要你处理").length - 1;
      if (mentions > 1) bad.push(`任务条上「需要你处理」出现了 ${mentions} 次`);
      if (await page.locator("[data-board-hub-pending]").count()) bad.push("能力中心按钮上又报了「还有几件要处理」");
      facts["任务条上的「需要你处理」"] = `${mentions} 次（任务状态 ${picked.task.status}）`;

      // 3) 批次：最新一批不画状态徽标，前面的批次照画。
      const groups = board.locator("[data-batch-list] > [data-batch]");
      const nos = await groups.evaluateAll((els) => els.map((el) => Number(el.getAttribute("data-batch"))));
      for (const [i, no] of nos.entries()) {
        const toggle = groups.nth(i).locator(`[data-batch-toggle="${no}"]`);
        const badges = await toggle.locator('[data-slot="badge"]').count();
        const isLatest = i === nos.length - 1;
        if (isLatest && badges) bad.push(`最新一批（第 ${no} 批）的标题行上还画着状态徽标`);
        if (!isLatest && badges !== 1) bad.push(`前面的第 ${no} 批的标题行上没有状态徽标`);
      }
      facts["批次标题行"] = `${nos.length} 批：最新一批不带状态徽标，前面 ${Math.max(0, nos.length - 1)} 批带`;

      // 4) 项目：范围只有这一个项目时，步骤卡不写「项目：」。
      if (picked.task.project_scope.length === 1) {
        const projectLines = await board.locator("li[data-step-id] p").filter({ hasText: /^项目：/ }).count();
        if (projectLines) bad.push(`项目范围只有一个项目，步骤卡上还是各写了一遍「项目：」（${projectLines} 张）`);
        facts["步骤卡的「项目：」"] = "没写（任务设置里写着这一个项目）";
      } else {
        const projectLines = await board.locator("li[data-step-id] p").filter({ hasText: /^项目：/ }).count();
        if (!projectLines) bad.push("项目范围不限（或有好几个项目），步骤卡上却没写每一步在哪个项目做");
        facts["步骤卡的「项目：」"] = `写了 ${projectLines} 张（项目范围里有 ${picked.task.project_scope.length} 个项目，和任务设置里写的不是同一件事）`;
      }

      // 5) 执行者：步骤用的就是任务定格的那一套 → 不写；不一样（比如会话里手动切过模型）→ 写。
      const task = picked.task;
      const same = (s) =>
        s.executor_model !== null &&
        task.executor_agent_id !== null &&
        task.executor_provider !== null &&
        task.executor_model !== null &&
        (s.agent_id ?? task.executor_agent_id) === task.executor_agent_id &&
        s.executor_model.provider === task.executor_provider &&
        s.executor_model.model === task.executor_model;
      const wantLines = picked.steps.filter((s) => s.executor_model !== null && !same(s)).length;
      const lines = await board.locator("[data-step-model]").count();
      if (lines !== wantLines) bad.push(`步骤卡上「执行：」有 ${lines} 行，和任务定格的不一样的步骤有 ${wantLines} 步`);
      facts["步骤卡的「执行：」"] = `${lines} 行（和任务定格的不一样的步骤 ${wantLines} 步；一样的 ${picked.steps.length - wantLines} 步不写）`;

      await ctx.shot("ON3-同一件事不写两遍");
      if (bad.length) throw new Error(bad.join("；"));
      return { 任务: task.id.slice(0, 8), ...facts };
    },
  },
  {
    id: "ON-4",
    name: "看板上点产物：右侧栏里打开的是会话页那一个产物中心；标题旁的按钮直接打开它；关掉最后一个标签收起",
    feature: "看板 / 产物中心（用的就是会话页那一个产物中心，不另起一套）",
    steps: "找一个有产物的任务 → 选它 → 右侧栏先收起 → 点产物列表最后一个文件 → 看右侧栏 → 关掉最后一个标签 → 点标题旁「在产物中心查看」→ 再收起",
    expect: "点文件后右侧栏里是产物中心（公共外壳，data-command-center-sidebar=\"session.artifacts\"，标题「产物中心」），标签和路径栏是这个文件；指挥台自己那套预览抽屉没有了；关掉最后一个标签右侧栏收起；「在产物中心查看」能再打开它",
    needs: "none",
    restore: ccRestore,
    // 判别线：点文件没开右侧栏 / 开的不是产物中心（另起的抽屉或别的面板）/ 标签不是点的那个文件 / 关掉最后一个标签外壳还在 /
    // 标题旁没有「在产物中心查看」 —— 会红（档案里没有带产物的任务、或产物中心插件停用着时如实跳过）
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      const section = ccPage(ctx).locator("[data-artifacts-section]");
      const files = section.locator("[data-artifact-file]");
      // 「这一步调过工具」不等于「有产物」：受阻的那一步也调过工具、没产出文件（按工具调用
      // 挑任务，可能挑到一条看板上写「这个任务还没有产出文件」的任务）。后端的清单只用来缩小
      // 范围，挑不挑得中看板上读出来的结果——逐个选上看，产物区读完之后有文件行才算（最多看 6 条）。
      let picked = null;
      let looked = 0;
      for (const t of await listTasks(ctx)) {
        const calls = await ctx.app.invoke("command_center_artifacts", { taskId: t.id }).catch(() => null);
        if (!(Array.isArray(calls) && calls.some((c) => !c.error && (c.calls ?? []).length))) continue;
        looked += 1;
        if (looked > 6) break;
        await selectTask(ctx, t.id);
        // 等产物区读完：出了文件行，或者「正在读」没有了。
        await expect
          .poll(async () => (await files.count()) > 0 || (await section.locator("[data-artifact-loading]").count()) === 0, { timeout: 20000 })
          .toBe(true);
        if ((await files.count()) > 0) {
          picked = t;
          break;
        }
      }
      if (!picked) {
        ctx.skip(looked ? `看了 ${looked} 条调过工具的任务，看板上的产物区都没有文件：没有可以点的文件` : "档案里没有带产物的任务：没有可以点的文件");
      }
      await expect(files.first()).toBeVisible({ timeout: 15000 });
      if (await section.locator("[data-artifact-center-off]").count()) ctx.skip("产物中心插件停用着：看板的产物区不提供预览");
      await collapseRightShell(ctx);
      const n = await files.count();
      const file = await files.nth(n - 1).getAttribute("data-artifact-file");
      await files.nth(n - 1).click();
      const center = rightShell(ctx, "session.artifacts");
      await expect(center).toBeVisible({ timeout: 8000 });
      await expect(center.locator("[data-right-sidebar-title]")).toHaveText(/产物中心|Artifacts?/, { timeout: 5000 });
      await expect(center.locator(`button[title="${file}"]`)).toHaveCount(1, { timeout: 8000 });
      await expect(page.locator("[data-artifact-drawer], [data-artifact-preview]")).toHaveCount(0);
      await ctx.shot("ON4-点产物开的是会话页的产物中心");
      // 关掉最后一个标签 = 产物中心收起。
      await center.locator('button[title="关闭标签"]').last().click();
      await expect(center).toHaveCount(0, { timeout: 8000 });
      // 标题旁的按钮：直接打开产物中心。
      await section.getByRole("button", { name: "在产物中心查看" }).click();
      await expect(center).toBeVisible({ timeout: 8000 });
      await ctx.shot("ON4-在产物中心查看");
      await collapseRightShell(ctx);
      return { 任务: picked.id.slice(0, 8), 产物数: n, 点的文件: file };
    },
  },
  {
    id: "ON-6a",
    name: "重启后不自动重跑（上半）：让一个步骤正在跑长命令时停在这里，等开发实例重启",
    feature: "启动恢复（重启后不自动重新执行）",
    steps: "建一个任务（全托管、自动执行）：先建一个文件，再前台跑一条约 3 分钟没有输出的命令，跑完再建一个文件 → 等到第一个文件已经在项目里、且有一步「执行中且有会话」（说明正跑在长命令上）→ 再等 45 秒确认还有步骤在执行 → 停（任务留着，不取消）",
    expect: "第一个文件已经写出来，此时有一步处在执行中且有会话；45 秒后还有步骤在执行；任务没结束；目标里带着独一无二的记号",
    needs: "model",
    timeoutMs: 1500000,
    restore: ccRestore,
    // 判别线：第一个文件写出后没有步骤在执行 / 45 秒内就都跑完了（没赶上重启窗口，如实跳过）/ 任务建完就结束 —— 会红或跳过
    run: async (ctx) => {
      const [p] = await prepareProjects(ctx, "e2e-on6-");
      const tag = nonce();
      const goal = `${LONG_GOAL(p, `先创建 on6-start-${tag}.txt（内容一行 start）。`)} 命令跑完之后再创建 on6-done-${tag}.txt（内容一行 end）。`;
      const task = await createTask(ctx, { goal, scope: [p.name], autoRun: true });
      const started = () => fs.existsSync(path.join(p.dir, `on6-start-${tag}.txt`));
      // 「执行中且有会话」可能只是正在建第一个文件的那一步：等第一个文件已经落地、还有步骤在执行，才是跑在长命令上。
      const { detail } = await waitTask(
        ctx,
        task.id,
        (d) => (started() && d.steps.some((s) => s.status === "running" && s.session_id)) || ENDED.includes(d.task.status),
        { budgetMs: 900000, stepMs: 3000 },
      );
      const step = detail.steps.find((s) => s.status === "running" && s.session_id) ?? null;
      if (!step) ctx.skip(`第一个文件写出后没有步骤带着会话在执行，任务状态 ${detail.task.status}：${timeline(detail)}`);
      await selectTask(ctx, task.id);
      await ctx.shot("ON6a-步骤执行中");
      // 等它真的在跑那条长命令：45 秒后还得有步骤在执行。
      await ctx.app.sleep(45000);
      const again = await detailOf(ctx, task.id);
      const still = again.steps.find((s) => s.status === "running" && s.session_id) ?? null;
      if (!still) ctx.skip(`45 秒后没有步骤在执行了（${again.steps.map((s) => `${s.position}.${s.status}`).join("、")}），没赶上重启窗口：${timeline(again)}`);
      return { 任务: task.id, 记号: tag, 执行中的步骤: `${still.position}.${still.title}`, 会话: still.session_id, 下一步: "重启开发实例后跑 ON-6b" };
    },
  },
  {
    id: "ON-7",
    name: "退出弹窗的说法：有任务步骤在执行时说「下次启动不会自动接着跑」（要模型；接在 ON-6a 之后）",
    feature: "退出保护 × 启动恢复（弹窗的说法和启动后的行为一致：重启后不自动重跑）",
    steps: "（接着 ON-6a，有一步正在执行）选那个任务 → 请求退出 → 读弹窗的那句说明和清单 → 点「继续等待」→ 弹窗没了、应用没退",
    expect: "弹窗说明里有「下次启动不会自动接着跑」、没有「会自动接着跑」；清单里列着这个任务；点「继续等待」后弹窗没了、应用没退。拍截图",
    needs: "model",
    timeoutMs: 600000,
    restore: ccRestore,
    // 判别线：弹窗说任务步骤会自动接着跑 / 清单里没有这个任务 / 点「继续等待」后应用退了 —— 会红。
    // 档案里没有正在执行的任务时如实跳过（没有在执行的东西，请求退出会直接退，不能拿来试）。
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      let found = null;
      for (const t of await listTasks(ctx)) {
        const d = await detailOf(ctx, t.id).catch(() => null);
        if (d && d.steps.some((s) => s.status === "running")) {
          found = d;
          break;
        }
      }
      if (!found) ctx.skip("档案里没有正在执行的任务：先跑 ON-6a，趁着步骤还在跑再跑这一条");
      (ctx.state.ccTasks ??= []).push(found.task.id);
      await selectTask(ctx, found.task.id);
      await ctx.app.invoke("request_quit");
      await expect(page.locator("[data-quit-dialog]")).toBeVisible({ timeout: 8000 });
      const desc = (await page.locator("[data-quit-desc]").textContent())?.trim() ?? "";
      const items = await page.locator("[data-quit-items] li").allTextContents();
      await ctx.shot("ON7-退出弹窗-下次启动不会自动接着跑");
      await page.locator("[data-quit-dialog]").getByRole("button", { name: /^(继续等待|Keep waiting)$/ }).click();
      await expect(page.locator("[data-quit-dialog]")).toHaveCount(0, { timeout: 6000 });
      if (!(await page.locator("[data-task-view='board']").count())) throw new Error("点「继续等待」之后看板不在了：应用可能退了");
      if (!desc.includes("下次启动不会自动接着跑") || desc.includes("会自动接着跑（")) throw new Error(`弹窗的说法不对：${desc}`);
      if (!items.some((text) => text.includes(found.task.title))) throw new Error(`弹窗清单里没有这个任务：${found.task.title}；列的是 ${items.join(" | ")}`);
      return { 任务: found.task.id.slice(0, 8), 弹窗说明: desc, 下一步: "重启开发实例后跑 ON-6b" };
    },
  },
  {
    id: "ON-6b",
    name: "重启后不自动重跑（下半）：重启回来，被打断的那一步标「已打断」等人；人点「推进」才接着原来的会话做完",
    feature: "启动恢复（重启后不自动重新执行）",
    steps: "（接着 ON-6a，开发实例已重启）按目标里的记号找到那个任务 → 读时间线和步骤 → 等 30 秒再读一遍 → 看板上那一步是「已打断」、停下说明写的是重启打断 → 步骤卡片点「推进」、填一句带记号的话、点「发送」→ 读回步骤回到执行中、会话号没变 → 等任务结束 → 核对两个文件都写出来了",
    expect: "时间线里有「应用重启时步骤被中断，已有产出保留，可推进或重试」、没有「已自动重新执行」、没有 step_requeued；那一步是「已打断」、任务在「需要你处理」、停下说明的种类是 restart；30 秒内没有任何变化（没有自己重新执行）；推进后步骤回到执行中、还是原来那个会话、时间线有 step_advanced；任务最终完成；on6-start / on6-done 两个文件都在项目里",
    needs: "model",
    timeoutMs: 1500000,
    restore: ccRestore,
    // 判别线：重启后那一步自己重新执行了（步骤不在「已打断」/ 时间线多了重新执行的记录）/ 任务没进「需要你处理」/
    // 时间线说「已自动重新执行」/ 推进后步骤没有接着原来的会话做完 —— 会红
    //（档案里没有 ON-6a 建的任务时如实跳过）
    run: async (ctx) => {
      await openCommand(ctx);
      let found = null;
      for (const t of await listTasks(ctx)) {
        const d = await detailOf(ctx, t.id).catch(() => null);
        if (d && String(d.task.goal ?? "").includes("on6-start-")) {
          found = d;
          break;
        }
      }
      if (!found) ctx.skip("档案里没有 ON-6a 建的任务：先跑 ON-6a、再重启开发实例");
      (ctx.state.ccTasks ??= []).push(found.task.id);
      const stopped = found.steps.find((s) => s.status === "interrupted") ?? null;
      if (!stopped) throw new Error(`重启后没有步骤停在「已打断」（${found.steps.map((s) => `${s.position}.${s.status}`).join("、")}）：${timeline(found)}`);
      if (found.task.status !== "attention") throw new Error(`任务没有停在「需要你处理」（状态 ${found.task.status}）：${timeline(found)}`);
      if (found.events.some((e) => e.kind === "step_requeued")) throw new Error(`重启后有步骤被重新排队（自动重新执行）：${timeline(found)}`);
      const note = found.events.find((e) => e.kind === "step_interrupted" && e.text.includes("应用重启时步骤被中断，已有产出保留，可推进或重试"));
      if (!note) throw new Error(`时间线里没有「应用重启时步骤被中断，已有产出保留，可推进或重试」：${timeline(found)}`);
      if (found.events.some((e) => e.text.includes("已自动重新执行"))) throw new Error(`时间线说了「已自动重新执行」：${timeline(found)}`);
      if (stopped.stop_note?.kind !== "restart") throw new Error(`停下说明的种类不是 restart：${JSON.stringify(stopped.stop_note)}`);
      if (!stopped.session_id) throw new Error(`重启打断的步骤没有会话号（ON-6a 停下时是带着会话在执行的）：${JSON.stringify(stopped)}`);
      await selectTask(ctx, found.task.id);
      if (!(await ctx.page.locator("[data-task-view='board']").count())) await showBoard(ctx);
      await ctx.shot("ON6b-重启后标已打断等人");
      // 等 30 秒再读：什么都不该变（启动后不自动执行）。
      const eventsBefore = found.events.length;
      await ctx.app.sleep(30000);
      const later = await detailOf(ctx, found.task.id);
      const still = later.steps.find((s) => s.id === stopped.id) ?? {};
      if (still.status !== "interrupted" || later.task.status !== "attention") {
        throw new Error(`重启 30 秒后这一步自己动起来了（${still.status}，任务 ${later.task.status}）：${timeline(later)}`);
      }
      if (later.events.length !== eventsBefore) throw new Error(`重启 30 秒内时间线多了记录（${eventsBefore} → ${later.events.length}）：${timeline(later)}`);
      if (later.events.some((e) => e.kind === "task_completion_reported" || e.kind === "task_stop_reported")) {
        throw new Error(`重启后自动去问了主会话：${timeline(later)}`);
      }

      // 人推进：这一步接着原来的会话做。
      const tag = /on6-start-(\d+)/.exec(found.task.goal)?.[1] ?? null;
      const marker = `E2E推进${nonce()}`;
      const card = ctx.page.locator(`li[data-step-id="${stopped.id}"]`);
      await card.getByRole("button", { name: "推进", exact: true }).click();
      await card.getByLabel("推进", { exact: true }).fill(`${marker}：应用刚才重启，把这一步打断了。先看项目里已经有的文件，把这一步剩下的事做完（没跑完的命令重新跑完），做完回复一行 STEP_RESULT: done`);
      await card.getByRole("button", { name: "发送", exact: true }).click();
      await expect.poll(async () => (await detailOf(ctx, found.task.id)).steps.find((s) => s.id === stopped.id)?.status, { timeout: 20000 }).toBe("running");
      const since = Date.now() - 120000;
      let received = false;
      for (let i = 0; i < 40 && !received; i++) {
        received = readSessionUsers(stopped.session_id, since, [marker])?.found?.[marker]?.user ? true : false;
        if (!received) await ctx.app.sleep(1500);
      }
      if (!received) throw new Error(`原来那个步骤会话的落盘里没有找到推进的那句话（${marker}）：推进没有接着原来的会话`);
      const mid = await detailOf(ctx, found.task.id);
      if (mid.steps.find((s) => s.id === stopped.id)?.session_id !== stopped.session_id) throw new Error("推进之后步骤换了会话");
      if (!mid.events.some((e) => e.kind === "step_advanced")) throw new Error(`时间线没有记下推进：${timeline(mid)}`);

      const { detail, timedOut } = await waitTask(ctx, found.task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 1200000, stepMs: 4000 });
      if (timedOut) throw new Error(`推进后 20 分钟任务还没结束（状态 ${detail.task.status}）：${timeline(detail)}`);
      if (detail.task.status !== "done") throw new Error(`任务没有完成（状态 ${detail.task.status}）：${timeline(detail)}`);
      if (detail.steps.some((s) => s.status === "interrupted")) throw new Error(`有步骤停在「已打断」：${detail.steps.map((s) => `${s.position}.${s.status}`).join("、")}`);
      // 两个文件都在项目里（执行者可能放在子目录里，往下找两层）。任务的项目范围里存的是路径。
      const root = found.task.project_scope?.[0] ?? null;
      const exists = (name) => {
        if (!root || !name) return false;
        const names = [path.join(root, name)];
        try {
          for (const e of fs.readdirSync(root, { withFileTypes: true })) if (e.isDirectory()) names.push(path.join(root, e.name, name));
        } catch {
          /* 目录读不到：下面按不在算 */
        }
        return names.some((n) => fs.existsSync(n));
      };
      const start = tag ? exists(`on6-start-${tag}.txt`) : null;
      const done = tag ? exists(`on6-done-${tag}.txt`) : null;
      if (start === false || done === false) throw new Error(`文件没都写出来：on6-start ${start}，on6-done ${done}（项目 ${root}）`);
      await selectTask(ctx, found.task.id);
      await ctx.shot("ON6b-推进后任务做完");
      return {
        任务: found.task.id.slice(0, 8),
        重启后: `${stopped.position}.${stopped.title}：已打断，30 秒内没有变化`,
        推进的话: `${marker}：…`,
        接着原来的会话: received,
        步骤: detail.steps.map((s) => `${s.position}.${s.title}:${s.status}`),
        任务结束状态: detail.task.status,
        文件: start === null ? "（目标里没读到记号，没核对）" : `on6-start ${start}，on6-done ${done}`,
      };
    },
  },
];
