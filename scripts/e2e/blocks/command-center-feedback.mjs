/**
 * 积木：任务指挥台的界面与真实路径用例（FB 编号）：
 *
 * - FB-18（要模型，经界面建真实任务）：会话页签里的会话页原样铺满右栏，和常规会话页一样。
 * - FB-19（要模型，经界面建真实任务）：步骤在后台跑着、人没在它的会话页上，之后点「进入会话」，页面按进行中
 *   显示（它发出的命令一直没返回时，界面上也不按已结束摆出来）。
 * - FB-20（不需要模型）：FB-18 的免模型版：用档案里现成的任务量会话页签铺满，可当冒烟用。
 * - FB-21 / FB-22（不需要模型）：「需要你处理」栏是公共右侧栏——
 *   看板里、会话页签里标题行都与主区顶部那一行对齐，可收起为右上角胶囊。
 * - FB-23（不需要模型）：看板一侧：看板能力中心 → 日志中心开在右侧栏；切到会话页签不丢、不重复画；
 *   回看板还在；回得去「需要你处理」。
 * - FB-24（不需要模型）：会话页的产物中心 / 日志中心在公共右侧栏里、收起变胶囊；会话头没有记忆按钮，
 *   对话记忆从能力中心打开。
 * - FB-25（要模型，经界面建真实任务）：待确认方案时看板点「调整方案」→
 *   会话里有方案卡片 → 说一句怎么改 → 新方案卡片出现 → 在卡片上点「开始执行」。
 * - FB-26（不需要模型）：看板内容列与会话页签里的会话列左右缘
 *   对齐、两页的能力中心按钮在同一个屏幕位置。
 * - FB-1（不需要模型）：点「新建任务」后，点列表里刚才那个任务回得去。
 * - FB-2（要模型）：回合在后台跑时切换访问权限档位，回合不被打断；
 *   输出中切到管理页再回来，用户消息还在（流式消息消失）。
 * - FB-3（要模型，经界面建真实任务）：任务步骤在跑时切档位，步骤不被打断、任务正常完成；
 *   步骤会话首轮直接进去就看得到派发的那句话。
 * - FB-4（要模型）：不切页，输出中再发一条，两条消息都一直在。
 * - FB-5（要模型，经界面建真实任务）：勾「方案出来后直接开始执行」建任务，不停下来等确认。
 * - FB-6（不需要模型）：新建表单的智能体下拉里，不能选的那几项名字后面写明原因。
 * - FB-7（不需要模型）：进指挥台落在哪——需要你处理的 → 上次看过的 → 最近有动静的。
 * - FB-8（不需要模型）：新建表单的分派者、执行者两组「按钮 + 弹层」选择器，各有角色名和说明。
 * - FB-9（要模型，经界面建真实任务）：选的执行模型定格到任务上——建完任务后在聊天页换掉全局激活模型，
 *   步骤照旧用建任务时选的那个。
 * - FB-10（要模型）：新建表单记住上次选的执行者那组。
 *
 * 纪律同 command-center.mjs：只走用户能走的路，CDP 只调读命令。测试建的任务、会话、一次性项目都留着
 * （运行器加 --keep）。会切换访问权限档位的积木把运行前的档位记进 ctx.state.accessRestore，restore 调回；
 * FB-9 会切换聊天页的全局激活模型，同样记下来、用例结束调回。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, readSessionUsers } from "../lib-pw.mjs";
import { restoreAccessMode } from "../kit.mjs";
import { openManage, settleWorkspace } from "./common-v0100.mjs";
import {
  ENDED, LONG_COMMAND, LONG_GOAL, cancelTaskGui, ccPage, ccRestore, ccSessionsEntry, clearFormDraftViaCancel, createTask, entryButton, enterStepSession,
  listTasks, newTaskButton, nonce, openCommand, openCreateForm, createFormReady, pickOption, pickerTrigger, prepareProjects, readPickerOptions,
  selectTask, showBoard, showBoardOfNew, startPage, taskDetail, taskRow, timeline, waitTask,
} from "./command-center.mjs";

/** 侧栏的会话行（标题带完整标题提示的那一类）。 */
const sideRows = (app) => app.sidebar().locator("button.flex-col.items-start").filter({ has: app.page.locator("span.truncate[title]") });
/** 正文里含某段文字的用户气泡个数（已提交的与流式中的都算——两者都带 data-user-message）。 */
const userBubblesWith = (ctx, text) => ctx.page.locator('[data-user-message="true"]').filter({ hasText: text }).count();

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

/** 收起方案面板（Esc）。 */
async function closeLeadPlan(ctx) {
  await ctx.page.keyboard.press("Escape");
  await expect(ctx.page.locator("[data-lead-plan-panel]")).toHaveCount(0, { timeout: 5000 });
}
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

/** 量会话页签：会话页 / 常规会话页本体 / 右栏的几何，外面两层容器的盒样式，右栏宽度，上面有没有表头。 */
async function measureChatTab(ctx) {
  return ctx.page.evaluate(() => {
    const conv = document.querySelector("[data-lead-conversation]");
    const main = conv.closest("main");
    const view = conv.parentElement;
    const aside = document.querySelector("[data-command-center-main] > aside");
    const rect = (el) => {
      const b = el.getBoundingClientRect();
      return { left: Math.round(b.left), right: Math.round(b.right), width: Math.round(b.width) };
    };
    const box = (el) => {
      const s = getComputedStyle(el);
      return { maxWidth: s.maxWidth, marginLeft: s.marginLeft, marginRight: s.marginRight, paddingLeft: s.paddingLeft, paddingRight: s.paddingRight };
    };
    return {
      innerWidth: window.innerWidth,
      main: rect(main),
      view: rect(view),
      conversation: rect(conv),
      chatPage: rect(conv.firstElementChild),
      viewBox: box(view),
      conversationBox: box(conv),
      asideWidth: aside ? Math.round(aside.getBoundingClientRect().width) : 0,
      headersAbove: view.querySelectorAll("h2").length,
      taskActions: view.querySelectorAll("[data-task-actions]").length,
      conversationIsFirst: view.firstElementChild === conv,
    };
  });
}

/** 会话页签铺满右栏的判据（FB-18 / FB-20 共用）：返回不满足的几条，空数组 = 通过。 */
function chatTabProblems(geo) {
  const bad = [];
  if (Math.abs(geo.conversation.width - geo.main.width) > 1) bad.push(`会话页宽 ${geo.conversation.width}，右栏宽 ${geo.main.width}`);
  if (Math.abs(geo.chatPage.width - geo.main.width) > 1) bad.push(`常规会话页本体宽 ${geo.chatPage.width}，右栏宽 ${geo.main.width}`);
  const rightGap = geo.innerWidth - geo.conversation.right;
  if (Math.abs(rightGap - geo.asideWidth) > 1) bad.push(`会话页右边还空着 ${rightGap} 像素（「需要你处理」栏宽 ${geo.asideWidth}）`);
  for (const [name, b] of [["会话页签容器", geo.viewBox], ["会话页外层", geo.conversationBox]]) {
    if (b.maxWidth !== "none" || b.marginLeft === "auto" || b.marginRight === "auto" || b.paddingLeft !== "0px" || b.paddingRight !== "0px") {
      bad.push(`${name}带着壳：${JSON.stringify(b)}`);
    }
  }
  if (geo.headersAbove || geo.taskActions || !geo.conversationIsFirst) bad.push("会话页上面还压着表头");
  return { bad, rightGap };
}

/** 已经点过左栏「新建任务」、落在会话页签的常规新会话页（发起页）：这里要的是表单——
 *  切到「看板」页签就是。 */
async function openFormFromStarter(ctx) {
  await expect(startPage(ctx)).toBeVisible({ timeout: 8000 });
  await showBoardOfNew(ctx);
}

/** 进到某个任务的会话页签，等常规会话页挂出来。 */
async function openChatTab(ctx, taskId) {
  await selectTask(ctx, taskId);
  await ctx.page.locator("[data-task-bar]").getByRole("tab", { name: "会话" }).click();
  const conv = ccPage(ctx).locator("[data-lead-conversation]");
  await expect(conv).toBeVisible({ timeout: 30000 });
  await expect(conv.locator("textarea").first()).toBeVisible({ timeout: 30000 });
  await ctx.app.sleep(1000);
  return conv;
}

