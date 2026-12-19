/**
 * 积木：会话列表与任务清单的归档、多选。
 *
 * - LA-1  会话列表：右键归档一条 → 它从原来的分区出来、进清单最下面默认收起的「已归档」；右键「取消归档」回到原来的分区（不要模型）
 * - LA-2  任务清单：右键归档一个已结束的任务 → 同上；「需要你处理」那一组的行数和后端数出来的是同一个数（不要模型）
 * - LA-3a 归档一条会话和一个任务，留着（不要模型；**做完要重起应用**；**不跟着整包跑**——要 `--only LA-3a` 单独点名，没点名时如实跳过）
 * - LA-3b 重起应用之后：两样还在「已归档」里；收尾把它们取消归档（不要模型；**跑之前先把应用重起一次**；同样要点名）
 * - LA-4  会话列表多选：右键 →「多选」→ 再点一条 → 操作栏「归档」→ 两条都进了「已归档」、没点的那条不动 →
 *          展开后多选「取消归档」→ 回原处；Esc 退出多选（不要模型）
 * - LA-5  任务清单多选：同上，另核分组标题前的勾选框（勾满整组、再去掉）和「没结束的任务归档后状态没变、照样能取消」（不要模型）
 * - LA-6  批量删除的确认框：会话写明删几个；任务写明删几个、另有几个还没结束不删；都点「取消」，一条都不删（不要模型）
 *
 * 这里归档的是机器上真实的会话和任务，只走界面：每条用例收尾把自己归档的逐条取消、读回核对；
 * 一条都不删、一个任务都不取消（LA-6 点的是「取消」；LA-5 只看「取消任务」这一项能不能点，不点它）。
 * 当前项目挑不出三条没归档的会话时，经「+」切到环境变量 JISHU_LIST_PROJECT 指的项目（默认 jishu-hub），
 * 收尾切回原来的项目、关掉这一趟加的标签。
 *
 * 另有一组要模型的（listArchiveModelCases，单独的场景包）：
 * - LA-7  新建一个测试会话、发一句话 → 归档它 → 在它里面再发一句话 → 它照常回答、还留在「已归档」里（要模型，一律 flash；
 *          只在测试自己新建的会话里说话，测试建的会话留着，收尾取消它的归档）
 * - LA-8  经表单建一个一次性的任务，趁它还没结束右键「删除任务」：确认框写明会先取消，确认后它被取消并删除（要模型，一律 flash）
 * - LA-9  批量删里混一个「确认框开着的时候自己做完」的任务：点确认不报「不能再取消」、不整批停，其余照删、它也删掉（要模型，一律 flash）
 * 删除规矩：没结束的任务也能删，先取消再删除（人和脚本都一样）；这条用例删的只有它自己建的那个任务。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { currentProject, fullIdOf, listSessions, openProjectViaPlus, restoreTabsAfterPlus, settleWorkspace } from "./common-v0100.mjs";
import { ccRestore, createTask, ensureNotAutoRun, leaveCommand, nonce, openCommand } from "./command-center.mjs";
import { sendAndWaitReply } from "../steps/stream-chat.mjs";

const MARKER_FILE = path.join(os.tmpdir(), "jishu-e2e-list-archive.json");
/** 行上写着的任务状态里，算「已结束」的两种（中英都认）。 */
const ENDED_STATUS_TEXT = new Set(["已完成", "已取消", "Completed", "Cancelled"]);

const firstLine = (error) => String(error?.message ?? error).split("\n")[0].slice(0, 400);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const countIn = (text) => {
  const match = /\((\d+)\)/.exec(text || "");
  return match ? Number(match[1]) : null;
};
const includesCount = (text, label, n) => new RegExp(`${label}\\s*${n}\\s*项`).test(text || "");
/** 右键点开菜单、点名字 exact 全等的那一项。 */
async function clickMenuItem(page, target, name) {
  await target.click({ button: "right" });
  const item = page.getByRole("menuitem", { name, exact: true });
  await item.waitFor({ state: "visible", timeout: 6000 });
  await item.click();
}
/** 确认框里的「取消」（中英都认）。 */
async function cancelDialog(page) {
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /^(取消|Cancel)$/ }).first().click({ timeout: 6000 });
  await dialog.waitFor({ state: "detached", timeout: 8000 });
}

// ── 会话列表 ────────────────────────────────────────────────────────────

const sidebar = (ctx) => ctx.page.locator(".chat-sidebar");
const sessionRow = (ctx, id) => sidebar(ctx).locator(`button[data-session-id="${id}"]`);
/** 现在画出来的分区，先后的次序。 */
const sessionSections = (ctx) =>
  ctx.page.evaluate(() => [...document.querySelectorAll("[data-session-section]")].map((node) => node.getAttribute("data-session-section")));
const archivedHeader = (ctx) => sidebar(ctx).locator('[data-sidebar-group="session-archived"]');
/** 清单最下面那一组是不是「已归档」、展开着没有、里面几条（没有这一组返回 null）。 */
async function archivedGroupOfSessions(ctx) {
  if (!(await archivedHeader(ctx).count())) return null;
  return {
    last: (await sessionSections(ctx)).at(-1) === "archived",
    open: (await archivedHeader(ctx).getAttribute("aria-expanded")) === "true",
    count: countIn(await archivedHeader(ctx).textContent()),
  };
}
/** 把「已归档」展开（已经展开着就不动）。 */
async function expandSessionArchived(ctx) {
  if ((await archivedHeader(ctx).getAttribute("aria-expanded")) !== "true") await archivedHeader(ctx).click();
}
/** 把「已归档」收起（收着就不动）。归档「默认收起」的判据量的是默认形态——这一组
 * 会被同一次运行里前面的用例展开并留成开着（展开状态跨空组保留），先复位再量。 */
async function collapseSessionArchived(ctx) {
  if ((await archivedHeader(ctx).count()) && (await archivedHeader(ctx).getAttribute("aria-expanded")) === "true") {
    await archivedHeader(ctx).click();
  }
}
/** 没归档的会话行，从上往下。 */
const plainSessionRows = (ctx) => sidebar(ctx).locator('[data-session-section]:not([data-session-section="archived"]) button[data-session-id]');
const sessionRowDrawn = async (ctx, id) => (await sessionRow(ctx, id).count()) > 0;
const sessionBar = (ctx) => sidebar(ctx).locator("[data-sidebar-selection-bar]");

/**
 * 操作栏上此刻鼠标是禁止符号的按钮（按上面写的字认）。禁止符号只该跟着「按不动」走：
 * 勾了东西以后归档 / 删除是能按的，全选和退出从来都能按。
 */
async function forbiddenBarButtons(bar) {
  const names = [];
  for (const button of await bar.locator("button").all()) {
    const cursor = await button.evaluate((el) => getComputedStyle(el).cursor);
    if (cursor !== "not-allowed") continue;
    names.push(((await button.textContent()) || "").trim() || (await button.getAttribute("aria-label")) || "?");
  }
  return names;
}

