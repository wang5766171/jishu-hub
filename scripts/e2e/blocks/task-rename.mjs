/**
 * 积木：任务列表右键「重命名」（TR-1 ~ TR-6）。
 *
 * - TR-1（核心）右键 →「重命名」→ 输入新名字回车：清单行立刻显示新名字；重进指挥台（清单重读）
 *   还是新名字（落库的）。收尾把名字改回原样（原路还原）。
 * - TR-2 按 Esc：不调改名命令，名字不变。
 * - TR-3 空名字 / 只有空格：回车存不了（编辑框留着），点别处放弃恢复原名。
 * - TR-4 点别处（失焦）：也算保存。
 * - TR-5 英文界面：菜单项是 Rename，行为同中文。
 * - TR-6（核心，要模型）改过的名字不被方案落地盖、任务接着跑名字不被冲回：经界面建真实任务，
 *   分派者还在出方案的那几分钟里右键改名 → 等方案落地（停在「待确认方案」）→ 名字是改过的；
 *   点「开始执行」跑完 → 名字还是改过的。测试建的任务与一次性项目留着（command-live 同惯例）。
 *
 * 数据：TR-1 ~ TR-5 只用档案里现成的任务（没有任务时如实跳过）；改名的还原 = 把名字改回原值。
 * 只写不跑：等用户说「开始当前批次的自动化测试」再随集中测试跑（--suite task-rename）。
 */
import { expect } from "../lib-pw.mjs";
import { Skip } from "../kit.mjs";
import {
  createTask,
  leaveCommand,
  openCommand,
  prepareProjects,
  requireModels,
  taskRow,
  waitPlan,
} from "./command-center.mjs";
import { restoreChinese, switchToEnglish } from "./common-v0100.mjs";

const renameItem = (ctx) => ctx.page.getByRole("menuitem", { name: /重命名|Rename/ });

/** 右键点开这一行的菜单并等「重命名」出现（不点；交给用例自己核）。 */
async function openRowMenu(ctx, id) {
  await taskRow(ctx, id).click({ button: "right" });
  await renameItem(ctx).waitFor({ state: "visible", timeout: 6000 });
}

/** 直调后端读一个任务（清单快照可能滞后，判名字用它）。 */
const getTask = async (ctx, id) => ctx.app.invoke("command_center_get_task", { taskId: id });

/** 看板上选中一个任务（右栏落在这个任务的看板）。 */
async function selectTaskGui(ctx, id) {
  await taskRow(ctx, id).click();
  // 修复轮F：openCommand 在已处指挥台时会先出后进，页签被重置回「会话」——点行落的是会话视图。
  // 用例要的是看板：不在就点任务条上的「看板」页签再等（判据不变：改名不被盖 / 不被冲回）。
  const board = ctx.page.locator(`[data-page="command-center"] [data-task-view="board"][data-task-id="${id}"]`);
  if (!(await board.isVisible({ timeout: 3000 }).catch(() => false))) {
    await ctx.page.locator(`[data-task-bar-tools] [data-view-mode="board"]`).click();
  }
  await board.waitFor({ state: "visible", timeout: 15000 });
}