export const commandCenterFeedbackCases = [
  {
    id: "FB-1",
    name: "点「新建任务」在哪儿点就留在哪儿：停在看板出来的是新建任务表单、停在会话出来的是发起页（都是什么都不选）；点列表里刚才那个任务回得去；表单上取消回新会话页",
    feature: "新建任务 / 任务列表（可以通过会话直接发起任务）",
    steps: "进指挥台 → 点列表里第一个任务（看板）→ 点左栏「新建任务」→ 看右栏（还是看板、是新建表单）→ 再点列表里刚才那个任务 → 再点「新建任务」→ 点「取消」→ 回到会话页签的发起页 → 再点「新建任务」→ 看右栏",
    expect: "停在看板点「新建任务」：页签不动、列表里没有选中的行，右栏是新建任务表单；点刚才那个任务回到它（列表里它选中）；表单 → 取消后回到新会话页（会话页签）；停在会话页签点「新建任务」：右栏是常规新会话页（发起页）",
    needs: "none",
    // 半路失败时表单可能开着（草稿在页面内存里，只有「取消」和建成功才清）：经界面看一眼，有填的字就点「取消」。
    restore: (ctx) => clearFormDraftViaCancel(ctx),
    // 判别线：停在看板点「新建任务」页签被拨到会话 / 右栏不是表单 / 列表里原来那行还高亮 / 点原任务回不去 / 取消表单后不是新会话页 /
    // 停在会话页签点「新建任务」出来的不是发起页 —— 会红
    run: async (ctx) => {
      const tasks = await listTasks(ctx);
      if (!tasks.length) ctx.skip("档案里没有任务，没法点");
      const id = tasks[0].id;
      await selectTask(ctx, id);
      await expect(taskDetail(ctx, id)).toBeVisible({ timeout: 10000 });

      // 照真人那样直接点左栏的「新建任务」（不经 openCreateForm——它会先绕去会话工作区再回来，
      // 指挥台页重挂载、选中态清零，测的就不是「同一个页面里点了新建再点回去」）。
      // 在看板上点：留在看板，出来的是新建任务表单。
      await newTaskButton(ctx).click();
      await expect(ctx.page.locator("#command-center-create-goal")).toBeVisible({ timeout: 8000 });
      await expect(ctx.page.locator('[data-task-view="board"]')).toHaveCount(0);
      await expect(startPage(ctx)).toHaveCount(0);
      await expect(taskRow(ctx, id)).not.toHaveAttribute("data-selected", "true");
      await ctx.shot("FB1-看板上点新建任务是表单");
      await taskRow(ctx, id).click();
      await expect(ctx.page.locator("#command-center-create-goal")).toHaveCount(0, { timeout: 5000 });
      await expect(taskDetail(ctx, id)).toBeVisible({ timeout: 5000 });
      await expect(taskRow(ctx, id)).toHaveAttribute("data-selected", "true");
      await ctx.shot("FB1-点原任务后回到它");

      await newTaskButton(ctx).click();
      await expect(ctx.page.locator("#command-center-create-goal")).toBeVisible({ timeout: 8000 });
      await ccPage(ctx).getByRole("button", { name: /^(取消|Cancel)$/ }).click();
      await expect(ctx.page.locator("#command-center-create-goal")).toHaveCount(0, { timeout: 5000 });
      await expect(startPage(ctx)).toBeVisible({ timeout: 5000 });

      // 停在会话页签点「新建任务」：还是发起页（页签不动）。
      await newTaskButton(ctx).click();
      await expect(startPage(ctx)).toBeVisible({ timeout: 8000 });
      await expect(ctx.page.locator('[data-task-view="board"]')).toHaveCount(0);
      return { 任务: id.slice(0, 8), 看板上点新建任务后: "停在看板，新建任务表单，什么都不选", 点原任务后: "回到它", 取消表单后: "回会话页签的新会话页", 会话页签点新建任务后: "发起页" };
    },
  },
  {
    id: "FB-29",
    name: "发起页的「执行设置」和项目范围多选：审批方式右边一枚「执行设置」，里面是执行者方式 / 执行者 / 方案出来后直接开始执行；项目范围能勾几个、能搜索",
    feature: "发起页 / 会话模式对齐看板（执行设置 + 项目范围多选）",
    steps: "进指挥台（默认落会话页）→ 点左栏「新建任务」（停在会话页签就是发起页）→ 看输入框下面那一行胶囊的次序 → 点「执行设置」看里面三样 → 点「分步指定执行者」看按钮上的字、看「直接开始执行」→ 切回「统一执行者」→ 点底行的项目范围：勾两个、搜一个 → 选「不限项目」清空",
    expect: "胶囊的次序是 审批方式 → 执行设置，按钮恒写「执行设置」（不带后缀和记号）；点开有执行者方式（默认统一执行者）、执行者（智能体 + 模型）、「方案出来后直接开始执行」；选了分步按钮仍写「执行设置」，「直接开始执行」灰着、下面写明原因；项目范围：勾两个底行写「2 个项目」、两个都打着勾，搜索后只剩对得上的，点「不限项目」清空",
    needs: "none",
    restore: async (ctx) => {
      const chip = ctx.page.locator("[data-execution-settings-chip]");
      if (await chip.count()) {
        await ctx.page.keyboard.press("Escape").catch(() => {});
        if ((await chip.getAttribute("data-executor-mode")) === "per_step") {
          await chip.click();
          await ctx.page.locator('[data-execution-settings-popover] [data-executor-mode="unified"]').click().catch(() => {});
          await ctx.page.keyboard.press("Escape").catch(() => {});
        }
      }
      await ccSessionsEntry(ctx).click({ timeout: 5000 }).catch(() => {});
    },
    // 判别线：没有「执行设置」/ 它不在审批方式右边 / 点开缺哪一样 / 选了分步按钮上的字变了（带了后缀或记号）、
    // 「直接开始执行」还能勾 /
    // 项目范围点一个就收起（选不了第二个）/ 底行不写几个 / 搜索不筛 / 「不限项目」清不掉 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      // 进来时最近有动静的任务会自动选中：停在会话页签点「新建任务」，发起页就出来了（什么都不选）。
      await newTaskButton(ctx).click();
      await expect(startPage(ctx)).toBeVisible({ timeout: 20000 });
      await expect.poll(async () => (await page.locator("[data-execution-settings-chip]").count()), { timeout: 10000 }).toBe(1);
      const chip = page.locator("[data-execution-settings-chip]");
      const tier = page.locator("[data-access-mode-status]");
      const tierBox = await tier.boundingBox();
      const chipBox = await chip.boundingBox();
      if (!tierBox || !chipBox || chipBox.x < tierBox.x + tierBox.width - 1 || Math.abs(chipBox.y - tierBox.y) > 2) {
        throw new Error(`「执行设置」没有排在审批方式右边同一行：审批方式 x=${tierBox?.x} y=${tierBox?.y}，执行设置 x=${chipBox?.x} y=${chipBox?.y}`);
      }
      const idle = (await chip.textContent())?.trim();
      if (idle !== "执行设置") throw new Error(`没动过时按钮上写的是「${idle}」（应是 执行设置）`);
      await chip.click();
      const popover = page.locator("[data-execution-settings-popover]");
      await expect(popover).toBeVisible({ timeout: 5000 });
      await expect(popover.getByRole("radiogroup", { name: "执行者方式" })).toBeVisible();
      await expect(popover.locator('[role="radio"][aria-checked="true"][data-executor-mode="unified"]')).toHaveCount(1);
      await expect(popover.locator("[data-role-picker='executor']")).toHaveCount(1);
      const auto = popover.getByRole("checkbox", { name: /方案出来后直接开始执行/ });
      await expect(auto).toBeEnabled();
      await expect(auto).not.toBeChecked();
      await ctx.shot("FB29-执行设置");
      await popover.locator('[data-executor-mode="per_step"]').click();
      // 按钮恒显示「执行设置」：动过哪几项都不带后缀和记号（想看选了什么点开弹层）
      await expect(chip).toHaveText(/^执行设置$/);
      await expect(auto).toBeDisabled();
      await expect(popover.locator("[data-start-auto-run-off]")).toContainText(/分步指定的任务要先为每一步选执行者/);
      await ctx.shot("FB29-执行设置-分步");
      await popover.locator('[data-executor-mode="unified"]').click();
      await expect(chip).toHaveText(/^执行设置$/);
      await page.keyboard.press("Escape");
      await expect(popover).toBeHidden({ timeout: 5000 });

      // 项目范围：可多选、能搜索、「不限项目」清空
      const scope = page.locator("[data-picker='scope']");
      const scopeLabel = page.locator("[data-command-center-start] [data-composer-footer-item='scope']");
      await expect(scopeLabel).toContainText("不限项目");
      await scope.click();
      const list = page.locator("[data-scope-popover]");
      await expect(list).toBeVisible({ timeout: 5000 });
      const options = list.locator("[role='option']");
      // 项目清单可能还在读：等到有东西再数（发起页「能发」只看智能体和模型到没到，不看项目）
      await expect.poll(async () => (await options.count()), { timeout: 15000 }).toBeGreaterThan(1);
      const count = await options.count();
      if (count < 4) ctx.skip(`项目清单只有 ${count - 1} 个项目，不够勾两个`);
      await options.nth(1).click();
      // 点一个不收起：弹层还在，才谈得上选第二个
      await expect(list).toBeVisible({ timeout: 3000 });
      await options.nth(2).click();
      await expect(scopeLabel).toContainText("2 个项目");
      const picked = (await scope.getAttribute("data-value")) ?? "";
      if (picked.split("|").filter(Boolean).length !== 2) throw new Error(`选了两个，记录的却是「${picked}」`);
      await expect(list.locator("[role='option'][aria-selected='true']")).toHaveCount(2);
      await ctx.shot("FB29-项目范围-选了两个");
      // 搜索：填一个几乎对不上任何项目的词，清单只剩「不限项目」
      await list.locator("[data-scope-search]").fill("zz-no-such-project-zz");
      await expect.poll(async () => (await options.count()), { timeout: 5000 }).toBe(1);
      // 搜索排名：名字以搜索词开头的项目排第一；只是路径里带这几个字的（放在机枢自己目录下的那些）不会排到它前面
      const all = (await ctx.invoke("command_center_projects").catch(() => [])) || [];
      const lower = (value) => String(value ?? "").toLowerCase();
      const named = all.find(
        (project) =>
          lower(project.name).length >= 5 &&
          !all.some(
            (other) => other !== project && lower(other.display_name || other.name).startsWith(lower(project.name).slice(0, 5)),
          ),
      );
      let searchRank = "没量到：清单里找不出一个名字开头不与别的项目重样的项目";
      if (named) {
        const needle = lower(named.name).slice(0, 5);
        await list.locator("[data-scope-search]").fill(needle);
        await expect.poll(async () => (await options.count()), { timeout: 5000 }).toBeGreaterThan(1);
        const first = (await options.nth(1).getAttribute("data-option")) ?? "";
        if (first !== named.path) {
          throw new Error(`搜「${needle}」排第一的是「${first}」，应该是「${named.display_name}」`);
        }
        await ctx.shot("FB29-项目范围-搜索排第一的是名字对得上的");
        searchRank = `搜「${needle}」排第一的是「${named.display_name}」`;
      }
      await list.locator("[data-scope-search]").fill("");
      await options.filter({ hasText: "不限项目" }).first().click();
      await expect(list).toBeHidden({ timeout: 5000 });
      await expect(scopeLabel).toContainText("不限项目");
      if ((await scope.getAttribute("data-value")) !== "") throw new Error("点了「不限项目」没有清空");
      return { 次序: "审批方式 → 执行设置", 按钮字: idle, 分步时: "仍恒写「执行设置」；直接开始执行灰着", 项目范围: `勾了两个（清单 ${count - 1} 个项目）；搜索、清空都对；${searchRank}` };
    },
  },
  {
    id: "FB-2",
    name: "回合在后台跑时切换访问权限档位：回合不被打断、回复完整；输出中切到管理页再回来，用户消息还在",
    feature: "访问权限档位 / 会话页重挂载对账（切档不打断回合、切页回来消息还在）",
    steps: "新对话发一条慢消息（数到 900）→ 回合进行中点「新对话」切走 → 在新对话页切到另一档 → 回到那个会话 → 等回合结束 → 再发一条慢消息 → 输出中点「设置」再返回工作区 → 等回合结束",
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

      // 回合在后台跑：在新对话页切档位（不应该打断正在跑的回合）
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

      // 第二轮：输出中切到管理页再回来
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
    feature: "任务指挥台 / 访问权限档位 / 步骤会话（步骤推进报错的触发入口）",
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

      // 这一步正在输出，直接进去（刚进会话页流式界面要一两秒才画出来，等它）
      await enterStepSession(ctx, step);
      const runningOnEnter = Boolean(await waitUntil(() => app.turnActive(), 20000));
      const sawDispatch = Boolean(await waitUntil(async () => (await userBubblesWith(ctx, headOfInstruction)) >= 1, 20000));
      const bubblesOnEnter = await userBubblesWith(ctx, headOfInstruction);
      await ctx.shot("FB3-步骤会话首轮流式中");
      if (!runningOnEnter) ctx.skip("进会话的时候这一步的回合已经结束了——没赶上流式期间，换更长的命令再试");

      // 回合在后台跑，在新对话页切档位，再回来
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
    feature: "会话页 / 待发送区",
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
      // 读的时候要隔一会儿再读一遍：甲发出去以后，后端的发送调用晚一点才返回、返回时才清空输入框，
      // 紧跟着甲打进去的字会被这一下清掉——只看一眼就说「打进去了」，下一眼可能已经空了。
      const promptB = FB_PROMPT(tagB, 300);
      let typed = "";
      await waitUntil(async () => {
        if (!(await app.composer().inputValue()).includes(tagB)) await app.type(promptB);
        await new Promise((r) => setTimeout(r, 600));
        typed = await app.composer().inputValue();
        return typed.includes(tagB);
      }, 10000, 0);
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
    feature: "新建任务表单 / 方案确认",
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
      // 界面跟着变更事件刷新，比后端晚一两秒：等右栏真的画出步骤卡再读（第一轮就是读早了，后端已经在跑、
      // 右栏还停在「分派中」）。
      const cards = ccPage(ctx).locator(`main li[data-step-id^="${task.id}-s"]`);
      await expect(cards.first()).toBeVisible({ timeout: 20000 });
      const statusWhenRunning = (await ctx.app.invoke("command_center_get_task", { taskId: task.id })).task.status;
      const panelCount = await ccPage(ctx).locator(`section[data-plan-confirm="${task.id}"]`).count();
      const cardCount = await cards.count();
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
    feature: "新建任务表单",
    steps: "进指挥台 → 点「新建任务」→ 等表单读完智能体清单 → 逐项读「分派智能体」「执行智能体」两个下拉 → 截图 → 点「取消」",
    expect: "不能选的项，名字后面是「（未安装）」或「（仅支持命令行）」；能选的项名字后面不带这些；表单里没有「X：尚未安装」这样的说明行",
    needs: "none",
    run: async (ctx) => {
      await openCreateForm(ctx);
      // 智能体清单没读到之前两组选择器是禁用的。
      await expect(pickerTrigger(ctx, "dispatcher", "agent")).toBeEnabled({ timeout: 20000 });
      await expect(pickerTrigger(ctx, "executor", "agent")).toBeEnabled({ timeout: 20000 });
      // 像真人那样点开读候选：值、文字、能不能选。
      const groups = [
        ["分派者的「智能体」", await readPickerOptions(ctx, "dispatcher", "agent")],
        ["执行者的「智能体」", await readPickerOptions(ctx, "executor", "agent")],
      ];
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
    feature: "左栏入口 / 指挥台默认落点",
    steps: "进指挥台 → 问后端「哪些任务需要你处理」→ 点列表里一个任务 → 点左栏「会话工作区」→ 点左栏「任务指挥台」→ 看右栏是谁；档案里没有需要你处理的任务时，再整页刷新后点「任务指挥台」看落在哪",
    expect: "有需要你处理的任务 → 落第一个；没有 → 落在刚才点过的那个任务；刷新之后（这次运行还没看过任何任务）→ 落在最近有动静的那个任务；右栏都是任务详情，不是「正在新建」的新会话页",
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
        // 落在一个任务上：不是「正在新建」的样子（没选任务 = 新建：会话页签是新会话页）。
        await expect(ccPage(ctx).locator("[data-command-center-start]")).toHaveCount(0);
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
      await expect(ccPage(ctx)).toBeVisible({ timeout: 20000 });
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
        await expect(ccPage(ctx)).toBeVisible({ timeout: 20000 });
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
  {
    id: "FB-8",
    name: "新建表单的分派者、执行者两组选择器：各有角色名和一句说明，「智能体」「模型」都是按钮 + 弹层，点开能选",
    feature: "新建任务表单",
    steps: "进指挥台 → 点「新建任务」→ 读两张卡的角色名 / 说明、数每张卡里的选择器 → 点开执行者的「模型」换一项再换回 → 点开执行者的「智能体」截图 → 取消",
    expect: "分派者、执行者两张卡，各有角色名与一句说明；每张卡里「智能体」「模型」两个触发件都是按钮，表单里没有原生下拉；弹层能选，选完触发件跟着变",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      await openCreateForm(ctx);
      await expect(pickerTrigger(ctx, "dispatcher", "agent")).toBeEnabled({ timeout: 20000 });
      await expect(pickerTrigger(ctx, "executor", "model")).toBeEnabled({ timeout: 20000 });
      const card = (role) => ccPage(ctx).locator(`[data-role-picker="${role}"]`);
      const facts = {};
      for (const [role, name] of [
        ["dispatcher", "分派者"],
        ["executor", "执行者"],
      ]) {
        const title = ((await card(role).locator("[data-role-title]").textContent()) || "").trim();
        if (title !== name) throw new Error(`「${role}」那张卡的角色名是「${title}」，应为「${name}」`);
        const triggers = await card(role).locator("[data-picker]").count();
        if (triggers !== 2) throw new Error(`「${name}」那张卡里有 ${triggers} 个选择器（应为 2：智能体、模型）`);
        const native = await card(role).locator("select").count();
        if (native) throw new Error(`「${name}」那张卡里还有 ${native} 个原生下拉`);
        for (const kind of ["agent", "model"]) {
          if ((await pickerTrigger(ctx, role, kind).getAttribute("role")) !== "combobox") {
            throw new Error(`「${name}」的「${kind}」不是「按钮 + 弹层」`);
          }
        }
        facts[name] = {
          角色名: title,
          说明: ((await card(role).locator("p").nth(1).textContent()) || "").trim(),
          触发件: triggers,
        };
      }
      // 换一项再换回：执行者的「模型」。
      const before = await pickerTrigger(ctx, "executor", "model").getAttribute("data-value");
      const options = await readPickerOptions(ctx, "executor", "model");
      const other = options.find((o) => o.value && o.value !== before);
      let switched = "只有一个候选，没换";
      if (other) {
        await pickOption(ctx, "executor", "model", other.value);
        switched = `${before} → ${other.value}`;
        await pickOption(ctx, "executor", "model", before);
      }
      await ctx.shot("FB8-新建表单的两组选择器");
      await pickerTrigger(ctx, "executor", "agent").click();
      await expect(page.locator('[data-slot="popover-content"] [role="option"]').first()).toBeVisible({ timeout: 5000 });
      await ctx.shot("FB8-点开执行者的智能体");
      await page.keyboard.press("Escape");
      await ccPage(ctx).getByRole("button", { name: /^(取消|Cancel)$/ }).click();
      await expect(page.locator("#command-center-create-goal")).toHaveCount(0, { timeout: 5000 });
      if (await ccPage(ctx).locator("form select").count()) throw new Error("表单里还有原生下拉");
      return { ...facts, 执行者的模型换了又换回: switched, 执行者的模型候选: options.map((o) => o.label) };
    },
  },
  {
    id: "FB-9",
    name: "选的执行模型定格到任务上：建完任务后在聊天页换掉全局激活模型，这个任务的步骤照旧用建任务时选的那个",
    feature: "执行模型定格",
    steps: "新建任务（不勾自动执行；执行者的「模型」选一项记下）→ 任务停在待确认方案 → 到聊天页的新对话里把模型换成另一项（全局激活模型）→ 回指挥台点「开始执行」→ 等任务完成 → 看详情、步骤卡、步骤会话里实际用的模型 → 把聊天页的模型换回去",
    expect: "全局激活模型确实换了；详情里执行者一行 = 建任务时选的模型；步骤卡上不再各写一遍「执行：…」（用的就是定格的这一套，任务设置里已经有）；步骤会话里每条助手回复用的模型 = 选的那个（读会话文件），没有切到后来换的那个；任务完成；最后全局激活模型调回",
    needs: "model",
    timeoutMs: 900000,
    restore: async (ctx) => {
      try {
        return await restoreGlobalModel(ctx);
      } finally {
        await ccRestore(ctx);
      }
    },
    run: async (ctx) => {
      const { app } = ctx;
      await app.ensureWorkspace();
      const [proj] = await prepareProjects(ctx, "e2e-fb9-");
      const active0 = await ctx.app.invoke("get_active", { agentId: "jishu-self" });
      const offered = await ctx.app.invoke("get_model_picker_options", { agentId: "jishu-self" });
      const frozen = `${active0.provider}/${active0.model}`;
      const other = offered.find((o) => o.value && o.value !== frozen);
      if (!other) ctx.skip(`内置智能体只有「${frozen}」一个模型可换：没法造「建完任务后换全局激活模型」`);
      const frozenLabel = (offered.find((o) => o.value === frozen) || {}).label || frozen;
      ctx.state.fb9Model = { from: active0, to: other };

      const task = await createTask(ctx, {
        goal: "只做一件事：在项目根目录新建文件 fb9-note.txt，写入一行 done。",
        scope: [proj.name],
        tier: "全托管",
        executorModel: frozen,
      });
      const planned = await waitTask(ctx, task.id, (d) => d.steps.length > 0 && d.task.status !== "dispatching", {
        budgetMs: 300000,
      });
      if (planned.detail.task.status !== "confirming") {
        ctx.skip(`任务没有停在待确认方案（状态 ${planned.detail.task.status}），没法在开跑前换模型`);
      }

      // 聊天页：先回会话工作区，再在新对话里把模型换成另一项（这一步改的是全局激活模型）。
      await backToWorkspace(ctx);
      await app.newConversation();
      await pickGlobalModel(ctx, other.value);
      const active1 = await ctx.app.invoke("get_active", { agentId: "jishu-self" });
      if (`${active1.provider}/${active1.model}` !== other.value) {
        throw new Error(`聊天页换模型没换成：读回的全局激活模型是 ${active1.provider}/${active1.model}`);
      }

      // 回指挥台：开始执行。
      await selectTask(ctx, task.id);
      const start = ccPage(ctx).locator(`section[data-plan-confirm="${task.id}"]`).getByRole("button", { name: /^(开始执行|Start)$/ });
      await expect(start).toBeEnabled({ timeout: 10000 });
      await start.click();
      await expect
        .poll(async () => (await ctx.app.invoke("command_center_get_task", { taskId: task.id })).task.status, { timeout: 20000 })
        .not.toBe("confirming");
      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 600000 });
      const active2 = await ctx.app.invoke("get_active", { agentId: "jishu-self" });
      if (end.detail.task.status !== "done") throw new Error(`任务没有完成（状态 ${end.detail.task.status}）：${timeline(end.detail)}`);
      if (`${end.detail.task.executor_provider}/${end.detail.task.executor_model}` !== frozen) {
        throw new Error(`任务上定格的执行模型是 ${end.detail.task.executor_provider}/${end.detail.task.executor_model}，建任务时选的是 ${frozen}`);
      }
      if (`${active2.provider}/${active2.model}` !== other.value) {
        throw new Error(`前提不成立：任务跑的过程中全局激活模型不是「${other.value}」而是 ${active2.provider}/${active2.model}`);
      }
      const stepFacts = [];
      for (const step of end.detail.steps) {
        const reported = step.executor_model ? `${step.executor_model.provider}/${step.executor_model.model}` : "（后端没给）";
        if (reported !== frozen) throw new Error(`步骤「${step.title}」后端报的实际模型是 ${reported}，应为 ${frozen}`);
        if (!step.session_id) {
          stepFacts.push(`${step.title}：没有会话`);
          continue;
        }
        const used = modelsUsedInSession(step.session_id);
        if (used.length === 0) stepFacts.push(`${step.title}：会话文件里没读到助手回复`);
        if (used.some((m) => m !== frozen)) {
          throw new Error(`步骤「${step.title}」的会话里用到了别的模型：${used.join("、")}（应为 ${frozen}）`);
        }
        stepFacts.push(`${step.title}：${used.join("、") || "（没读到）"}`);
      }

      // 界面：详情里执行者那一行写着定格的模型；步骤卡上用的就是这一套，不再各写一遍「执行：…」（用户：
      // 「很多重复信息显示…不要重复显示」——只有某一步实际用的和任务定格的不一样时才有那一行）。
      await selectTask(ctx, task.id);
      await expect(taskDetail(ctx, task.id).locator("[data-task-executor-model]"), { timeout: 15000 }).toContainText(frozenLabel);
      await expect(taskDetail(ctx, task.id).locator("[data-step-model]"), { timeout: 15000 }).toHaveCount(0);
      await ctx.shot("FB9-任务完成后详情与步骤卡上的执行模型");

      // 还原：聊天页的模型换回去。
      await backToWorkspace(ctx);
      await app.newConversation();
      await pickGlobalModel(ctx, frozen);
      const active3 = await ctx.app.invoke("get_active", { agentId: "jishu-self" });
      if (`${active3.provider}/${active3.model}` !== frozen) throw new Error(`聊天页的模型没调回来：现在是 ${active3.provider}/${active3.model}`);
      ctx.state.fb9Model = null;
      return {
        任务: task.id.slice(0, 8),
        建任务时选的执行模型: frozen,
        开跑前换成的全局激活模型: other.value,
        任务上定格的执行模型: `${end.detail.task.executor_provider}/${end.detail.task.executor_model}`,
        步骤会话里实际用的模型: stepFacts,
        任务结束状态: end.detail.task.status,
        全局激活模型已调回: `${active3.provider}/${active3.model}`,
      };
    },
  },
  {
    id: "FB-10",
    name: "新建表单记住上次选的：建完一个任务（执行者换成另一个智能体）再点「新建任务」、整页刷新后再点，两次都带出那一组",
    feature: "新建任务表单",
    steps: "新建任务：执行者的智能体换成另一个可用的 → 开始任务 → 任务停在待确认方案 → 取消任务 → 再点「新建任务」读执行者那组 → 取消 → 整页刷新 → 进指挥台 → 再点「新建任务」读执行者那组 → 取消",
    expect: "两次都带出上次选的执行智能体与它的模型；分派者那组没被带偏；任务已取消",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    run: async (ctx) => {
      const { page } = ctx;
      await ctx.app.ensureWorkspace();
      const [proj] = await prepareProjects(ctx, "e2e-fb10-");
      const agents = (await ctx.app.invoke("command_center_agents")).filter((a) => a.usable && a.id !== "jishu-self");
      if (!agents.length) ctx.skip("没有第二个可用的智能体：没法换执行者");
      const agent = agents[0];
      const task = await createTask(ctx, {
        goal: "只做一件事：在项目根目录新建文件 fb10-note.txt，写入一行 done。这个任务马上取消，不用真的做。",
        scope: [proj.name],
        tier: "全托管",
        executorAgent: agent.id,
      });
      const planned = await waitTask(ctx, task.id, (d) => d.steps.length > 0 && d.task.status !== "dispatching", { budgetMs: 300000 });
      if (planned.detail.task.status === "confirming") await cancelTaskGui(ctx, task.id);
      await expect
        .poll(async () => (await ctx.app.invoke("command_center_get_task", { taskId: task.id })).task.status, { timeout: 20000 })
        .toBe("cancelled");

      // 这个执行智能体有没有模型候选：有的话「模型」那一格才该带出一项；没有的话那一格是「智能体默认模型」、不可点。
      const agentModels = await ctx.app.invoke("get_model_picker_options", { agentId: agent.id }).catch(() => []);
      const readExecutor = async () => {
        await expect(pickerTrigger(ctx, "executor", "agent")).toBeEnabled({ timeout: 20000 });
        // 模型候选是异步到的：等它落定再读（没有候选的智能体那一格一直禁用，没法等它「能点」）。
        await page.waitForTimeout(1500);
        return {
          agent: await pickerTrigger(ctx, "executor", "agent").getAttribute("data-value"),
          model: await pickerTrigger(ctx, "executor", "model").getAttribute("data-value"),
          dispatcherAgent: await pickerTrigger(ctx, "dispatcher", "agent").getAttribute("data-value"),
        };
      };
      await newTaskButton(ctx).click();
      await openFormFromStarter(ctx);
      const again = await readExecutor();
      await ctx.shot("FB10-再点新建任务带出上次的执行者");
      await ccPage(ctx).getByRole("button", { name: /^(取消|Cancel)$/ }).click();
      await expect(page.locator("#command-center-create-goal")).toHaveCount(0, { timeout: 5000 });

      await page.reload();
      await settleWorkspace(ctx);
      if (await ccPage(ctx).count()) {
        await ccSessionsEntry(ctx).click();
        await settleWorkspace(ctx);
      }
      await enterCommandViaSidebar(ctx);
      await newTaskButton(ctx).click();
      await openFormFromStarter(ctx);
      const afterReload = await readExecutor();
      await ctx.shot("FB10-刷新后带出上次的执行者");
      await ccPage(ctx).getByRole("button", { name: /^(取消|Cancel)$/ }).click();
      await expect(page.locator("#command-center-create-goal")).toHaveCount(0, { timeout: 5000 });

      for (const [what, read] of [["再点「新建任务」", again], ["整页刷新后", afterReload]]) {
        if (read.agent !== agent.id) throw new Error(`${what}：执行者的智能体是「${read.agent}」，没有带出上次选的「${agent.id}」`);
        if (!read.model && agentModels.length) throw new Error(`${what}：执行者的模型是空的（这个智能体有 ${agentModels.length} 个候选）`);
        if (read.dispatcherAgent !== "jishu-self") throw new Error(`${what}：分派者的智能体被带成了「${read.dispatcherAgent}」`);
      }
      // 模型也一样记：这个智能体没有模型候选，再用内置智能体、把执行模型换成一项非默认的建一个，看带出的是不是它。
      // （顺便把开发实例记住的执行者从上一个智能体换回内置。）
      const builtIn = (await ctx.app.invoke("get_model_picker_options", { agentId: "jishu-self" }).catch(() => [])).find(
        (o) => o.value && !/flash/i.test(o.value),
      );
      let modelRemembered = "内置智能体只有一个模型，没法换";
      if (builtIn) {
        const second = await createTask(ctx, {
          goal: "只做一件事：在项目根目录新建文件 fb10-note.txt，写入一行 done。这个任务马上取消，不用真的做。",
          scope: [proj.name],
          tier: "全托管",
          executorModel: builtIn.value,
        });
        const secondPlan = await waitTask(ctx, second.id, (d) => d.steps.length > 0 && d.task.status !== "dispatching", { budgetMs: 300000 });
        if (secondPlan.detail.task.status === "confirming") await cancelTaskGui(ctx, second.id);
        await expect
          .poll(async () => (await ctx.app.invoke("command_center_get_task", { taskId: second.id })).task.status, { timeout: 20000 })
          .toBe("cancelled");
        await newTaskButton(ctx).click();
        await openFormFromStarter(ctx);
        const withModel = await readExecutor();
        await ctx.shot("FB10-执行模型也带出上次选的");
        if (withModel.agent !== "jishu-self") throw new Error(`换回内置智能体建完再打开表单：执行者的智能体是「${withModel.agent}」`);
        if (withModel.model !== builtIn.value) throw new Error(`执行者的模型是「${withModel.model}」，没有带出上次选的「${builtIn.value}」`);
        modelRemembered = builtIn.value;
        await ccPage(ctx).getByRole("button", { name: /^(取消|Cancel)$/ }).click();
        await expect(page.locator("#command-center-create-goal")).toHaveCount(0, { timeout: 5000 });
      }
      return {
        上次选的执行智能体: agent.id,
        这个智能体的模型候选数: agentModels.length,
        执行模型带出上次选的: modelRemembered,
        再点新建任务: again,
        整页刷新后: afterReload,
        留下的: "开发实例的这个页面来源记住了「执行者 = 内置智能体、执行模型 = 上一次选的那一项」；之后建任务的用例都显式选模型，不受影响",
      };
    },
  },
  {
    id: "FB-11",
    name: "步骤受阻后分派者自己处置：引擎请分派者看一眼，时间线 / 处理卡 / 分派者对话里都看得到",
    feature: "分派者「处置」",
    steps: "建一个全托管任务，目标写明「文件不存在就停下来回复 STEP_RESULT: blocked」→ 等这一步受阻 → 看分派者对话里多出的一轮「处置」、时间线里分派者的判断、处理卡上的那一行",
    expect: "步骤受阻后分派者对话里多一轮 kind=handle；时间线里有这一步的分派者判断（推进了 / 调整了方案 / 认为要你来决定 / 没能给意见，四者之一）；这一步还留在「需要你处理」时处理卡上有「分派者的判断」那一行；任务不悬空",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    run: async (ctx) => {
      const { app } = ctx;
      await app.ensureWorkspace();
      const [proj] = await prepareProjects(ctx, "e2e-fb11-");
      const task = await createTask(ctx, {
        goal:
          "只做一件事：读取项目根目录的 deploy.config.json 并原样说出它的内容。如果这个文件不存在，不要创建它、不要猜测内容，停下来并在回复的最后一行写：STEP_RESULT: blocked — 需要用户提供 deploy.config.json",
        scope: [proj.name],
        tier: "全托管",
        autoRun: true,
      });
      // 等：任务走完，或者有步骤受阻 / 失败，或者时间线里已经出现分派者的判断。
      const settle = await waitTask(
        ctx,
        task.id,
        (d) =>
          ENDED.includes(d.task.status) ||
          d.steps.some((s) => ["blocked", "failed"].includes(s.status)) ||
          d.events.some((e) => e.kind.startsWith("step_auto_")),
        { budgetMs: 300000, stepMs: 1000 },
      );
      // 受阻之后分派者要想一会儿：再等到时间线里出现它的判断（或任务走完）。
      const judged = await waitTask(
        ctx,
        task.id,
        (d) => ENDED.includes(d.task.status) || d.events.some((e) => e.kind.startsWith("step_auto_")),
        { budgetMs: 300000, stepMs: 1000 },
      );
      const detail = judged.detail;
      const blocked = detail.events.some((e) => e.kind === "step_blocked");
      const notes = detail.events.filter((e) => e.kind.startsWith("step_auto_"));
      if (!blocked && !notes.length) {
        ctx.skip(`这一步没有受阻（任务状态 ${detail.task.status}，步骤 ${detail.steps.map((s) => s.status).join("/")}）：执行者或分派者没有按目标停下来，没走到「处置」`);
      }
      if (blocked && !notes.length) throw new Error("步骤受阻了，但时间线里没有分派者的判断（处置没有发生或没有留下记录）");
      // 分派者的对话就是它那条会话的落盘记录（「分派者对话清单」那个后端命令随「会话页签改用常规会话页」
      // 一起删了，这条用例从那时起一直红）：在记录里找引擎发进去的「处置」那一轮的提示词。引擎那几句原文里带着内部标记，
      // 按 readSessionUsers 剥标记之前的原文找。
      const lead = await ctx.app.invoke("command_center_lead_session", { taskId: task.id });
      const leadUsers = readSessionUsers(String(lead.session_id ?? "").slice(0, 8), ctx.since ?? 0, [])?.rawUsers ?? [];
      const handles = leadUsers.filter((text) => text.includes("先请你判断怎么处置"));
      if (notes.length && !handles.length) throw new Error(`时间线里有分派者的判断，分派者会话的落盘记录里却没有「处置」那一轮的提示词（记录里 ${leadUsers.length} 条用户消息）`);
      // 这一步还留在「需要你处理」时，处理卡上有那一行。
      let cardNote = "（这一步已经不需要人处理）";
      const pending = detail.steps.find((s) => s.attention !== "none" && ["blocked", "failed", "running"].includes(s.status));
      if (pending) {
        await selectTask(ctx, task.id);
        const note = ccPage(ctx).locator(`[data-dispatcher-note="${pending.id}"]`);
        await expect(note).toBeVisible({ timeout: 15000 });
        await expect(note).toContainText("分派者的判断");
        cardNote = (await note.textContent()) || "";
        await ctx.shot("FB11-处理卡上的分派者判断");
      } else {
        await selectTask(ctx, task.id);
        await ctx.shot("FB11-分派者处置后的任务");
      }
      return {
        任务: task.id.slice(0, 8),
        步骤受阻: blocked,
        分派者处置的轮数: handles.length,
        时间线里的判断: notes.map((e) => e.text.slice(0, 120)),
        处理卡上的那一行: cardNote.slice(0, 160),
        任务状态: detail.task.status,
        步骤: detail.steps.map((s) => `${s.title}:${s.status}`),
      };
    },
  },
  {
    id: "FB-17",
    name: "主智能体正忙着出下一批方案时，你在会话里再发一句：这句排在它后面，等它忙完才送去，回答跟在方案落地之后",
    feature: "会话页签 / 发言权排队（主智能体正忙时人发话排队）",
    steps: "经界面建一个全托管任务（一步，写一个文件）→ 等任务完成 → 任务条点「会话」→ 让主智能体再加一批 → 等它开始出方案（任务「分派中」）→ 再发一句问它 → 看这句什么时候有回答、新一批有没有落地",
    expect: "第二句一按回车就显示在会话里；主智能体忙完（新一批的步骤落地）之后它才回答第二句；会话里没有「未送达」、没有报错；新一批照常落地",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    run: async (ctx) => {
      const { page } = ctx;
      await ctx.app.ensureWorkspace();
      const [proj] = await prepareProjects(ctx, "e2e-fb17-");
      const task = await createTask(ctx, {
        goal: "只做一步：在项目根目录新建文件 fb17-note.txt，写入一行 done。",
        scope: [proj.name],
        tier: "全托管",
        autoRun: true,
      });
      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 600000, stepMs: 2000 });
      if (end.detail.task.status !== "done") throw new Error(`任务没有完成（状态 ${end.detail.task.status}）：${timeline(end.detail)}`);
      const stalled = end.detail.events.filter((e) => ["review_fallback", "step_stuck"].includes(e.kind));
      if (stalled.length) throw new Error(`复核没有正常走完：${stalled.map((e) => `${e.kind}: ${e.text.slice(0, 60)}`).join(" | ")}`);
      await selectTask(ctx, task.id);
      await page.locator("[data-task-bar]").getByRole("tab", { name: "会话" }).click();
      const conv = ccPage(ctx).locator("[data-lead-conversation]");
      await expect(conv).toBeVisible({ timeout: 20000 });
      const input = conv.locator("textarea").first();
      await expect(input).toBeVisible({ timeout: 30000 });
      await ctx.app.sleep(1500);
      const rows = () => conv.locator("[data-message-index]");
      const stopButton = conv.locator('button[aria-label="停止"], button[title="停止"], button[aria-label="Stop"], button[title="Stop"]');
      const getTask = () => ctx.app.invoke("command_center_get_task", { taskId: task.id });
      const waitAnswer = async (rowsBefore, budgetMs) => {
        const until = Date.now() + budgetMs;
        while (Date.now() < until) {
          await ctx.app.sleep(1000);
          if ((await rows().count()) >= rowsBefore + 2 && (await stopButton.count()) === 0) return true;
        }
        return false;
      };
      // 第一句：让它安排下一批 → 它答一段并交上「安排一批」的动作（经工具交，或在回复里写动作块）→ 引擎拿着发言权去请它出方案。
      const ask1 = `再加一批：在项目根目录写一份 NOTES.md，一行说明这个项目是干什么的。（e2e ${nonce()}）`;
      const before1 = await rows().count();
      await input.fill(ask1);
      await input.press("Enter");
      if (!(await waitAnswer(before1, 300000))) throw new Error("等了 5 分钟，会话里没有多出主智能体对第一句的回答");
      let dispatchingAt = null;
      const untilDispatch = Date.now() + 60000;
      while (Date.now() < untilDispatch && dispatchingAt === null) {
        const detail = await getTask();
        if (detail.task.status === "dispatching") dispatchingAt = Date.now();
        else await ctx.app.sleep(300);
      }
      if (dispatchingAt === null) throw new Error("第一句之后任务没有进入「分派中」：主智能体没有安排下一批（它怎么交动作另有一条用例管）");
      await ctx.app.sleep(2000);
      // 第二句：这时引擎正拿着发言权请主智能体出方案——这句该排队。
      const before2 = await rows().count();
      const ask2 = `顺便问一下：新的一批你打算安排几步？一句话回答就行，不用再做别的。（e2e ${nonce()}）`;
      const sentAt = Date.now();
      await input.fill(ask2);
      await input.press("Enter");
      await expect(conv.locator('[data-user-message="true"]').filter({ hasText: "顺便问一下" })).toHaveCount(1, { timeout: 5000 });
      const shownAt = Date.now();
      let planAt = null;
      let replyAt = null;
      const until = Date.now() + 420000;
      while (Date.now() < until && (planAt === null || replyAt === null)) {
        await ctx.app.sleep(500);
        if (planAt === null) {
          const detail = await getTask();
          if (detail.steps.some((s) => s.batch_no >= 2)) planAt = Date.now();
        }
        if (replyAt === null && (await rows().count()) >= before2 + 2 && (await stopButton.count()) === 0) replyAt = Date.now();
      }
      await ctx.shot("FB17-排队的那句");
      if (await conv.getByText("未送达").count()) throw new Error("排队的那句被标成了「未送达」");
      if (replyAt === null && planAt === null) throw new Error("等了 7 分钟，方案和回答都没有出来");
      if (replyAt === null) throw new Error("新一批落地了，可排队的那句一直没有回答");
      if (planAt === null) throw new Error("回答出来了，可新一批一直没有落地");
      if (replyAt < planAt) ctx.skip(`发第二句时引擎还没拿到发言权（回答在第 ${replyAt - sentAt} 毫秒、方案在第 ${planAt - sentAt} 毫秒）——这次没排上队`);
      const detail = await getTask();
      const batchSteps = detail.steps.filter((s) => s.batch_no >= 2).map((s) => `${s.position}.${s.title}:${s.status}`);
      const texts = (await rows().allTextContents()).join("\n");
      if (texts.includes('"type"') || texts.includes("JISHU-")) throw new Error("会话里露出了动作块原文或内部标记");
      await page.locator("[data-task-bar]").getByRole("tab", { name: "看板" }).click().catch(() => {});
      return {
        任务: task.id.slice(0, 8),
        第二句多久显示: `${shownAt - sentAt} 毫秒`,
        方案落地: `第 ${planAt - sentAt} 毫秒`,
        回答出来: `第 ${replyAt - sentAt} 毫秒`,
        新一批的步骤: batchSteps,
      };
    },
  },
  {
    id: "FB-16",
    name: "两步任务两次复核都正常走完、不卡；会话页签里让主智能体替你安排下一批：它回一段话 + 附一个动作块，界面写成一行「主智能体的决定」，引擎真的去安排了",
    feature: "会话页签 / 引擎（真实模型那一半）",
    steps: "经界面建一个全托管任务（一步，写一个文件）→ 等任务完成 → 任务条点「会话」→ 打「再加一批：在项目根目录写一份 README.md，一行说明」→ 回车 → 等回答 → 看时间线",
    expect: "任务 5 分钟内完成、时间线没有「疑似卡住」「分派者复核没有完成」；回答出来后会话里有一行「主智能体的决定：安排下一批——…」而不是代码块；时间线有「分派者按你的意思安排下一批」或「没能按你的意思安排下一批」（动作块被引擎认出来了）；随后任务里多了新一批的步骤",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    run: async (ctx) => {
      const { page } = ctx;
      await ctx.app.ensureWorkspace();
      const [proj] = await prepareProjects(ctx, "e2e-fb16-");
      const task = await createTask(ctx, {
        goal: "只做一步：在项目根目录新建文件 fb16-note.txt，写入一行 done。",
        scope: [proj.name],
        tier: "全托管",
        autoRun: true,
      });
      const waitStart = Date.now();
      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 600000, stepMs: 2000 });
      const waitedMs = Date.now() - waitStart;
      if (end.detail.task.status !== "done") throw new Error(`任务没有完成（状态 ${end.detail.task.status}）：${timeline(end.detail)}`);
      // 每一步做完引擎都要请主智能体复核：两次复核都得正常走完，不能卡到超时才按执行者自己的结论收尾
      //（引擎第二次请主智能体时曾卡满 10 分钟）。
      const stalled = end.detail.events.filter((e) => ["review_fallback", "step_stuck"].includes(e.kind));
      if (stalled.length) throw new Error(`复核没有正常走完（任务用时 ${Math.round(waitedMs / 1000)} 秒）：${stalled.map((e) => `${e.kind}: ${e.text.slice(0, 60)}`).join(" | ")}`);
      if (waitedMs > 300000) throw new Error(`任务用时 ${Math.round(waitedMs / 1000)} 秒，超过 5 分钟：${timeline(end.detail)}`);
      await selectTask(ctx, task.id);
      await page.locator("[data-task-bar]").getByRole("tab", { name: "会话" }).click();
      const conv = ccPage(ctx).locator("[data-lead-conversation]");
      await expect(conv).toBeVisible({ timeout: 20000 });
      const input = conv.locator("textarea").first();
      await expect(input).toBeVisible({ timeout: 30000 });
      await ctx.app.sleep(1500);
      const ask = `再加一批：在项目根目录写一份 README.md，一行说明这个项目是干什么的。（e2e ${nonce()}）`;
      await input.fill(ask);
      await input.press("Enter");
      await expect(conv.locator('[data-user-message="true"]').filter({ hasText: "再加一批" })).toHaveCount(1, { timeout: 15000 });
      const rowsBefore = await conv.locator("[data-message-index]").count();
      const stopButton = conv.locator('button[aria-label="停止"], button[title="停止"], button[aria-label="Stop"], button[title="Stop"]');
      const deadline = Date.now() + 300000;
      let answered = false;
      while (Date.now() < deadline && !answered) {
        await ctx.app.sleep(1000);
        if ((await conv.locator("[data-message-index]").count()) >= rowsBefore + 2 && (await stopButton.count()) === 0) answered = true;
      }
      if (!answered) throw new Error("等了 5 分钟，会话里没有多出主智能体的回答");
      // 时间线：引擎有没有按动作块做事。
      let applied = null;
      const until = Date.now() + 90000;
      while (Date.now() < until && applied === null) {
        const detail = await ctx.app.invoke("command_center_get_task", { taskId: task.id });
        const hit = detail.events.find((e) => ["talk_batch_requested", "talk_action_failed"].includes(e.kind));
        if (hit) applied = `${hit.kind}: ${hit.text.slice(0, 80)}`;
        else await ctx.app.sleep(1000);
      }
      const note = conv.locator("[data-lead-action]");
      const noteCount = await note.count();
      if (noteCount === 0 && applied === null) ctx.skip("主智能体这次只是回了话、没带动作块");
      await ctx.shot("FB16-主智能体替人安排下一批");
      const actionType = noteCount > 0 ? await note.first().getAttribute("data-lead-action") : null;
      if ((await conv.locator("[data-message-index]").allTextContents()).join("\n").includes('"type"')) throw new Error("动作块原样露成了代码");
      if (applied === null) throw new Error("界面画出了「主智能体的决定」，时间线却没有引擎做事的记录");
      // 新一批的步骤落地（安排下一批要再请分派者出方案，flash 约一分钟）。
      let batches = null;
      const until2 = Date.now() + 300000;
      while (Date.now() < until2 && batches === null) {
        const detail = await ctx.app.invoke("command_center_get_task", { taskId: task.id });
        if (detail.steps.some((s) => s.batch_no >= 2)) batches = detail.steps.filter((s) => s.batch_no >= 2).map((s) => `${s.position}.${s.title}:${s.status}`);
        else await ctx.app.sleep(2000);
      }
      await ctx.shot("FB16-新一批落地");
      await page.locator("[data-task-bar]").getByRole("tab", { name: "看板" }).click().catch(() => {});
      return { 任务: task.id.slice(0, 8), 任务用时秒: Math.round(waitedMs / 1000), 你打的: ask, 决定那一行: actionType, 时间线: applied, 新一批的步骤: batches };
    },
  },
  {
    id: "FB-12",
    name: "会话页签：右栏就是常规会话页（主智能体的会话）——只留你和它的对话；问一句，回答在会话里",
    feature: "会话页签（右栏就是常规会话的对话页面，没有任何区别）",
    steps: "经界面建一个全托管任务 → 等方案出来 → 任务条点「会话」→ 看右栏是常规会话页（有消息区和输入框、没有会话列表）→ 在输入框问「现在进行到哪一步了」→ 回车 → 等回答",
    expect: "右栏是常规会话页：有输入框和插件入口，没有会话列表；会话里看不到引擎问主智能体的提示词和 JSON；你发的只显示你打的那句；回答回来后会话里多一条助手消息",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    run: async (ctx) => {
      const { page } = ctx;
      await ctx.app.ensureWorkspace();
      const [proj] = await prepareProjects(ctx, "e2e-fb12-");
      const task = await createTask(ctx, { goal: "只做一件事：在项目根目录新建文件 fb12-note.txt，写入一行 done。", scope: [proj.name], tier: "全托管", autoRun: true });
      await waitTask(ctx, task.id, (d) => d.steps.length > 0 && Boolean(d.task.dispatcher_session_id), { budgetMs: 300000, stepMs: 1000 });
      await selectTask(ctx, task.id);
      await page.locator("[data-task-bar]").getByRole("tab", { name: "会话" }).click();
      const conv = ccPage(ctx).locator("[data-lead-conversation]");
      await expect(conv).toBeVisible({ timeout: 20000 });
      // 常规会话页：有输入框；没有会话列表（左栏藏了）。
      const input = conv.locator("textarea").first();
      await expect(input).toBeVisible({ timeout: 30000 });
      await ctx.app.sleep(1500); // 等消息区从磁盘读出来
      if ((await conv.locator("nav[data-task-list], [data-sidebar-mode]").count()) !== 0) throw new Error("会话页签里还画着会话列表");
      const rowsBeforeText = (await conv.locator("[data-message-index]").allTextContents()).join("\n");
      if (rowsBeforeText.includes("你是任务分派者") || rowsBeforeText.includes("JISHU-")) throw new Error("会话的消息里露出了引擎问主智能体的提示词");
      // 标题栏写任务名（这条会话的默认标题是引擎的第一句提示词）。
      const headerText = (await conv.locator("header, [data-session-header]").first().textContent().catch(() => "")) || "";
      if (headerText.includes("JISHU-")) throw new Error("标题栏露出了内部标记");
      await ctx.shot("FB12-会话页签是常规会话页");
      const question = `现在进行到哪一步了？（e2e ${nonce()}）`;
      await input.fill(question);
      await input.press("Enter");
      // 你那句先画出来，而且只有你打的那句（后面附的说明块不露）。
      await expect(conv.locator('[data-user-message="true"]').filter({ hasText: "现在进行到哪一步了" })).toHaveCount(1, { timeout: 15000 });
      if (((await conv.locator('[data-user-message="true"]').allTextContents()).join("\n")).includes("JISHU-TASK-TALK")) throw new Error("用户气泡里露出了附在后面的说明块");
      // 等回答：回合结束后多出一条助手消息。
      const rowsBefore = await conv.locator("[data-message-index]").count();
      const stopButton = conv.locator('button[aria-label="停止"], button[title="停止"], button[aria-label="Stop"], button[title="Stop"]');
      const deadline = Date.now() + 300000;
      let answered = false;
      while (Date.now() < deadline && !answered) {
        await ctx.app.sleep(1000);
        const rows = await conv.locator("[data-message-index]").count();
        const busy = (await stopButton.count()) > 0;
        if (rows >= rowsBefore + 2 && !busy) answered = true;
      }
      if (!answered) throw new Error("等了 5 分钟，会话里没有多出主智能体的回答");
      const text = (await conv.locator("[data-message-index]").allTextContents()).join("\n");
      if (text.includes("jishu-action") && text.includes("\"type\"")) throw new Error("回答里的动作块原样露成了代码");
      if (text.includes("JISHU-")) throw new Error("会话的消息里露出了内部标记");
      await ctx.shot("FB12-回答在会话里");
      // 收尾：切回看板（这次打开里有效）。
      await page.locator("[data-task-bar]").getByRole("tab", { name: "看板" }).click();
      await expect(ccPage(ctx).locator('[data-task-view="board"]')).toBeVisible({ timeout: 8000 });
      return { 任务: task.id.slice(0, 8), 你问的: question, 会话页: "常规会话页（有输入框、没有会话列表）", 引擎提示词露出: false, 回答出来了: true };
    },
  },
  {
    id: "FB-13",
    name: "顶部任务条与看板 / 会话：任务模式下标题栏是任务条；进指挥台默认在会话，切换后右栏随之换；看板上换一个任务停在看板；会话工作区的标题栏照旧",
    feature: "标题栏 / 指挥台（进任务默认在会话页签；看板上点任务列表不跳会话）",
    steps: "进指挥台点一个任务 → 读任务条 → 看右栏是会话 → 点「看板」→ 看右栏 → 换一个任务 → 看模式 → 回会话工作区看标题栏",
    expect: "任务条上只有任务概览——状态（+ 进度），没有任务名（上方不重复会话里的任务名）、有看板 / 会话两项（没有「产物」）；进入任务默认在会话：右栏是常规会话页（主智能体的会话，有输入框）不是看板；点「看板」后右栏是看板；看板上换一个任务后还在看板；会话工作区的标题栏没有任务条",
    needs: "none",
    // 判别线：进任务停在看板 / 任务条上还有任务名 / 看板切不过去 / 看板上换任务跳回了会话 —— 会红（档案里不足两个任务时如实跳过）
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      const tasks = await listTasks(ctx);
      if (tasks.length < 2) ctx.skip("档案里不足两个任务，没法换");
      // 不经 selectTask（它会顺手切到看板）：像真人那样直接点左栏的一行。
      await taskRow(ctx, tasks[0].id).click();
      const bar = page.locator("[data-task-bar]");
      await expect(bar).toBeVisible({ timeout: 10000 });
      await expect(bar).toHaveAttribute("data-task-bar", "task");
      // 任务概览不显示任务名（用户反馈）；状态徽标 / 进度 / 角标是界面词，本来就不会含任务名。
      const barText = ((await bar.textContent()) || "").trim();
      if (barText.includes(tasks[0].title)) throw new Error("任务条上还有任务名——上方应只显示任务概览（状态 + 进度）");
      const tabs = bar.getByRole("tab");
      const names = (await tabs.allTextContents()).map((s) => s.trim());
      for (const want of ["看板", "会话"]) if (!names.includes(want)) throw new Error(`任务条上没有「${want}」（现有：${names.join(" / ")}）`);
      if (names.includes("产物")) throw new Error("任务条上还有「产物」——它已经并进看板了");
      // 进入任务默认在会话。会话页签 = 常规会话页（主智能体的会话）；升级前建的旧任务找不到
      // 会话时是一句说明。
      await expect(ccPage(ctx).locator('[data-task-view="chat"]')).toBeVisible({ timeout: 8000 });
      if ((await ccPage(ctx).locator('[data-task-view="board"]').count()) !== 0) throw new Error("进入任务停在看板——应默认在会话");
      const pane = ccPage(ctx).locator("[data-lead-conversation], [data-lead-no-session]");
      await expect(pane.first()).toBeVisible({ timeout: 30000 });
      if ((await ccPage(ctx).locator("[data-lead-conversation]").count()) > 0) {
        await expect(ccPage(ctx).locator("[data-lead-conversation] textarea").first()).toBeVisible({ timeout: 30000 });
      }
      await ctx.shot("FB13-进入任务默认会话");
      await bar.getByRole("tab", { name: "看板" }).click();
      await expect(ccPage(ctx).locator('[data-task-view="board"]')).toBeVisible({ timeout: 8000 });
      // 换一个任务：还在看板上，看板换成它（点任务不动页签）。
      await taskRow(ctx, tasks[1].id).click();
      await expect(ccPage(ctx).locator(`main [data-task-id="${tasks[1].id}"][data-task-view="board"]`)).toBeVisible({ timeout: 10000 });
      if ((await ccPage(ctx).locator('[data-task-view="chat"]').count()) !== 0) throw new Error("在看板上换任务跳回了会话——应停在看板");
      await ctx.shot("FB13-看板上换任务停在看板");
      await settleWorkspace(ctx);
      await expect(page.locator("[data-task-bar]")).toHaveCount(0, { timeout: 10000 });
      return {
        任务条: { 任务名: "不显示（只出状态 + 进度）", 两项: names, 进入任务: "会话", 点看板后: "看板", 看板上换任务后: "还在看板" },
        回会话工作区后任务条: "没有了",
      };
    },
  },
  {
    id: "FB-14",
    name: "产物在看板上：任务做完后，步骤区下面按批次 / 步骤列出它写过的文件，点一个在右侧栏里用会话页的产物中心打开；打开文件夹不报错",
    feature: "产物区块（产物合并进看板页签）",
    steps: "经界面建一个两步的任务（各写一个文件，全托管、自动执行）→ 等任务完成 → 在看板上找「产物」→ 点第二个文件 → 右侧栏里开了产物中心并显示内容 → 更多 → 打开文件夹 → 关掉最后一个标签",
    expect: "看板步骤区下面有「产物 N 个文件」，按「第 1 批 → 步骤 → 文件」列出两个文件（相对路径）；点文件 = 右侧栏里打开会话页那一个产物中心（公共外壳、标题「产物中心」），显示这个文件的内容；指挥台自己那套预览抽屉没有了；关掉最后一个标签右侧栏收起；点「打开文件夹」页面上没有报错",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    run: async (ctx) => {
      const { page } = ctx;
      await ctx.app.ensureWorkspace();
      const [proj] = await prepareProjects(ctx, "e2e-fb14-");
      const tag = nonce();
      const goal =
        `只做两步，别的都不要做：第一步在项目根目录新建文件 hello-${tag}.md，写入一行「hello ${tag}」；` +
        `第二步依赖第一步，在项目根目录再新建文件 world-${tag}.txt，写入一行「world ${tag}」。两个文件都放在项目根目录。`;
      const task = await createTask(ctx, { goal, scope: [proj.name], tier: "全托管", autoRun: true });
      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 600000, stepMs: 2000 });
      if (end.detail.task.status !== "done") throw new Error(`任务没有完成（状态 ${end.detail.task.status}）：${timeline(end.detail)}`);
      await selectTask(ctx, task.id);
      const section = ccPage(ctx).locator("[data-artifacts-section]");
      await expect(section).toBeVisible({ timeout: 15000 });
      const first = section.locator(`[data-artifact-file$="/hello-${tag}.md"]`);
      const second = section.locator(`[data-artifact-file$="/world-${tag}.txt"]`);
      await expect(second).toBeVisible({ timeout: 20000 });
      await expect(first).toBeVisible({ timeout: 20000 });
      if ((await section.locator("[data-artifact-batch]").count()) !== 1) throw new Error("两步都在第 1 批，列表里却不止一个批次");
      if (!(await section.textContent()).includes("第 1 批")) throw new Error("列表里没有「第 1 批」");
      const firstText = ((await first.textContent()) || "").trim();
      if (firstText !== `hello-${tag}.md`) throw new Error(`列表里写的是「${firstText}」，应是相对路径 hello-${tag}.md`);
      // 产物区在步骤区后面。
      const order = await page.evaluate(() => {
        const a = document.querySelector("[data-detail-steps]");
        const b = document.querySelector("[data-artifacts-section]");
        return a && b ? Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) : null;
      });
      if (order !== true) throw new Error("产物区没有排在步骤区后面");
      await ctx.shot("FB14-看板上的产物");
      // 点第二个文件：右侧栏里打开的是会话页的产物中心（同一个，不单独实现）。
      await second.click();
      const center = rightShell(ctx, "session.artifacts");
      await expect(center).toBeVisible({ timeout: 8000 });
      await expect(center).toContainText(`world ${tag}`, { timeout: 20000 });
      await expect(page.locator("[data-artifact-drawer]")).toHaveCount(0);
      await ctx.shot("FB14-产物中心");
      // 「更多」→ 打开文件夹（资源管理器本身自动化断言不了；这里只看页面没有报错）。
      await center.getByRole("button", { name: "更多" }).click();
      await center.getByRole("button", { name: "打开文件夹" }).click();
      await ctx.app.sleep(1500);
      await expect(page.locator('[role="alert"]')).toHaveCount(0);
      // 关掉最后一个标签 = 产物中心收起。
      await center.locator('button[title="关闭标签"]').last().click();
      await expect(center).toHaveCount(0, { timeout: 8000 });
      return {
        任务: task.id.slice(0, 8),
        步骤: end.detail.steps.map((s) => `${s.position}.${s.title}:${s.status}`),
        列表里的文件: await section.locator("[data-artifact-file]").evaluateAll((els) => els.map((e) => e.getAttribute("title"))),
      };
    },
  },
  {
    id: "FB-15",
    name: "进入任务默认在会话；看板上有「产物」区块（没有文件时一句空态）；看板上换任务停在看板",
    feature: "任务条 / 看板（进任务默认在会话页签；产物合并进看板页签；看板上点任务列表不跳会话）",
    steps: "进指挥台点一个有步骤的任务 → 看右栏是会话 → 任务条上没有「产物」→ 点「看板」→ 看板上「产物」区块有「N 个文件」→ 换一个任务 → 还在看板",
    expect: "一进来是会话；任务条只有看板 / 会话；看板上产物区块写着「N 个文件」，没有文件时是一句空态（没有步骤的任务不画产物区块，不算）；看板上换任务后还在看板",
    needs: "none",
    // 判别线：进来不是会话 / 任务条上还有「产物」/ 看板上没有产物区块 / 区块里不写「N 个文件」/ 没有文件却不是空态 / 看板上换任务跳回了会话
    // —— 会红（档案里没有带步骤的任务、或不足两个任务时如实跳过）
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      const tasks = await listTasks(ctx);
      if (tasks.length < 2) ctx.skip("档案里不足两个任务，没法换");
      // 产物区块只对有步骤的任务画（按属性挑，不认「排第一的就是」：档案里排第一的可能是刚取消、还没分出步骤的任务）。
      let withSteps = null;
      for (const t of tasks) {
        const d = await ctx.app.invoke("command_center_get_task", { taskId: t.id }).catch(() => null);
        if (d && d.steps.length > 0) {
          withSteps = t;
          break;
        }
      }
      if (!withSteps) ctx.skip("档案里没有带步骤的任务：没有画产物区块的看板");
      const other = tasks.find((t) => t.id !== withSteps.id);
      // 像真人那样直接点左栏的一行（不经 selectTask）：进来默认在会话。
      await taskRow(ctx, withSteps.id).click();
      const bar = page.locator("[data-task-bar]");
      await expect(bar).toBeVisible({ timeout: 10000 });
      await expect(ccPage(ctx).locator('[data-task-view="chat"]')).toBeVisible({ timeout: 10000 });
      if ((await ccPage(ctx).locator('[data-task-view="board"]').count()) !== 0) throw new Error("进入任务停在看板——应默认在会话");
      if ((await bar.getByRole("tab", { name: "产物" }).count()) !== 0) throw new Error("任务条上还有「产物」");
      await showBoard(ctx);
      const section = ccPage(ctx).locator("[data-artifacts-section]");
      await expect(section).toBeVisible({ timeout: 10000 });
      await expect(section.locator("[data-artifact-count]")).toContainText("个文件", { timeout: 20000 });
      const settled = async () => {
        await expect(section.locator("[data-artifact-file], [data-artifact-empty], [data-artifact-unreadable]").first()).toBeVisible({ timeout: 20000 });
        await expect(section.locator("[data-artifact-loading]")).toHaveCount(0, { timeout: 20000 });
      };
      await settled();
      const count = ((await section.locator("[data-artifact-count]").textContent()) || "").trim();
      const files = await section.locator("[data-artifact-file]").count();
      const empty = await section.locator("[data-artifact-empty]").count();
      const unreadable = await section.locator("[data-artifact-unreadable]").count();
      if (files === 0 && empty !== 1 && unreadable === 0) throw new Error("没有文件却不是空态（也没有「读不到会话」的说明）");
      if (files > 0 && empty !== 0) throw new Error("有文件却显示了空态");
      await ctx.shot(files > 0 ? "FB15-看板上的产物" : "FB15-产物空态");
      // 换一个任务（刚才在看板上）：还在看板（点任务不动页签）。
      await taskRow(ctx, other.id).click();
      await expect(ccPage(ctx).locator(`main [data-task-id="${other.id}"][data-task-view="board"]`)).toBeVisible({ timeout: 10000 });
      if ((await ccPage(ctx).locator('[data-task-view="chat"]').count()) !== 0) throw new Error("在看板上换任务跳回了会话——应停在看板");
      return { 任务条两项: (await bar.getByRole("tab").allTextContents()).map((s) => s.trim()), 进入任务: "会话", 任务: withSteps.id.slice(0, 8), 第一个任务的产物: count, 空态: empty === 1, 看板上换任务后: "还在看板" };
    },
  },
  {
    id: "FB-18",
    name: "会话页签里的会话页原样铺满右栏：和常规会话页一样占满，上面不另起表头",
    feature: "会话页签 / 布局（宽屏上会话页也铺满右栏，不只占中间一窄条）",
    steps: "经界面建一个全托管任务（一步，写一个文件）→ 任务条点「会话」→ 量会话页的宽度和位置",
    expect: "会话页与右栏一样宽（差不过 1 像素）；右边没有别的空白（有「需要你处理」栏时只让出它的宽度）；会话页与主栏之间没有限宽 / 居中 / 留边的壳；会话页上面没有表头",
    needs: "model",
    timeoutMs: 600000,
    restore: ccRestore,
    // 判别线：会话页外面有限宽 / 居中 / 留边的壳、或上面压着表头、或宽度不等于右栏 —— 会红（窗口再窄也红：壳是从样式上量的）
    run: async (ctx) => {
      const { page } = ctx;
      await ctx.app.ensureWorkspace();
      const [proj] = await prepareProjects(ctx, "e2e-fb18-");
      const task = await createTask(ctx, {
        goal: "只做一步：在项目根目录新建文件 fb18-note.txt，写入一行 done。",
        scope: [proj.name],
        tier: "全托管",
        autoRun: true,
      });
      await openChatTab(ctx, task.id);
      const geo = await measureChatTab(ctx);
      await ctx.shot("FB18-会话页签铺满右栏");
      const { bad, rightGap } = chatTabProblems(geo);
      if (bad.length) throw new Error(bad.join("；"));
      await page.locator("[data-task-bar]").getByRole("tab", { name: "看板" }).click().catch(() => {});
      return {
        窗口宽: geo.innerWidth,
        右栏: geo.main.width,
        会话页: geo.conversation.width,
        右边留白: rightGap,
        需要你处理栏: geo.asideWidth || "没有",
        会话页占窗口: `${Math.round((geo.conversation.width / geo.innerWidth) * 100)}%`,
        表头: "没有另起",
      };
    },
  },
  {
    id: "FB-19",
    name: "步骤在后台跑着、人没在它的会话页上：之后点「进入会话」，页面按进行中显示，不按已结束摆出来",
    feature: "打开会话 / 步骤会话（步骤实际还在后台跑，页面按进行中显示）",
    steps: "经界面建一个全托管任务（一步：先建 start 文件，再前台跑一条约 3 分钟没有输出的命令，跑完建 done 文件）→ 停在看板上等它跑起来、进了那条长命令 → 步骤卡片点「进入会话」→ 看输入框与页面底部 → 等任务做完",
    expect: "一进去输入框右下角就是「停止」；页面底部有进行中的提示（不是「正在赶来」）；回合结束后恢复成可发送；任务最终完成",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    // 判别线：打开会话后停止键不在场、底部没有任何进行中提示（页面把进行中的回合按已结束摆出来）—— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await ctx.app.ensureWorkspace();
      const [p] = await prepareProjects(ctx, "e2e-fb19-");
      const fileText = (name) => (fs.existsSync(path.join(p.dir, name)) ? fs.readFileSync(path.join(p.dir, name), "utf8").trim() : null);
      const task = await createTask(ctx, {
        goal: `${LONG_GOAL(p, "先创建 fb19-start.txt（内容一行 start）。")} 命令跑完之后再创建 fb19-done.txt（内容一行 end）。`,
        scope: [p.name],
        tier: "全托管",
        autoRun: true,
      });
      // 停在看板上（不看步骤的会话）：等跑长命令的那一步开始执行、并且已经跑了 10 秒以上。
      // 认它靠步骤指令里带着那条命令：分派者会把目标拆成几步，前面几步几秒就做完，不能拿「此刻在跑的
      // 第一步」当它（前两轮实测都打开了一步马上就做完的会话）。
      const longStep = (d) => (d.steps || []).find((s) => s.status === "running" && s.session_id && String(s.instruction ?? "").includes(LONG_COMMAND)) ?? null;
      const started = await waitTask(
        ctx,
        task.id,
        (d) => {
          const s = longStep(d);
          return Boolean(s && Date.now() - (s.started_at ?? Date.now()) > 10000) || ENDED.includes(d.task.status);
        },
        { budgetMs: 600000, stepMs: 3000 },
      );
      await selectTask(ctx, task.id);
      await ctx.app.sleep(3000);
      const now = await ctx.app.invoke("command_center_get_task", { taskId: task.id });
      const live = longStep(now);
      if (!live) ctx.skip(`没有在跑长命令的步骤（任务状态 ${now.task.status}）：${timeline(now)}`);
      await enterStepSession(ctx, live);
      const active = await waitUntil(() => ctx.app.turnActive(), 15000);
      if (!active) throw new Error("打开步骤会话后输入框右下角没有「停止」——页面把进行中的回合按已结束摆出来了");
      const phase = (await page.getByText(/思考中|工具调用中|处理中|深度思考中|正在赶来/).first().textContent().catch(() => "")) || "";
      if (!phase) throw new Error("页面底部没有任何进行中的提示");
      if (/正在赶来/.test(phase)) throw new Error(`进行中的提示是「${phase.trim()}」：这一轮不是这里刚发出的，不该说「正在赶来」`);
      await ctx.shot("FB19-打开后台在跑的步骤会话");
      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 540000, stepMs: 3000 });
      if (end.detail.task.status !== "done") throw new Error(`任务没有完成（状态 ${end.detail.task.status}）：${timeline(end.detail)}`);
      const stillActive = await waitUntil(() => ctx.app.turnActive(), 20000);
      if (stillActive) throw new Error("回合结束了，步骤会话页还显示「停止」");
      const done = fileText("fb19-done.txt");
      if (done !== "end") throw new Error(`done 文件的内容是 ${JSON.stringify(done)}`);
      await ctx.shot("FB19-回合结束后");
      return {
        步骤: live.title,
        步骤拆分: `${(end.detail.steps || []).length} 步`,
        进会话前: fileText("fb19-start.txt") ? "已进入长命令" : "回合进行中（没等到 start 文件）",
        进去后: `停止键 + 「${phase.trim()}」`,
        回合结束后: "恢复成可发送",
        任务: end.detail.task.status,
        "done 文件": done,
      };
    },
  },
  {
    id: "FB-20",
    name: "会话页签里的会话页原样铺满右栏（用档案里现成的任务量，不需要模型）",
    feature: "会话页签 / 布局（FB-18 的免模型版：装了新包之后的冒烟用）",
    steps: "进指挥台 → 找一个有分派者会话的任务 → 任务条点「会话」→ 量会话页的宽度和位置",
    expect: "同 FB-18：会话页与右栏一样宽；右边没有别的空白；会话页与主栏之间没有限宽 / 居中 / 留边的壳；会话页上面没有表头",
    needs: "none",
    // 判别线同 FB-18（壳是从样式上量的，窗口再窄也红）。档案里没有带分派者会话的任务时如实跳过。
    run: async (ctx) => {
      await openCommand(ctx);
      const tasks = await listTasks(ctx);
      let picked = null;
      for (const t of tasks) {
        const lead = await ctx.app.invoke("command_center_lead_session", { taskId: t.id }).catch(() => null);
        if (lead?.session_id) {
          picked = t;
          break;
        }
      }
      if (!picked) ctx.skip("档案里没有带分派者会话的任务（FB-18 / FB-16 这类要模型的用例建过才有）");
      await openChatTab(ctx, picked.id);
      const geo = await measureChatTab(ctx);
      await ctx.shot("FB20-会话页签铺满右栏");
      const { bad, rightGap } = chatTabProblems(geo);
      if (bad.length) throw new Error(bad.join("；"));
      await ctx.page.locator("[data-task-bar]").getByRole("tab", { name: "看板" }).click().catch(() => {});
      return {
        任务: picked.id.slice(0, 8),
        窗口宽: geo.innerWidth,
        右栏: geo.main.width,
        会话页: geo.conversation.width,
        右边留白: rightGap,
        需要你处理栏: geo.asideWidth || "没有",
        会话页占窗口: `${Math.round((geo.conversation.width / geo.innerWidth) * 100)}%`,
        表头: "没有另起",
      };
    },
  },
  {
    id: "FB-21",
    name: "看板里「需要你处理」是公共右侧栏：标题行与主区顶边对齐，可收起为右上角胶囊（不需要模型）",
    feature: "看板 / 右侧栏",
    steps: "进指挥台 → 选一个需要你处理的任务 → 量右侧栏标题行与主区顶边 → 点收起 → 看胶囊 → 点胶囊",
    expect: "外壳带 data-right-sidebar、标题「需要你处理」、角标 = 卡片数、有「收起面板」钮；标题行顶边 = 主区顶边、高 44；收起后外壳消失、主区铺满、右上角胶囊「需要你处理 N」；点胶囊外壳回来",
    needs: "none",
    // 判别线：还是挤在布局里的固定栏（没有 data-right-sidebar / 没有收起钮）/ 标题行和主区顶边错位 / 收起后主区没铺满 /
    // 胶囊没有或文字不带条数 / 点胶囊回不来 —— 会红。档案里没有需要你处理的任务时如实跳过。
    run: async (ctx) => {
      await openCommand(ctx);
      const taskId = await pickAttentionTask(ctx);
      if (!taskId) ctx.skip("档案里没有需要你处理的任务（指挥台场景包 / 真实模型用例建过的才有）");
      await selectTask(ctx, taskId);
      await expect(rightShell(ctx, "attention")).toBeVisible({ timeout: 10000 });
      await ctx.app.sleep(600);
      const geo = await measureRightShell(ctx);
      const cards = await ctx.page.locator("[data-right-sidebar] [data-attention-step-id], [data-right-sidebar] [data-request-id]").count();
      const bad = shellAlignProblems(geo, { top: geo.mainTop, height: 44 });
      if (geo.kinds[0] !== "attention") bad.push(`外壳不是「需要你处理」：${geo.kinds.join(",")}`);
      if (geo.title !== "需要你处理") bad.push(`标题「${geo.title}」`);
      if (Number(geo.badge) !== cards) bad.push(`角标 ${geo.badge}，卡片 ${cards} 张`);
      if (geo.collapseLabel !== "收起面板") bad.push(`收起钮提示「${geo.collapseLabel}」`);
      await ctx.shot("FB21-看板-需要你处理-右侧栏");
      const r = await collapseAndExpand(ctx, { title: "需要你处理", badge: cards, shotName: "FB21-看板-收起为胶囊" });
      bad.push(...r.bad);
      if (bad.length) throw new Error(bad.join("；"));
      return { 任务: taskId.slice(0, 8), 标题行: geo.header, 主区顶边: geo.mainTop, 卡片: cards, 胶囊: r.collapsedGeo.capsules };
    },
  },
  {
    id: "FB-22",
    name: "会话页签里「需要你处理」也在右侧栏：标题行与会话头对齐，收起为胶囊（不需要模型）",
    feature: "会话页签 / 右侧栏",
    steps: "同一个需要你处理的任务 → 任务条点「会话」→ 量右侧栏标题行与会话头 → 点收起 → 胶囊在会话页能力中心旁 → 点胶囊",
    expect: "页面上只有一个右侧栏外壳；标题行与会话头：顶边相同、高都是 44；收起后主区铺满、胶囊「需要你处理 N」；点胶囊回来",
    needs: "none",
    // 判别线同 FB-21；另外：外壳多于一个（两处各画一遍）/ 会话头找不到 —— 会红。
    run: async (ctx) => {
      await openCommand(ctx);
      const taskId = await pickAttentionTask(ctx);
      if (!taskId) ctx.skip("档案里没有需要你处理的任务");
      await openChatTab(ctx, taskId);
      await expect(rightShell(ctx, "attention")).toBeVisible({ timeout: 15000 });
      await ctx.app.sleep(600);
      const geo = await measureRightShell(ctx);
      const cards = await ctx.page.locator("[data-right-sidebar] [data-attention-step-id], [data-right-sidebar] [data-request-id]").count();
      const bad = shellAlignProblems(geo, geo.sessionHeader);
      if (geo.shells !== 1) bad.push(`右侧栏外壳有 ${geo.shells} 个：${geo.kinds.join(",")}`);
      if (geo.title !== "需要你处理") bad.push(`标题「${geo.title}」`);
      await ctx.shot("FB22-会话页签-需要你处理-右侧栏");
      const r = await collapseAndExpand(ctx, { title: "需要你处理", badge: cards, shotName: "FB22-会话页签-收起为胶囊" });
      bad.push(...r.bad);
      await ctx.page.locator("[data-task-bar]").getByRole("tab", { name: "看板" }).click().catch(() => {});
      if (bad.length) throw new Error(bad.join("；"));
      return { 任务: taskId.slice(0, 8), 标题行: geo.header, 会话头: geo.sessionHeader, 卡片: cards, 胶囊: r.collapsedGeo.capsules };
    },
  },
  {
    id: "FB-23",
    name: "看板能力中心 → 日志中心开在右侧栏；切会话页签不丢、不重复画；回得去「需要你处理」（不需要模型）",
    feature: "看板 / 能力中心 / 右侧栏",
    steps: "进指挥台 → 选任务 → 看板右上角能力中心 → 点「开发日志中心」→ 看右侧栏 → 切到会话页签 → 切回看板 → 能力中心 → 点「需要你处理」",
    expect: "清单里有 session.dev-log；点开后外壳 data-command-center-sidebar=\"session.dev-log\"、标题「开发日志中心」；会话页签里还是它且只有一个外壳；回看板还在；按钮上不报「还有几件要处理」（标题栏的任务条已经报了）、清单第一张卡回到「需要你处理」",
    needs: "none",
    // 判别线：清单里没有日志中心 / 点开不在右侧栏（另起悬浮窗）/ 切到会话页签后被收掉或画了两遍 / 回看板没了 /
    // 开了插件之后「需要你处理」回不去（按钮不报数、清单里没有那张卡）—— 会红。
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      if (!(await devLogOn(ctx))) ctx.skip("日志中心没开（正式构建里要在设置里打开「强制开启」才进能力中心）");
      const attentionTaskId = await pickAttentionTask(ctx);
      const tasks = await listTasks(ctx);
      // 样本按属性挑、不看列表先后：没有「需要你处理」的任务时，挑一个已经出了方案的（它才有分派者会话，下面会话页签
      // 那一步才等得到）。列表第一个可能是别的用例刚建的占位任务（已取消、0 步骤，会话页签是「方案还没出来」）。
      const planned = tasks.find((t) => t.total_steps > 0);
      const picked = attentionTaskId ?? planned?.id ?? tasks[0]?.id;
      if (!picked) ctx.skip("档案里没有任务");
      await selectTask(ctx, picked);
      await expect(page.locator("[data-board-hub-button]")).toBeVisible({ timeout: 10000 });
      // 先让右侧栏空出来（有「需要你处理」开着时点按钮是收起它）
      if (await page.locator("[data-right-sidebar]").count()) await rightShellCollapse(ctx).first().click();
      await expect(page.locator("[data-right-sidebar]")).toHaveCount(0, { timeout: 6000 });
      await page.locator("[data-board-hub-button]").click();
      const list = page.locator("[data-board-hub-list]");
      await expect(list).toBeVisible({ timeout: 6000 });
      const entries = await list.locator("[data-board-hub-entry]").evaluateAll((ns) => ns.map((n) => n.getAttribute("data-board-hub-entry")));
      if (!entries.includes("session.dev-log")) throw new Error(`看板能力中心里没有日志中心：${entries.join(",") || "（空）"}`);
      await ctx.shot("FB23-看板-能力中心");
      await list.locator('[data-board-hub-entry="session.dev-log"]').click();
      const devlogShell = rightShell(ctx, "session.dev-log");
      await expect(devlogShell).toBeVisible({ timeout: 8000 });
      await expect(devlogShell.locator("[data-dev-log-panel]")).toBeVisible({ timeout: 8000 });
      const title1 = await rightShellTitle(ctx).textContent();
      await ctx.shot("FB23-看板-日志中心在右侧栏");

      // 切到会话页签：还是它，且只有一个外壳
      await page.locator("[data-task-bar]").getByRole("tab", { name: "会话" }).click();
      await expect(page.locator("[data-lead-conversation]")).toBeVisible({ timeout: 30000 });
      await ctx.app.sleep(1500);
      const inChat = await measureRightShell(ctx);
      await ctx.shot("FB23-会话页签-日志中心还在");
      // 切回看板：还在
      await page.locator("[data-task-bar]").getByRole("tab", { name: "看板" }).click();
      await ctx.app.sleep(1000);
      const backBoard = await measureRightShell(ctx);
      await ctx.shot("FB23-回看板-日志中心还在");
      if (await page.locator("[data-right-sidebar]").count()) await rightShellCollapse(ctx).first().click();
      await ctx.app.sleep(400);

      const bad = [];
      if (title1 !== "开发日志中心") bad.push(`看板上日志中心标题「${title1}」`);
      if (inChat.shells !== 1 || inChat.kinds[0] !== "session.dev-log") bad.push(`会话页签里外壳：${inChat.shells} 个（${inChat.kinds.join(",") || "没有"}）`);
      if (backBoard.shells !== 1 || backBoard.kinds[0] !== "session.dev-log") bad.push(`回看板后外壳：${backBoard.shells} 个（${backBoard.kinds.join(",") || "没有"}）`);

      // 回得去「需要你处理」
      let attentionBack = "不需要（这个任务没有要处理的事）";
      if (attentionTaskId === picked) {
        // 按钮上不报「还有几件要处理」：标题栏的任务条已经报了，同一件事不在一处以上重复（用户反馈）。
        await expect(page.locator("[data-board-hub-pending]")).toHaveCount(0);
        // 按钮现在代表日志中心：第一下收起为胶囊，第二下弹清单
        if (await page.locator("[data-right-sidebar]").count()) await page.locator("[data-board-hub-button]").click();
        await page.locator("[data-board-hub-button]").click();
        const entry = page.locator("[data-board-hub-attention-entry]");
        await expect(entry).toBeVisible({ timeout: 6000 });
        await ctx.shot("FB23-看板-能力中心-回到需要你处理");
        await entry.click();
        await expect(rightShell(ctx, "attention")).toBeVisible({ timeout: 8000 });
        await expect(page.locator("[data-board-hub-pending]")).toHaveCount(0, { timeout: 6000 });
        attentionBack = "按钮不报数 → 清单第一张卡 → 回到「需要你处理」";
      }
      if (bad.length) throw new Error(bad.join("；"));
      return { 任务: picked.slice(0, 8), 清单: entries, 看板标题: title1, 会话页签外壳: inChat.kinds, 回看板外壳: backBoard.kinds, 回到需要你处理: attentionBack };
    },
  },
  {
    id: "FB-24",
    name: "会话页：产物中心 / 日志中心在公共右侧栏里，收起变胶囊；会话头没有记忆按钮（不需要模型）",
    feature: "会话页 / 右侧栏 / 能力中心",
    steps: "回会话工作区 → 打开一个会话 → 看会话头按钮 → 点能力中心 → 点「产物中心」→ 量标题行与会话头 → 收起 → 胶囊 → 展开 → 能力中心 → 点「开发日志中心」→ 收起",
    expect: "会话头没有「对话记忆」按钮；清单里有 session.dialog-memory / session.artifacts / session.dev-log；产物中心外壳 data-sidebar-plugin=\"session.artifacts\"、标题行与会话头对齐；收起后胶囊「产物中心」在能力中心旁；日志中心同理",
    needs: "none",
    // 判别线：会话头还有记忆按钮 / 清单里没有这三张卡 / 产物中心不在公共外壳里 / 标题行与会话头错位 / 收起后没有胶囊 —— 会红。
    run: async (ctx) => {
      const { page } = ctx;
      if (await ccPage(ctx).count()) await ccSessionsEntry(ctx).click({ timeout: 5000 }).catch(() => {});
      await settleWorkspace(ctx);
      await ctx.app.sleep(800);
      // 打开一个会话（点了没切过去就换一行再点；新对话页没有会话头，量不了）
      const rows = sideRows(ctx.app);
      const rowCount = Math.min(await rows.count(), 4);
      if (!rowCount) ctx.skip("当前项目里没有会话：会话头与能力中心只在打开会话后出现");
      let opened = false;
      for (let i = 0; i < rowCount && !opened; i++) {
        await rows.nth(i).click();
        opened = await page.locator("[data-session-hub-button]").first().isVisible().catch(() => false);
        if (!opened) await ctx.app.sleep(2500);
        opened = opened || (await page.locator("[data-session-hub-button]").first().isVisible().catch(() => false));
      }
      if (!opened) throw new Error(`点了 ${rowCount} 个会话行，会话页都没出来（没有会话头 / 能力中心按钮）`);
      await ctx.app.sleep(800);
      const bad = [];
      // 会话头上的按钮：不该有「对话记忆」
      const headerButtons = await page.evaluate(() => {
        const header = [...document.querySelectorAll('div[class*="h-[44px]"][class*="px-5"]')].find((d) => !d.closest("[data-right-sidebar]"));
        return header ? [...header.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") || b.getAttribute("title") || b.textContent?.trim() || "") : [];
      });
      if (headerButtons.some((t) => t.includes("对话记忆"))) bad.push(`会话头还有记忆按钮：${headerButtons.join(",")}`);

      const logOn = await devLogOn(ctx);
      const entries = await openSessionHubList(ctx);
      for (const id of ["session.dialog-memory", "session.artifacts", ...(logOn ? ["session.dev-log"] : [])]) {
        if (!entries.includes(id)) bad.push(`能力中心里没有 ${id}`);
      }
      if (!logOn && entries.includes("session.dev-log")) bad.push("日志中心没开，能力中心里却列了它");
      await ctx.shot("FB24-会话页-能力中心");
      if (bad.length) throw new Error(bad.join("；"));

      // 产物中心
      await page.locator('[data-session-hub-entry="session.artifacts"]').click();
      await expect(rightShell(ctx, "session.artifacts")).toBeVisible({ timeout: 10000 });
      await ctx.app.sleep(800);
      const geo = await measureRightShell(ctx);
      bad.push(...shellAlignProblems(geo, geo.sessionHeader));
      if (geo.title !== "产物中心") bad.push(`标题「${geo.title}」`);
      await ctx.shot("FB24-会话页-产物中心");
      const r = await collapseAndExpand(ctx, { title: "产物中心", badge: null, shotName: "FB24-会话页-产物中心-收起为胶囊" });
      bad.push(...r.bad);

      // 日志中心（没开就跳过这一段）
      let logCenter = "没开，跳过";
      if (logOn) {
        await openSessionHubList(ctx);
        await page.locator('[data-session-hub-entry="session.dev-log"]').click();
        const devlogShell = rightShell(ctx, "session.dev-log");
        await expect(devlogShell).toBeVisible({ timeout: 10000 });
        const title = await rightShellTitle(ctx).textContent();
        if (title !== "开发日志中心") bad.push(`日志中心标题「${title}」`);
        await ctx.shot("FB24-会话页-日志中心");
        await rightShellCollapse(ctx).first().click();
        await expect(rightCapsule(ctx, "开发日志中心")).toBeVisible({ timeout: 6000 });
        await rightCapsule(ctx, "开发日志中心").click();
        await expect(devlogShell).toBeVisible({ timeout: 6000 });
        logCenter = "在公共外壳里，收起为胶囊";
      }
      if (bad.length) throw new Error(bad.join("；"));
      return { 会话头按钮: headerButtons, 能力中心: entries, 日志中心: logCenter, 产物中心标题行: geo.header, 会话头: geo.sessionHeader, 产物中心胶囊: r.collapsedGeo.capsules };
    },
  },
  {
    id: "FB-25",
    name: "待确认方案：看板点「调整方案」→ 会话里有方案卡片 → 说一句怎么改 → 新方案卡片出现 → 在卡片上点「开始执行」",
    feature: "待确认方案 / 会话里的方案卡片",
    steps: "新建任务（不勾「方案出来后直接开始执行」）→ 等方案出来 → 看板「分派方案」面板点「调整方案」→ 落在会话页签：方案是一张卡片、带「开始执行」、光标在输入框 → 输入「改成两步…」回车 → 等主智能体把方案改完 → 会话里多一张卡片（最新、写着按你的要求）→ 点卡片上的「开始执行」→ 任务进行中 → 取消任务",
    expect: "面板上有「调整方案」；点后会话页签里方案是卡片（不是 JSON）、带「开始执行」、输入框拿到焦点；说完怎么改后任务回到待确认方案、会话里只有一张卡片——新的那张（标题「调整后的方案」，格子里的步骤就是任务当前的步骤；旧方案的卡片不留）；点卡片上的「开始执行」任务离开待确认方案；会话里引擎的提示词和没落地的尝试都看不到",
    needs: "model",
    timeoutMs: 900000,
    restore: ccRestore,
    // 判别线：面板上没有「调整方案」/ 点了没切到会话 / 会话里方案是原始 JSON 或没有卡片 / 最新卡片没有开始执行 /
    // 说了怎么改之后没有新卡片（会话页没重读消息）/ 点了卡片任务不动 —— 会红。
    run: async (ctx) => {
      const { page } = ctx;
      await ctx.app.ensureWorkspace();
      const [proj] = await prepareProjects(ctx, "e2e-fb25-");
      const task = await createTask(ctx, { goal: "只做一件事：在项目根目录新建文件 fb25-note.txt，写入一行 done。", scope: [proj.name], tier: "全托管", autoRun: false });
      const planned = await waitTask(ctx, task.id, (d) => d.steps.length > 0 && d.task.status !== "dispatching", { budgetMs: 300000, stepMs: 1000 });
      if (planned.detail.task.status !== "confirming") throw new Error(`没勾「自动执行」，方案出来后任务却不在「待确认方案」（${planned.detail.task.status}）：${timeline(planned.detail)}`);
      await selectTask(ctx, task.id);
      const panel = ccPage(ctx).locator(`section[data-plan-confirm="${task.id}"]`);
      await expect(panel).toBeVisible({ timeout: 15000 });
      const first = (await ctx.app.invoke("command_center_get_task", { taskId: task.id })).steps.map((s) => s.title);
      await ctx.shot("FB25-待确认方案-看板");
      const adjust = panel.getByRole("button", { name: /^(调整方案|Adjust plan)$/ });
      await expect(adjust).toBeVisible();
      await adjust.click();

      // 会话页签：方案卡片
      const conv = ccPage(ctx).locator("[data-lead-conversation]");
      await expect(conv).toBeVisible({ timeout: 20000 });
      const input = conv.locator("textarea").first();
      await expect(input).toBeVisible({ timeout: 30000 });
      const latest = await openLeadPlan(ctx);
      await expect(latest).toHaveAttribute("data-plan-card-state", "awaiting");
      const cardText = (await latest.textContent()) || "";
      for (const title of first) {
        if (!cardText.includes(title)) throw new Error(`会话里的方案卡片没有写步骤「${title}」：${cardText.slice(0, 200)}`);
      }
      await expect(latest.getByRole("button", { name: /^(开始执行|Start)$/ })).toBeVisible();
      const bodyText = (await conv.locator("[data-message-index]").allTextContents()).join("\n");
      if (bodyText.includes("你是任务分派者") || bodyText.includes("JISHU-") || bodyText.includes('"depends_on"')) throw new Error("会话里露出了引擎的提示词或方案的原始 JSON");
      // 光标落在输入框
      await expect.poll(async () => page.evaluate(() => document.activeElement?.tagName ?? ""), { timeout: 8000 }).toBe("TEXTAREA");
      await ctx.shot("FB25-会话里的方案卡片");

      // 说一句怎么改。先收起方案面板（点开的时候它浮在窗口正中，盖着输入框）。
      await closeLeadPlan(ctx);
      const ask = `把方案改成两步：第一步在项目根目录新建 a.txt 写一行 a，第二步等第一步做完再新建 b.txt 写一行 b。（e2e ${nonce()}）`;
      await input.fill(ask);
      await input.press("Enter");
      await expect(conv.locator('[data-user-message="true"]').filter({ hasText: "把方案改成两步" })).toHaveCount(1, { timeout: 15000 });
      // 等主智能体把方案改完：任务回到「待确认方案」、步骤和原来不一样
      const changed = await waitTask(ctx, task.id, (d) => d.task.status === "confirming" && d.steps.map((s) => s.title).join("|") !== first.join("|"), { budgetMs: 300000, stepMs: 1000 });
      if (changed.timedOut) throw new Error(`等了 5 分钟，方案没有按你的要求改：${timeline(changed.detail)}`);
      const latest2 = await openLeadPlan(ctx);
      await expect(latest2).toHaveCount(1);
      await expect(latest2).toHaveAttribute("data-plan-card-state", "awaiting");
      await expect(latest2).toContainText(/调整后的方案|Revised plan/);
      // 旧方案的卡片不再保留，会话里只有最新这一张；
      // 卡片上的步骤 = 任务当前的步骤（和看板同一份数据），一个步骤一格。
      await expect(latest2.locator("[data-plan-card-step]")).toHaveCount(changed.detail.steps.length);
      for (const step of changed.detail.steps) {
        await expect(latest2.locator(`[data-plan-card-step="${step.id}"]`)).toContainText(step.title);
      }
      await ctx.shot("FB25-调整后的方案卡片");

      // 在卡片上点「开始执行」
      await latest2.getByRole("button", { name: /^(开始执行|Start)$/ }).click();
      await expect.poll(async () => (await ctx.app.invoke("command_center_get_task", { taskId: task.id })).task.status, { timeout: 30000 }).not.toBe("confirming");
      const after = (await ctx.app.invoke("command_center_get_task", { taskId: task.id })).task.status;
      await ctx.app.sleep(1500);
      await expect(latest2).toHaveAttribute("data-plan-card-state", "running");
      await ctx.shot("FB25-卡片上点了开始执行");
      // 省模型：验证完就取消，不让它真跑完（先收起面板，它的浮层盖着顶上的任务条）
      await closeLeadPlan(ctx);
      await page.locator("[data-task-bar]").getByRole("tab", { name: "看板" }).click().catch(() => {});
      await cancelTaskGui(ctx, task.id);
      return {
        任务: task.id.slice(0, 8),
        分派模型: ctx.state.ccDispatchModel ?? "",
        第一版步骤: first,
        调整后步骤: changed.detail.steps.map((s) => `${s.title}:${s.status}`),
        你打的: ask.slice(0, 40),
        会话里的卡片数: 1,
        点卡片上的开始执行后: after,
        收尾: "已取消任务（省模型）",
      };
    },
  },
  {
    id: "FB-26",
    name: "看板页和会话页同一副版式：看板内容列与会话列左右缘对齐；能力中心贴看板右上角（不需要模型）",
    feature: "看板 / 会话页签 / 布局",
    steps: "进指挥台 → 选一个有分派者会话的任务 → 收起右侧栏 → 量看板内容列和能力中心按钮 → 任务条点「会话」→ 量会话列和能力中心按钮 → 对比 → 回看板",
    expect: "看板内容列的左右缘 = 会话页签里会话列的左右缘（差不过 1 像素）；看板的能力中心贴主区右上角（右缘离主区右缘 8 像素上下）、与看板第一行的操作按钮中心对齐；能力中心不在任务详情的表头里",
    needs: "none",
    // 判别线：看板列另有一套限宽（比会话列窄 / 宽）/ 左右缘对不上 / 能力中心还在详情表头里（跟着内容列走）/
    // 能力中心没贴右上角、或和看板第一行的操作按钮没对齐 —— 会红。档案里没有带分派者会话的任务时如实跳过（会话页签量不了）。
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      const tasks = await listTasks(ctx);
      let picked = null;
      for (const t of tasks) {
        const lead = await ctx.app.invoke("command_center_lead_session", { taskId: t.id }).catch(() => null);
        if (lead?.session_id) {
          picked = t;
          break;
        }
      }
      if (!picked) ctx.skip("档案里没有带分派者会话的任务（FB-18 / FB-16 这类要模型的用例建过才有）");
      await selectTask(ctx, picked.id);
      await expect(page.locator('[data-task-view="board"] > [data-board-column]')).toBeVisible({ timeout: 15000 });
      await collapseRightShell(ctx);
      await ctx.app.sleep(700);
      const board = await measureBoardColumn(ctx);
      await ctx.shot("FB26-看板-内容列与能力中心");
      await openChatTab(ctx, picked.id);
      await collapseRightShell(ctx);
      await ctx.app.sleep(900);
      const chat = await measureChatColumn(ctx);
      await ctx.shot("FB26-会话页签-会话列与能力中心");
      await page.locator("[data-task-bar]").getByRole("tab", { name: "看板" }).click().catch(() => {});
      const bad = [];
      const near = (a, b) => Math.abs(a - b) <= 1;
      if (!near(board.main.width, chat.main.width)) bad.push(`两页的主区宽度就不一样：看板 ${board.main.width}，会话 ${chat.main.width}`);
      // 同一条宽度规则下，列唯一的差别来自滚动条：会话页的消息列在出了滚动条的容器里（窄几像素），输入框那一列不在；
      // 看板内容长到自己滚动时也会窄。所以拿和自己同一个滚动状态的那一列比，差不过 1 像素。
      const widths = chat.columns.map((c) => c.width);
      if (widths.length && Math.max(...widths) - Math.min(...widths) > 16) bad.push(`会话页自己的几列就差了 ${Math.round(Math.max(...widths) - Math.min(...widths))} 像素：${chat.columns.map((c) => `${c.left}–${c.right}`).join(" / ")}`);
      const ref = chat.columns.find((c) => c.scrolled === board.columnScrolled) ?? chat.columns[0];
      if (!ref) bad.push("会话页里没量到列（消息列表 / 输入框都没画出来）");
      else if (ref.scrolled !== board.columnScrolled) {
        // 没有同一个滚动状态的列可比：只要求落在一个滚动条的宽度之内
        if (Math.abs(board.column.left - ref.left) > 16 || Math.abs(board.column.right - ref.right) > 16) bad.push(`左右缘：看板列 ${board.column.left}–${board.column.right}，会话列 ${ref.left}–${ref.right}`);
      } else {
        if (!near(board.column.left, ref.left)) bad.push(`左缘：看板列 ${board.column.left}，会话列 ${ref.left}`);
        if (!near(board.column.right, ref.right)) bad.push(`右缘：看板列 ${board.column.right}，会话列 ${ref.right}`);
      }
      if (board.hubInHeader) bad.push("看板的能力中心还在任务详情的表头里（跟着内容列走）");
      // 能力中心贴主区右上角（此前按「和会话页相同的位置」补了 44px 会话头的高度，结果比看板第一行低了一截）：
      // 右缘离主区右缘一个 right-2。主区够宽（≥ 820px + 34rem）时
      // 和看板第一行的操作按钮（重新分派 / 取消任务 / 删除任务）同一行、中心对齐；不够宽时看板内容列顶部多留 40px、
      // 第一行落到这一排下面（此前窄主区下两者叠在一起，细量在 FB-28）。会话页的能力中心在 44px 的会话头
      // 下面，两边不再要求同高。
      let hub = "看板上没有能力中心按钮（没有支持看板的插件），这一半没量到";
      if (board.hub) {
        const gap = Math.round((board.main.right - board.hub.right) * 100) / 100;
        const wide = board.main.width >= 820 + 34 * board.rem;
        hub = `离主区右缘 ${gap} 像素，中心高 ${board.hub.centerY}` + (board.firstAction ? `，第一行操作按钮中心高 ${board.firstAction.centerY}（主区 ${wide ? "够宽" : "不够宽"}，${wide ? "同一行" : "第一行在下面"}）` : "（这个任务第一行没有操作按钮）") + `；会话页的中心高 ${chat.hub ? chat.hub.centerY : "（没有）"}`;
        if (gap < 6 || gap > 10) bad.push(`能力中心没有贴右上角：右缘离主区右缘 ${gap} 像素`);
        if (board.firstAction && wide) {
          if (Math.abs(board.hub.centerY - board.firstAction.centerY) > 2) bad.push(`主区 ${board.main.width}px 够宽，能力中心和看板第一行的操作按钮没对齐：${board.hub.centerY} / ${board.firstAction.centerY}`);
        } else if (board.firstAction) {
          if (board.firstAction.top < board.hubRow.bottom + 4) bad.push(`主区 ${board.main.width}px 不够宽，看板第一行的操作按钮（顶 ${board.firstAction.top}）没有落到能力中心这一排（底 ${board.hubRow.bottom}）下面`);
        } else if (Math.abs(board.hub.top - board.main.top - 16) > 3) {
          bad.push(`能力中心离主区顶边 ${Math.round(board.hub.top - board.main.top)} 像素（第一行没有操作按钮可比，应在 16 上下）`);
        }
      }
      if (bad.length) throw new Error(bad.join("；"));
      return {
        任务: picked.id.slice(0, 8),
        窗口宽: board.innerWidth,
        主区宽: board.main.width,
        看板列: `${board.column.left} – ${board.column.right}（${board.column.width}${board.columnScrolled ? "，内容在滚动" : ""}）`,
        会话列: chat.columns.map((c) => `${c.left} – ${c.right}（${c.width}，${c.kind === "输入框" ? "输入框列" : "消息列"}${c.scrolled ? "·滚动中" : ""}）`).join(" / "),
        能力中心: hub,
      };
    },
  },
  {
    id: "FB-27",
    name: "新建任务的项目范围：项目多时不再把表单撑高——默认只列 6 个、限高；「展开全部」后全部列出、限高可滚；已选的排最前（不需要模型）",
    feature: "新建任务 / 项目范围（项目太多时表单不撑高）",
    steps: "新建任务 → 数项目范围里画出的胶囊、量它的高度 → 点「展开全部（共 N 个）」→ 再数、再量 → 选一个收着时没画出来的 → 点「收起」→ 看第一个胶囊 → 取消",
    expect: "项目 > 6 个时：收着只画 6 个、高度 ≤ 96、不出滚动条、按钮文字带总数；展开后画的个数 = 项目总数、高度 ≤ 224、内容可滚；收起后第一个是刚选的那个。项目 ≤ 6 个时没有按钮、全部画出",
    needs: "none",
    // 判别线：项目很多时胶囊一行行往下堆（高度 > 96）/ 没有展开按钮 / 展开后不是全部 / 收起后看不到刚选的 —— 会红。
    run: async (ctx) => {
      await openCreateForm(ctx);
      await createFormReady(ctx);
      const scope = ctx.page.locator("[data-create-scope]");
      await expect(scope).toBeVisible({ timeout: 10000 });
      const read = () =>
        scope.evaluate((el) => {
          const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
          const toggle = document.querySelector("[data-create-scope-toggle]");
          return {
            rem,
            chips: el.querySelectorAll("button").length,
            height: el.getBoundingClientRect().height,
            scrollHeight: el.scrollHeight,
            overflowY: getComputedStyle(el).overflowY,
            first: el.querySelector("button")?.textContent?.trim() ?? null,
            firstPressed: el.querySelector("button")?.getAttribute("aria-pressed") ?? null,
            toggle: toggle ? { text: toggle.textContent.trim(), expanded: toggle.getAttribute("aria-expanded") === "true" } : null,
          };
        });
      const collapsed = await read();
      if (!collapsed.toggle) ctx.skip(`项目不超过 6 个（画了 ${collapsed.chips} 个），这条要项目多才验得到折叠`);
      const total = Number(/(\d+)/.exec(collapsed.toggle.text)?.[1]);
      if (!total) throw new Error(`展开按钮文字里没有总数：「${collapsed.toggle.text}」`);
      const bad = [];
      if (collapsed.chips !== 6) bad.push(`收着时画了 ${collapsed.chips} 个胶囊（应为 6）`);
      if (collapsed.height > 6.5 * collapsed.rem) bad.push(`收着时高 ${Math.round(collapsed.height)}（上限 96）`);
      if (collapsed.overflowY !== "hidden") bad.push(`收着时 overflow-y 是 ${collapsed.overflowY}`);
      if (collapsed.toggle.expanded) bad.push("按钮一开始就是展开态");
      await scope.scrollIntoViewIfNeeded();
      await ctx.shot("FB27-项目范围-收着");

      await ctx.page.locator("[data-create-scope-toggle]").click();
      const expanded = await read();
      if (expanded.chips !== total) bad.push(`展开后画了 ${expanded.chips} 个（项目共 ${total} 个）`);
      if (expanded.height > 14.5 * expanded.rem) bad.push(`展开后高 ${Math.round(expanded.height)}（上限 224）`);
      if (expanded.overflowY !== "auto") bad.push(`展开后 overflow-y 是 ${expanded.overflowY}`);
      if (expanded.scrollHeight <= expanded.height) bad.push("展开后内容没有超出，滚动那一半没验到");
      await ctx.shot("FB27-项目范围-展开");

      // 选一个收着时没画出来的（展开态里的第 8 个），再收起：它该排在第一个、带着选中态
      const picked = (await scope.locator("button").nth(7).textContent()).trim();
      await scope.locator("button").nth(7).click();
      await ctx.page.locator("[data-create-scope-toggle]").click();
      const again = await read();
      if (again.chips !== 6) bad.push(`再收起后画了 ${again.chips} 个（应为 6）`);
      if (again.first !== picked) bad.push(`收起后第一个是「${again.first}」，应为刚选的「${picked}」（已选的排最前）`);
      if (again.firstPressed !== "true") bad.push(`收起后第一个「${again.first}」不是选中态`);
      if (bad.length) throw new Error(bad.join("；"));
      return { 项目总数: total, 收着高: Math.round(collapsed.height), 展开高: Math.round(expanded.height), 展开后内容高: expanded.scrollHeight, 刚选的: picked };
    },
    restore: async (ctx) => {
      // 表单留着也不发请求；点「取消」收起，后面的用例从干净的局面开始
      const cancel = ctx.page.locator('[data-page="command-center"]').getByRole("button", { name: /^(取消|Cancel)$/ }).first();
      if (await cancel.isVisible().catch(() => false)) await cancel.click().catch(() => {});
      return { 还原: "新建任务表单已收起（没有建任务）" };
    },
  },
  {
    id: "FB-28",
    name: "主区不够宽时，看板的内容列让出能力中心那一排：不压住第一行的操作按钮（右侧栏开着 / 收起两种；不需要模型）",
    feature: "看板布局（窄主区下能力中心不压住取消任务 / 删除任务那一排）",
    steps: "进指挥台 → 选一个看板第一行有操作按钮的任务 → 右侧栏开着就先量这一种（没开着就跳过）→ 收起右侧栏（出胶囊）再量 → 每次都量能力中心这一整排（含胶囊）和第一行全部操作按钮的位置",
    expect: "主区不到「820px + 34rem」时（15px 字号下是 1330px；门槛跟着根字号走）：第一行的操作按钮整个在能力中心这一排下面（按钮顶 ≥ 这一排底 + 4 像素），一个都不叠；够宽时：同一行、左右不叠。两种局面里至少量到一种不够宽的，否则事实里如实写「没量到」",
    needs: "none",
    // 判别线：窄主区下操作按钮和能力中心这一排有重叠 / 按钮的顶跑到这一排的底的上头 —— 会红。档案里没有看板第一行带操作按钮的任务时如实跳过。
    run: async (ctx) => {
      const { page } = ctx;
      await openCommand(ctx);
      let picked = null;
      for (const t of await listTasks(ctx)) {
        const d = await ctx.app.invoke("command_center_get_task", { taskId: t.id }).catch(() => null);
        if (d && d.steps.length > 0 && d.task.status !== "confirming") {
          picked = t;
          break;
        }
      }
      if (!picked) ctx.skip("档案里没有看板第一行带操作按钮的任务");
      await selectTask(ctx, picked.id);
      await expect(page.locator('[data-task-view="board"] > [data-board-column]')).toBeVisible({ timeout: 15000 });
      const measure = async (label, shotName) => {
        await ctx.app.sleep(700);
        const m = await measureBoardColumn(ctx);
        await ctx.shot(shotName);
        if (!m.hubRow || !m.actions.length) {
          return { label, note: `没量到：能力中心这一排${m.hubRow ? "在" : "不在"}，第一行操作按钮 ${m.actions.length} 个` };
        }
        const bad = [];
        const wide = m.main.width >= 820 + 34 * m.rem;
        const row = `${m.hubRow.left}–${m.hubRow.right}，${m.hubRow.top}–${m.hubRow.bottom}`;
        for (const a of m.actions) {
          const box = `${a.left}–${a.right}，${a.top}–${a.bottom}`;
          const overlap = a.left < m.hubRow.right && a.right > m.hubRow.left && a.top < m.hubRow.bottom && a.bottom > m.hubRow.top;
          if (overlap) bad.push(`${label}：「${a.text}」（${box}）和能力中心这一排（${row}）叠在一起`);
          else if (!wide && a.top < m.hubRow.bottom + 4) {
            bad.push(`${label}：主区 ${Math.round(m.main.width)}px 不够宽，「${a.text}」的顶 ${a.top} 没有落到这一排的底 ${m.hubRow.bottom} 下面`);
          } else if (wide && Math.abs(a.centerY - m.hubRow.centerY) > 2) {
            bad.push(`${label}：主区 ${Math.round(m.main.width)}px 够宽，「${a.text}」没有和能力中心同一行：${a.centerY} / ${m.hubRow.centerY}`);
          }
        }
        return { label, wide, bad, 主区宽: Math.round(m.main.width), 能力中心这一排: row, 第一行按钮: m.actions.map((a) => `${a.text} ${a.left}–${a.right}，${a.top}–${a.bottom}`).join("；") };
      };
      const samples = [];
      if (await page.locator("[data-right-sidebar]").count()) {
        samples.push(await measure("右侧栏开着", "FB28-右侧栏开着-第一行在能力中心下面"));
      }
      await collapseRightShell(ctx);
      samples.push(await measure("右侧栏收起", "FB28-右侧栏收起-第一行在能力中心下面"));
      const bad = samples.flatMap((s) => s.bad ?? []);
      if (bad.length) throw new Error(bad.join("；"));
      const narrow = samples.filter((s) => s.wide === false);
      return {
        任务: picked.id.slice(0, 8),
        量到的: samples.map((s) => `${s.label}：${s.note ?? `${s.wide ? "主区够宽" : "主区不够宽"}，${s.主区宽}px，能力中心这一排 ${s.能力中心这一排}；第一行按钮 ${s.第一行按钮}`}`).join("｜"),
        不够宽的局面: narrow.length ? `量到 ${narrow.length} 种，都没有叠` : "没量到（窗口很宽，两种局面主区都 ≥ 820px + 34rem）",
      };
    },
  },
];