async function waitSessionList(ctx) {
  await ctx.page.locator('[data-session-sections][data-sessions-loaded="true"]').first().waitFor({ state: "attached", timeout: 20000 });
}

/** 当前项目至少要有 `min` 条没归档的会话；不够就经「+」切项目（收尾由 restoreTabsAfterPlus 收）。 */
async function ensureSessions(ctx, min) {
  await settleWorkspace(ctx);
  await waitSessionList(ctx).catch(() => {});
  await sleep(600);
  if ((await plainSessionRows(ctx).count()) >= min) return;
  const wanted = process.env.JISHU_LIST_PROJECT || "jishu-hub";
  const hit = await openProjectViaPlus(ctx, wanted);
  // 读回核对按这个目录认项目
  ctx.state.projectDir = hit.dir;
  await waitSessionList(ctx);
  await sleep(600);
  if ((await plainSessionRows(ctx).count()) < min) {
    ctx.skip(`项目「${hit.name}」也只有 ${await plainSessionRows(ctx).count()} 条没归档的会话，凑不出 ${min} 条样本`);
  }
}

/** 从最老的往前取 `n` 条没归档的会话（号、所在的分区）。老会话在前，不容易是正在看的那一条。 */
async function pickSessions(ctx, n) {
  const rows = plainSessionRows(ctx);
  const total = await rows.count();
  const picked = [];
  for (let i = total - 1; i >= 0 && picked.length < n; i--) {
    const row = rows.nth(i);
    picked.push({
      id: await row.getAttribute("data-session-id"),
      section: await row.evaluate((el) => el.closest("[data-session-section]")?.getAttribute("data-session-section")),
    });
  }
  return picked;
}

async function restoreSessions(ctx) {
  const ids = ctx.state.archivedSessions ?? [];
  if (ids.length) await ctx.app.invoke("archive_set_sessions", { sessionIds: ids, archived: false });
  const list = await listSessions(ctx).catch(() => []);
  const still = ids.filter((id) => list.find((item) => item.id === id)?.archived);
  const tabs = await restoreTabsAfterPlus(ctx).catch((error) => `标签没收回去：${firstLine(error)}`);
  return still.length ? `还有 ${still.length} 条会话标着归档，没取消掉；${tabs}` : `取消了 ${ids.length} 条会话的归档标记；${tabs}`;
}

// ── 任务清单 ────────────────────────────────────────────────────────────

const taskNav = (ctx) => ctx.page.locator('nav[aria-label="任务列表"], nav[aria-label="Tasks"]');
const taskRow = (ctx, id) => taskNav(ctx).locator(`button[data-task-id="${id}"]`);
const taskGroups = (ctx) =>
  ctx.page.evaluate(() => [...document.querySelectorAll("[data-task-group]")].map((node) => node.getAttribute("data-task-group")));
const taskArchivedHeader = (ctx) => taskNav(ctx).locator('[data-sidebar-group="archived"]');
/** 「已归档」里现在几条（没有这一组是 0）。 */
async function archivedTaskCount(ctx) {
  if (!(await taskArchivedHeader(ctx).count())) return 0;
  return countIn(await taskArchivedHeader(ctx).textContent()) ?? 0;
}
/** 把任务的「已归档」展开（已经展开着就不动）。 */
async function expandTaskArchived(ctx) {
  if ((await taskArchivedHeader(ctx).count()) && (await taskArchivedHeader(ctx).getAttribute("aria-expanded")) !== "true") {
    await taskArchivedHeader(ctx).click();
  }
}
const taskListOf = async (ctx) => {
  const list = await ctx.app.invoke("command_center_list_tasks").catch(() => []);
  return Array.isArray(list) ? list : [];
};
const taskById = (list, id) => list.find((item) => item.id === id);
const taskBar = (ctx) => taskNav(ctx).locator("[data-sidebar-selection-bar]");
/** 某个分组里的行，从上往下。 */
const rowsOfTaskGroup = (ctx, group) => taskNav(ctx).locator(`[data-task-group="${group}"] button[data-task-id]`);

async function waitTaskList(ctx) {
  await taskNav(ctx).locator("button[data-task-id]").first().waitFor({ state: "attached", timeout: 20000 });
}

async function restoreTasks(ctx) {
  const ids = ctx.state.archivedTasks ?? [];
  if (ids.length) await ctx.app.invoke("archive_set_tasks", { taskIds: ids, archived: false });
  const list = await taskListOf(ctx);
  const still = ids.filter((id) => taskById(list, id)?.archived);
  await leaveCommand(ctx).catch(() => {});
  return still.length ? `还有 ${still.length} 个任务标着归档，没取消掉` : `取消了 ${ids.length} 个任务的归档标记`;
}

