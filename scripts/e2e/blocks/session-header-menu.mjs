/**
 * 会话头改版（右上角收三个 + 会话名旁的「…」菜单）的界面层验证：只写未跑，
 * 集中测试时跑。用例号前缀 SH（Session Header）。
 *
 * 界面驱动：
 * - 结构核对在会话头上量（data-session-header / data-session-short-id /
 *   data-session-overflow / data-open-project-dir / data-session-head-divider 这些
 *   标记都是产品代码里落好的）；「…」菜单点开读行与分隔线，Esc / 点外面收起；
 * - 文件夹钮点下去资源管理器开在项目目录——窗口用 Shell COM 枚举
 *   （LocationURL 对上目录），看完 Quit 关掉（复用会话记录块里那套，已导出共用）；
 * - 菜单项逐个点：刷新会话看行真的刷新了、悬浮窗口看调试口上多出 ?floating= 的
 *   页面（开完关掉）、「打开会话原始目录」看窗口开在源文件父目录、导出会话走
 *   窗口消息代答的选目录窗口（复用会话记录块的机器）；
 * - 流式中灰态要模型：发一条慢消息、回合未结束时点开「…」，读「刷新会话」那一行
 *   灰掉带原因；回合结束后再开，恢复可用。
 *
 * 纪律：测试会话经界面删掉；资源管理器窗口 Quit 关自己开的那个；悬浮窗页面关闭；
 * 选目录窗口代答只认开发实例；不动真实会话的源文件（导出是复制）。
 */
import { expect } from "../lib-pw.mjs";
import {
  currentProject,
  listSessions,
  settleWorkspace,
  sidebarRows,
  devInstanceRunning,
  fullIdOf,
  deleteOwnSession,
  pickFolderInNativeDialog,
  closeNativeFolderPicker,
  listPlusProjects,
  openProjectViaPlus,
  restoreTabsAfterPlus,
} from "./common-v0100.mjs";
import { shellWindows, quitShellWindow, waitShellWindowOn } from "./session-record-live.mjs";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const nonce = () => String(Date.now()).slice(-6);
const AGENT_ID = "jishu-self";

/** 会话头右上角的操作钮（分界线右边那一排；没有身份区时是整排）。返回它们的悬浮提示。 */
async function headerOpTitles(ctx) {
  const { page } = ctx;
  const divider = await page.locator("[data-session-head-divider]").count();
  const scope = divider
    ? page.locator("[data-session-header] [data-session-head-divider] ~ button")
    : page.locator("[data-session-header] > div:last-child button");
  return scope.evaluateAll((els) => els.map((el) => el.getAttribute("title")));
}
const overflowTrigger = (ctx) => ctx.page.locator("[data-session-overflow] > button").first();
const overflowMenu = (ctx) => ctx.page.locator("[data-session-overflow-menu]");
const folderButton = (ctx) => ctx.page.locator("[data-open-project-dir]").first();

/** 等会话头显示的短号成为完整会话号的前缀（同项目短号重复时产品会加长显示，不能只比 8 位）。 */
async function waitForHeadPrefix(ctx, fullId) {
  for (let k = 0; k < 12; k++) {
    const head = await ctx.app.sessionHeader();
    if (head && fullId.startsWith(head.id)) return head;
    await ctx.app.sleep(300);
  }
  return null;
}

/** 把指定会话点开（行上有 data-session-id 直接点；点完用前缀口径核对）。 */
async function openSessionById(ctx, fullId) {
  const direct = ctx.page.locator(`button[data-session-id="${fullId}"]`);
  if (await direct.count()) {
    await direct.first().click({ timeout: 5000 });
    const head = await waitForHeadPrefix(ctx, fullId);
    if (head) return head;
  }
  // 兑底：行上没标记时遍历侧栏行（老口径，核对用前缀）
  const rows = sidebarRows(ctx.app);
  const n = await rows.count();
  for (let i = 0; i < Math.min(n, 6); i++) {
    await rows.nth(i).click({ timeout: 5000 });
    const head = await waitForHeadPrefix(ctx, fullId);
    if (head) return head;
  }
  return null;
}