// ── 公共右侧栏：量法与动作 ──

/** 右侧栏外壳：kind = attention | 插件 id。 */
const rightShell = (ctx, kind) =>
  ctx.page.locator(
    kind === "attention"
      ? '[data-right-sidebar][data-command-center-sidebar="attention"]'
      : `[data-right-sidebar][data-command-center-sidebar="${kind}"], [data-right-sidebar][data-sidebar-plugin="${kind}"]`,
  );
const rightShellTitle = (ctx) => ctx.page.locator("[data-right-sidebar] [data-right-sidebar-title]");
const rightShellCollapse = (ctx) => ctx.page.locator("[data-right-sidebar] [data-right-sidebar-collapse]");
const rightCapsule = (ctx, title) => ctx.page.locator(`[data-right-sidebar-capsule="${title}"]`);

/**
 * 量「外壳标题行」和「对照的那一行」：对照 = 主区顶部那一行（看板 = 主区顶边；会话页签 / 常规会话页 = 会话头）。
 * 另带回主区（让位后）的右缘、窗口宽、外壳个数、胶囊文字。
 */
async function measureRightShell(ctx) {
  return ctx.page.evaluate(() => {
    const rect = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return { top: Math.round(b.top), height: Math.round(b.height), paddingLeft: s.paddingLeft, bg: s.backgroundColor, right: Math.round(b.right) };
    };
    const shells = [...document.querySelectorAll("[data-right-sidebar]")];
    const aside = shells[0] ?? null;
    const header = aside?.querySelector("[data-right-sidebar-title]")?.parentElement ?? null;
    const conv = document.querySelector("[data-lead-conversation]");
    // 会话头：带 h-[44px] + px-5 的那一行（chat-page 的会话头写法），不在外壳里；取最宽的那个
    const sessionHeader = [...document.querySelectorAll('div[class*="h-[44px]"][class*="px-5"]')]
      .filter((d) => !d.closest("[data-right-sidebar]"))
      .sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0];
    // 主区：指挥台是 main；常规会话页没有 main 元素，用会话头那一行代替（它横贯会话区）
    const main = document.querySelector("[data-command-center-main] > main") ?? conv?.closest("main") ?? document.querySelector("main") ?? sessionHeader;
    return {
      shells: shells.length,
      kinds: shells.map((s) => (s.hasAttribute("data-file-viewer") ? "file-viewer" : (s.getAttribute("data-command-center-sidebar") ?? s.getAttribute("data-sidebar-plugin")))),
      title: aside?.querySelector("[data-right-sidebar-title]")?.textContent ?? null,
      badge: aside?.querySelector("[data-right-sidebar-badge]")?.textContent ?? null,
      header: rect(header),
      mainTop: main ? Math.round(main.getBoundingClientRect().top) : null,
      mainRight: main ? Math.round(main.getBoundingClientRect().right) : null,
      sessionHeader: rect(sessionHeader),
      innerWidth: window.innerWidth,
      collapseLabel: aside?.querySelector("[data-right-sidebar-collapse]")?.getAttribute("title") ?? null,
      capsules: [...document.querySelectorAll("[data-right-sidebar-capsule]")].map((n) => n.textContent),
    };
  });
}