export const listArchiveCases = [
  {
    id: "LA-1",
    name: "会话列表：右键归档一条会话，它进清单最下面默认收起的「已归档」；右键「取消归档」回到原来的分区",
    feature: "会话列表 × 归档",
    steps: "挑一条没归档的会话记下它在哪个分区 → 右键 →「归档」→ 看清单最下面多出收起的「已归档」、这一行不在了 → 点标题展开 → 右键 →「取消归档」→ 看它回到原来的分区",
    expect: "归档后：最后一组是「已归档」、收着、条数多 1，这一行不画；展开后看得到它，右键是「取消归档」；取消归档后它回到原来的分区、后端里不再标着归档；外面那层「常规会话」的标题归档前后都不存在",
    needs: "none",
    timeoutMs: 120000,
    run: async (ctx) => {
      const { page } = ctx;
      await ensureSessions(ctx, 1);
      const [sample] = await pickSessions(ctx, 1);
      if (!sample) ctx.skip("当前项目没有没归档的会话");
      // 前面的用例可能把「已归档」留成展开着：先收起，「归档后收着」量到的才是默认形态
      await collapseSessionArchived(ctx);
      const before = await archivedGroupOfSessions(ctx);
      ctx.state.archivedSessions = [];

      await clickMenuItem(page, sessionRow(ctx, sample.id), "归档");
      ctx.state.archivedSessions = [sample.id];
      await sessionRow(ctx, sample.id).waitFor({ state: "detached", timeout: 15000 });
      const after = await archivedGroupOfSessions(ctx);
      if (!after || !after.last || after.open) throw new Error(`归档后「已归档」的样子不对：${JSON.stringify(after)}`);
      if (after.count !== (before?.count ?? 0) + 1) throw new Error(`「已归档」的条数 ${after.count}，应比原来的 ${before?.count ?? 0} 多 1`);
      if (await sidebar(ctx).locator('[data-sidebar-group="sessions"]').count()) throw new Error("外面那层「常规会话」的标题又回来了");
      await ctx.shot("LA1-归档以后");

      await expandSessionArchived(ctx);
      await sessionRow(ctx, sample.id).waitFor({ state: "attached", timeout: 8000 });
      await clickMenuItem(page, sessionRow(ctx, sample.id), "取消归档");
      ctx.state.archivedSessions = [];
      await page
        .locator(`[data-session-section="${sample.section}"] button[data-session-id="${sample.id}"]`)
        .waitFor({ state: "attached", timeout: 15000 });
      const restored = await archivedGroupOfSessions(ctx);
      if ((restored?.count ?? 0) !== (before?.count ?? 0)) {
        throw new Error(`取消归档后「已归档」的条数 ${restored?.count ?? 0}，应回到 ${before?.count ?? 0}`);
      }
      const mark = (await listSessions(ctx)).find((item) => item.id === sample.id)?.archived;
      if (mark) throw new Error(`后端里这条会话还标着归档（archived=${mark}）`);
      return { 会话: sample.id.slice(0, 8), 原来在: sample.section, 归档后: after, 取消归档后: restored ?? "没有「已归档」这一组了" };
    },
    restore: restoreSessions,
  },
  {
    id: "LA-2",
    name: "任务清单：右键归档一个已结束的任务，它进最后默认收起的「已归档」；「需要你处理」的数字等于那一组的行数",
    feature: "任务清单 × 归档",
    steps: "进指挥台 → 数「需要你处理」那一组有几行、问后端「需要你处理」有几个 → 挑「已结束」里的第一个右键 →「归档」→ 看最后一组是收起的「已归档」、这一行不在了 → 展开看它带着归档标记、状态没变 → 右键它：灰掉的「取消任务」只在标签后面带一个问号，点问号才展开说明 → 右键「取消归档」→ 回到「已结束」",
    expect: "那一组的行数和后端的数相等；归档后最后一组是「已归档」、收着、条数多 1，这一行不画；展开后它带着归档标记、状态还是原来那个；取消归档后回到「已结束」、后端里不再标着归档",
    needs: "none",
    timeoutMs: 150000,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      await openCommand(ctx);
      await waitTaskList(ctx);
      ctx.state.archivedTasks = [];
      const attentionRows = await rowsOfTaskGroup(ctx, "attention").count();
      const attentionCount = await ctx.app.invoke("command_center_attention_count");
      if (attentionRows !== attentionCount) throw new Error(`「需要你处理」那一组画着 ${attentionRows} 行，后端数出来 ${attentionCount} 个`);
      if (!(await rowsOfTaskGroup(ctx, "ended").count())) ctx.skip("档案库里没有已结束的任务");
      const row = rowsOfTaskGroup(ctx, "ended").first();
      const id = await row.getAttribute("data-task-id");
      const statusBefore = (await row.locator("[data-task-status]").textContent()).trim();
      const archivedBefore = await archivedTaskCount(ctx);

      await clickMenuItem(page, row, "归档");
      ctx.state.archivedTasks = [id];
      await taskRow(ctx, id).waitFor({ state: "detached", timeout: 15000 });
      const groups = await taskGroups(ctx);
      if (groups.at(-1) !== "archived") throw new Error(`最后一组是「${groups.at(-1)}」，不是「已归档」`);
      if ((await taskArchivedHeader(ctx).getAttribute("aria-expanded")) !== "false") throw new Error("「已归档」没有收着");
      if ((await archivedTaskCount(ctx)) !== archivedBefore + 1) throw new Error("「已归档」的条数没有多 1");
      await ctx.shot("LA2-归档以后");

      await expandTaskArchived(ctx);
      await taskRow(ctx, id).waitFor({ state: "attached", timeout: 8000 });
      if ((await taskRow(ctx, id).getAttribute("data-task-archived")) !== "true") throw new Error("展开后这一行没带着归档标记");
      const statusAfter = (await taskRow(ctx, id).locator("[data-task-status]").textContent()).trim();
      if (statusAfter !== statusBefore) throw new Error(`归档把任务的状态从「${statusBefore}」改成了「${statusAfter}」`);
      // 已结束的任务：「取消任务」灰着，标签后面只有一个问号、不把原因挤在标签后面；点问号才在菜单里展开说明
      await taskRow(ctx, id).click({ button: "right" });
      const cancelItem = page.getByRole("menuitem", { name: /取消任务|Cancel task/ });
      await cancelItem.waitFor({ state: "visible", timeout: 6000 });
      if ((await cancelItem.getAttribute("aria-disabled")) !== "true") throw new Error("已结束的任务上「取消任务」没有灰掉");
      const hintPattern = /已结束的任务不能再取消|Finished tasks cannot be cancelled/;
      if (await page.getByText(hintPattern).count()) throw new Error("没点问号，说明就已经写在菜单里了");
      // 自动化工具把带 aria-disabled 的项里的东西一律当成「不可用」，真机上鼠标点是好的：强点
      await cancelItem.getByRole("button", { name: /^(帮助|Help)$/ }).click({ force: true, timeout: 6000 });
      await page.getByText(hintPattern).waitFor({ state: "visible", timeout: 4000 });
      if (!(await page.getByRole("menu").count())) throw new Error("点了问号菜单就关了");
      await ctx.shot("LA2-灰掉的取消任务的说明收在问号里");
      await page.keyboard.press("Escape");
      await page.getByRole("menu").waitFor({ state: "detached", timeout: 6000 }).catch(() => {});
      await clickMenuItem(page, taskRow(ctx, id), "取消归档");
      ctx.state.archivedTasks = [];
      await page.locator(`[data-task-group="ended"] button[data-task-id="${id}"]`).waitFor({ state: "attached", timeout: 15000 });
      const mark = taskById(await taskListOf(ctx), id)?.archived;
      if (mark) throw new Error(`后端里这个任务还标着归档（archived=${mark}）`);
      await leaveCommand(ctx);
      return { 任务: id.slice(0, 8), 状态: statusAfter, 归档前已归档数: archivedBefore, 需要你处理: { 那一组的行数: attentionRows, 后端的数: attentionCount } };
    },
    restore: restoreTasks,
  },
  {
    id: "LA-3a",
    name: "归档一条会话和一个任务，留着（做完要重起应用）",
    feature: "归档 × 重起之后还在",
    steps: "右键归档一条会话、右键归档一个已结束的任务，把这两个号记在临时文件里；这一条做完要重起应用再跑 LA-3b",
    expect: "两样都进了各自的「已归档」",
    needs: "none",
    timeoutMs: 180000,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      // 这一条做完必须重起应用再跑 LA-3b：不跟着整包跑，要单独点名。
      if (!ctx.named?.("LA-3a")) {
        ctx.skip("这一条做完还要重起应用——不跟着整包跑；要用 --only LA-3a 单独点名，跑完重起应用再跑 --only LA-3b");
      }
      await ensureSessions(ctx, 1);
      const [sample] = await pickSessions(ctx, 1);
      if (!sample) ctx.skip("当前项目没有没归档的会话");
      await clickMenuItem(page, sessionRow(ctx, sample.id), "归档");
      await sessionRow(ctx, sample.id).waitFor({ state: "detached", timeout: 15000 });

      await openCommand(ctx);
      await waitTaskList(ctx);
      if (!(await rowsOfTaskGroup(ctx, "ended").count())) ctx.skip("档案库里没有已结束的任务");
      const row = rowsOfTaskGroup(ctx, "ended").first();
      const taskId = await row.getAttribute("data-task-id");
      await clickMenuItem(page, row, "归档");
      await taskRow(ctx, taskId).waitFor({ state: "detached", timeout: 15000 });
      await leaveCommand(ctx);

      const info = await currentProject(ctx);
      fs.writeFileSync(MARKER_FILE, JSON.stringify({ session: sample.id, task: taskId, projectDir: info?.path ?? null }), "utf8");
      // 这一条故意留着归档（LA-3b 收尾）：这里的清单清空，免得收尾又把归档取消掉
      ctx.state.archivedSessions = [];
      ctx.state.archivedTasks = [];
      const tabs = await restoreTabsAfterPlus(ctx).catch((error) => `标签没收回去：${firstLine(error)}`);
      return { 会话: sample.id.slice(0, 8), 任务: taskId.slice(0, 8), 记在: MARKER_FILE, 标签: tabs };
    },
  },
  {
    id: "LA-3b",
    name: "重起应用之后：归档的会话和任务还在「已归档」里；收尾取消归档",
    feature: "归档 × 重起之后还在",
    steps: "读 LA-3a 留下的号、经「+」切回那个项目 → 看会话清单：「已归档」在最后、收着，后端里这条会话标着归档 → 看任务清单：同样 → 收尾把两样都取消归档、读回",
    expect: "重起之后两样都还在各自的「已归档」里，两个分组都默认收着；取消归档后两样都不再标着归档",
    needs: "none",
    timeoutMs: 180000,
    run: async (ctx) => {
      await settleWorkspace(ctx);
      if (!ctx.named?.("LA-3b")) {
        ctx.skip("这一条要在 LA-3a 之后、重起应用再跑——不跟着整包跑；要用 --only LA-3b 单独点名");
      }
      if (!fs.existsSync(MARKER_FILE)) ctx.skip(`没有找到 LA-3a 留下的记录（${MARKER_FILE}）`);
      const marker = JSON.parse(fs.readFileSync(MARKER_FILE, "utf8"));
      ctx.state.archivedSessions = [marker.session];
      ctx.state.archivedTasks = [marker.task];
      if (marker.projectDir) {
        ctx.state.projectDir = marker.projectDir;
        await openProjectViaPlus(ctx, marker.projectDir).catch((error) => ctx.warn(`经「+」切回原项目没成（${firstLine(error)}），按当前项目核对`));
      }

      await waitSessionList(ctx);
      const group = await archivedGroupOfSessions(ctx);
      if (!group || !group.last || group.open) throw new Error(`重起之后「已归档」的样子不对：${JSON.stringify(group)}`);
      const sessionMark = (await listSessions(ctx)).find((item) => item.id === marker.session)?.archived;
      if (sessionMark !== true) throw new Error(`重起之后这条会话在后端里没标着归档（archived=${sessionMark}）`);

      await openCommand(ctx);
      await waitTaskList(ctx);
      if ((await taskGroups(ctx)).at(-1) !== "archived") throw new Error("重起之后任务清单最后一组不是「已归档」");
      if ((await taskArchivedHeader(ctx).getAttribute("aria-expanded")) !== "false") throw new Error("重起之后任务的「已归档」没有收着");
      const taskMark = taskById(await taskListOf(ctx), marker.task)?.archived;
      if (taskMark !== true) throw new Error(`重起之后这个任务在后端里没标着归档（archived=${taskMark}）`);
      await ctx.shot("LA3b-重起之后");
      await leaveCommand(ctx);
      return { 会话: marker.session.slice(0, 8), 任务: marker.task.slice(0, 8), 两个分组: "都在最后、都收着", 后端里的标记: "都还在" };
    },
    restore: async (ctx) => {
      const sessions = await restoreSessions(ctx);
      const tasks = await restoreTasks(ctx);
      if (fs.existsSync(MARKER_FILE)) fs.unlinkSync(MARKER_FILE);
      return `${sessions}；${tasks}`;
    },
  },
  {
    id: "LA-4",
    name: "会话列表多选：右键 →「多选」→ 再点一条 → 操作栏「归档」→ 两条进「已归档」、没点的不动 → 多选「取消归档」回原处；Esc 退出",
    feature: "会话列表 × 多选",
    steps: "挑三条没归档的会话 → 右键第一条 →「多选」→ 点第二条 → 看操作栏「已选 2 项」、行首是勾选框 → 点「归档」→ 看前两条进了「已归档」、第三条还在 → 展开「已归档」→ 右键第一条 →「多选」→ 点第二条 → 操作栏是「取消归档」→ 点它 → 两条回到原处 → 右键第三条 →「多选」→ 按 Esc",
    expect: "多选态里点行是勾 / 不勾（有勾选框、没有状态灯），不会打开会话；归档后没勾的那条不动；勾的都是已归档的时候按钮是「取消归档」；取消归档后两条回到原来的分区；Esc 退出多选",
    needs: "none",
    timeoutMs: 180000,
    run: async (ctx) => {
      const { page } = ctx;
      await ensureSessions(ctx, 3);
      const [first, second, third] = await pickSessions(ctx, 3);
      ctx.state.archivedSessions = [];
      const before = await archivedGroupOfSessions(ctx);

      await clickMenuItem(page, sessionRow(ctx, first.id), "多选");
      await sessionBar(ctx).waitFor({ state: "attached", timeout: 8000 });
      if (!includesCount(await sessionBar(ctx).textContent(), "已选", 1)) throw new Error(`进多选态以后这一条没有勾上（操作栏：${await sessionBar(ctx).textContent()}）`);
      if ((await sidebar(ctx).locator("[data-sidebar-list] [data-row-light]").count()) > 0) throw new Error("多选态里行首还有状态灯");
      if ((await sessionRow(ctx, first.id).getAttribute("aria-pressed")) !== "true") throw new Error("进多选态的那一行没有标成勾着");
      await sessionRow(ctx, second.id).click();
      if (!includesCount(await sessionBar(ctx).textContent(), "已选", 2)) throw new Error(`点第二条以后操作栏是「${await sessionBar(ctx).textContent()}」`);
      // 勾了两条：操作栏上的按钮都是能按的，鼠标不能是禁止符号
      const forbidden = await forbiddenBarButtons(sessionBar(ctx));
      if (forbidden.length > 0) throw new Error(`勾了 2 条以后，操作栏上鼠标还是禁止符号的按钮：${forbidden.join("、")}`);
      await ctx.shot("LA4-多选态");
      await sessionBar(ctx).locator("[data-sidebar-selection-archive]").click();
      ctx.state.archivedSessions = [first.id, second.id];
      await sessionBar(ctx).waitFor({ state: "detached", timeout: 15000 });
      // 操作栏在清单重读之前就收起了：等这一行真的离开原来的分区，别量早了。
      // 「已归档」这一组同一次运行里被前面的用例展开过就还展开着（展开状态跨空组保留，
      // v0.10.1 起的产品行为，LA-5 的判据同款）：行进了那一组也可能还画着——去处由
      // 下面的条数断言和展开后的 attached 等兜住。
      for (const id of [first.id, second.id]) {
        await page
          .locator(`[data-session-section]:not([data-session-section="archived"]) button[data-session-id="${id}"]`)
          .waitFor({ state: "detached", timeout: 15000 });
      }
      if (!(await sessionRowDrawn(ctx, third.id))) throw new Error("没勾的那一条不见了");
      const after = await archivedGroupOfSessions(ctx);
      if (after?.count !== (before?.count ?? 0) + 2) throw new Error(`「已归档」的条数 ${after?.count}，应比原来多 2`);

      await expandSessionArchived(ctx);
      await sessionRow(ctx, first.id).waitFor({ state: "attached", timeout: 8000 });
      await clickMenuItem(page, sessionRow(ctx, first.id), "多选");
      await sessionRow(ctx, second.id).click();
      const archiveButton = sessionBar(ctx).locator("[data-sidebar-selection-archive]");
      if ((await archiveButton.textContent()).trim() !== "取消归档") {
        throw new Error(`勾的都是已归档的，按钮却是「${(await archiveButton.textContent()).trim()}」`);
      }
      await archiveButton.click();
      ctx.state.archivedSessions = [];
      await sessionBar(ctx).waitFor({ state: "detached", timeout: 15000 });
      for (const sample of [first, second]) {
        await page
          .locator(`[data-session-section="${sample.section}"] button[data-session-id="${sample.id}"]`)
          .waitFor({ state: "attached", timeout: 15000 });
      }

      await clickMenuItem(page, sessionRow(ctx, third.id), "多选");
      await sessionBar(ctx).waitFor({ state: "attached", timeout: 8000 });
      await sessionRow(ctx, third.id).press("Escape");
      await sessionBar(ctx).waitFor({ state: "detached", timeout: 8000 });
      return { 归档的两条: [first.id.slice(0, 8), second.id.slice(0, 8)], 回到的分区: [first.section, second.section], 没动的: third.id.slice(0, 8) };
    },
    restore: restoreSessions,
  },
  {
    id: "LA-5",
    name: "任务清单多选：一键归档、一键取消归档；分组标题前的勾选框勾满整组再去掉；没结束的任务归档后状态没变、照样能取消",
    feature: "任务清单 × 多选",
    steps: "挑「已结束」里前两个和一个进行中的 → 右键第一个 →「多选」→ 点第二个 → 点「已结束」标题前的勾选框（整组勾上）再点一次（整组去掉）→ 点「归档」→ 看两个进「已归档」、进行中的没动 → 展开后多选「取消归档」→ 回原处 → 右键归档那个进行中的 → 展开后右键它：状态没变、「取消任务」还能点（只看不点）→ 取消归档",
    expect: "操作栏的数字跟着变；归档后没勾的那个不动；勾的都是已归档的时候按钮是「取消归档」；没结束的任务归档后状态没变、「取消任务」还能点",
    needs: "none",
    timeoutMs: 180000,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      await openCommand(ctx);
      await waitTaskList(ctx);
      ctx.state.archivedTasks = [];
      const ended = rowsOfTaskGroup(ctx, "ended");
      const endedTotal = await ended.count();
      if (endedTotal < 2 || !(await rowsOfTaskGroup(ctx, "running").count())) ctx.skip("档案库里要至少两个已结束的任务和一个进行中的任务");
      const first = await ended.nth(0).getAttribute("data-task-id");
      const second = await ended.nth(1).getAttribute("data-task-id");
      const liveRow = rowsOfTaskGroup(ctx, "running").first();
      const live = await liveRow.getAttribute("data-task-id");
      const liveStatus = (await liveRow.locator("[data-task-status]").textContent()).trim();
      const archivedBefore = await archivedTaskCount(ctx);

      await clickMenuItem(page, taskRow(ctx, first), "多选");
      await taskRow(ctx, second).click();
      if (!includesCount(await taskBar(ctx).textContent(), "已选", 2)) throw new Error(`点第二条以后操作栏是「${await taskBar(ctx).textContent()}」`);
      {
        const forbidden = await forbiddenBarButtons(taskBar(ctx));
        if (forbidden.length > 0) throw new Error(`勾了 2 个以后，任务清单操作栏上鼠标还是禁止符号的按钮：${forbidden.join("、")}`);
      }
      const groupCheck = taskNav(ctx).locator('[data-sidebar-group-wrap="ended"] [role="checkbox"]');
      await groupCheck.click();
      if ((await groupCheck.getAttribute("aria-checked")) !== "true") throw new Error("点了「已结束」标题前的勾选框，没有整组勾上");
      if (!includesCount(await taskBar(ctx).textContent(), "已选", endedTotal)) throw new Error(`整组勾上以后操作栏是「${await taskBar(ctx).textContent()}」（「已结束」里有 ${endedTotal} 个）`);
      await groupCheck.click();
      if ((await groupCheck.getAttribute("aria-checked")) !== "false") throw new Error("再点一次没有整组去掉");
      if (!includesCount(await taskBar(ctx).textContent(), "已选", 0)) throw new Error("整组去掉以后还有勾着的");
      // 一条都没勾：归档和删除按不动，鼠标才是禁止符号；全选和退出照样能按
      {
        const forbidden = await forbiddenBarButtons(taskBar(ctx));
        if (!forbidden.includes("归档") || !forbidden.includes("删除")) throw new Error(`一条都没勾的时候，按不动的按钮该是禁止符号：${forbidden.join("、") || "一个都没有"}`);
        if (forbidden.some((name) => /全选|全不勾|退出/.test(name))) throw new Error(`一条都没勾的时候全选 / 退出不该是禁止符号：${forbidden.join("、")}`);
      }
      await ctx.shot("LA5-多选态");
      // 整组去掉以后什么都没勾：把要归档的两个重新勾上
      await taskRow(ctx, first).click();
      await taskRow(ctx, second).click();
      await taskBar(ctx).locator("[data-sidebar-selection-archive]").click();
      ctx.state.archivedTasks = [first, second];
      await taskBar(ctx).waitFor({ state: "detached", timeout: 15000 });
      for (const id of [first, second]) {
        await taskRow(ctx, id).waitFor({ state: "detached", timeout: 15000 });
      }
      if (!(await taskRow(ctx, live).count())) throw new Error("没勾的那个任务不见了");
      if ((await archivedTaskCount(ctx)) !== archivedBefore + 2) throw new Error("「已归档」的条数没有多 2");

      await expandTaskArchived(ctx);
      await taskRow(ctx, first).waitFor({ state: "attached", timeout: 8000 });
      await clickMenuItem(page, taskRow(ctx, first), "多选");
      await taskRow(ctx, second).click();
      const archiveButton = taskBar(ctx).locator("[data-sidebar-selection-archive]");
      if ((await archiveButton.textContent()).trim() !== "取消归档") {
        throw new Error(`勾的都是已归档的，按钮却是「${(await archiveButton.textContent()).trim()}」`);
      }
      await archiveButton.click();
      ctx.state.archivedTasks = [];
      await taskBar(ctx).waitFor({ state: "detached", timeout: 15000 });
      await page.locator(`[data-task-group="ended"] button[data-task-id="${first}"]`).waitFor({ state: "attached", timeout: 15000 });

      // 没结束的任务归档后照样在跑：归档进行中的那一个，看它的状态没变、「取消任务」还能点——只看，不点
      await clickMenuItem(page, taskRow(ctx, live), "归档");
      ctx.state.archivedTasks = [live];
      // 「已归档」这一组前面展开过、还展开着：它进了那一组——从「进行中」里出去、在「已归档」里
      await page.locator(`[data-task-group="running"] button[data-task-id="${live}"]`).waitFor({ state: "detached", timeout: 15000 });
      await expandTaskArchived(ctx);
      await page.locator(`[data-task-group="archived"] button[data-task-id="${live}"]`).waitFor({ state: "attached", timeout: 8000 });
      const liveStatusAfter = (await taskRow(ctx, live).locator("[data-task-status]").textContent()).trim();
      if (liveStatusAfter !== liveStatus) throw new Error(`归档把任务的状态从「${liveStatus}」改成了「${liveStatusAfter}」`);
      await taskRow(ctx, live).click({ button: "right" });
      const cancelItem = page.getByRole("menuitem", { name: /取消任务/ });
      await cancelItem.waitFor({ state: "visible", timeout: 6000 });
      const cancelDisabled = await cancelItem.getAttribute("aria-disabled");
      await page.keyboard.press("Escape");
      await cancelItem.waitFor({ state: "detached", timeout: 6000 }).catch(() => {});
      if (cancelDisabled !== null) throw new Error("没结束的任务归档以后「取消任务」不能点了");

      await clickMenuItem(page, taskRow(ctx, live), "取消归档");
      ctx.state.archivedTasks = [];
      await page.locator(`[data-task-group="running"] button[data-task-id="${live}"]`).waitFor({ state: "attached", timeout: 15000 });
      await leaveCommand(ctx);
      return { 归档的两个: [first.slice(0, 8), second.slice(0, 8)], 进行中的: live.slice(0, 8), 它的状态: liveStatusAfter, 取消任务还能点: cancelDisabled === null };
    },
    restore: restoreTasks,
  },
  {
    id: "LA-6",
    name: "批量删除的确认框：会话写明删几个；任务写明删几个、其中有几个还没结束会先取消；点「取消」一条都不删",
    feature: "批量删除 × 确认框",
    steps: "会话：右键一条 →「多选」→ 再点一条 → 操作栏「删除」→ 看确认框写明删 2 个会话 → 点「取消」→ 看两条都还在、还停在多选里 → 按 Esc。任务：多选一个已结束的和一个进行中的 → 操作栏「删除」→ 看确认框写明删 2 个、其中有 1 个还没结束会先取消再删除 → 点「取消」→ 看两个任务都还在、那个进行中的没被取消 → 按 Esc",
    expect: "确认框里的数量都对；点了「取消」以后会话和任务一条都没少、一个任务都没被取消，还停在多选里（真删掉了才退出）；按 Esc 退出",
    needs: "none",
    timeoutMs: 180000,
    run: async (ctx) => {
      const { page } = ctx;
      await ensureSessions(ctx, 2);
      const [first, second] = await pickSessions(ctx, 2);
      await clickMenuItem(page, sessionRow(ctx, first.id), "多选");
      await sessionRow(ctx, second.id).click();
      await sessionBar(ctx).locator("[data-sidebar-selection-delete]").click();
      const dialog = page.getByRole("dialog");
      await dialog.waitFor({ state: "visible", timeout: 8000 });
      const text = (await dialog.textContent()) || "";
      await ctx.shot("LA6-会话批量删除的确认框");
      if (!/将删除这\s*2\s*个会话/.test(text) && !/\b2\s*sessions\b/.test(text)) throw new Error(`会话的确认框没有写明删 2 个：「${text.slice(0, 120)}」`);
      await cancelDialog(page);
      for (const sample of [first, second]) {
        if (!(await sessionRowDrawn(ctx, sample.id))) throw new Error(`点了「取消」，会话 ${sample.id.slice(0, 8)} 却不见了`);
      }
      if (!(await sessionBar(ctx).count())) throw new Error("点了「取消」以后退出了多选（真删掉了才退出）");
      await sessionRow(ctx, first.id).press("Escape");
      await sessionBar(ctx).waitFor({ state: "detached", timeout: 8000 });

      await openCommand(ctx);
      await waitTaskList(ctx);
      if (!(await rowsOfTaskGroup(ctx, "ended").count()) || !(await rowsOfTaskGroup(ctx, "running").count())) {
        await leaveCommand(ctx);
        ctx.skip("任务这一半要档案库里同时有已结束的和进行中的任务");
      }
      const ended = await rowsOfTaskGroup(ctx, "ended").first().getAttribute("data-task-id");
      const live = await rowsOfTaskGroup(ctx, "running").first().getAttribute("data-task-id");
      await clickMenuItem(page, taskRow(ctx, ended), "多选");
      await taskRow(ctx, live).click();
      await taskBar(ctx).locator("[data-sidebar-selection-delete]").click();
      const taskDialog = page.getByRole("dialog");
      await taskDialog.waitFor({ state: "visible", timeout: 8000 });
      const taskText = (await taskDialog.textContent()) || "";
      await ctx.shot("LA6-任务批量删除的确认框");
      // 勾了一个已结束的和一个进行中的：删 2 个，其中 1 个会先取消再删除
      if (!/将删除\s*2\s*个任务/.test(taskText) && !/\b2\s*tasks\b/.test(taskText)) throw new Error(`任务的确认框没有写明删 2 个：「${taskText.slice(0, 160)}」`);
      if (!/其中有\s*1\s*个还没结束，会先取消再删除/.test(taskText) && !/\b1\b[^.]*\bwill be cancelled first/.test(taskText)) {
        throw new Error(`任务的确认框没有说其中有 1 个还没结束、会先取消再删除：「${taskText.slice(0, 160)}」`);
      }
      await cancelDialog(page);
      const list = await taskListOf(ctx);
      for (const id of [ended, live]) {
        if (!taskById(list, id)) throw new Error(`点了「取消」，任务 ${id.slice(0, 8)} 还是被删了`);
      }
      const liveAfter = taskById(list, live);
      if (liveAfter.status === "done" || liveAfter.status === "cancelled") {
        throw new Error(`点了「取消」，进行中的任务却被取消 / 结束了（现在是「${liveAfter.status}」）`);
      }
      if (!(await taskBar(ctx).count())) throw new Error("点了「取消」以后退出了多选（真删掉了才退出）");
      await taskNav(ctx).press("Escape");
      await taskBar(ctx).waitFor({ state: "detached", timeout: 8000 });
      await leaveCommand(ctx);
      return { 会话的确认框: text.slice(0, 60), 任务的确认框: taskText.slice(0, 100), 删掉的: "0" };
    },
    restore: async (ctx) => {
      await restoreSessions(ctx);
      await leaveCommand(ctx).catch(() => {});
      return "这一条不归档也不删，没有要还原的";
    },
  },
];

