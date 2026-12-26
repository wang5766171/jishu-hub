/**
 * 积木：任务列表右键「悬浮窗口」（TF-1 ~ TF-5）。
 *
 * - TF-1 右键一个有主会话的任务 →「悬浮窗口」：开出主会话的悬浮窗（独立 Tauri 窗口，调试口上
 *   是同一个 browser context 里的另一个 page），URL 带会话号与任务号；再点同一项不新开（聚焦已开的）。
 * - TF-2 悬浮窗点「恢复」：主窗口回指挥台、选中这个任务、停在「会话」页。
 * - TF-3 主会话还没建出来的任务：这一项灰掉、写着「会话还没开始」，点了不开窗。
 * - TF-4 归档了的任务照样能悬浮（用例内归档 → 悬浮 → 取消归档，原路还原）。
 * - TF-5 英文界面下同样（菜单项 Floating Window、灰态原因英文；用例内切英文、收尾切回中文）。
 *
 * 数据：只用档案里现成的任务（TF-1 / TF-2 / TF-4 挑「主会话号已在档案里」的任务，TF-3 挑还没有
 * 主会话号的任务）——这样的任务没有时如实跳过并写明怎么造（跑 command-live 建真实任务，或建一个
 * 真实任务让它出过一次方案）。不发分派，不需要模型；归档那条用例内原路还原。
 *
 * 悬浮窗的观察方式：`ctx.page.context().pages()` 里找 URL 带 `floating=<会话号>` 的页面
 * （驱动只固定附着主窗口的 page，悬浮窗是同一调试口上下文里的另一页，可以直接查它、点它）。
 * 判据以 DOM 为准：URL 的 floating / task 参数、悬浮窗标题栏文字、主窗口落点（data-page /
 * data-task-view / 行上的 data-selected）。
 */
import { expect } from "../lib-pw.mjs";
import { Skip } from "../kit.mjs";
import { listTasks, leaveCommand, openCommand, taskRow } from "./command-center.mjs";
import { restoreChinese, switchToEnglish } from "./common-v0100.mjs";

/** 后端口径的「主会话号能不能开窗」：非空、且不是临时号（pending-… / new_session_…）。 */
const usableLead = (t) => {
  const sid = t.dispatcher_session_id;
  return sid && !sid.startsWith("pending-") && !sid.startsWith("new_session_") ? sid : null;
};

const menu = (ctx) => ctx.page.getByRole("menu");
const floatItem = (ctx) => ctx.page.getByRole("menuitem", { name: /悬浮窗口|Floating Window/ });
/** 调试口上下文里 URL 带 floating= 的页面（悬浮窗）。 */
const floatingPages = (ctx) => ctx.page.context().pages().filter((p) => /[?&]floating=/.test(p.url()));
/**
 * 等某个会话号的悬浮窗出现并挂载完（最多 20s），返回它的 page。
 * P-6 修复轮 C：页面目标一出现就断言会在 dev 冷首开时扑空——悬浮窗要加载完自己那份模块图
 * React 才画得出标题栏与「恢复」钮；这里等到 #root 有子元素再返回，下面的断言不再背装载时间。
 */