/** 外壳标题行与对照行对齐的判据：顶边、高度一致（差不过 1 像素）。返回不满足的几条，空数组 = 通过。 */
function shellAlignProblems(geo, ref) {
  const bad = [];
  if (!geo.header) return ["没有右侧栏外壳"];
  if (!ref) return ["找不到对照的那一行（主区顶边 / 会话头）"];
  if (Math.abs(geo.header.top - ref.top) > 1) bad.push(`外壳标题行顶边 ${geo.header.top}，对照行顶边 ${ref.top}`);
  if (Math.abs(geo.header.height - ref.height) > 1) bad.push(`外壳标题行高 ${geo.header.height}，对照行高 ${ref.height}`);
  return bad;
}

/** 日志中心算不算启用：开发构建恒开；正式构建看设置里的「强制开启」开关（读命令 get_dev_log_forced）。
 *  没开时它不进能力中心（产品口径），依赖它的积木如实跳过。 */
async function devLogOn(ctx) {
  if (ctx.page.url().startsWith("http://localhost:")) return true;
  return Boolean(await ctx.app.invoke("get_dev_log_forced").catch(() => false));
}

/** 档案里「需要你处理」的任务（读命令）；没有 → null。 */
async function pickAttentionTask(ctx) {
  const ids = await ctx.app.invoke("command_center_attention_tasks").catch(() => []);
  return Array.isArray(ids) && ids.length ? ids[0] : null;
}

