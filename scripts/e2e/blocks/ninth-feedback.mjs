/**
 * 一包用户实测反馈——不需要模型的两条，都只用档案里现成的任务（没有的如实跳过）。
 *
 * - NF-1 指挥台顶部那一排是任务概览（状态 + 进度），不再重复任务名；
 * - NF-2 任务列表里点右键：已结束的任务「取消任务」是灰的、说明收在标签后面的问号里，「删除任务」可以点。
 *   只看菜单不删——真删在要模型的 NF-L9 里（删的是用例自己建的任务）。
 *
 * 纪律同 command-center.mjs：只走用户能走的路，CDP 只调读命令做观测。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "../lib-pw.mjs";
import { ENDED, leaveCommand, listTasks, openCommand, selectTask, taskRow } from "./command-center.mjs";
import { getTask } from "./seventh-feedback.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 这两条都停在指挥台里：收尾回会话工作区（指挥台里的输入框会冒充常规会话的输入框）。 */
const restore = async (ctx) => {
  await leaveCommand(ctx);
};
/** 中文词典里的任务状态名（状态徽标画的就是它）。 */
function taskStatusLabel(status) {
  const zh = JSON.parse(fs.readFileSync(path.resolve(HERE, "../../../src/i18n/zh.json"), "utf8"));
  return zh?.commandCenter?.status?.task?.[status] ?? null;
}

/** 右键菜单里的几项：文字、是不是灰的。 */
async function menuItems(page) {
  const menu = page.locator('[role="menu"]').last();
  await expect(menu).toBeVisible({ timeout: 5000 });
  return menu.locator('[role="menuitem"]').evaluateAll((els) =>
    els.map((el) => ({
      text: (el.textContent || "").replace(/\s+/g, " ").trim(),
      disabled: el.getAttribute("aria-disabled") === "true" || el.hasAttribute("data-disabled"),
    })),
  );
}