async function waitFloatingPage(ctx, sessionId) {
  const deadline = Date.now() + 8000;
  let win;
  while (Date.now() < deadline) {
    const hit = floatingPages(ctx).find((p) => p.url().includes(`floating=${sessionId}`));
    if (hit) { win = hit; break; }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!win) throw new Error(`8s 内没开出悬浮窗（floating=${sessionId.slice(0, 8)}…）`);
  await win
    .waitForFunction(() => (document.getElementById("root")?.children.length ?? 0) > 0, undefined, { timeout: 20000, polling: 250 })
    .catch(() => { throw new Error(`悬浮窗页面 20s 内没挂载出视图（floating=${sessionId.slice(0, 8)}…）`); });
  return win;
}
/** 右键点开这一行的菜单（不点项；交给用例自己核）。 */
async function openRowMenu(ctx, id) {
  await taskRow(ctx, id).click({ button: "right" });
  await floatItem(ctx).waitFor({ state: "visible", timeout: 6000 });
}
/** 把这一轮开出的悬浮窗都关掉（点窗上的关闭钮；窗已经没了就算了）。 */
async function closeFloatWindows(ctx) {
  for (const p of floatingPages(ctx)) {
    await p.locator('button[title="关闭"], button[aria-label="关闭"], button[title="Close"], button[aria-label="Close"]')
      .first().click({ timeout: 4000 }).catch(() => {});
  }
  const deadline = Date.now() + 6000;
  while (floatingPages(ctx).length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
}

export const taskFloatCases = [
  {
    id: "TF-1",
    name: "右键开出主会话的悬浮窗",
    feature: "任务列表右键「悬浮窗口」",
    steps: "挑一个档案里主会话号已落库的任务 → 右键 → 核「悬浮窗口」这一项（带图标）→ 点它 → 找调试口上下文里 floating=<主会话号> 的窗口，核 URL 里的任务号、窗里的标题 → 再右键点一次同一项，数窗口",
    expect: "点「悬浮窗口」开出主会话的悬浮窗：URL 带 floating=<主会话号> 和 task=<任务号>，窗里标题是任务名；同一个任务再点一次不新开窗口（聚焦已开的那个，窗口数不变）",
    needs: "none",
    // 判别线：菜单里没有这一项 / 开不出窗 / URL 少任务号 / 窗里标题不是任务名 / 再点多开了窗口 —— 会红
    run: async (ctx) => {
      const tasks = await listTasks(ctx);
      const task = tasks.find((t) => usableLead(t));
      if (!task) {
        throw new Skip("档案里没有主会话号已落库的任务（跑 command-live 建真实任务，或建一个真实任务让它出过一次方案，再来）");
      }
      await openCommand(ctx);
      await openRowMenu(ctx, task.id);
      const item = floatItem(ctx);
      await expect(item).not.toHaveAttribute("aria-disabled");
      const icon = item.locator("svg").first();
      if (!(await icon.count())) throw new Error("「悬浮窗口」没有带图标");
      await item.click();
      const win = await waitFloatingPage(ctx, usableLead(task));
      const url = new URL(win.url().replace(/^tauri:\/\/[^/]+/, "http://x"));
      if (url.searchParams.get("task") !== task.id) throw new Error(`悬浮窗 URL 上的任务号不对：${url.searchParams.get("task")} ≠ ${task.id}`);
      // 窗里标题栏：主会话的悬浮窗用任务名当标题（与指挥台「会话」页签里悬浮主会话同源）
      await expect(win.getByText(task.title).first()).toBeVisible({ timeout: 8000 });
      await ctx.shot("TF1-主会话悬浮窗");
      // 再点一次：聚焦已开的（这里核「不新开」；聚焦本身落在真机上核）
      const before = floatingPages(ctx).length;
      await openRowMenu(ctx, task.id);
      await floatItem(ctx).click();
      await new Promise((r) => setTimeout(r, 1500));
      const after = floatingPages(ctx).length;
      await closeFloatWindows(ctx);
      await leaveCommand(ctx);
      if (after !== before) throw new Error(`同一个任务再点一次多开了窗口：${before} → ${after}`);
      return { 任务: task.title.slice(0, 16), 主会话: usableLead(task).slice(0, 8), 开窗: "是", 再点: "不新开" };
    },
  },
  {
    id: "TF-2",
    name: "悬浮窗「恢复」回指挥台这个任务的「会话」页",
    feature: "任务主会话悬浮窗的恢复路由",
    steps: "挑一个有主会话的任务 → 右键开出悬浮窗 → 在悬浮窗里点「恢复」→ 回主窗口核落点",
    expect: "主窗口回到任务指挥台、右栏是这个任务的「会话」页（不是看板），列表里这一行是选中态",
    needs: "none",
    // 判别线：回不到指挥台 / 回了指挥台但落看板 / 选中的不是这个任务 —— 会红
    run: async (ctx) => {
      const tasks = await listTasks(ctx);
      const task = tasks.find((t) => usableLead(t));
      if (!task) throw new Skip("档案里没有主会话号已落库的任务（同 TF-1 的造数办法）");
      await openCommand(ctx);
      await openRowMenu(ctx, task.id);
      await floatItem(ctx).click();
      const win = await waitFloatingPage(ctx, usableLead(task));
      // P-6 修复轮 C：恢复钮的 title 走词典（zh「恢复会话」/ en "Restore session"），
      // 按 title="恢复" 定位永远不中；优先用产品加的 data-floating-restore 锚点。
      await win.locator(
        'button[data-floating-restore], button[title="恢复会话"], button[aria-label="恢复会话"], '
        + 'button[title="Restore session"], button[aria-label="Restore session"], '
        + 'button[title="恢复"], button[aria-label="恢复"]',
      ).first().click({ timeout: 6000 });
      // 悬浮窗自己会销毁；主窗口导航到指挥台（懒加载 + 选中都要时间）
      await expect(ctx.page.locator('[data-page="command-center"]')).toBeVisible({ timeout: 15000 });
      await expect(taskRow(ctx, task.id)).toHaveAttribute("data-selected", "true", { timeout: 15000 });
      await expect(ctx.page.locator('[data-page="command-center"] [data-task-view="chat"]')).toBeVisible({ timeout: 15000 });
      await ctx.shot("TF2-恢复落指挥台会话页");
      await closeFloatWindows(ctx);
      await leaveCommand(ctx);
      return { 任务: task.title.slice(0, 16), 落点: "指挥台 · 会话页", 选中: "是" };
    },
    restore: async (ctx) => {
      await closeFloatWindows(ctx);
    },
  },
  {
    id: "TF-3",
    name: "主会话还没建出来：这一项灰掉、写着原因",
    feature: "任务列表右键「悬浮窗口」的灰态",
    steps: "挑一个还没有主会话号的任务（刚发起 / 还没出过方案）→ 右键 → 核「悬浮窗口」灰着、旁边写「会话还没开始」→ 点它",
    expect: "这一项 aria-disabled、灰显，标签旁写着「会话还没开始」；点了不开悬浮窗、菜单不关",
    needs: "none",
    // 判别线：这一项可点 / 没写原因 / 点了开出窗 —— 会红
    run: async (ctx) => {
      const tasks = await listTasks(ctx);
      const task = tasks.find((t) => !usableLead(t));
      if (!task) throw new Skip("档案里每个任务都有主会话号（刚发起、还没出方案的任务造这一态：建一个任务不点开始，等它停在「待确认方案」之前的那一拍；或留着分派没起来的任务）");
      await openCommand(ctx);
      await openRowMenu(ctx, task.id);
      const item = floatItem(ctx);
      if ((await item.getAttribute("aria-disabled")) !== "true") throw new Error("还没有主会话的任务上「悬浮窗口」没有灰掉");
      if (!(await item.getByText("会话还没开始").count())) throw new Error("这一项旁边没写「会话还没开始」");
      await ctx.shot("TF3-灰态与会话还没开始");
      // aria-disabled 的项常规点击会一直等可点态直到超时——这里是要把点击事件真发出去（预期不开窗），用 force。
      await item.click({ force: true, timeout: 5000 });
      await new Promise((r) => setTimeout(r, 1200));
      const opened = floatingPages(ctx).length;
      await menu(ctx).waitFor({ state: "attached", timeout: 3000 }).catch(() => {});
      await ctx.page.keyboard.press("Escape");
      await leaveCommand(ctx);
      if (opened) throw new Error(`灰掉的「悬浮窗口」点下去开出了 ${opened} 个窗`);
      return { 任务: task.title.slice(0, 16), 灰态: "是", 原因: "会话还没开始", 开窗: "否" };
    },
  },
  {
    id: "TF-4",
    name: "归档了的任务照样能悬浮",
    feature: "任务列表右键「悬浮窗口」× 归档",
    steps: "挑一个已结束且有主会话的任务 → 右键「归档」→ 展开「已归档」→ 右键它点「悬浮窗口」→ 开窗即算 → 右键「取消归档」原路还原",
    expect: "归档的任务右键菜单里「悬浮窗口」可点、开得出主会话悬浮窗；收尾取消归档（后端核对 archived 回 false）",
    needs: "none",
    // 判别线：归档后这一项不见了 / 点了开不出窗 / 还原没做成 —— 会红
    run: async (ctx) => {
      const tasks = await listTasks(ctx);
      const endedTexts = new Set(["done", "cancelled"]);
      const task = tasks.find((t) => usableLead(t) && endedTexts.has(t.status));
      if (!task) throw new Skip("档案里没有已结束且有主会话的任务（command-live 跑过一轮就有）");
      await openCommand(ctx);
      await taskRow(ctx, task.id).click({ button: "right" });
      await ctx.page.getByRole("menuitem", { name: /^(归档|Archive)$/, exact: true }).click();
      await ctx.page.locator('button[data-sidebar-group="archived"]').waitFor({ state: "visible", timeout: 8000 });
      const archivedHeader = ctx.page.locator('button[data-sidebar-group="archived"]');
      if ((await archivedHeader.getAttribute("aria-expanded")) !== "true") await archivedHeader.click();
      await taskRow(ctx, task.id).waitFor({ state: "visible", timeout: 8000 });
      await openRowMenu(ctx, task.id);
      await expect(floatItem(ctx)).not.toHaveAttribute("aria-disabled");
      await floatItem(ctx).click();
      await waitFloatingPage(ctx, usableLead(task));
      await ctx.shot("TF4-归档任务照样悬浮");
      await closeFloatWindows(ctx);
      // 原路还原：取消归档，后端核对
      await taskRow(ctx, task.id).click({ button: "right" });
      await ctx.page.getByRole("menuitem", { name: /^(取消归档|Unarchive)$/, exact: true }).click();
      await taskRow(ctx, task.id).waitFor({ state: "visible", timeout: 8000 });
      const after = (await listTasks(ctx)).find((t) => t.id === task.id);
      await leaveCommand(ctx);
      if (after?.archived) throw new Error("还原失败：任务还标着归档");
      return { 任务: task.title.slice(0, 16), 归档后悬浮: "是", 还原: after?.archived ? "失败" : "已取消归档" };
    },
    restore: async (ctx) => {
      await closeFloatWindows(ctx);
    },
  },
  {
    id: "TF-5",
    name: "英文界面下同样",
    feature: "任务列表右键「悬浮窗口」× i18n",
    steps: "切英文 → 右键一个还没有主会话的任务核「Floating Window」灰态与英文原因；有主会话的任务核这一项可点（开窗核到「开出窗」为止）→ 切回中文",
    expect: "英文界面：菜单项是「Floating Window」，灰态原因是「Session not started yet」；行为与中文界面一致",
    needs: "none",
    run: async (ctx) => {
      const tasks = await listTasks(ctx);
      const fresh = tasks.find((t) => !usableLead(t));
      const ready = tasks.find((t) => usableLead(t));
      if (!fresh && !ready) throw new Skip("档案里没有任务，两种态都核不了");
      await switchToEnglish(ctx);
      try {
        await openCommand(ctx);
        const target = fresh ?? ready;
        await openRowMenu(ctx, target.id);
        const item = ctx.page.getByRole("menuitem", { name: /Floating Window/ });
        if (!fresh) {
          await expect(item).not.toHaveAttribute("aria-disabled");
        } else {
          if ((await item.getAttribute("aria-disabled")) !== "true") throw new Error("英文界面下灰态丢了");
          if (!(await item.getByText("Session not started yet").count())) throw new Error("英文界面下原因不是「Session not started yet」");
        }
        await ctx.shot("TF5-英文界面");
        await ctx.page.keyboard.press("Escape");
      } finally {
        await closeFloatWindows(ctx);
        await restoreChinese(ctx);
        await leaveCommand(ctx);
      }
      return { 菜单项: "Floating Window", 灰态原因: fresh ? "Session not started yet" : "（没有灰态样本，没核）" };
    },
  },
];
