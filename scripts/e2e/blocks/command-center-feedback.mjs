/**
 * 积木：v0.10.0 公司实测反馈轮 · 第一、二批（FB-1 ~ FB-7，2026-11-30）。
 * 对应 docs/v0.10.0/需求2-任务指挥台/tests/06-测试清单.md §九、§十 与
 * docs/v0.10.0/需求4-流式输出阶段用户消息消失/tests/06-测试清单.md：
 *
 * - FB-1（不需要模型）= CC-F1：点「新建任务」后，点列表里刚才那个任务回得去（第 5 条）。
 * - FB-2（要模型）= CC-F2 + CU-F7 + CC-G3：回合在后台跑时切换访问权限档位，回合不被打断（第 6 点裁决）；
 *   输出中切到管理页再回来，用户消息还在（需求4）。
 * - FB-3（要模型，经界面建真实任务）= CM-F1 + CC-G1：任务步骤在跑时切档位，步骤不被打断、任务正常完成；
 *   步骤会话首轮直接进去就看得到派发的那句话。
 * - FB-4（要模型）= CC-G4：不切页，输出中再发一条，两条消息都一直在。
 * - FB-5（要模型，经界面建真实任务）= CC-H1：勾「方案出来后直接开始执行」建任务，不停下来等确认（第 1 条）。
 * - FB-6（不需要模型）= CC-H3：新建表单的智能体下拉里，不能选的那几项名字后面写明原因（第 2 条）。
 * - FB-7（不需要模型）= CC-H4：进指挥台落在哪——需要你处理的 → 上次看过的 → 最近有动静的（第 11 条，用户裁决「甲」）。
 *
 * 纪律同 command-center.mjs：只走用户能走的路，CDP 只调读命令。测试建的任务、会话、一次性项目都留着
 * （运行器加 --keep）。会切换访问权限档位的积木把运行前的档位记进 ctx.state.accessRestore，restore 调回。
 */
import { expect } from "../lib-pw.mjs";
import { restoreAccessMode } from "../kit.mjs";
import { openManage, settleWorkspace } from "./common-v0100.mjs";
import {
  ENDED, LONG_COMMAND, ccPage, ccRestore, ccSessionsEntry, createTask, entryButton, enterStepSession, listTasks,
  newTaskButton, nonce, openCreateForm, prepareProjects, selectTask, taskDetail, taskRow, timeline, waitTask,
} from "./command-center.mjs";

/** 侧栏的会话行（标题带完整标题提示的那一类）。 */
const sideRows = (app) => app.sidebar().locator("button.flex-col.items-start").filter({ has: app.page.locator("span.truncate[title]") });
/** 正文里含某段文字的用户气泡个数（已提交的与流式中的都算——两者都带 data-user-message）。 */
const userBubblesWith = (ctx, text) => ctx.page.locator('[data-user-message="true"]').filter({ hasText: text }).count();
/** 正文全文（摘掉侧栏、指挥台页与输入框，空白折叠）。 */
const mainText = (ctx) =>
  ctx.page.evaluate(() => {
    const clone = document.body.cloneNode(true);
    clone.querySelectorAll(".chat-sidebar, [data-page='command-center'], textarea").forEach((n) => n.remove());
    return (clone.textContent || "").replace(/\s+/g, " ");
  });
const FB_PROMPT = (tag, upto) => `不要调用任何工具。先原样输出这一行：${tag}。然后从 1 数到 ${upto}，每行一个数字，只输出数字。`;
/** 正文里出现过「upto」这个数（前面是行首或空白、后面不是数字）：回复数到了头，没有被截断。
 *  正文全文是各段文字直接拼起来的，数字后面可能紧贴着「复制」这类界面文字，所以后面不能要求空白。 */
const countedTo = (text, upto) => new RegExp(`(^|\\s)${upto}(?!\\d)`).test(text);
/** 轮询到条件为真（最多 timeout 毫秒），返回最后一次读到的值——刚切到会话页那一瞬间流式界面
 *  还没画出来，不能只看一眼就下结论。 */
const waitUntil = async (read, timeout, stepMs = 500) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (value || Date.now() > deadline) return value;
    await new Promise((r) => setTimeout(r, stepMs));
  }
};