/** 共用收尾：删测试会话、关资源管理器窗口、关悬浮窗页面、收掉没答的选目录窗口。 */
async function shRestore(ctx) {
  const notes = [];
  try {
    notes.push(String(await closeNativeFolderPicker()));
  } catch {
    /* 没有开发实例在跑就不动 */
  }
  for (const id of ctx.state.shSessions || []) {
    try {
      const r = await deleteOwnSession(ctx, id);
      if (!r.deleted) notes.push(`会话 ${id.slice(0, 8)}：${r.note}`);
    } catch (e) {
      notes.push(`会话 ${id.slice(0, 8)}：${String(e?.message ?? e).split("\n")[0]}`);
    }
  }
  ctx.state.shSessions = [];
  for (const hwnd of ctx.state.shWindows || []) {
    try {
      await quitShellWindow(hwnd);
    } catch (e) {
      notes.push(`资源管理器窗口 ${hwnd}：${String(e?.message ?? e).split("\n")[0]}`);
    }
  }
  ctx.state.shWindows = [];
  for (const page of ctx.state.shFloatingPages || []) {
    try {
      await page.close();
    } catch {
      /* 已经关了 */
    }
  }
  ctx.state.shFloatingPages = [];
  return notes;
}

/** 挑一个短号形态合规（十六进制 / ses_ 且前 8 位在项目里唯一）的会话；当前项目没有就经「+」换个项目找。 */
async function ensureHexSession(ctx) {
  const pick = (list) => {
    const hexes = list.filter((s) => /^(?:[0-9a-f]{8}|ses_)/.test(s.id));
    return hexes.find((s) => list.filter((x) => x.id.slice(0, 8) === s.id.slice(0, 8)).length === 1) ?? null;
  };
  const hit = pick(await listSessions(ctx));
  if (hit) return hit;
  // 当前项目的会话短号都重复（比如整批日期名）：经「+」找别的项目；restore 收尾统一关这一趟加的标签
  const from = await ctx.app.currentProjectName();
  const listed = await listPlusProjects(ctx);
  for (const item of listed.slice(0, 10)) {
    if (!item.name || item.name === from) continue;
    await openProjectViaPlus(ctx, item.name);
    const next = pick(await listSessions(ctx));
    if (next) return next;
  }
  return null;
}