export const ninthFeedbackCases = [
  {
    id: "NF-1",
    name: "指挥台顶部那一排是任务概览（状态 + 进度），不再重复任务名",
    feature: "任务条（反馈 #13）",
    steps: "进指挥台 → 挑一条有步骤的任务选中 → 读标题栏中间那一排：有没有任务名、状态是什么、进度是「第几 / 共几步」→ 和这条任务的档案对",
    expect: "那一排里没有任务名；有状态徽标；任务还没走完时有「第 X / Y 步」（X = 已完成数 + 1），已经走完 / 取消了就不出进度",
    needs: "none",
    restore,
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      await openCommand(ctx);
      const tasks = await listTasks(ctx);
      if (!tasks.length) ctx.skip("档案里没有任务");
      // 优先挑有步骤、还没走完的（进度才出得了）；没有就挑任意一条有步骤的
      const pick =
        tasks.find((t) => (t.total_steps ?? 0) > 0 && !ENDED.includes(t.status))
        ?? tasks.find((t) => (t.total_steps ?? 0) > 0)
        ?? tasks[0];
      await selectTask(ctx, pick.id);
      const detail = await getTask(ctx, pick.id);
      // 任务条挂在标题栏中间那一排，不在指挥台页面里面（同 FB-13 / ON-3 的找法）。
      const bar = ctx.page.locator("[data-task-bar]");
      await expect(bar).toBeVisible({ timeout: 10000 });
      await expect.poll(async () => (await bar.getAttribute("data-task-bar")), { timeout: 10000 }).toBe("task");
      const info = await bar.evaluate((el) => ({
        text: (el.innerText || "").replace(/\s+/g, " ").trim(),
        progress: el.querySelector("[data-task-bar-progress]")?.getAttribute("data-task-bar-progress") ?? null,
        hasTitle: !!el.querySelector("[data-task-bar-title]"),
      }));
      await ctx.shot(`NF-1-任务概览-${pick.id.slice(0, 8)}`);
      const title = detail.task.title;
      const total = detail.steps.length;
      const completed = detail.steps.filter((s) => s.status === "completed").length;
      const expectedProgress = total > 0 && completed < total && !ENDED.includes(detail.task.status) ? Math.min(completed + 1, total) : null;
      const statusLabel = taskStatusLabel(detail.task.status);
      const bad = [];
      if (info.hasTitle) bad.push("那一排里还有任务名那一块（data-task-bar-title）");
      if (title.length >= 6 && info.text.includes(title.slice(0, 10))) bad.push(`那一排的文字里有任务名：「${info.text}」`);
      if (statusLabel && !info.text.includes(statusLabel) && detail.task.status !== "attention") bad.push(`那一排里没有状态「${statusLabel}」：「${info.text}」`);
      if (expectedProgress === null) {
        if (info.progress !== null) bad.push(`任务已经走完 / 取消了，那一排还写着第 ${info.progress} 步`);
      } else {
        if (info.progress !== String(expectedProgress)) bad.push(`进度写的是第 ${info.progress} 步，按档案应是第 ${expectedProgress} / ${total} 步`);
        if (!info.text.includes(`第 ${expectedProgress} / ${total} 步`)) bad.push(`那一排里没有「第 ${expectedProgress} / ${total} 步」：「${info.text}」`);
      }
      if (info.text.length > 40) bad.push(`那一排有 ${info.text.length} 个字，太长了：「${info.text}」`);
      if (bad.length) throw new Error(bad.join("；"));
      return {
        任务: `${title.slice(0, 16)}（${pick.id.slice(0, 8)}）`,
        那一排: info.text,
        状态: statusLabel,
        进度: expectedProgress === null ? "不出（已走完 / 已取消 / 没有步骤）" : `第 ${expectedProgress} / ${total} 步`,
      };
    },
  },
  {
    id: "NF-2",
    name: "任务列表里点右键：已结束的任务「取消任务」是灰的、说明收在标签后面的问号里，「删除任务」可以点",
    feature: "任务列表的右键菜单（反馈 #12）",
    steps: "进指挥台 → 挑一条已经结束的任务 → 在它那一行点右键 → 看菜单里的两项 → 点「取消任务」后面的问号 → 按两次 Esc 收掉 → 确认任务还在",
    expect: "菜单里有「取消任务」（灰的，标签后面只有一个问号，不点问号不写原因；点了问号在菜单里展开「已结束的任务不能再取消」）和「删除任务」（可以点）；收掉菜单之后任务还在",
    needs: "none",
    restore,
    run: async (ctx) => {
      const { page } = ctx;
      await ctx.app.ensureWorkspace();
      await openCommand(ctx);
      const tasks = await listTasks(ctx);
      const ended = tasks.find((t) => ENDED.includes(t.status));
      if (!ended) ctx.skip("档案里没有已结束的任务");
      await taskRow(ctx, ended.id).click({ button: "right" });
      const items = await menuItems(page);
      await ctx.shot(`NF-2-已结束任务的右键菜单-${ended.id.slice(0, 8)}`);
      const cancel = items.find((i) => i.text.startsWith("取消任务"));
      const del = items.find((i) => i.text.startsWith("删除任务"));
      const bad = [];
      if (!cancel) bad.push(`菜单里没有「取消任务」：${JSON.stringify(items)}`);
      else if (!cancel.disabled) bad.push("已结束的任务，「取消任务」居然可以点");
      // 说明收在标签后面的问号里（同 LA-2）：不点问号，菜单里不写原因；点了才在菜单里展开。
      const hintPattern = /已结束的任务不能再取消|Finished tasks cannot be cancelled/;
      if (!bad.length) {
        if (await page.getByText(hintPattern).count()) bad.push("没点问号，说明就已经写在菜单里了");
        const cancelItem = page.getByRole("menuitem", { name: /取消任务|Cancel task/ });
        // 自动化工具把带 aria-disabled 的项里的东西一律当成「不可用」，真机上鼠标点是好的：强点
        await cancelItem.getByRole("button", { name: /^(帮助|Help)$/ }).click({ force: true, timeout: 6000 });
        await page.getByText(hintPattern).waitFor({ state: "visible", timeout: 4000 }).catch(() => {});
        if (!(await page.getByText(hintPattern).count())) bad.push("点了问号，菜单里没有展开「已结束的任务不能再取消」");
        if (!(await page.getByRole("menu").count())) bad.push("点了问号菜单就关了");
        await ctx.shot("NF-2-点问号以后说明在菜单里展开");
      }
      await page.keyboard.press("Escape");
      await page.getByRole("menu").waitFor({ state: "detached", timeout: 6000 }).catch(() => {});
      await expect(page.locator('[role="menu"]')).toHaveCount(0, { timeout: 5000 });
      if (!del) bad.push(`菜单里没有「删除任务」：${JSON.stringify(items)}`);
      else if (del.disabled) bad.push("已结束的任务，「删除任务」是灰的（应可以点）");
      if (!(await listTasks(ctx)).some((t) => t.id === ended.id)) bad.push("只是看了看菜单，任务却不见了");
      if (bad.length) throw new Error(bad.join("；"));
      return { 任务: `${ended.title.slice(0, 16)}（${ended.id.slice(0, 8)}，${ended.status}）`, 菜单: items };
    },
  },
];