/**
 * 在新对话页（没有回合在跑、档位触发钮可点）切到另一档。运行前的档位记进 ctx.state.accessRestore
 * （积木的 restore 会调回）。目标档优先不弹审批、不禁工具的，免得影响后面的回合。
 */
async function switchTierFromIdlePage(ctx) {
  const { app } = ctx;
  await app.newConversation();
  const access = await app.accessMode();
  if (!access.switchable) ctx.skip(`当前智能体不支持切换访问权限档位（触发钮：${access.label || "找不到"}）`);
  const before = await app.readToolMode();
  if (before.provider !== "hub_tool_mode") ctx.skip(`当前智能体的权限档位不由 Hub 的工具模式提供（提供方：${before.provider ?? "无"}）`);
  await expect(app.page.locator('button[title="访问权限"]').first()).toBeEnabled({ timeout: 20000 });
  const current = (await app.accessMode()).label;
  const options = await app.accessModeOptions();
  const target = ["完全访问", "智能审批", "变更前审批", "只读模式"].find((c) => options.includes(c) && c !== current);
  if (!target) ctx.skip(`权限菜单里没有第二档可切（当前「${current}」，菜单：${options.join("、") || "读不到"}）`);
  ctx.state.accessRestore = { fromLabel: current, fromMode: before.mode, fromEffective: before.effective, fromToolApproval: before.toolApproval };
  const r = await app.setAccessMode(target);
  return { from: r.before, to: r.after };
}