export const sessionHeaderCases = [
  {
    id: "SH-1",
    name: "会话头的样子：右上角三个、文件夹最前、「…」跟在会话号后面、菜单两组带分隔线、Esc / 点外面收起、短号不重复仍是 8 位",
    feature: "会话头改版 · 结构",
    steps: "打开当前项目里最近的一条会话 → 量会话头右上角的操作钮（悬浮提示逐个读、按 DOM 顺序）→ 读会话号那一处的位数与悬浮全称 → 点「…」展开菜单（读行文字与分隔线，插件动作在第二组）→ 按 Esc 收起 → 再展开、点菜单外面收起",
    expect: "右上角恰好三个钮且顺序是「打开项目目录、打开终端、重命名」；头上不再有刷新 / 悬浮窗口的图标钮；「…」紧跟在会话号右边；菜单里第一组是「刷新会话」「悬浮窗口」，中间一条分隔线，第二组是插件动作（至少一条，如「导出会话」）；Esc 与点外面都能收起；没重复的会话号显示 8 位、悬浮全称是完整会话号（中英文由前端单测钉住，真机验中文态）",
    needs: "none",
    timeoutMs: 180000,
    restore: async (ctx) => {
      const notes = String(await shRestore(ctx));
      const tabs = String(await restoreTabsAfterPlus(ctx));
      return `${notes}；${tabs}`;
    },
    // 判别线：右上角不是恰好三个 / 顺序不对 / 「…」不在会话号旁边 / 菜单分组或分隔线不对 / 收不起来 / 短号位数不对 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      const target = await ensureHexSession(ctx);
      if (!target) ctx.skip("当前项目（及「+」清单里的项目）都没有短号形态合规且不重复的会话（前提不成立）");
      const head = await openSessionById(ctx, target.id);
      if (!head) ctx.skip("点了几行侧栏都没把会话打开（会话头短号对不上）——前提不成立");
      await expect(page.locator("[data-session-header]")).toBeVisible({ timeout: 8000 });
      // 右上角：恰好三个、文件夹在最前
      const titles = await headerOpTitles(ctx);
      if (JSON.stringify(titles) !== JSON.stringify(["打开项目目录", "打开终端", "重命名"])) {
        throw new Error(`右上角的操作钮是 ${JSON.stringify(titles)}，应当是 ["打开项目目录","打开终端","重命名"]`);
      }
      // 头上不再有刷新 / 悬浮窗口的图标钮（它们收进菜单了）
      const stray = await page.evaluate(() => {
        const header = document.querySelector("[data-session-header]");
        if (!header) return [];
        return [...header.querySelectorAll("button")].filter((b) => ["悬浮窗口", "刷新会话"].includes(b.getAttribute("title") || "")).map((b) => b.getAttribute("title"));
      });
      if (stray.length) throw new Error(`头上还残留 ${JSON.stringify(stray)} 的图标钮——收进菜单的要真收`);
      // 身份区与分界线不动
      await expect(page.locator("[data-session-head-divider]")).toHaveCount(1);
      // 短号：默认仍 8 位（十六进制 / ses_ 形态），悬浮全称是完整会话号
      const shortIdText = ((await page.locator("[data-session-short-id]").textContent()) || "").trim();
      const isShortForm = /^(?:[0-9a-f]{8}|ses_[0-9A-Za-z]{4})$/.test(shortIdText);
      if (!isShortForm) throw new Error(`会话号那一处显示「${shortIdText}」——不重复时应当仍是 8 位`);
      const fullTitle = await page.locator("[data-session-short-id]").getAttribute("title");
      const fullId = await fullIdOf(ctx, shortIdText);
      if (fullId && fullTitle !== fullId) throw new Error(`短号的悬浮全称是「${fullTitle}」，应当是完整会话号`);
      // 「…」紧跟在会话号右边（同一标题区里，短号之后；中间可以有等待回答的胶囊）
      const adjacency = await page.evaluate(() => {
        const area = document.querySelector("[data-session-header] > div");
        const kids = area ? [...area.children] : [];
        const at = (sel) => kids.findIndex((el) => el.matches(sel));
        return { short: at("[data-session-short-id]"), overflow: at("[data-session-overflow]") };
      });
      if (adjacency.overflow <= adjacency.short) throw new Error(`「…」没有紧跟在会话号右边（短号序 ${adjacency.short}，「…」序 ${adjacency.overflow}）`);
      // 展开菜单：第一组刷新 / 悬浮，分隔线，第二组插件动作
      await overflowTrigger(ctx).click();
      await expect(overflowMenu(ctx)).toBeVisible({ timeout: 5000 });
      const rows1 = await overflowMenu(ctx).locator("[role='menuitem']").evaluateAll((els) => els.map((el) => el.textContent?.trim() ?? ""));
      const separatorAt = await overflowMenu(ctx).locator("[data-session-overflow-separator]").count();
      if (!separatorAt) throw new Error(`菜单里没有分隔线（行：${JSON.stringify(rows1)}）`);
      const beforeSeparator = await overflowMenu(ctx).evaluate((menu) => {
        const sep = menu.querySelector("[data-session-overflow-separator]");
        // 分隔线**前面**的行：el 在 sep 之前 = sep.compareDocumentPosition(el) 含 PRECEDING
        return [...menu.querySelectorAll("[role='menuitem']")].filter(
          (el) => sep.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING,
        ).length;
      });
      if (beforeSeparator !== 2) throw new Error(`分隔线前面应当是会话自己的操作两行（刷新 / 悬浮），实际 ${beforeSeparator}`);
      if (!rows1.some((r) => r.includes("刷新会话")) || !rows1.some((r) => r.includes("悬浮窗口"))) throw new Error(`菜单第一组缺「刷新会话 / 悬浮窗口」：${JSON.stringify(rows1)}`);
      if (rows1.length <= 2) throw new Error(`菜单里没有插件动作（应当至少有一条，如导出会话）：${JSON.stringify(rows1)}`);
      await ctx.shot("SH1-菜单两组");
      // Esc 收起
      await page.keyboard.press("Escape");
      await expect(overflowMenu(ctx)).toHaveCount(0, { timeout: 5000 });
      // 点外面收起
      await overflowTrigger(ctx).click();
      await expect(overflowMenu(ctx)).toBeVisible({ timeout: 5000 });
      await page.mouse.click(40, 300);
      await expect(overflowMenu(ctx)).toHaveCount(0, { timeout: 5000 });
      await ctx.shot("SH1-收起后");
      return {
        会话: head.id,
        右上角: titles.join(" / "),
        短号: shortIdText,
        菜单: rows1.join(" ｜ "),
        分隔线前: beforeSeparator,
        收起: "Esc 与点外面都收起",
      };
    },
  },
  {
    id: "SH-2",
    name: "点文件夹：资源管理器开在这个会话所在项目的目录",
    feature: "会话头改版 · 打开项目目录",
    steps: "打开当前项目里最近的一条会话 → 点会话头右上角的文件夹钮 → 枚举资源管理器窗口等一个开在项目目录的 → 看完 Quit 关掉",
    expect: "点下去 12 秒内资源管理器窗口开在当前项目的目录（窗口 LocationURL 对上目录；不在项目目录里的会话按它实际所在的目录打开——会话头上用的是同一处目录来源，由前端单测钉住）",
    needs: "none",
    timeoutMs: 120000,
    restore: shRestore,
    // 判别线：当前项目没有会话 / 点了按钮窗口没开在项目目录 —— 会红
    run: async (ctx) => {
      const project = await currentProject(ctx);
      if (!project) ctx.skip("读不到当前项目");
      const sessions = await listSessions(ctx);
      if (!sessions.length) ctx.skip("当前项目还没有会话（前提不成立）");
      const head = await openSessionById(ctx, sessions[0].id);
      if (!head) ctx.skip("点了几行侧栏都没把会话打开——前提不成立");
      const beforeWins = await shellWindows();
      await folderButton(ctx).click();
      const hit = await waitShellWindowOn(ctx, project.path, { excludeHwnds: beforeWins.map((w) => w.hwnd) });
      if (!hit) throw new Error(`点文件夹后 12 秒内没有资源管理器窗口开在 ${project.path}`);
      (ctx.state.shWindows ??= []).push(hit.hwnd);
      await ctx.shot("SH2-资源管理器在项目目录");
      await quitShellWindow(hit.hwnd);
      ctx.state.shWindows = [];
      return { 会话: head.id, 项目目录: project.path, 窗口开在: hit.url };
    },
  },
  {
    id: "SH-3",
    name: "菜单第一组逐个点：刷新会话、悬浮窗口的效果和改前一致",
    feature: "会话头改版 · 菜单项效果",
    steps: "打开当前项目里最近的一条会话 → 记下这条会话的侧栏行与消息区状态 → 点「…」→ 点「悬浮窗口」等调试口上出现 ?floating= 的页面（开完关掉）→ 再开菜单点「刷新会话」→ 看刷新反馈（行的旋转 / 菜单收起；会话内容仍是它自己的）",
    expect: "「悬浮窗口」点下去调试口上多出一个带 floating= 的 jishu 页面（悬浮小窗），窗口有它自己的标题栏（恢复 / 关闭两枚窗控，没有会话操作钮——确认32 后半，小窗维持现状）；「刷新会话」点下去菜单收起、会话还停在这一条上、消息区不翻页；两个动作改前什么样现在什么样（入口挪了，效果不变）",
    needs: "none",
    timeoutMs: 180000,
    restore: shRestore,
    // 判别线：悬浮窗没弹出来 / 小窗上出现了会话操作钮 / 刷新把会话切走了 —— 会红
    run: async (ctx) => {
      const { app, page } = ctx;
      const sessions = await listSessions(ctx);
      if (!sessions.length) ctx.skip("当前项目还没有会话（前提不成立）");
      const head = await openSessionById(ctx, sessions[0].id);
      if (!head) ctx.skip("点了几行侧栏都没把会话打开——前提不成立");
      // 悬浮窗口
      await overflowTrigger(ctx).click();
      await expect(overflowMenu(ctx)).toBeVisible({ timeout: 5000 });
      const knownPages = new Set(page.context().pages().map((p) => p.url()));
      await overflowMenu(ctx).locator("[role='menuitem']", { hasText: "悬浮窗口" }).first().click();
      let floating = null;
      for (let i = 0; i < 20 && !floating; i++) {
        floating = page.context().pages().find((p) => p.url().includes("floating=") && !knownPages.has(p.url())) ?? null;
        if (!floating) await app.sleep(300);
      }
      if (!floating) throw new Error("点「悬浮窗口」后调试口上没有出现 floating 页面——悬浮小窗没弹出来");
      (ctx.state.shFloatingPages ??= []).push(floating);
      // 小窗标题栏：只有恢复 / 关闭两枚窗控，没有会话操作钮（确认32 后半）
      const floatingButtons = await floating.evaluate(() => [...document.querySelectorAll("button")].map((b) => b.getAttribute("title") || b.getAttribute("aria-label") || ""));
      const sessionish = floatingButtons.filter((t) => ["刷新会话", "悬浮窗口", "打开终端", "重命名", "打开项目目录"].includes(t));
      if (sessionish.length) throw new Error(`悬浮小窗的标题栏出现了会话操作钮 ${JSON.stringify(sessionish)}——小窗维持现状，不加这些`);
      // 刷新会话
      await overflowTrigger(ctx).click();
      await expect(overflowMenu(ctx)).toBeVisible({ timeout: 5000 });
      await overflowMenu(ctx).locator("[role='menuitem']", { hasText: "刷新会话" }).first().click();
      await expect(overflowMenu(ctx)).toHaveCount(0, { timeout: 5000 });
      await app.sleep(700);
      const afterHead = await app.sessionHeader();
      if (!afterHead || afterHead.id !== head.id) throw new Error(`点「刷新会话」后会话头变了（${afterHead?.id ?? "读不到"} ≠ ${head.id}）——刷新不该切走`);
      await ctx.shot("SH3-刷新后");
      return { 会话: head.id, 悬浮窗: "弹出（调试口 floating 页面），小窗无会话操作钮", 刷新: "菜单收起、会话未切走" };
    },
  },
  {
    id: "SH-4",
    name: "菜单第二组逐个点：导出会话、打开会话原始目录的效果和改前一致",
    feature: "会话头改版 · 插件动作效果",
    steps: "打开当前项目里内置智能体最近的一条会话 → 建（或用现成的）一次性导出目标目录 → 点「…」→ 点第二组里的「导出会话」→ 系统选目录窗口代答到目标目录 → 读「已导出会话文件」提示并关掉 → 再点「打开会话原始目录」→ 枚举资源管理器等窗口开在源文件父目录 → 看完 Quit → 目标目录用完删除",
    expect: "从菜单里点「导出会话」与「打开会话原始目录」的效果和改前按钮一致：导出提示出现、目标目录里出现以会话标题命名的文件夹；资源管理器窗口开在原始文件的父目录。挪入口不改功能（导出细节与逐字节比对由会话记录块钉住，这里只验入口通了）",
    needs: "none",
    timeoutMs: 240000,
    restore: shRestore,
    // 判别线：菜单里没有插件动作 / 导出提示没出 / 目录里没有导出文件夹 / 窗口没开在父目录 —— 会红
    run: async (ctx) => {
      const { app, page } = ctx;
      if (!(await devInstanceRunning())) ctx.skip("答「选择文件夹」窗口的办法只认开发实例的进程；这个实例不是开发实例——前提不成立");
      await settleWorkspace(ctx); // 从市场/管理页进来时没有侧栏，先回会话工作区
      const project = await currentProject(ctx);
      if (!project) ctx.skip("读不到当前项目");
      const sessions = await listSessions(ctx);
      if (!sessions.length) ctx.skip("当前项目还没有会话（前提不成立）");
      let head = await openSessionById(ctx, sessions[0].id);
      if (!head) ctx.skip("点了几行侧栏都没把会话打开——前提不成立");
      const n = nonce();
      const targetDir = path.join(os.tmpdir(), `jishu-e2e-sh-${n}`, "E2E 导出目标");
      fs.mkdirSync(targetDir, { recursive: true });
      (ctx.state.shTmpDirs ??= []).push(path.join(os.tmpdir(), `jishu-e2e-sh-${n}`));
      // 先在数据层挑一条有落盘原始文件的会话（发起中/空的导不出；直接查命令，不依赖侧栏行序），再打开它
      let target = null;
      for (const s of sessions.slice(0, 8)) {
        const loc = await app.invoke("locate_session_record", { agentId: AGENT_ID, sessionId: s.id, encodedName: project.encoded_name }).catch((e) => {
          throw new Error(`locate_session_record 调用失败（${s.id.slice(0, 8)}）：${String(e?.message ?? e).slice(0, 200)}`);
        });
        if (loc?.path) { target = s; break; }
      }
      if (!target) ctx.skip("前 8 条会话都没有落盘的原始文件（前提不成立）");
      if (target.id !== sessions[0].id) {
        const opened = await openSessionById(ctx, target.id);
        if (!opened) ctx.skip("侧栏打不开有原始文件的那条会话——前提不成立");
        head = opened;
      }
      // 导出会话（菜单第二组）
      await overflowTrigger(ctx).click();
      await expect(overflowMenu(ctx)).toBeVisible({ timeout: 5000 });
      await overflowMenu(ctx).locator("[role='menuitem']").filter({ hasText: "导出会话文件" }).first().click();
      await expect(overflowMenu(ctx)).toHaveCount(0, { timeout: 5000 });
      await pickFolderInNativeDialog(targetDir);
      const dialog = page.getByRole("dialog").filter({ hasText: "已导出会话文件" });
      await expect(dialog).toBeVisible({ timeout: 20000 });
      await ctx.shot("SH4-已导出提示");
      await dialog.getByRole("button", { name: /知道了|确定|OK/ }).first().click();
      await expect(dialog).toBeHidden({ timeout: 8000 });
      const exported = fs.readdirSync(targetDir);
      if (!exported.length) throw new Error(`从菜单导出后目标目录是空的：${targetDir}`);
      // 打开会话原始目录（会话号按当前打开的 head 重查，与导出的那条是同一条）
      const located2 = await app.invoke("locate_session_record", { agentId: AGENT_ID, sessionId: (await fullIdOf(ctx, head.id)) ?? head.id, encodedName: project.encoded_name });
      if (!located2?.path) ctx.skip("这条会话没有落盘的原始文件（前提不成立；导出半边已验）");
      const beforeWins = await shellWindows();
      await overflowTrigger(ctx).click();
      await expect(overflowMenu(ctx)).toBeVisible({ timeout: 5000 });
      await overflowMenu(ctx).locator("[role='menuitem']", { hasText: "打开会话原始目录" }).first().click();
      const hit = await waitShellWindowOn(ctx, path.dirname(located2.path), { excludeHwnds: beforeWins.map((w) => w.hwnd) });
      if (!hit) throw new Error(`点「打开会话原始目录」后 12 秒内没有资源管理器窗口开在 ${path.dirname(located2.path)}`);
      (ctx.state.shWindows ??= []).push(hit.hwnd);
      await ctx.shot("SH4-原始目录窗口");
      await quitShellWindow(hit.hwnd);
      ctx.state.shWindows = [];
      return { 会话: head.id, 导出文件夹: exported[0], 原始窗口开在: hit.url };
    },
  },
  {
    id: "SH-5",
    name: "还没开始对话的新对话页：文件夹入口在、能用；「…」不出现",
    feature: "会话头改版 · 新对话页",
    steps: "点「新对话」进空态屏 → 量顶条（与会话头同款的地）右上角的文件夹钮 → 点它，枚举资源管理器等窗口开在项目目录 → 看完 Quit → 确认空态屏上没有「…」、没有刷新 / 悬浮 / 终端 / 重命名",
    expect: "新对话页顶条右上角有文件夹钮（项目目录存在时可用），点下去资源管理器开在项目目录；这一屏没有「…」（刷新 / 悬浮 / 插件动作都要有会话才有定义，没有能用的项就不画），也没有打开终端 / 重命名",
    needs: "none",
    timeoutMs: 120000,
    restore: shRestore,
    // 判别线：文件夹钮不在 / 点了没反应 / 空态屏上冒出了「…」或会话操作钮 —— 会红
    run: async (ctx) => {
      const { app, page } = ctx;
      const project = await currentProject(ctx);
      if (!project) ctx.skip("读不到当前项目");
      await settleWorkspace(ctx);
      await app.newConversation();
      const bar = page.locator("[data-session-new-bar]");
      await expect(bar).toBeVisible({ timeout: 8000 });
      const folder = bar.locator("[data-open-project-dir]");
      await expect(folder).toHaveCount(1);
      if (!(await folder.isEnabled())) throw new Error("新对话页的文件夹钮是灰的（当前项目有目录，应当可用）");
      // 这一屏没有「…」和会话操作钮
      const stray = await page.evaluate(() => {
        const bar = document.querySelector("[data-session-new-bar]");
        return bar ? [...bar.querySelectorAll("button")].map((b) => b.getAttribute("title") || "") : [];
      });
      if (stray.some((t) => ["更多操作", "打开终端", "重命名"].includes(t))) throw new Error(`新对话页顶条出现了不该有的钮：${JSON.stringify(stray)}`);
      // 点文件夹 → 资源管理器开在项目目录
      const beforeWins = await shellWindows();
      await folder.click();
      const hit = await waitShellWindowOn(ctx, project.path, { excludeHwnds: beforeWins.map((w) => w.hwnd) });
      if (!hit) throw new Error(`新对话页点文件夹后 12 秒内没有资源管理器窗口开在 ${project.path}`);
      (ctx.state.shWindows ??= []).push(hit.hwnd);
      await ctx.shot("SH5-新对话页文件夹");
      await quitShellWindow(hit.hwnd);
      ctx.state.shWindows = [];
      return { 项目目录: project.path, 顶条: stray.filter(Boolean).join(" / ") || "只有文件夹钮", 窗口开在: hit.url };
    },
  },
  {
    id: "SH-6",
    name: "任务指挥台的主会话页同步：同一个会话头、同一套三钮与「…」菜单",
    feature: "会话头改版 · 指挥台主会话页",
    steps: "进任务指挥台 → 在任务清单里挑一个带会话的任务点开（落在「会话」页签的主会话）→ 量主会话头：右上角三个钮、文件夹在最前、「…」跟在会话号后面 → 点开「…」读两组与分隔线（内置智能体的会话上第二组应有导出三项）→ Esc 收起",
    expect: "指挥台主会话页（用的是同一个会话页）也变成改版后的样子：右上角恰好三个钮、顺序一致；「…」展开两组带分隔线，内置智能体的会话上第二组有「导出会话 / 导出会话文件 / 打开会话原始目录」（后两个按能力位显隐，以实际挂着的为准）；没有另一套旧按钮（中英文由前端单测钉住，真机验中文态）",
    needs: "none",
    timeoutMs: 180000,
    restore: shRestore,
    // 判别线：指挥台里没有带会话的任务 / 主会话头还是旧的一排按钮 / 菜单没跟上 —— 会红
    run: async (ctx) => {
      const { app, page } = ctx;
      const entry = page.locator('[data-command-center-entry="sidebar"]');
      if (!(await entry.isVisible().catch(() => false))) ctx.skip("会话侧栏里没有「任务指挥台」入口（前提不成立）");
      await entry.click();
      const taskNav = page.locator('nav[aria-label="任务列表"], nav[aria-label="Tasks"]');
      await expect(taskNav).toBeVisible({ timeout: 15000 });
      // 挑一个带会话的任务：逐个点，主会话容器（data-lead-conversation）出现即算
      const rows = taskNav.locator("button[data-task-id]");
      const n = await rows.count();
      if (!n) ctx.skip("指挥台里还没有任务（前提不成立）");
      let picked = null;
      for (let i = 0; i < Math.min(n, 8); i++) {
        await rows.nth(i).click({ timeout: 5000 });
        await app.sleep(600);
        if (await page.locator("[data-lead-conversation]").count()) { picked = i; break; }
      }
      if (picked === null) ctx.skip("前 8 个任务都没有带会话的（没建过任务的会话）——前提不成立");
      await expect(page.locator("[data-session-header]")).toBeVisible({ timeout: 15000 });
      const titles = await headerOpTitles(ctx);
      if (JSON.stringify(titles) !== JSON.stringify(["打开项目目录", "打开终端", "重命名"])) {
        throw new Error(`指挥台主会话页右上角是 ${JSON.stringify(titles)}——应当与会话工作区同一套三个`);
      }
      await overflowTrigger(ctx).click();
      await expect(overflowMenu(ctx)).toBeVisible({ timeout: 5000 });
      const rowsText = await overflowMenu(ctx).locator("[role='menuitem']").evaluateAll((els) => els.map((el) => el.textContent?.trim() ?? ""));
      if (!rowsText.some((r) => r.includes("刷新会话")) || !rowsText.some((r) => r.includes("悬浮窗口"))) throw new Error(`指挥台主会话菜单第一组缺「刷新 / 悬浮」：${JSON.stringify(rowsText)}`);
      const pluginRows = rowsText.filter((r) => r.includes("导出会话") || r.includes("打开会话原始目录"));
      if (!pluginRows.length) throw new Error(`指挥台主会话菜单第二组没有插件动作（内置智能体的会话上应有导出三项）：${JSON.stringify(rowsText)}`);
      await ctx.shot("SH6-指挥台主会话头");
      await page.keyboard.press("Escape");
      await expect(overflowMenu(ctx)).toHaveCount(0, { timeout: 5000 });
      return { 任务序: picked, 右上角: titles.join(" / "), 菜单: rowsText.join(" ｜ ") };
    },
  },
  {
    id: "SH-7",
    name: "正在回答时：「…」菜单里「刷新会话」灰掉并在旁边写原因，回答结束恢复",
    feature: "会话头改版 · 灰态",
    steps: "新会话发一条慢消息（模型慢慢回答）→ 回合还在输出时点开「…」→ 读「刷新会话」那一行（应当灰掉、行上写着「输出中无法刷新，请等待本轮结束」）→ 灰的点了不触发 → 等回合结束 → 再开菜单，同一行恢复可用",
    expect: "输出中：「刷新会话」灰掉、旁边写明原因；点了没有任何反应（回合不被打断）；回答结束：恢复可用、原因消失。英文界面下原因同样是英文（由前端单测钉住，真机只验中文态）",
    needs: "model",
    timeoutMs: 420000,
    restore: shRestore,
    // 判别线：输出中刷新行没灰 / 没写原因 / 灰的还能触发 / 结束后还灰着 —— 会红
    run: async (ctx) => {
      const { app, page } = ctx;
      await settleWorkspace(ctx);
      await app.newConversation();
      ctx.since = Date.now();
      await app.send(`E2E 灰态 ${nonce()}：请慢慢地、一句一句地介绍你自己，至少写满五段，不要调用工具`);
      if (!(await app.awaitTurnStart(30000))) ctx.skip("模型不可用：消息发出后 30 秒内回合未启动（前提不成立）");
      const full = await fullIdOf(ctx, (await app.sessionHeader())?.id ?? "");
      if (full) (ctx.state.shSessions ??= []).push(full);
      // 等真实会话头就位（发第一条消息后页面从新对话页切到会话头有一窗，点头早了点到轻头部上）
      for (let i = 0; i < 20; i++) {
        const h = await app.sessionHeader();
        if (h && (!full || full.startsWith(h.id)) && (await page.locator("[data-session-overflow] > button").count())) break;
        await app.sleep(300);
      }
      // 回合还在输出时开菜单（S-R3-1 通道修复：流式重渲染会吃点击，点了核效果、没出菜单就重点；
      // 旧写法点一下 + 600ms 后兑底重点一次，三遍全红）
      await app.clickUntil(() => overflowTrigger(ctx), () => overflowMenu(ctx).isVisible().catch(() => false), { label: "流式中点开「…」菜单" });
      await expect(overflowMenu(ctx)).toBeVisible({ timeout: 5000 });
      const refreshRow = overflowMenu(ctx).locator("[role='menuitem']", { hasText: "刷新会话" }).first();
      const disabled = await refreshRow.getAttribute("aria-disabled");
      const rowText = (await refreshRow.textContent()) ?? "";
      if (disabled !== "true") throw new Error(`输出中「刷新会话」没有灰掉（aria-disabled=${disabled}）`);
      if (!rowText.includes("输出中无法刷新")) throw new Error(`灰掉的行没有写原因：「${rowText.slice(0, 60)}」`);
      await ctx.shot("SH7-输出中灰态");
      await refreshRow.click({ force: true });
      await app.sleep(800);
      // 回合不被打断：输出还在继续（或至少会话没有被刷新切走）
      const midHead = await app.sessionHeader();
      if (midHead && full && midHead.id !== full.slice(0, 8)) throw new Error("灰态里点了刷新把会话切走了");
      // 等回合结束（S-R3-1：同一通道点开菜单）
      await app.waitTurn({ budgetMs: 300000 });
      await app.waitIdle(4000, 60000);
      await app.clickUntil(() => overflowTrigger(ctx), () => overflowMenu(ctx).isVisible().catch(() => false), { label: "回合结束后点开「…」菜单" });
      await expect(overflowMenu(ctx)).toBeVisible({ timeout: 5000 });
      const refreshRow2 = overflowMenu(ctx).locator("[role='menuitem']", { hasText: "刷新会话" }).first();
      if ((await refreshRow2.getAttribute("aria-disabled")) === "true") throw new Error("回合结束后「刷新会话」还是灰的——应当恢复");
      const rowText2 = (await refreshRow2.textContent()) ?? "";
      if (rowText2.includes("输出中无法刷新")) throw new Error("回合结束后原因文字还在");
      await ctx.shot("SH7-结束后恢复");
      return { 会话: full ? full.slice(0, 8) : (await app.sessionHeader())?.id ?? "?", 输出中: "灰掉 + 写原因", 结束后: "恢复可用" };
    },
  },
];
