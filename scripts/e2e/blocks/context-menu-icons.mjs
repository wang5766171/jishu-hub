/**
 * 右键菜单每一项都带图标（真实路径，开发实例）。
 *
 * 全应用三个右键菜单——标签的右键菜单、任务列表的行右键菜单、会话列表的行右键菜单——
 * 每一项都是「图标 + 文字」，图标尺寸（14px）与和文字的间距（8px）同一规矩；
 * 英文界面下同样。规矩本身（用 lucide-react、h-3.5 w-3.5 mr-2、删除项加危险色）
 * 三个菜单同一套；往任务列表菜单里加新项时照它带图标。
 *
 * 纪律：
 * - 不要模型与网络（只开菜单看长相，不点会改数据的项——「关闭标签」之类一律不点）。
 * - 档案里没有任务 / 当前项目没有会话行时如实跳过（菜单行数随能力位浮动，只断「每一项都带」）。
 * - CI-4 临时切英文，restore 钩子切回中文（restoreChinese 读回）。
 */
import { expect } from "../lib-pw.mjs";
import { restoreChinese, settleWorkspace, switchToEnglish } from "./common-v0100.mjs";
import { ccPage, leaveCommand, openCommand } from "./command-center.mjs";

/** 图标规矩：14px（h-3.5 w-3.5）+ 与文字间距 8px（mr-2）。 */
const ICON_RULE = ["h-3.5", "w-3.5", "mr-2"];

/**
 * 开着的右键菜单里每一项都带图标、尺寸与间距合规矩。返回核过的项数。
 * 断的是 DOM 类名（Tailwind 类就是产品的样式载体）；行数随能力位浮动，不点菜单项。
 */
async function assertMenuIconed(ctx, label) {
  const { page } = ctx;
  await expect(page.locator("[role='menu'] [role='menuitem']").first()).toBeVisible({ timeout: 6000 });
  const bad = await page.evaluate((rule) => {
    const items = [...document.querySelectorAll("[role='menu'] [role='menuitem']")];
    return items
      .filter((item) => {
        const svg = item.querySelector("svg");
        if (!svg) return true;
        const cls = new Set((svg.getAttribute("class") || "").split(/\s+/));
        return !rule.every((token) => cls.has(token));
      })
      .map((item) => (item.textContent || "").trim());
  }, ICON_RULE);
  if (bad.length) throw new Error(`${label}里这些菜单项不带图标或尺寸/间距不合规矩：${bad.join("、")}`);
  const total = await page.locator("[role='menu'] [role='menuitem']").count();
  await ctx.shot(`${label}-每一项都带图标`);
  return total;
}

/** 收掉开着的菜单（不点任何会改数据的项）。 */
async function closeMenu(ctx) {
  await ctx.page.keyboard.press("Escape");
  await expect(ctx.page.locator("[role='menu']")).toHaveCount(0, { timeout: 5000 });
}