export const commandCenterFeedbackCases = [
  {
    id: "FB-1",
    name: "点「新建任务」后，点列表里刚才那个任务回得去；取消新建也回到它",
    feature: "新建任务表单 / 任务列表（公司实测反馈第 5 条）",
    steps: "进指挥台 → 点列表里第一个任务 → 点「新建任务」 → 再点列表里刚才那个任务 → 再点「新建任务」 → 点「取消」",
    expect: "表单收起，右栏是那个任务的详情（两次都是）；表单打开时列表里它仍是选中的",
    needs: "none",
    run: async (ctx) => {
      const tasks = await listTasks(ctx);
      if (!tasks.length) ctx.skip("档案里没有任务，没法点");
      const id = tasks[0].id;
      await selectTask(ctx, id);
      await expect(taskDetail(ctx, id)).toBeVisible({ timeout: 10000 });

      // 照真人那样直接点左栏的「新建任务」（不经 openCreateForm——它会先绕去会话工作区再回来，
      // 指挥台页重挂载、选中态清零，测的就不是「同一个页面里点了新建再点回去」）。
      await newTaskButton(ctx).click();
      await expect(ctx.page.locator("#command-center-create-goal")).toBeVisible({ timeout: 8000 });
      await expect(taskDetail(ctx, id)).toHaveCount(0);
      await expect(taskRow(ctx, id)).toHaveAttribute("data-selected", "true");
      await taskRow(ctx, id).click();
      await expect(ctx.page.locator("#command-center-create-goal")).toHaveCount(0, { timeout: 5000 });
      await expect(taskDetail(ctx, id)).toBeVisible({ timeout: 5000 });
      await ctx.shot("FB1-点原任务后回到详情");

      await newTaskButton(ctx).click();
      await expect(ctx.page.locator("#command-center-create-goal")).toBeVisible({ timeout: 8000 });
      await ccPage(ctx).getByRole("button", { name: /^(取消|Cancel)$/ }).click();
      await expect(ctx.page.locator("#command-center-create-goal")).toHaveCount(0, { timeout: 5000 });
      await expect(taskDetail(ctx, id)).toBeVisible({ timeout: 5000 });
      return { 任务: id.slice(0, 8), 点原任务后: "回到详情", 取消新建后: "回到详情" };
    },
  },
  {
    id: "FB-2",
    name: "回合在后台跑时切换访问权限档位：回合不被打断、回复完整；输出中切到管理页再回来，用户消息还在",
    feature: "访问权限档位 / 会话页重挂载对账（第 6 点裁决、需求4 CC-G3）",
    steps: "新对话发一条慢消息（数到 900）→ 回合进行中点「新对话」切走 → 在新对话页切到另一档 → 回到那个会话 → 等回合结束 → 再发一条慢消息 → 输出中点「管理」再返回工作区 → 等回合结束",
    expect: "切档位前回合在跑；回到会话时回合还在进行（或已经完整结束），回复数到了 900，第一条消息的气泡在；第二轮切页前回合在跑，切页回来后第二条消息的气泡还在、回合正常结束，不刷新也在；两条消息各只有一个气泡",
    needs: "model",
    timeoutMs: 600000,
    restore: restoreAccessMode,
    run: async (ctx) => {
      const { app, page } = ctx;
      await app.ensureWorkspace();
      await app.closeGuideCards();
      const tag1 = `FB2A-${nonce()}`;
      const tag2 = `FB2B-${nonce()}`;
      // 数到 900：flash 实测数到 500 只要 20 秒左右，切档位那几步走完回合可能已经结束了，就测不到「不打断」
      const UPTO = 900;
      await app.newConversation();
      await app.send(FB_PROMPT(tag1, UPTO));
      if (!(await app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
      await app.waitSessionResolved();
      const head = await app.sessionHeader();
      if (!head?.id) ctx.skip("读不到会话头，没法校验落点");
      // 刚发消息的会话排在列表第一行
      const row = sideRows(app).first();
      const runningBeforeSwitch = Boolean(await waitUntil(() => app.turnActive(), 5000, 250));
      await ctx.shot("FB2-第一轮进行中");

      // 回合在后台跑：在新对话页切档位（第 6 点裁决：不应该打断正在跑的回合）
      const tier = await switchTierFromIdlePage(ctx);
      await row.click();
      await expect.poll(async () => (await app.sessionHeader())?.id, { timeout: 10000 }).toBe(head.id);
      const runningOnReturn = Boolean(await waitUntil(() => app.turnActive(), 10000, 250));
      const bubblesOnReturn = await userBubblesWith(ctx, tag1);
      await ctx.shot("FB2-切档位后回到会话");
      const turn1 = await app.waitTurn({ budgetMs: 300000 });
      const text1 = await mainText(ctx);
      if (!turn1.done) throw new Error("切档位之后，第一轮 300 秒内没有结束");
      if (!text1.includes(tag1)) throw new Error("切档位之后，第一轮的用户消息不见了");
      if (!countedTo(text1, UPTO)) throw new Error(`切档位之后第一轮的回复不完整（没有数到 ${UPTO}）——回合可能被打断：${text1.slice(-160)}`);

      // 第二轮：输出中切到管理页再回来（CC-G3）
      await app.send(FB_PROMPT(tag2, UPTO));
      if (!(await app.awaitTurnStart(30000))) ctx.skip("模型不可用：第二轮 30 秒内未启动");
      const runningBeforeLeave = Boolean(await waitUntil(() => app.turnActive(), 5000, 250));
      await openManage(ctx);
      await page.waitForTimeout(1500);
      // 管理页没有输入框、也没有档位触发钮：回会话工作区（settled：输入框可见）
      await settleWorkspace(ctx);
      if ((await app.sessionHeader())?.id !== head.id) {
        await row.click();
        await expect.poll(async () => (await app.sessionHeader())?.id, { timeout: 10000 }).toBe(head.id);
      }
      const runningMid = Boolean(await waitUntil(() => app.turnActive(), 10000, 250));
      const bubblesMid = await userBubblesWith(ctx, tag2);
      await ctx.shot("FB2-切页回来后消息还在");
      const turn2 = await app.waitTurn({ budgetMs: 300000 });
      const bubbles1 = await userBubblesWith(ctx, tag1);
      const bubbles2 = await userBubblesWith(ctx, tag2);
      const text2 = await mainText(ctx);
      if (!turn2.done) throw new Error("切页回来之后，第二轮 300 秒内没有结束");
      if (!runningBeforeSwitch || !runningBeforeLeave) {
        throw new Error(`前提不成立（切档位前回合在跑：${runningBeforeSwitch}；切页前回合在跑：${runningBeforeLeave}）——那一刻回合已经不在进行，没测到「不打断」；把慢消息加长再试`);
      }
      if (bubblesOnReturn !== 1) throw new Error(`切档位回到会话时，含第一条消息的用户气泡有 ${bubblesOnReturn} 个（应为 1）`);
      if (bubblesMid !== 1) throw new Error(`切页回来那一刻，含第二条消息的用户气泡有 ${bubblesMid} 个（应为 1）`);
      if (bubbles1 !== 1 || bubbles2 !== 1) throw new Error(`回合结束后用户气泡数不对：第一条 ${bubbles1} 个、第二条 ${bubbles2} 个（各应为 1）`);
      if (!countedTo(text2, UPTO)) throw new Error(`第二轮的回复不完整（没有数到 ${UPTO}）`);
      return {
        档位: tier,
        切档位前回合在跑: runningBeforeSwitch,
        切档位后回来时回合还在跑: runningOnReturn,
        切档位后回来时第一条消息的气泡数: bubblesOnReturn,
        切页前回合在跑: runningBeforeLeave,
        切页回来时回合还在跑: runningMid,
        切页回来时第二条消息的气泡数: bubblesMid,
        结束后气泡数: { 第一条: bubbles1, 第二条: bubbles2 },
        两轮耗时毫秒: { 第一轮: turn1.ms, 第二轮: turn2.ms },
      };
    },
  },
  {
    id: "FB-3",
    name: "任务步骤在跑时切换访问权限档位：步骤不被打断、任务正常完成；步骤会话首轮直接进去就看得到派发的那句话",
    feature: "任务指挥台 / 访问权限档位 / 步骤会话（第 9 条推进报错的触发入口、需求4 CC-G1）",
    steps: "经界面建任务并开始执行（目标：先等一条长命令，再建一个文件）→ 一步开始执行后立刻点「进入会话」 → 点「新对话」切走 → 切到另一档 → 再进这个步骤的会话 → 等这一步结束 → 等任务完成",
    expect: "进会话时这一步的回合在跑，正文里就有派发的那条消息；切档位再回来时这一步的回合还在进行，随后正常结束；任务完成，没有步骤被标「已打断」「疑似卡住」，时间线没有「被中止」",
    needs: "model",
    timeoutMs: 900000,
    restore: restoreAccessMode,
    run: async (ctx) => {
      const { app } = ctx;
      await app.ensureWorkspace();
      const [proj] = await prepareProjects(ctx, "e2e-fb3-");
      const goal = `按顺序做两件事，只做这两件：1）运行命令 ${LONG_COMMAND}，等它结束；2）在项目根目录新建文件 fb-note.txt，写入一行 done。`;
      const task = await createTask(ctx, { goal, scope: [proj.name], tier: "全托管", start: true });
      const first = await waitTask(
        ctx,
        task.id,
        (d) => d.steps.some((s) => s.status === "running" && s.session_id),
        { budgetMs: 300000, stepMs: 500 },
      );
      const step = first.detail.steps.find((s) => s.status === "running" && s.session_id);
      if (!step) ctx.skip(`没有步骤进入执行（任务状态 ${first.detail.task.status}）：${timeline(first.detail)}`);
      const headOfInstruction = (step.instruction || "").trim().split("\n")[0].slice(0, 12);

      // CC-G1：这一步正在输出，直接进去（刚进会话页流式界面要一两秒才画出来，等它）
      await enterStepSession(ctx, step);
      const runningOnEnter = Boolean(await waitUntil(() => app.turnActive(), 20000));
      const sawDispatch = Boolean(await waitUntil(async () => (await userBubblesWith(ctx, headOfInstruction)) >= 1, 20000));
      const bubblesOnEnter = await userBubblesWith(ctx, headOfInstruction);
      await ctx.shot("FB3-步骤会话首轮流式中");
      if (!runningOnEnter) ctx.skip("进会话的时候这一步的回合已经结束了——没赶上流式期间，换更长的命令再试");

      // CM-F1：回合在后台跑，在新对话页切档位，再回来
      const tier = await switchTierFromIdlePage(ctx);
      await enterStepSession(ctx, step);
      const runningOnReturn = Boolean(await waitUntil(() => app.turnActive(), 20000));
      await ctx.shot("FB3-切档位后回到步骤会话");
      const turn = await app.waitTurn({ budgetMs: 400000 });
      if (!turn.done) throw new Error("切档位之后，这一步的回合 400 秒内没有结束");
      const bubblesAfterTurn = await userBubblesWith(ctx, headOfInstruction);
      if (!sawDispatch) throw new Error(`步骤会话正在输出，等了 20 秒正文里也没有派发的那条消息（指令开头「${headOfInstruction}」）`);
      if (!runningOnReturn) throw new Error("前提不成立：切档位再回到步骤会话时，这一步的回合已经结束了（没测到「不打断」）");
      if (bubblesAfterTurn < 1) throw new Error("这一步的回合结束后，派发的那条消息不见了（没有刷新）");

      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 600000 });
      if (end.detail.task.status !== "done") throw new Error(`切档位之后任务没有完成（状态 ${end.detail.task.status}）：${timeline(end.detail)}`);
      const bad = end.detail.events.filter((e) => ["step_interrupted", "step_stuck", "step_failed", "step_blocked"].includes(e.kind));
      if (bad.length) throw new Error(`切档位之后有步骤出事：${bad.map((e) => e.text).join(" | ")}`);
      await ctx.shot("FB3-任务完成");
      return {
        任务: task.id.slice(0, 8),
        档位: tier,
        进会话时回合在跑: runningOnEnter,
        进会话时派发消息的气泡数: bubblesOnEnter,
        切档位后回来时回合还在跑: runningOnReturn,
        回合结束后派发消息的气泡数: bubblesAfterTurn,
        任务结束状态: end.detail.task.status,
        步骤: end.detail.steps.map((s) => `${s.title}:${s.status}`),
      };
    },
  },
  {
    id: "FB-4",
    name: "不切页：输出中再发一条（排到后面）——两条消息都一直在",
    feature: "会话页 / 待发送区（需求4 CC-G4）",
    steps: "新对话发一条慢消息（甲）→ 回合进行中在输入框再发一条（乙，进待发送区）→ 等甲的回合结束、乙自动发出 → 看一眼正文 → 等全部结束",
    expect: "甲的回合进行中甲的气泡在；乙进了待发送区；乙发出后甲、乙各只有一个气泡；全部结束后仍是各一个，不刷新也在",
    needs: "model",
    timeoutMs: 600000,
    run: async (ctx) => {
      const { app } = ctx;
      await app.ensureWorkspace();
      await app.closeGuideCards();
      const tagA = `FB4A-${nonce()}`;
      const tagB = `FB4B-${nonce()}`;
      await app.newConversation();
      await app.send(FB_PROMPT(tagA, 500));
      if (!(await app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
      const aLive = await userBubblesWith(ctx, tagA);
      // 流式中回车 = 暂存。先把字打进输入框并确认它在（回合刚起头时输入框焦点可能还没落稳，
      // 字没进去就按回车等于按了个空——那是用例自己的问题，不能算到产品头上），再按回车。
      const promptB = FB_PROMPT(tagB, 300);
      await waitUntil(async () => {
        await app.type(promptB);
        return (await app.composer().inputValue()).includes(tagB);
      }, 10000);
      const typed = await app.composer().inputValue();
      if (!typed.includes(tagB)) throw new Error(`乙没有打进输入框（输入框里是「${typed.slice(0, 40)}」）——用例没能发出乙`);
      await app.composer().press("Enter");
      const stagedCount = await waitUntil(async () => (await app.stagedGrips().count()) >= 1, 10000);
      const staged = await app.stagedTexts();
      await ctx.shot("FB4-乙进待发送区");
      if (!stagedCount) ctx.skip("按回车的时候甲的回合已经结束了，乙被当成新消息直接发出去——没测到「输出中暂存」");
      // 甲的回合结束后乙自动发出：等乙的用户气泡出现在正文里（已提交），不用 waitTurn——它会把乙的回合也一起等完
      const delivered = await waitUntil(async () => (await userBubblesWith(ctx, tagB)) >= 1, 240000, 700);
      if (!delivered) throw new Error("甲的回合结束后 240 秒内乙都没有发出去（正文里没有乙的用户气泡）");
      const midA = await userBubblesWith(ctx, tagA);
      const midB = await userBubblesWith(ctx, tagB);
      const midRunning = await app.turnActive();
      await ctx.shot("FB4-乙已发出");
      await app.waitIdle(4000, 240000);
      const endA = await userBubblesWith(ctx, tagA);
      const endB = await userBubblesWith(ctx, tagB);
      const text = await mainText(ctx);
      if (aLive !== 1) throw new Error(`甲的回合进行中，甲的气泡有 ${aLive} 个（应为 1）`);
      if (!staged.some((s) => s.includes(tagB))) throw new Error(`乙没有进待发送区（暂存区：${JSON.stringify(staged)}）`);
      if (midA !== 1 || midB !== 1) throw new Error(`乙发出后：甲 ${midA} 个、乙 ${midB} 个（各应为 1）`);
      if (endA !== 1 || endB !== 1) throw new Error(`全部结束后：甲 ${endA} 个、乙 ${endB} 个（各应为 1）`);
      if (!countedTo(text, 300)) throw new Error("乙的回复不完整（没有数到 300）——乙可能没有被回答");
      return { 甲进行中气泡数: aLive, 乙进了待发送区: true, 乙发出后: { 甲: midA, 乙: midB, 乙的回合还在跑: midRunning }, 结束后: { 甲: endA, 乙: endB } };
    },
  },
  {
    id: "FB-5",
    name: "勾「方案出来后直接开始执行」建任务：方案一出来步骤就开始跑，不停下来等确认",
    feature: "新建任务表单 / 方案确认（公司实测反馈第 1 条，CC-H1）",
    steps: "新建任务：填目标、选一次性项目、勾「方案出来后直接开始执行」→ 点「开始任务」→ 从提交起盯着右栏 → 等方案出来、有步骤开始执行 → 等任务结束",
    expect: "读回的任务带「自动执行」；从提交到步骤开跑，右栏一次都没出现「分派方案」确认面板；有步骤在执行时任务不在「待确认方案」，右栏是步骤卡片；任务最后完成",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      const [proj] = await prepareProjects(ctx, "e2e-fb5-");
      // 从填表单起就盯着右栏：「分派方案」确认面板只要出现过（停着等人点就会一直在）就记下它的任务号。
      const confirmSeen = new Set();
      let watching = true;
      const watch = (async () => {
        while (watching) {
          const ids = await ccPage(ctx)
            .locator("section[data-plan-confirm]")
            .evaluateAll((els) => els.map((e) => e.getAttribute("data-plan-confirm")))
            .catch(() => []);
          for (const id of ids) confirmSeen.add(id);
          await new Promise((r) => setTimeout(r, 250));
        }
      })();
      let task;
      try {
        task = await createTask(ctx, {
          goal: "只做一件事：在项目根目录新建文件 fb5-note.txt，写入一行 done。",
          scope: [proj.name],
          tier: "全托管",
          autoRun: true,
        });
      } catch (e) {
        // 建任务这一步就出错也要把盯着的循环收掉，不然它一直跑到用例结束之后
        watching = false;
        await watch;
        throw e;
      }
      const started = await waitTask(
        ctx,
        task.id,
        (d) => d.steps.some((s) => ["running", "completed"].includes(s.status)),
        { budgetMs: 300000, stepMs: 500 },
      );
      const statusWhenRunning = started.detail.task.status;
      const panelCount = await ccPage(ctx).locator(`section[data-plan-confirm="${task.id}"]`).count();
      const cardCount = await ccPage(ctx).locator(`main li[data-step-id^="${task.id}-s"]`).count();
      await ctx.shot("FB5-方案出来直接开跑");
      watching = false;
      await watch;
      if (confirmSeen.has(task.id)) throw new Error("勾了「自动执行」，右栏还是出现过「分派方案」确认面板");
      if (panelCount) throw new Error("有步骤在执行的时候，右栏还画着「分派方案」确认面板");
      if (statusWhenRunning === "confirming") throw new Error(`勾了「自动执行」，有步骤在执行时任务却停在「待确认方案」：${timeline(started.detail)}`);
      if (!cardCount) throw new Error("有步骤在执行的时候，右栏里没有步骤卡片");

      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 600000 });
      if (end.detail.task.status !== "done") throw new Error(`任务没有完成（状态 ${end.detail.task.status}）：${timeline(end.detail)}`);
      await ctx.shot("FB5-任务完成");
      return {
        任务: task.id.slice(0, 8),
        自动执行: task.auto_run,
        确认面板出现过: confirmSeen.has(task.id),
        步骤开跑时的任务状态: statusWhenRunning,
        步骤开跑时右栏的步骤卡片数: cardCount,
        任务结束状态: end.detail.task.status,
        步骤: end.detail.steps.map((s) => `${s.title}:${s.status}`),
      };
    },
  },
  {
    id: "FB-6",
    name: "新建任务表单的智能体下拉：不能选的那几项名字后面写明原因，表单里没有单独的说明行",
    feature: "新建任务表单（公司实测反馈第 2 条，CC-H3）",
    steps: "进指挥台 → 点「新建任务」→ 等表单读完智能体清单 → 逐项读「分派智能体」「执行智能体」两个下拉 → 截图 → 点「取消」",
    expect: "不能选的项，名字后面是「（未安装）」或「（仅支持命令行）」；能选的项名字后面不带这些；表单里没有「X：尚未安装」这样的说明行",
    needs: "none",
    run: async (ctx) => {
      await openCreateForm(ctx);
      const dispatcher = ccPage(ctx).locator('select[aria-label="分派智能体"], select[aria-label="Dispatcher agent"]');
      const executor = ctx.page.locator("#command-center-create-executor");
      // 智能体清单没读到之前两个下拉是禁用的。
      await expect(dispatcher).toBeEnabled({ timeout: 20000 });
      await expect(executor).toBeEnabled({ timeout: 20000 });
      const optionsOf = (select) =>
        select.locator("option").evaluateAll((os) => os.map((o) => ({ label: (o.textContent || "").trim(), disabled: o.disabled })));
      const groups = [["分派智能体", await optionsOf(dispatcher)], ["执行智能体", await optionsOf(executor)]];
      const REASON = /（未安装）|（仅支持命令行）|\(not installed\)|\(command line only\)/i;
      const unusable = [];
      for (const [name, options] of groups) {
        if (!options.length) throw new Error(`「${name}」下拉里一项都没有`);
        for (const option of options) {
          if (option.disabled && !REASON.test(option.label)) {
            throw new Error(`「${name}」里「${option.label}」不能选，名字后面却没写原因`);
          }
          if (!option.disabled && REASON.test(option.label)) {
            throw new Error(`「${name}」里「${option.label}」写着不能用的原因，却是能选的`);
          }
          if (option.disabled && !unusable.includes(option.label)) unusable.push(option.label);
        }
      }
      const notices = await ccPage(ctx).getByText(/尚未安装|not installed yet|command-line only, so it can't be used/).count();
      await ctx.shot("FB6-新建表单的智能体下拉");
      await ccPage(ctx).getByRole("button", { name: /^(取消|Cancel)$/ }).click();
      await expect(ctx.page.locator("#command-center-create-goal")).toHaveCount(0, { timeout: 5000 });
      if (notices) throw new Error(`表单里还有 ${notices} 处单独的「尚未安装」说明行`);
      if (!unusable.length) ctx.warn("这台机器上智能体都能用：「不能选的项带原因」这半没有可看的（只核对了没有说明行）");
      return {
        不能选的项: unusable,
        分派智能体: groups[0][1].map((o) => `${o.label}${o.disabled ? "［不能选］" : ""}`),
        执行智能体: groups[1][1].map((o) => `${o.label}${o.disabled ? "［不能选］" : ""}`),
      };
    },
  },
  {
    id: "FB-7",
    name: "进指挥台落在哪：有需要你处理的任务落它；没有就落上次看过的；都没看过落最近有动静的",
    feature: "左栏入口 / 指挥台默认落点（公司实测反馈第 11 条，CC-H4）",
    steps: "进指挥台 → 问后端「哪些任务需要你处理」→ 点列表里一个任务 → 点左栏「会话工作区」→ 点左栏「任务指挥台」→ 看右栏是谁；档案里没有需要你处理的任务时，再整页刷新后点「任务指挥台」看落在哪",
    expect: "有需要你处理的任务 → 落第一个；没有 → 落在刚才点过的那个任务；刷新之后（这次运行还没看过任何任务）→ 落在最近有动静的那个任务；右栏都是任务详情，不是「从左侧选择一个任务」",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      await enterCommandViaSidebar(ctx);
      const attention = (await ctx.app.invoke("command_center_attention_tasks").catch(() => [])) ?? [];
      const tasks = await listTasks(ctx);
      if (!tasks.length) ctx.skip("档案里没有任务，没法看落点");
      const selectedId = async () =>
        ccPage(ctx).locator('nav[aria-label="任务列表"] button[data-task-id][data-selected="true"]').first().getAttribute("data-task-id");
      const expectLanding = async (id, what) => {
        await expect(taskDetail(ctx, id)).toBeVisible({ timeout: 10000 });
        await expect(taskRow(ctx, id)).toHaveAttribute("data-selected", "true");
        if ((await selectedId()) !== id) throw new Error(`${what}：列表里选中的是 ${await selectedId()}，应为 ${id}`);
        await expect(ccPage(ctx).getByText(/从左侧选择一个任务|Select a task from the left/)).toHaveCount(0);
      };

      // 1）点一个不需要你处理的任务（记住它），回会话工作区，再从左栏入口进来。
      //    挑最久没动静的那个（且不是最近有动静的那个）：这样「落上次看过的」和「落最近有动静的」落在不同任务上，两半分得开。
      const quiet = tasks.filter((t) => !attention.includes(t.id)).sort((a, b) => (a.updated_at ?? 0) - (b.updated_at ?? 0));
      const viewed = quiet.find((t) => t.id !== quiet[quiet.length - 1]?.id) ?? quiet[0] ?? null;
      if (viewed) {
        await taskRow(ctx, viewed.id).click();
        await expect(taskDetail(ctx, viewed.id)).toBeVisible({ timeout: 10000 });
      } else {
        ctx.warn(`不需要你处理的任务只有一个（或没有）：「上次看过」与「最近有动静」分不开`);
      }
      await ccSessionsEntry(ctx).click();
      await expect(ccPage(ctx)).toHaveCount(0, { timeout: 10000 });
      await settleWorkspace(ctx);
      await entryButton(ctx).click();
      await expect(ccPage(ctx)).toBeVisible({ timeout: 10000 });
      let viaAttention = null;
      let viaViewed = null;
      if (attention.length) {
        await expectLanding(attention[0], "从左栏入口进来");
        viaAttention = attention[0];
      } else if (viewed) {
        await expectLanding(viewed.id, "回工作区再从左栏入口进来");
        viaViewed = viewed.id;
      }
      await ctx.shot("FB7-从左栏入口进来落在哪");

      // 2）整页刷新 = 这次运行还没看过任何任务：没有需要你处理的任务时，落在最近有动静的那个上
      let viaLatest = null;
      if (attention.length) {
        ctx.warn(`档案里有 ${attention.length} 个需要你处理的任务：按裁决落在它上面——「上次看过的」「最近有动静的」两半在这个档案上看不到`);
      } else {
        await page.reload();
        await settleWorkspace(ctx);
        if (await ccPage(ctx).count()) {
          await ccSessionsEntry(ctx).click();
          await settleWorkspace(ctx);
        }
        await entryButton(ctx).click();
        await expect(ccPage(ctx)).toBeVisible({ timeout: 10000 });
        // 「最近有动静」以进页面那一刻的清单为准：有任务在后台跑的话它的 updated_at 会一直往前走，
        // 所以进来前、落定后各读一次清单，落的是这两次里最新的那一个都算对。
        const latestOf = (rows) => rows.reduce((a, b) => ((b.updated_at ?? 0) > (a.updated_at ?? 0) ? b : a));
        const latestBefore = latestOf(await listTasks(ctx));
        await expect
          .poll(async () => await selectedId(), { timeout: 10000 })
          .toBeTruthy();
        const landed = await selectedId();
        const latestAfter = latestOf(await listTasks(ctx));
        if (landed !== latestBefore.id && landed !== latestAfter.id) {
          throw new Error(`刷新后进来落在 ${landed}，最近有动静的是 ${latestBefore.id}（落定后是 ${latestAfter.id}）`);
        }
        await expectLanding(landed, "刷新后从左栏入口进来");
        viaLatest = landed;
        await ctx.shot("FB7-刷新后进来落在最近有动静的任务");
      }
      return {
        需要你处理的任务数: attention.length,
        落在需要你处理的任务: viaAttention?.slice(0, 8) ?? "（档案里没有需要你处理的任务）",
        落在上次看过的任务: viaViewed?.slice(0, 8) ?? "（没走到这一半）",
        刷新后落在最近有动静的任务: viaLatest?.slice(0, 8) ?? "（没走到这一半）",
      };
    },
  },
];

/** 经左栏入口进指挥台（真人进指挥台的那条路），不预设选中哪个任务。 */
async function enterCommandViaSidebar(ctx) {
  if (await ccPage(ctx).count()) await ccSessionsEntry(ctx).click({ timeout: 5000 }).catch(() => {});
  await settleWorkspace(ctx);
  await entryButton(ctx).click();
  await expect(ccPage(ctx)).toBeVisible({ timeout: 10000 });
}