/** 轮询到任务进终态（已完成 / 已取消），返回最后的详情。 */
async function waitUntilEnded(ctx, taskId, budgetMs = 900000) {
  const ENDED = ["done", "cancelled"];
  const deadline = Date.now() + budgetMs;
  let detail = null;
  while (Date.now() < deadline) {
    detail = await getTask(ctx, taskId);
    if (ENDED.includes(detail.task.status)) return detail;
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error(`等任务做完超时（${Math.round(budgetMs / 60000)} 分钟）：最后状态 ${detail?.task.status}`);
}

/** 点「重命名」并等行内输入框出现（预填原名）。返回输入框 locator。 */
async function openEditor(ctx, id, originalTitle) {
  await openRowMenu(ctx, id);
  await renameItem(ctx).click();
  const box = ctx.page.locator(`button[data-task-id="${id}"] input[data-task-rename-input]`);
  await expect(box).toBeVisible({ timeout: 6000 });
  await expect(box).toHaveValue(originalTitle, { timeout: 6000 });
  return box;
}

export const taskRenameCases = [
  {
    id: "TR-1",
    name: "右键「重命名」回车生效：列表里变了、重进指挥台还是新名字",
    feature: "任务右键重命名（核心）",
    steps: "挑一个档案里现成的任务 → 右键 → 核「重命名」这一项（带图标）→ 点它 → 名字原地变成输入框（预填原名）→ 输入新名字回车 → 核清单行、悬浮提示 → 重进指挥台再核清单与后端档案",
    expect: "回车后清单行显示新名字、编辑框收起；重进指挥台（清单重读）后还是新名字；后端 command_center_get_task 读回的 title 是新名字。收尾把名字改回原值",
    needs: "none",
    // 判别线：菜单没有这一项 / 输入框不出现 / 回车后行上还是旧名 / 重进后名字回了旧名 —— 会红
    run: async (ctx) => {
      const all = await ctx.app.invoke("command_center_list_tasks");
      const tasks = (all ?? []).filter((t) => t.archived !== true);
      const task = tasks[0];
      if (!task) throw new Skip("档案里没有任何任务（跑 command-live 建真实任务，再来）");
      const renamed = `改名-${Date.now().toString(36).slice(-4)}`;
      await openCommand(ctx);
      await openEditor(ctx, task.id, task.title);
      const box = ctx.page.locator(`button[data-task-id="${task.id}"] input[data-task-rename-input]`);
      await box.fill(renamed);
      await box.press("Enter");
      // 编辑框收起，行上（accessible name 含标题）是新名字。
      await expect(ctx.page.locator(`button[data-task-id="${task.id}"] input[data-task-rename-input]`)).toHaveCount(0, { timeout: 6000 });
      await expect(taskRow(ctx, task.id)).toContainText(renamed, { timeout: 6000 });
      await ctx.shot("TR1-回车后行上新名字");
      // 后端档案里是新名字；重进指挥台（清单重读）还是它。
      const stored = await getTask(ctx, task.id);
      if (stored.task.title !== renamed) throw new Error(`档案里的名字没改：${stored.task.title}`);
      await leaveCommand(ctx);
      await openCommand(ctx);
      await expect(taskRow(ctx, task.id)).toContainText(renamed, { timeout: 15000 });
      // 收尾：改回原名（原路还原）。
      const back = ctx.page.locator(`button[data-task-id="${task.id}"] input[data-task-rename-input]`);
      await taskRow(ctx, task.id).click({ button: "right" });
      await renameItem(ctx).click();
      await expect(back).toBeVisible({ timeout: 6000 });
      await back.fill(task.title);
      await back.press("Enter");
      await expect(taskRow(ctx, task.id)).toContainText(task.title, { timeout: 6000 });
      await leaveCommand(ctx);
      return { 任务: task.id.slice(0, 6), 原名: task.title.slice(0, 12), 新名: renamed, 还原: "是" };
    },
  },
  {
    id: "TR-2",
    name: "Esc 取消：不保存，名字不变",
    feature: "任务右键重命名",
    steps: "挑一个现成任务 → 右键「重命名」→ 输入一个不一样的名字 → 按 Esc → 核清单行与后端档案",
    expect: "编辑框收起、没调改名命令：清单行还是原名，后端档案的 title 也没变",
    needs: "none",
    run: async (ctx) => {
      const all = await ctx.app.invoke("command_center_list_tasks");
      const tasks = (all ?? []).filter((t) => t.archived !== true);
      const task = tasks[0];
      if (!task) throw new Skip("档案里没有任何任务");
      await openCommand(ctx);
      const box = await openEditor(ctx, task.id, task.title);
      await box.fill(`不该保存-${Date.now().toString(36).slice(-4)}`);
      await box.press("Escape");
      await expect(ctx.page.locator(`button[data-task-id="${task.id}"] input[data-task-rename-input]`)).toHaveCount(0, { timeout: 6000 });
      await expect(taskRow(ctx, task.id)).toContainText(task.title, { timeout: 6000 });
      const stored = await getTask(ctx, task.id);
      if (stored.task.title !== task.title) throw new Error(`Esc 还是把名字存了：${stored.task.title}`);
      await ctx.shot("TR2-Esc取消后原名");
      await leaveCommand(ctx);
      return { 任务: task.id.slice(0, 6), 名字: "未变" };
    },
  },
  {
    id: "TR-3",
    name: "空名字、只有空格：存不了；点别处放弃恢复原名",
    feature: "任务右键重命名",
    steps: "挑一个现成任务 → 右键「重命名」→ 清空输入框回车（核编辑框还在、没保存）→ 再输入只有空格的名字 → 点别处（失焦）→ 核编辑框收起、名字恢复原名",
    expect: "空白回车编辑框不收、后端没改；空白时点别处：编辑框收起、名字恢复原名",
    needs: "none",
    run: async (ctx) => {
      const all = await ctx.app.invoke("command_center_list_tasks");
      const tasks = (all ?? []).filter((t) => t.archived !== true);
      const task = tasks[0];
      if (!task) throw new Skip("档案里没有任何任务");
      await openCommand(ctx);
      const box = await openEditor(ctx, task.id, task.title);
      await box.fill("");
      await box.press("Enter");
      // 空名字存不了：编辑框还开着。
      await expect(box).toBeVisible({ timeout: 3000 });
      const stored = await getTask(ctx, task.id);
      if (stored.task.title !== task.title) throw new Error("空名字竟然改了名");
      // 只有空格 + 点别处（失焦）：放弃，恢复显示原名。
      await box.fill("   ");
      // 点别处：指挥台主区顶上任务条右段的空白（指挥台没有 header/h1 元素可点）。坐标点在
      // 任务条上、不在任何钮与输入框上。
      await ctx.page.mouse.click(700, 95);
      await expect(ctx.page.locator(`button[data-task-id="${task.id}"] input[data-task-rename-input]`)).toHaveCount(0, { timeout: 6000 });
      await expect(taskRow(ctx, task.id)).toContainText(task.title, { timeout: 6000 });
      await ctx.shot("TR3-空名存不了");
      await leaveCommand(ctx);
      return { 任务: task.id.slice(0, 6), 空名: "存不了", 恢复: task.title.slice(0, 12) };
    },
  },
  {
    id: "TR-4",
    name: "点别处（失焦）也算保存",
    feature: "任务右键重命名",
    steps: "挑一个现成任务 → 右键「重命名」→ 输入新名字 → 点列表头上的空白处 → 核清单行与后端档案 → 收尾改回原名",
    expect: "失焦后名字保存：行上是新名字，档案里也是；收尾还原",
    needs: "none",
    run: async (ctx) => {
      const all = await ctx.app.invoke("command_center_list_tasks");
      const tasks = (all ?? []).filter((t) => t.archived !== true);
      const task = tasks[0];
      if (!task) throw new Skip("档案里没有任何任务");
      const renamed = `点别处-${Date.now().toString(36).slice(-4)}`;
      await openCommand(ctx);
      const box = await openEditor(ctx, task.id, task.title);
      await box.fill(renamed);
      // 点别处：指挥台主区顶上任务条右段的空白（指挥台没有 header/h1 元素可点）。坐标点在
      // 任务条上、不在任何钮与输入框上。
      await ctx.page.mouse.click(700, 95);
      await expect(ctx.page.locator(`button[data-task-id="${task.id}"] input[data-task-rename-input]`)).toHaveCount(0, { timeout: 6000 });
      await expect(taskRow(ctx, task.id)).toContainText(renamed, { timeout: 6000 });
      const stored = await getTask(ctx, task.id);
      if (stored.task.title !== renamed) throw new Error(`点别处没保存：${stored.task.title}`);
      await ctx.shot("TR4-失焦保存");
      // 收尾还原。
      const back = ctx.page.locator(`button[data-task-id="${task.id}"] input[data-task-rename-input]`);
      await taskRow(ctx, task.id).click({ button: "right" });
      await renameItem(ctx).click();
      await expect(back).toBeVisible({ timeout: 6000 });
      await back.fill(task.title);
      await back.press("Enter");
      await expect(taskRow(ctx, task.id)).toContainText(task.title, { timeout: 6000 });
      await leaveCommand(ctx);
      return { 任务: task.id.slice(0, 6), 保存: "失焦也算", 还原: "是" };
    },
  },
  {
    id: "TR-5",
    name: "英文界面下同样：这一项叫 Rename",
    feature: "任务右键重命名",
    steps: "切英文 → 挑一个现成任务右键 → 核菜单项文字 → 点它核输入框出现（收尾切回中文）",
    expect: "菜单项是 Rename；点了行内出现输入框（预填原名）；行为与中文一致",
    needs: "none",
    run: async (ctx) => {
      const all = await ctx.app.invoke("command_center_list_tasks");
      const tasks = (all ?? []).filter((t) => t.archived !== true);
      const task = tasks[0];
      if (!task) throw new Skip("档案里没有任何任务");
      await switchToEnglish(ctx);
      try {
        await openCommand(ctx);
        await openRowMenu(ctx, task.id);
        await renameItem(ctx).click();
        await expect(ctx.page.locator(`button[data-task-id="${task.id}"] input[data-task-rename-input]`)).toBeVisible({ timeout: 6000 });
        await ctx.shot("TR5-英文界面");
        await ctx.page.keyboard.press("Escape");
        await leaveCommand(ctx);
      } finally {
        await restoreChinese(ctx);
      }
      return { 任务: task.id.slice(0, 6), 菜单项: "Rename" };
    },
  },
  {
    id: "TR-6",
    name: "改过的名字不被方案落地盖；任务接着跑名字不被冲回（核心，要模型）",
    feature: "改名与方案落地 / 状态变化的整行覆盖",
    steps: "一次性项目 → 经界面建真实任务（不勾自动执行；方案确认门默认开着）→ 分派者还在出方案的那几分钟里右键改名 → 等方案落地（任务停在「待确认方案」）→ 核名字是改过的 → 在「分派方案」面板点「开始执行」→ 等任务做完 → 核名字还是改过的",
    expect: "方案落地后（有步骤、停「待确认方案」）名字是改过的，不是方案里的标题；执行到做完，名字还是改过的（整行覆盖不冲回）。测试建的任务与一次性项目留着（command-live 同惯例）",
    needs: "model",
    timeoutMs: 1500000,
    // 判别线：方案落地把名字盖成方案标题 / 开始执行后名字被冲回旧名 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const [p] = await prepareProjects(ctx, "e2e-tr6-");
      // 不勾自动执行（start=false）：方案出来后停在「待确认方案」，用例自己在确认面板点「开始执行」。
      const task = await createTask(ctx, {
        goal: `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。在项目根目录创建 tr6.txt，文件内容只有一行：renamed。不要创建其它文件。所有步骤的执行者都用内置的 Jishu Agent（jishu-self），不要配 Claude Code、Codex 这类第三方智能体。`,
        scope: [p.name],
      });
      // 分派者还在出方案的那几分钟里改名：清单快照是发起时读的旧名，改名落在库里。
      const renamed = `改名不被盖-${Date.now().toString(36).slice(-4)}`;
      await openCommand(ctx);
      await openRowMenu(ctx, task.id);
      const box = ctx.page.locator(`button[data-task-id="${task.id}"] input[data-task-rename-input]`);
      await renameItem(ctx).click();
      await expect(box).toBeVisible({ timeout: 6000 });
      await box.fill(renamed);
      await box.press("Enter");
      await expect(taskRow(ctx, task.id)).toContainText(renamed, { timeout: 6000 });
      // 方案落地：有步骤、不再「分派中」。名字必须是改过的（不是方案里的标题）。
      const { detail } = await waitPlan(ctx, task.id, 300000);
      await ctx.shot("TR6-方案落地后的名字");
      if (detail.task.title !== renamed) {
        throw new Error(`方案落地把改过的名字盖了：现在是「${detail.task.title}」，改的是「${renamed}」`);
      }
      // 确认面板点「开始执行」，等做完（任务状态到终态）——中间状态变化的整行覆盖不冲回名字。
      await selectTaskGui(ctx, task.id);
      const start = ctx.page.locator(`section[data-plan-confirm="${task.id}"]`).getByRole("button", { name: /^(开始执行|Start)$/ });
      await expect(start).toBeEnabled({ timeout: 10000 });
      await start.click();
      const ended = await waitUntilEnded(ctx, task.id);
      await ctx.shot("TR6-做完后的名字");
      if (ended.task.title !== renamed) {
        throw new Error(`任务跑完名字被冲回：现在是「${ended.task.title}」，改的是「${renamed}」`);
      }
      await leaveCommand(ctx);
      return { 任务: task.id.slice(0, 6), 方案落地后: renamed.slice(0, 14), 做完后: "名字保持" };
    },
  },
];