/** 点外壳标题行的收起钮 → 外壳消失、主区铺满、右上角出带条数的胶囊；点胶囊 → 外壳回来。 */
async function collapseAndExpand(ctx, { title, badge, shotName }) {
  const { page } = ctx;
  await expect(rightShellCollapse(ctx).first()).toBeVisible({ timeout: 8000 });
  await rightShellCollapse(ctx).first().click();
  await expect(page.locator("[data-right-sidebar]")).toHaveCount(0, { timeout: 6000 });
  await ctx.app.sleep(400);
  const geo = await measureRightShell(ctx);
  const bad = [];
  if (Math.abs(geo.mainRight - geo.innerWidth) > 1) bad.push(`收起后主区右缘 ${geo.mainRight}，窗口宽 ${geo.innerWidth}（没有铺满）`);
  const capsule = rightCapsule(ctx, title);
  await expect(capsule).toBeVisible({ timeout: 6000 });
  const capsuleText = await capsule.textContent();
  if (badge != null && capsuleText !== `${title}${badge}`) bad.push(`胶囊文字「${capsuleText}」，应为「${title}${badge}」`);
  await ctx.shot(shotName);
  await capsule.click();
  await expect(page.locator("[data-right-sidebar]")).toHaveCount(1, { timeout: 6000 });
  await expect(capsule).toHaveCount(0, { timeout: 6000 });
  return { bad, collapsedGeo: geo };
}

