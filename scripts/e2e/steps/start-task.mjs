/**
 * 功能脚本：发起任务。
 *
 * 只放「怎么做一件事」和落点校验：从指挥台的「会话」页签一句话发起任务（真人路径：左栏「新建任务」→ 新会话页的输入框里
 * 打字 → 回车），发完落在这个任务的「会话」页签上。场景自己的断言（任务目标是哪一句、会话上方有没有飘着的按钮……）
 * 写在场景脚本里。经看板表单发起的仍在 `blocks/command-center.mjs` 的 `createTask`，等改到那几个场景时再抽过来。
 *
 * 从 `blocks/seventh-feedback.mjs` 抽出来的；那边把 `startFromConversation` 原样再导出，老的场景脚本不用改。
 */
import { expect } from "../lib-pw.mjs";
import { rememberGlobalChatModel } from "../blocks/common-v0100.mjs";
import { chatView, listTasks, newTaskButton, nonce, openCommand, rememberLastSelection, starter, starterInput, startPage } from "../blocks/command-center.mjs";
import { leadConv } from "./lead-plan.mjs";

/** 发起页右下角的模型菜单（常规会话页的那一个）：触发件的 title 是当前模型，选项的 title 是「服务商/模型名」。 */
const starterModelTrigger = (ctx) => starter(ctx).locator("[data-model-trigger]");
const starterModelMenu = (ctx) => starter(ctx).locator("[data-model-menu]");

/**
 * 打字之前先确认发起页用的分派模型是 flash（测试一律用 flash；建完任务再查，模型已经被调用过了）。
 * 发起页是常规新会话页：右下角的模型菜单就是分派模型。当前不是 flash 就在这里换成候选里的 flash；
 * 候选里也没有就如实跳过。发起页还没发过话，这里换模型改的是全局默认聊天模型：换之前记下来，ccRestore 收尾切回。
 * 建完任务产品会把这一组记成「上次选的」：所以也先把它记下来，收尾时写回（rememberLastSelection）。
 */
async function ensureStarterUsesFlash(ctx) {
  await rememberLastSelection(ctx);
  const trigger = starterModelTrigger(ctx);
  await expect(trigger).toBeVisible({ timeout: 20000 });
  const shown = (await trigger.getAttribute("title")) || "";
  if (/flash/i.test(shown)) return shown;
  await trigger.click();
  // 菜单是弹出层：点到它画出来再数选项（刚点完就数会数成 0）。
  await expect(starterModelMenu(ctx)).toBeVisible({ timeout: 5000 });
  const flash = starterModelMenu(ctx).locator("button[title*='flash' i]");
  if (!(await flash.count())) {
    await trigger.click();
    ctx.skip(`发起页当前的分派模型是「${shown}」，候选里也没有 flash——先把聊天页的模型换成 flash 再跑`);
  }
  await rememberGlobalChatModel(ctx, shown);
  await flash.first().click();
  await expect(trigger).toHaveAttribute("title", /flash/i, { timeout: 5000 });
  return (await trigger.getAttribute("title")) || "";
}

/**
 * 在发起页的「执行设置」里选「分步指定执行者」（审批方式右边那枚胶囊）。
 * 按钮恒显示「执行设置」不带后缀（选了什么看 data-executor-mode），选完「方案出来后直接开始执行」灰着；
 * 弹层按 Esc 收起。
 */
async function pickPerStepOnStarter(ctx) {
  const chip = starter(ctx).locator("[data-execution-settings-chip]");
  await expect(chip).toBeVisible({ timeout: 10000 });
  await chip.click();
  // 弹层画在页面顶层的传送门里，不在发起页自己的范围里
  const popover = ctx.page.locator("[data-execution-settings-popover]");
  await expect(popover).toBeVisible({ timeout: 5000 });
  await popover.locator('[data-executor-mode="per_step"]').click();
  await expect(chip).toHaveAttribute("data-executor-mode", "per_step", { timeout: 5000 });
  await expect(popover.getByRole("checkbox", { name: /方案出来后直接开始执行/ })).toBeDisabled();
  await ctx.page.keyboard.press("Escape");
  await expect(popover).toBeHidden({ timeout: 5000 });
}

/**
 * 在会话里一句话发起任务（真人路径：左栏「新建任务」→ 新会话页的输入框里打字 → 回车）。返回新任务。
 * 打字之前先把发起页的分派模型换成 flash（测试一律用 flash）；刚建完顺手核对会话上方没有飘着的按钮。
 * 建完把任务号记在 `ctx.state.sfTaskId`（等主智能体回答的功能脚本用它盯着这一轮有没有正常收场）。
 * `picks.perStep`：打字之前先在「执行设置」里选「分步指定执行者」。
 */
export async function startFromConversation(ctx, goal, { perStep = false } = {}) {
  await openCommand(ctx);
  const before = new Set((await listTasks(ctx)).map((t) => t.id));
  await newTaskButton(ctx).click();
  await expect(startPage(ctx)).toBeVisible({ timeout: 8000 });
  await ensureStarterUsesFlash(ctx);
  if (perStep) await pickPerStepOnStarter(ctx);
  const input = starterInput(ctx);
  await expect(input).toBeEditable({ timeout: 15000 });
  await input.fill(goal);
  const send = starter(ctx).getByRole("button", { name: /^(发送|Send)$/ });
  await expect(send).toBeEnabled({ timeout: 20000 });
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
    throw new Error(`一句话发起用的分派模型是 ${model}，不是 flash——发起页模型菜单里选的不是 flash，先在聊天页把模型换成 flash 再跑`);
  }
  (ctx.state.ccTasks ??= []).push(task.id);
  ctx.state.sfTaskId = task.id;
  // 发完落到新任务的「会话」页签上（会话页是主智能体的会话）。
  await expect(chatView(ctx, task.id)).toBeVisible({ timeout: 20000 });
  await expect(leadConv(ctx)).toBeVisible({ timeout: 30000 });
  await expect(leadConv(ctx).locator("textarea").first()).toBeVisible({ timeout: 30000 });
  // 刚建完（主智能体还没回答）：会话里没有飘着的「不填验收标准」。
  // 数的是会话页签里带这几个字的文字，提问卡里的选项不算（主智能体问的时候选项里有「不填验收标准，直接出方案」）。
  const stray = await chatView(ctx, task.id).evaluate((root) => {
    const needle = "不填验收标准";
    return [...root.querySelectorAll("*")].filter(
      (el) =>
        !el.closest('[aria-labelledby^="interaction-"]') &&
        [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && (n.textContent || "").includes(needle)),
    ).length;
  });
  if (stray) throw new Error(`任务刚建完，会话页签里有 ${stray} 处写着「不填验收标准」（飘着的按钮又回来了）`);
  await ctx.shot(`SF-刚发起-会话上方没有飘着的按钮-${nonce()}`);
  return task;
}