export const contextMenuIconsCases = [
  {
    id: "CI-1",
    name: "标签的右键菜单：四项都带图标，尺寸与和文字的间距同一规矩",
    feature: "项目标签条",
    steps: "右键一个项目标签 → 逐项看四个菜单项（关闭标签 / 关闭其他标签 / 关闭右侧标签 / 置顶标签）",
    expect: "每一项都是「图标 + 文字」；图标都是 14px、与文字间距 8px（h-3.5 w-3.5 mr-2）；「关闭其他标签」是 CopyX、「关闭右侧标签」是 PanelRightClose——以前这两项没图标",
    needs: "none",
    // 判别线：任何一项没有 svg 或图标类名不合规矩 —— 会红
    async run(ctx) {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const tab = page.locator("[data-project-tab]").first();
      if (!(await tab.isVisible().catch(() => false))) ctx.skip("没有开着的项目标签：标签条不画");
      await tab.click({ button: "right" });
      for (const probe of ["close", "close-others", "close-right", "top"]) {
        await expect(page.locator(`[data-tab-menu-${probe}]`)).toBeVisible();
      }
      const total = await assertMenuIconed(ctx, "CI1-标签右键菜单");
      for (const [probe, icon] of [
        ["close", "lucide-x"],
        ["close-others", "lucide-copy-x"],
        ["close-right", "lucide-panel-right-close"],
        ["top", "lucide-pin"],
      ]) {
        await expect(page.locator(`[data-tab-menu-${probe}] svg.${icon}`)).toHaveCount(1);
      }
      await closeMenu(ctx);
      return { 菜单项: total, 逐项图标: "齐" };
    },
  },
  {
    id: "CI-2",
    name: "任务列表的行右键菜单：逐项都带图标（取消任务 / 删除任务这次补上）",
    feature: "任务指挥台 · 任务列表",
    steps: "进任务指挥台 → 右键一行任务 → 逐项看菜单（取消任务 / 删除任务 / 归档 / 多选）",
    expect: "每一项都是「图标 + 文字」，尺寸与间距同一规矩；删除项带危险色（text-(--state-err-ink)）",
    needs: "model",
    restore: async (ctx) => {
      // 自建的探针任务：取消 + 删除（后端命令，不依赖界面状态）
      const id = ctx.state.ci2Task;
      ctx.state.ci2Task = null;
      if (id) {
        await ctx.app.invoke("command_center_cancel_task", { taskId: id }).catch(() => {});
        await ctx.app.invoke("command_center_delete_task", { taskId: id }).catch(() => {});
      }
      // 指挥台里有输入框会冒充常规会话的输入框：离开时回会话工作区
      if (await ccPage(ctx).count()) await leaveCommand(ctx);
      return id ? `探针任务已取消并删除（${String(id).slice(0, 8)}）` : "没有自建任务";
    },
    // 判别线：任何一项没有 svg 或图标类名不合规矩 —— 会红（档案里没有任务时经表单自建一个）
    async run(ctx) {
      await openCommand(ctx);
      let row = ccPage(ctx).locator("nav[data-task-list] button[data-task-id]").first();
      if (!(await row.isVisible().catch(() => false))) {
        // 档案里没有任务：经表单建一个一次性的（分派出一轮方案；右键核对不等它，收尾取消+删除）
        const { createTask } = await import("./command-center.mjs");
        const task = await createTask(ctx, {
          goal: "e2e 图标探针：这个任务建起来只为右键看一眼菜单，不需要任何产出；它会被取消。",
        });
        if (task?.id) ctx.state.ci2Task = task.id;
        row = ccPage(ctx).locator("nav[data-task-list] button[data-task-id]").first();
        await expect(row).toBeVisible({ timeout: 20000 });
      }
      await row.click({ button: "right" });
      const total = await assertMenuIconed(ctx, "CI2-任务行右键菜单");
      // 取消任务=Ban、删除任务=Trash2（这次补上的两项）
      const icons = await ctx.page.evaluate(() => [...document.querySelectorAll("[role='menu'] [role='menuitem'] svg")].map((svg) => svg.getAttribute("class") || ""));
      if (!icons.some((c) => c.includes("lucide-ban"))) throw new Error("取消任务没有 Ban 图标");
      if (!icons.some((c) => c.includes("lucide-trash-2") && c.includes("text-(--state-err-ink)"))) throw new Error("删除任务没有带危险色的 Trash2 图标");
      await closeMenu(ctx);
      return { 菜单项: total, 逐项图标: "齐" };
    },
  },
  {
    id: "CI-3",
    name: "会话列表的行右键菜单：逐项都带图标（核查结论：现状已齐，这条钉住防回归）",
    feature: "会话侧栏",
    steps: "右键侧栏一行会话 → 逐项看菜单（置顶 / 归档 / 悬浮窗口 / 打开终端 / 重命名 / 创建分支 / 删除 / 刷新会话 / 多选…行数随能力位浮动）",
    expect: "没有不带图标的项；尺寸与间距同一规矩",
    needs: "none",
    // 判别线：任何一项没有 svg 或图标类名不合规矩 —— 会红（当前项目没有会话行时如实跳过）
    async run(ctx) {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const row = page.locator(".chat-sidebar button[data-session-id]").first();
      if (!(await row.isVisible().catch(() => false))) ctx.skip("当前项目没有会话行：侧栏列表是空的");
      await row.click({ button: "right" });
      const total = await assertMenuIconed(ctx, "CI3-会话行右键菜单");
      await closeMenu(ctx);
      return { 菜单项: total, 逐项图标: "齐" };
    },
  },
  {
    id: "CI-4",
    name: "英文界面下同样：三个菜单逐项都带图标",
    feature: "三个右键菜单 · i18n",
    steps: "切英文 → 右键标签、右键任务行、右键会话行 → 逐项看；restore 切回中文",
    expect: "英文文案、图标照旧：没有不带图标的项，尺寸与间距同一规矩",
    needs: "none",
    restore: restoreChinese,
    // 判别线：任何一项没有 svg 或图标类名不合规矩；切不回中文 —— 会红（没有任务/会话行的那一半如实跳过）
    async run(ctx) {
      const { page } = ctx;
      await switchToEnglish(ctx);
      await settleWorkspace(ctx);
      const checked = {};
      const tab = page.locator("[data-project-tab]").first();
      if (await tab.isVisible().catch(() => false)) {
        await tab.click({ button: "right" });
        checked["标签菜单"] = await assertMenuIconed(ctx, "CI4-英文-标签右键菜单");
        await closeMenu(ctx);
      }
      const row = page.locator(".chat-sidebar button[data-session-id]").first();
      if (await row.isVisible().catch(() => false)) {
        await row.click({ button: "right" });
        checked["会话行菜单"] = await assertMenuIconed(ctx, "CI4-英文-会话行右键菜单");
        await closeMenu(ctx);
      }
      await openCommand(ctx);
      const taskRow = ccPage(ctx).locator("nav[data-task-list] button[data-task-id]").first();
      if (await taskRow.isVisible().catch(() => false)) {
        await taskRow.click({ button: "right" });
        checked["任务行菜单"] = await assertMenuIconed(ctx, "CI4-英文-任务行右键菜单");
        await closeMenu(ctx);
      } else {
        checked["任务行菜单"] = "档案里没有任务，没核到";
      }
      if (await ccPage(ctx).count()) await leaveCommand(ctx);
      return checked;
    },
  },
];