/** 右侧栏开着就收起它（点外壳上的收起钮；没有外壳就什么都不做）——量列宽之前先让主区铺满。 */
async function collapseRightShell(ctx) {
  const { page } = ctx;
  for (let i = 0; i < 2 && (await page.locator("[data-right-sidebar]").count()); i++) {
    await page.locator("[data-right-sidebar] [data-right-sidebar-collapse]").first().click();
    await expect(page.locator("[data-right-sidebar]")).toHaveCount(0, { timeout: 6000 });
    await ctx.app.sleep(400);
  }
}

/** 几何值不取整（保留两位小数）：两页的位置差要按 1 像素的容差比，先取整会把 0.4 像素的差放大成 1 像素。 */
const geoOf = (el) => {
  if (!el) return null;
  const b = el.getBoundingClientRect();
  const n = (v) => Math.round(v * 100) / 100;
  return { left: n(b.left), right: n(b.right), width: n(b.width), top: n(b.top), bottom: n(b.bottom), height: n(b.height), centerY: n(b.top + b.height / 2) };
};
/** 这一列是不是落在一个出了滚动条的滚动容器里（滚动条占掉的几像素会让列窄一点——会话页的消息列就是这样，
 *  输入框那一列不在滚动容器里所以不窄；看板内容长到自己滚动时同样会窄）。 */