/** 要模型的那一组（单独的场景包）。 */
export const listArchiveModelCases = [
  {
    id: "LA-7",
    name: "在归档的会话里发一句话：会话照常回答，还留在「已归档」里",
    feature: "归档 × 会话自己",
    steps: "新建一个会话、发一句话等回答 → 右键把这个会话归档 → 展开「已归档」、点开它再发一句话等回答 → 看它还在「已归档」里、后端里还标着归档 → 收尾取消归档（测试建的会话留着）",
    expect: "归档的会话照常能聊；聊过之后它还标着归档、还在「已归档」里——归档只是个标记，发消息不改它",
    needs: "model",
    timeoutMs: 420000,
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      // 花模型时间的用例一律用 flash：当前激活的模型不是 flash 就不做
      const agentId = await ctx.app.chatAgentId();
      const active = await ctx.app.invoke("get_active", { agentId }).catch(() => null);
      if (!active || !/flash/i.test(`${active.model ?? ""} ${active.provider ?? ""}`)) {
        ctx.skip(`当前激活的模型不是 flash（${JSON.stringify(active)}）——花模型时间的用例一律用 flash`);
      }
      const conv = page.locator("body");
      await sidebar(ctx).getByRole("button", { name: "新对话" }).first().click();
      await sendAndWaitReply(ctx, conv, { text: "只回复两个字：收到", what: "回答", budgetMs: 150000 });
      const head = await ctx.app.sessionHeader();
      const id = head ? await fullIdOf(ctx, head.id) : null;
      if (!id) throw new Error("新建的会话回答完了，但在会话清单里找不到它");
      ctx.state.archivedSessions = [];

      await clickMenuItem(page, sessionRow(ctx, id), "归档");
      ctx.state.archivedSessions = [id];
      await sessionRow(ctx, id).waitFor({ state: "detached", timeout: 15000 });
      await expandSessionArchived(ctx);
      await sessionRow(ctx, id).click();
      await sendAndWaitReply(ctx, conv, { text: "再回复两个字：好的", what: "回答", budgetMs: 150000 });

      await page
        .locator(`[data-session-section="archived"] button[data-session-id="${id}"]`)
        .waitFor({ state: "attached", timeout: 15000 });
      const mark = (await listSessions(ctx)).find((item) => item.id === id)?.archived;
      if (mark !== true) throw new Error(`在归档的会话里发过消息以后，后端里它不标着归档了（archived=${mark}）`);
      await ctx.shot("LA7-归档的会话里发过消息");

      await clickMenuItem(page, sessionRow(ctx, id), "取消归档");
      ctx.state.archivedSessions = [];
      await page
        .locator(`[data-session-section="today"] button[data-session-id="${id}"]`)
        .waitFor({ state: "attached", timeout: 15000 });
      return { 测试会话: id.slice(0, 8), 发了两句: true, 还在已归档: true, 收尾: "取消了归档，会话留在「今天」" };
    },
    restore: async (ctx) => {
      const ids = ctx.state.archivedSessions ?? [];
      if (ids.length) await ctx.app.invoke("archive_set_sessions", { sessionIds: ids, archived: false });
      return ids.length ? `取消了 ${ids.length} 条测试会话的归档标记（会话留着）` : "没有要还原的（测试会话留着）";
    },
  },
  {
    id: "LA-8",
    name: "删除一个还没结束的任务：确认框写明会先取消；确认后它被取消并删除，清单里和档案库里都没有它了",
    feature: "删除任务 × 没结束的任务",
    steps: "经「新建任务」表单建一个任务（不限项目；目标是一句只让主智能体回话、不碰文件的话）→ 趁它还没结束（待分派 / 分派中 / 待确认方案）右键 →「删除任务」→ 看确认框写明「还没结束，会先取消」、按钮是「取消并删除」→ 点它 → 看清单里没有它了、后端里也读不到它了 → 等 20 秒再看，晚到的方案没有把它带回来",
    expect: "没结束的任务也能直接删：确认框写明还没结束、会先取消；确认后任务从清单和档案库里都没了；主智能体稍后交上来的方案不会让任务重新出现",
    needs: "model",
    timeoutMs: 600000,
    run: async (ctx) => {
      const { page } = ctx;
      await ctx.app.ensureWorkspace();
      await ensureNotAutoRun(ctx);
      const tag = nonce();
      const goal = `只回复一句话说明你准备怎么做，不要创建或修改任何文件。验证标记：${tag}`;
      ctx.state.la8Task = null;
      const task = await createTask(ctx, { goal, scope: [], tier: "全托管", autoRun: false });
      ctx.state.la8Task = task.id;
      await waitTaskList(ctx);
      const row = taskRow(ctx, task.id);
      await row.waitFor({ state: "attached", timeout: 15000 });
      const statusBefore = (await row.locator("[data-task-status]").textContent()).trim();
      if (ENDED_STATUS_TEXT.has(statusBefore)) ctx.skip(`建任务返回的时候它已经结束了（${statusBefore}），凑不出「还没结束」的前提`);

      await clickMenuItem(page, row, "删除任务");
      const dialog = page.getByRole("dialog");
      await dialog.waitFor({ state: "visible", timeout: 8000 });
      const text = (await dialog.textContent()) || "";
      await ctx.shot("LA8-删除还没结束的任务的确认框");
      if (!/还没结束/.test(text) || !/会先取消/.test(text)) throw new Error(`确认框没有写明还没结束、会先取消：「${text.slice(0, 160)}」`);
      await dialog.getByRole("button", { name: "取消并删除" }).click({ timeout: 6000 });
      await dialog.waitFor({ state: "detached", timeout: 8000 });
      await row.waitFor({ state: "detached", timeout: 15000 });
      // 点了「取消并删除」：这一条是一次性的测试任务，删掉是这一条用例的目的
      ctx.state.la8Task = null;
      const stillThere = await ctx.app.invoke("command_center_get_task", { taskId: task.id }).then(() => true, () => false);
      if (stillThere) throw new Error("清单里没有了，后端里还读得到这个任务");
      // 主智能体多半还在出方案：等一会儿，晚到的方案不能把任务带回来
      await ctx.app.sleep(20000);
      const list = await taskListOf(ctx);
      if (list.some((item) => item.id === task.id)) throw new Error("过了 20 秒任务又出现在清单里（晚到的方案把它带回来了）");
      await ctx.shot("LA8-删除以后");
      await leaveCommand(ctx);
      return { 任务: task.id.slice(0, 8), 删除前的状态: statusBefore, 清单里: "没有了", 档案库里: "读不到了", "20 秒后": "没有回来" };
    },
    restore: async (ctx) => {
      const id = ctx.state.la8Task;
      const notes = [];
      // 用例半途失败：测试建的一次性任务取消并删掉，不留半截
      if (id) {
        await ctx.app.invoke("command_center_cancel_task", { taskId: id }).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const gone = await ctx.app.invoke("command_center_delete_task", { taskId: id }).then(() => true, () => false);
        notes.push(gone ? "收尾取消了测试建的任务并删掉" : "收尾想删掉测试建的任务没成，它还在档案库里");
      }
      await leaveCommand(ctx).catch(() => {});
      const result = await ccRestore(ctx);
      // ccRestore 回的是 { 还原: "…" }：摊成文字
      const restored = typeof result === "string" ? [result] : Object.values(result ?? {}).map((value) => (Array.isArray(value) ? value.join("，") : String(value)));
      return [...restored, ...notes].join("；");
    },
  },
  {
    id: "LA-9",
    name: "批量删里混一个「确认框开着的时候自己做完」的任务：不整批停，其余照删、它也删掉",
    feature: "批量删除 × 恰好已结束",
    steps: "建两个一次性任务：快任务自动执行（目标是一句秒回的话）、慢任务不自动执行（停在待分派）→ 趁快任务还在跑，把两个勾上、点操作栏「删除」→ 确认框开着等快任务真的做完（档案里它已「已完成」）→ 点「删除 2 个」→ 看两个任务都从清单和档案库里没了、界面没有报错的话",
    expect: "确认框开着的时候任务自己结束了（勾选清单在开框时已定格：快任务在缓存里没结束、后端已结束）：点确认不报「不能再取消」、也不整批停——两个任务都删掉、档案库里都读不到、顶上没有报错横幅",
    needs: "model",
    timeoutMs: 600000,
    run: async (ctx) => {
      const { page } = ctx;
      await ctx.app.ensureWorkspace();
      const tag = nonce();
      const fastTask = await createTask(ctx, {
        goal: `只回复两个字：收到。验证标记：${tag}`,
        scope: [],
        tier: "全托管",
        autoRun: true,
      });
      const slowTask = await createTask(ctx, {
        goal: `只回复一句话说明你准备怎么做，不要创建或修改任何文件。验证标记：${tag}`,
        scope: [],
        tier: "全托管",
        autoRun: false,
      });
      ctx.state.la9Tasks = [fastTask.id, slowTask.id];
      await waitTaskList(ctx);
      const fastRow = taskRow(ctx, fastTask.id);
      await fastRow.waitFor({ state: "attached", timeout: 15000 });
      // 开确认框前快任务必须还没结束（凑得出「点确认之后才结束」的时序）；已经结束了就换不出这个前提
      const statusAtOpen = taskById(await taskListOf(ctx), fastTask.id)?.status;
      if (statusAtOpen === "done" || statusAtOpen === "cancelled") {
        ctx.skip(`开确认框之前快任务已经结束了（${statusAtOpen}），凑不出「点确认之后才结束」的时序`);
      }
      await clickMenuItem(page, fastRow, "多选");
      await taskRow(ctx, slowTask.id).click();
      await taskBar(ctx).locator("[data-sidebar-selection-delete]").click();
      const dialog = page.getByRole("dialog");
      await dialog.waitFor({ state: "visible", timeout: 8000 });
      await ctx.shot("LA9-确认框开着快任务还在跑");
      // 开着确认框等快任务真的做完：点确认那一刻它「勾选清单里没结束、后端已结束」
      const deadline = Date.now() + 240000;
      let endedInBackend = false;
      while (Date.now() < deadline) {
        const status = taskById(await taskListOf(ctx), fastTask.id)?.status;
        if (status === "done" || status === "cancelled") {
          endedInBackend = true;
          break;
        }
        if (status === undefined) throw new Error("等快任务做完的时候它从清单里消失了");
        await sleep(5000);
      }
      if (!endedInBackend) ctx.skip("快任务四分钟内没做完，凑不出时序——如实跳过");
      await ctx.shot("LA9-确认框开着快任务已做完");
      await dialog
        .getByRole("button", { name: /删除 2 个|Delete 2/ })
        .click({ timeout: 6000 });
      await dialog.waitFor({ state: "detached", timeout: 8000 });
      ctx.state.la9Tasks = [];
      for (const id of [fastTask.id, slowTask.id]) {
        await taskRow(ctx, id).waitFor({ state: "detached", timeout: 20000 });
        const still = await ctx.app
          .invoke("command_center_get_task", { taskId: id })
          .then(() => true, () => false);
        if (still) throw new Error(`清单里没有了，后端里还读得到任务 ${id.slice(0, 8)}（整批没删完，或者只有它被删了）`);
      }
      await ctx.shot("LA9-删除以后");
      await leaveCommand(ctx);
      return {
        快任务: fastTask.id.slice(0, 8),
        慢任务: slowTask.id.slice(0, 8),
        结果: "点确认时快任务已结束：两个都删掉了、没有报错",
      };
    },
    restore: async (ctx) => {
      const ids = ctx.state.la9Tasks ?? [];
      const notes = [];
      // 用例半途失败：测试建的两个一次性任务取消并删掉，不留半截
      for (const id of ids) {
        await ctx.app.invoke("command_center_cancel_task", { taskId: id }).catch(() => {});
        await sleep(1500);
        const gone = await ctx.app
          .invoke("command_center_delete_task", { taskId: id })
          .then(() => true, () => false);
        if (!gone) notes.push(`测试任务 ${id.slice(0, 8)} 收尾没删掉，它还在档案库里`);
      }
      await leaveCommand(ctx).catch(() => {});
      const result = await ccRestore(ctx);
      const restored = typeof result === "string" ? [result] : Object.values(result ?? {}).map((value) => (Array.isArray(value) ? value.join("，") : String(value)));
      return [...restored, ...notes.filter(Boolean)].join("；");
    },
  },
];