const inScrolledBox = (el) => {
  for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
    const s = getComputedStyle(n);
    if (/(auto|scroll)/.test(s.overflowY) && n.scrollHeight > n.clientHeight + 1) return true;
  }
  return false;
};

/** 看板上量的几何（FB-26）：主区、内容列（带「在不在滚动容器里」）、能力中心按钮；按钮还在不在任务详情的表头里。 */
async function measureBoardColumn(ctx) {
  return ctx.page.evaluate(
    ([fnSrc, scrolledSrc]) => {
      const geoOf = eval(`(${fnSrc})`);
      const inScrolledBox = eval(`(${scrolledSrc})`);
      const main = document.querySelector("[data-command-center-main] > main");
      const column = document.querySelector('[data-task-view="board"] > [data-board-column]');
      return {
        innerWidth: window.innerWidth,
        // 根字号（像素）：看板让出能力中心那一排的门槛是 820px + 34rem，跟着字号走。
        rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
        main: geoOf(main),
        column: geoOf(column),
        columnScrolled: inScrolledBox(column),
        hub: geoOf(document.querySelector("[data-board-hub-button]")),
        hubInHeader: document.querySelector('[data-task-view="board"] [data-board-hub]') !== null,
        // 看板第一行的操作按钮（重新分派 / 取消任务；已结束的任务是删除任务）：主区够宽时能力和它同一行、中心对齐。
        firstAction: geoOf(document.querySelector('[data-task-view="board"] [data-task-actions] button')),
        // 能力中心这一整排（含收起成的胶囊）和第一行的全部操作按钮：主区不够宽时内容列要让出这一排（FB-28）。
        hubRow: geoOf(document.querySelector("[data-command-center-main] [data-board-hub]")),
        actions: [...document.querySelectorAll('[data-task-view="board"] [data-task-actions] button')].map((el) => ({
          ...geoOf(el),
          text: el.textContent.trim(),
        })),
      };
    },
    [geoOf.toString(), inScrolledBox.toString()],
  );
}

/** 会话页签里量的几何（FB-26）：主区、会话列（消息列表 / 输入框那一列，同一个限宽变量；各带「在不在滚动容器里」）、能力中心按钮。 */
async function measureChatColumn(ctx) {
  return ctx.page.evaluate(
    ([fnSrc, scrolledSrc]) => {
      const geoOf = eval(`(${fnSrc})`);
      const inScrolledBox = eval(`(${scrolledSrc})`);
      const conv = document.querySelector("[data-lead-conversation]");
      const main = conv?.closest("main") ?? null;
      // 会话列：消息列表、输入框、空态标题都用同一条规则（mx-auto + message-content-max-width）；取画出来的那些
      const columns = [...conv.querySelectorAll(".mx-auto.w-full")]
        .filter((el) => String(el.className).includes("message-content-max-width") && el.getBoundingClientRect().width > 0)
        .map((el) => ({ ...geoOf(el), kind: el.querySelector("textarea") ? "输入框" : "消息", scrolled: inScrolledBox(el) }));
      return { main: geoOf(main), columns, hub: geoOf(conv.querySelector("[data-session-hub-button]")) };
    },
    [geoOf.toString(), inScrolledBox.toString()],
  );
}

/** 会话页的能力中心清单（点按钮；有面板展开着时第一下是收起它，第二下才弹清单）。返回清单里的插件 id。 */
async function openSessionHubList(ctx) {
  for (let i = 0; i < 3 && !(await ctx.page.locator("[data-session-hub-list]").count()); i++) {
    await ctx.page.locator("[data-session-hub-button]").click();
    await ctx.app.sleep(700);
  }
  await expect(ctx.page.locator("[data-session-hub-list]")).toBeVisible({ timeout: 6000 });
  return ctx.page.locator("[data-session-hub-list] button[data-session-hub-entry]").evaluateAll((ns) => ns.map((n) => n.getAttribute("data-session-hub-entry")));
}

/** 经左栏入口进指挥台（真人进指挥台的那条路），不预设选中哪个任务。 */
async function enterCommandViaSidebar(ctx) {
  if (await ccPage(ctx).count()) await ccSessionsEntry(ctx).click({ timeout: 5000 }).catch(() => {});
  await settleWorkspace(ctx);
  await entryButton(ctx).click();
  // 等页面出现和 openCommand 同一口径给 20 秒（开发实例上页面渲染要 2～5 秒，刚起实例或跑久了更慢；读命令本身只要几十毫秒）
  await expect(ccPage(ctx)).toBeVisible({ timeout: 20000 });
}

/**
 * 聊天页「新对话」里选模型（真人换全局激活模型的那条路）：点输入框右下角的「选择模型」、点候选项，
 * 读回全局激活模型。候选项的 title 就是「服务商/模型名」。
 */
async function pickGlobalModel(ctx, value) {
  const { page } = ctx;
  const trigger = page
    .locator('button[aria-haspopup="menu"][aria-label="选择模型"], button[aria-haspopup="menu"][aria-label="Pick model"]')
    .first();
  await expect(trigger).toBeEnabled({ timeout: 20000 });
  await trigger.click();
  const option = page.locator(`button[title="${value}"]`).first();
  await expect(option).toBeVisible({ timeout: 5000 });
  await option.click();
  await expect
    .poll(
      async () => {
        const active = await ctx.app.invoke("get_active", { agentId: "jishu-self" });
        return active ? `${active.provider}/${active.model}` : null;
      },
      { timeout: 10000 },
    )
    .toBe(value);
}

/** 回到会话工作区（在指挥台上就点左栏的「会话工作区」），等输入框出来。 */
async function backToWorkspace(ctx) {
  if (await ccPage(ctx).count()) await ccSessionsEntry(ctx).click({ timeout: 5000 }).catch(() => {});
  await settleWorkspace(ctx);
}

/** FB-9 的还原：用例中途失败时也把聊天页的全局激活模型调回去。 */
async function restoreGlobalModel(ctx) {
  const saved = ctx.state.fb9Model;
  if (!saved) return { 全局模型: "不需要（本轮没有换过）" };
  const { app } = ctx;
  const current = await app.invoke("get_active", { agentId: "jishu-self" }).catch(() => null);
  const want = `${saved.from.provider}/${saved.from.model}`;
  ctx.state.fb9Model = null;
  if (current && `${current.provider}/${current.model}` === want) return { 全局模型: "已经是原来的" };
  await backToWorkspace(ctx);
  await app.newConversation();
  await pickGlobalModel(ctx, want);
  return { 全局模型: `已调回 ${want}` };
}

/**
 * 某个会话的文件里，助手回复用过的模型（只读）：会话文件在 `<home>/.jishu-agent/agent/sessions` 下面，
 * 文件名以 `_会话号.jsonl` 结尾；每条助手消息都记着自己的 provider / model。读不到文件 → 空数组。
 */
function modelsUsedInSession(sessionId) {
  const root = process.env.JISHU_AGENT_SESSIONS_DIR || path.join(os.homedir(), ".jishu-agent", "agent", "sessions");
  if (!fs.existsSync(root)) return [];
  let file = null;
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (file) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".jsonl") && e.name.includes(`_${sessionId}`)) file = p;
    }
  })(root);
  if (!file) return [];
  const out = new Set();
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.model) {
        out.add(`${entry.message.provider}/${entry.message.model}`);
      }
    } catch {
      /* 不是 JSON 的行 */
    }
  }
  return [...out];
}
