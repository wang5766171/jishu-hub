/**
 * 积木：v0.10.0 收口批（编号前缀 SK）。对应 docs/v0.10.0/收口批/tests/06-测试清单.md。
 *
 * 不需要模型：
 * - SK-CG-1  移除项目后能在「已隐藏的项目」里取消隐藏（缺陷 C2）
 * - SK-CG-2  首次右键菜单丢失：复现条件与修复验证（缺陷 C3 / 待核查项 T3）——整页重载后立刻打开
 *            「短会话 / 长会话 / 带图片的会话」并右键，记下这段时间里每个 scroll 事件是谁发的
 * - SK-CG-4  整页报错界面（占位：开发实例里没有安全的整页崩溃入口，如实跳过；文案由单测盖住）
 * 需要模型：
 * - SK-CG-3  删会话立即停引擎（缺陷 C1）：空闲的会话删掉、回合进行中的会话删掉，引擎进程 3 秒内退出
 * - SK-CM-1  待核查项 T2：真实模型长输出中点「打断」，≥5 次
 * - SK-CM-2  缺陷 C4：「打断并继续」真实模型场景
 * - SK-CM-3  托盘态下指挥台任务继续推进（CM-1）
 * - SK-CM-4  有指挥台任务时退出弹窗（CP-5）
 * - SK-CM-5  指挥台任务的思考等级不继承别的会话（CM-2）
 * - SK-CM-6  D17-A：关内置扩展 → 重启仍关 → 再开恢复（改真实环境，做完恢复并逐项核对）
 * - SK-CM-7  待核查项 T1：压缩失败时分隔线下的文案，中英各一次
 *
 * 纪律同别的积木：只走用户能走的路，CDP 只调读命令。写命令三处例外，各自写明理由：
 * SK-CG-1 的 add_project（系统目录选择框自动化驱动不了——界面「添加项目」选完目录后调的就是同一条；
 * 目标是测试自己的一次性目录）；SK-CG-3 的 chat_active_sessions（只读）；SK-CM-6 见该块说明。
 * 「首次打开」用整页重载来造：滚动记忆、消息缓存都只活在页面内存里（与 TS-1 同一个做法）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, runPowerShell } from "../lib-pw.mjs";
import {
  currentProject, listSessions, normPath, openManage, projectCardByDir, removeProjectViaGui, restoreChinese, sessionsRoot, settleWorkspace,
  sidebarRows, switchToEnglish, waitSessionTitles,
} from "./common-v0100.mjs";
import { restoreAccessMode } from "../kit.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nonceOf = (tag) => `${tag}${String(Date.now()).slice(-6)}`;
/** 会弹审批的档位（与 approval 场景包同序：先「变更前审批」，没有就「智能审批」）。 */
const APPROVE_MODES = ["变更前审批", "智能审批"];

// ── 缺陷 C2：已隐藏的项目能找回 ──

/** 一次性项目目录（放在 <home>/.jishu-hub-e2e-projects——产品不认系统临时目录下的项目）。 */
function unhideProjectDir() {
  const dir = path.join(os.homedir(), ".jishu-hub-e2e-projects", `e2e-sk-unhide-${String(Date.now()).slice(-6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ── 缺陷 C3 / 待核查项 T3：首次右键菜单 ──

/** 记下页面上每一个 scroll 事件（谁在滚、什么时候、滚到哪）与右键菜单的每次出现 / 消失，标记点由测试打。 */
function installProbe() {
  if (window.__skScrolls) return "already";
  window.__skScrolls = [];
  window.__skMenuEvents = [];
  window.__skMark = (label) => window.__skScrolls.push({ t: Math.round(performance.now()), mark: String(label) });
  const describe = (el) => {
    if (!el || el === document || el === document.documentElement || el === window) return "document";
    const cls = typeof el.className === "string" ? el.className.split(/\s+/).filter(Boolean).slice(0, 2).join(".") : "";
    return `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}${cls ? "." + cls : ""}${el.hasAttribute("data-message-stream") ? "[stream]" : ""}`;
  };
  window.addEventListener(
    "scroll",
    (e) => {
      const el = e.target === document ? e.target.scrollingElement : e.target;
      window.__skScrolls.push({
        t: Math.round(performance.now()),
        target: describe(el),
        top: el ? Math.round(el.scrollTop) : null,
        ch: el ? el.clientHeight : null,
        h: el ? el.scrollHeight : null,
      });
    },
    true,
  );
  // 右键菜单是画在 body 末尾的 fixed 层：它一出现 / 一消失就记一笔（哪怕只活了一帧）
  const isMenu = (n) => n && n.nodeType === 1 && n.tagName === "DIV" && n.hasAttribute("data-selection-menu");
  const now = () => Math.round(performance.now());
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) if (isMenu(n)) window.__skMenuEvents.push({ t: now(), kind: "shown" });
      for (const n of r.removedNodes) if (isMenu(n)) window.__skMenuEvents.push({ t: now(), kind: "hidden" });
    }
  }).observe(document.body, { childList: true });
  return "installed";
}

const menuBox = (page) => page.locator("[data-selection-menu]").first();

/** 视口里已经看得见的一段消息文字（不滚动——滚动本身会干扰这条用例）：选中前 10 个字，返回右键落点。 */
function pickVisibleText({ minLength = 6 } = {}) {
  const visible = (el) => {
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const inViewport = (r) => r.top >= 70 && r.bottom <= window.innerHeight - 90 && r.left >= 250 && r.right <= window.innerWidth - 20;
  const rows = [...document.querySelectorAll('[data-turn-scope="main"] [data-message-index]')];
  for (const row of rows) {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement;
      if (!el || el.closest("button, svg, script, style, nav, .invisible")) continue;
      const raw = n.textContent || "";
      const text = raw.trim();
      if (text.length < minLength || !visible(el)) continue;
      const start = raw.indexOf(text);
      const probe = document.createRange();
      probe.setStart(n, start);
      probe.setEnd(n, start + Math.min(10, text.length));
      const rect = probe.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0 || !inViewport(rect)) continue;
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(probe);
      if (!sel.toString()) {
        sel.removeAllRanges();
        continue;
      }
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (!hit || !row.contains(hit)) continue;
      return {
        x,
        y,
        text: sel.toString(),
        row: Number(row.getAttribute("data-message-index")),
        rowsRendered: rows.length,
      };
    }
  }
  return null;
}

/** 当前项目在会话目录里的落盘文件（按大小 / 行数 / 有没有图片挑会话用）。 */
function projectSessionStats(dir) {
  const wanted = normPath(dir);
  return sessionStatsByProject().get(wanted) ?? [];
}

/** 编码名（与后端 encode_project_path 同一规则：`:\` → `--`，`\` 与空格 → `-`）。 */
const encodeProjectPath = (p) => String(p ?? "").split("/").join("\\").replace(":\\", "--").replace(/[\\ ]/g, "-");

/** 全部落盘会话按工作目录归组：Map<归一后的 cwd, { id, file, bytes }[]>。 */
function sessionStatsByProject() {
  const root = sessionsRoot();
  const per = new Map();
  if (!fs.existsSync(root)) return per;
  (function walk(folder) {
    for (const e of fs.readdirSync(folder, { withFileTypes: true })) {
      const p = path.join(folder, e.name);
      if (e.isDirectory()) {
        walk(p);
        continue;
      }
      if (!e.name.endsWith(".jsonl")) continue;
      let head = "";
      try {
        head = fs.readFileSync(p, "utf8").split("\n", 1)[0] || "";
      } catch {
        continue;
      }
      if (!/"type"\s*:\s*"session"/.test(head)) continue;
      let cwd = "";
      try {
        cwd = JSON.parse(head).cwd;
      } catch {
        /* 首行不是 JSON：跳过 */
      }
      const key = normPath(cwd);
      if (!key) continue;
      const id = (e.name.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/) || [])[0] || "";
      if (!per.has(key)) per.set(key, []);
      per.get(key).push({ id, file: p, bytes: fs.statSync(p).size, cwd });
    }
  })(root);
  return per;
}

/** 经标签栏「+」的清单切到某个项目（按编码名），并校验落点（输入框可见）。 */
async function switchToProjectByEnc(ctx, enc) {
  const { app, page } = ctx;
  await settleWorkspace(ctx);
  await page.locator("[data-tab-new]").click();
  await expect(page.locator("[data-tab-new-menu]")).toBeVisible();
  await page.locator(`[data-tab-new-project="${enc}"]`).click();
  await expect(page.locator("[data-tab-new-menu]")).toHaveCount(0, { timeout: 5000 });
  await expect(app.composer()).toBeVisible({ timeout: 20000 });
  await waitSessionTitles(ctx, 1, 15000).catch(() => []);
}

/**
 * 这条用例要一个有多条落盘会话的项目。当前项目有就用当前的；没有就换到会话最多的那个普通项目
 *（分派者工作目录、一次性测试目录、系统临时目录都不算），用完切回去。
 */
async function pickProjectWithSessions(ctx) {
  const from = await currentProject(ctx);
  if (from && projectSessionStats(from.path).length >= 2) return { info: from, switched: false };
  const best = [...sessionStatsByProject().entries()]
    .filter(([cwd, list]) => !/command-center|e2e-projects|[\\/]Temp[\\/]/i.test(cwd) && list.filter((s) => s.id).length >= 2)
    .sort((a, b) => b[1].length - a[1].length)[0];
  if (!best) ctx.skip("会话目录里没有哪个普通项目有 ≥2 条落盘会话，没法做「首次打开」");
  await switchToProjectByEnc(ctx, encodeProjectPath(best[1][0].cwd));
  const info = await currentProject(ctx);
  if (!info) throw new Error(`切到项目 ${best[0]} 后认不出当前项目`);
  ctx.state.skProjectSwitch = { from: from ? from.encoded_name : null };
  return { info, switched: true };
}

function fileHasImage(file) {
  try {
    return fs.readFileSync(file, "utf8").includes('"type":"image"') || fs.readFileSync(file, "utf8").includes('"type": "image"');
  } catch {
    return false;
  }
}

/** 侧栏里按会话号打开一个会话（行的身份只认点开之后会话头的 8 位短号）。打不开返回 null。 */
async function openSessionById(ctx, fullId) {
  const { app, page } = ctx;
  const short = fullId.slice(0, 8);
  const rows = sidebarRows(app);
  const total = await rows.count();
  const index = (await listSessions(ctx)).findIndex((s) => s.id === fullId);
  const tryOpen = async (i) => {
    await rows.nth(i).click();
    const t0 = Date.now();
    let head = null;
    for (let k = 0; k < 40 && !(head && head.id === short); k++) {
      head = await app.sessionHeader();
      if (head && head.id === short) break;
      await sleep(100);
    }
    return head && head.id === short ? Date.now() - t0 : -1;
  };
  if (index >= 0 && index < total && (await tryOpen(index)) >= 0) return true;
  for (let i = 0; i < Math.min(total, 12); i++) {
    if (i !== index && (await tryOpen(i)) >= 0) return true;
  }
  return false;
}

/**
 * 整页重载 → 立刻打开这个会话 → 消息一出来就选中文字右键 → 之后 1.5 秒里看菜单在不在。
 * 菜单的出现与消失由页面里的 MutationObserver 逐帧记（菜单哪怕只活了一帧也记得到），
 * 不靠测试端每 50ms 看一次。返回事实：右键离点开多久、右键前后各有哪些 scroll 事件、菜单何时出现何时没了。
 */
async function firstOpenRightClick(ctx, stat, label) {
  const { app, page } = ctx;
  await page.reload({ waitUntil: "domcontentloaded" });
  await app.ensureWorkspace();
  await waitSessionTitles(ctx, 1, 15000).catch(() => []);
  await page.evaluate(installProbe);
  // 先回到新对话，避免目标恰好是重载后自动落着的那个会话（再点它的行不算「打开」）
  const before = await app.sessionHeader();
  if (before && before.id === stat.id.slice(0, 8)) {
    await app.newConversation();
  }
  await page.evaluate((l) => window.__skMark(l), `open:${label}`);
  const opened = await openSessionById(ctx, stat.id);
  if (!opened) return { label, id: stat.id, error: "侧栏里点不到这个会话" };
  await page.evaluate((l) => window.__skMark(l), `opened:${label}`);
  // 消息一渲染出来就右键（首次打开要从磁盘读消息，开发模式下慢）
  let picked = null;
  const tOpen = Date.now();
  for (let i = 0; i < 200 && !picked; i++) {
    picked = await page.evaluate(pickVisibleText).catch(() => null);
    if (!picked) await sleep(50);
  }
  if (!picked) return { label, id: stat.id, error: "10 秒内没等到可右键的消息文字" };
  await page.evaluate((l) => window.__skMark(l), `pick:${label}`);
  await page.mouse.click(picked.x, picked.y, { button: "right" });
  const tClickNode = Date.now();
  await page.evaluate((l) => window.__skMark(l), `rightclick:${label}`);
  const selectionAtClick = await page.evaluate(() => window.getSelection().toString().slice(0, 20));
  const menu = menuBox(page);
  let visibleAt500 = false;
  let sampled500 = false;
  for (;;) {
    const sinceClick = Date.now() - tClickNode;
    if (sinceClick >= 1500) break;
    if (sinceClick >= 500 && !sampled500) {
      sampled500 = true;
      visibleAt500 = await menu.isVisible().catch(() => false);
    }
    await sleep(25);
  }
  await page.evaluate((l) => window.__skMark(l), `read:${label}`);
  const probe = await page.evaluate(() => ({ scrolls: window.__skScrolls, menu: window.__skMenuEvents }));
  const marks = {};
  for (const s of probe.scrolls) if (s.mark) marks[s.mark] = s.t;
  const pickT = marks[`pick:${label}`] ?? 0;
  const clickT = marks[`rightclick:${label}`] ?? 0;
  const openT = marks[`open:${label}`] ?? 0;
  const after = probe.scrolls.filter((s) => !s.mark && s.t > pickT).map((s) => ({ dt: s.t - pickT, target: s.target, top: s.top, ch: s.ch, h: s.h }));
  const between = probe.scrolls.filter((s) => !s.mark && s.t > openT && s.t <= pickT);
  const menuEvents = (probe.menu || []).map((e) => ({ ...e, dtPick: e.t - pickT, dtClick: e.t - clickT }));
  const openedEvents = menuEvents.filter((e) => e.kind === "shown");
  const closedEvents = menuEvents.filter((e) => e.kind === "hidden" && openedEvents.some((o) => o.t <= e.t));
  const firstShown = openedEvents[0] ?? null;
  const firstHidden = closedEvents.find((c) => firstShown && c.t >= firstShown.t) ?? null;
  await page.mouse.click(60, 420).catch(() => {}); // 点侧栏空白收起菜单
  return {
    label,
    id: stat.id.slice(0, 8),
    bytes: stat.bytes,
    rowsRendered: picked.rowsRendered,
    pickToRightClickMs: clickT - pickT,
    selectionAtClick,
    scrollsBetweenOpenAndPick: between.map((s) => ({ dt: s.t - openT, target: s.target, top: s.top, ch: s.ch, h: s.h })),
    rightClickAtMsAfterPick: clickT - pickT,
    scrollsAfterPick: after,
    menuShown: Boolean(firstShown),
    menuShownAtMs: firstShown ? firstShown.dtPick : null,
    menuHiddenAtMs: firstHidden ? firstHidden.dtPick : null,
    visibleAt500ms: Boolean(visibleAt500),
  };
}

export const closeoutCases = [
  {
    id: "SK-CG-1",
    name: "移除项目后能在「已隐藏的项目」里取消隐藏",
    feature: "项目管理页「已隐藏的项目」",
    steps: "加一个一次性项目 → 经界面「移除项目」→ 页面底部出现「已隐藏的项目」→ 展开 → 点「取消隐藏」→ 项目回到列表",
    expect: "移除后区块出现（标题里的数量 ≥ 1）；展开后那一行带「取消隐藏」；点了之后这一行消失、项目卡片回来；整页刷新后项目仍在列表",
    needs: "none",
    run: async (ctx) => {
      const { app, page } = ctx;
      await settleWorkspace(ctx);
      // 登记一次性项目要用「手动添加清单」那条路（claude-code / codex / opencode 的适配器都走它）；
      // 内置智能体的添加项目只建一个空的会话目录，会话记录出现之前项目清单里不会有它
      const agents = (await app.invoke("agent_list_statuses").catch(() => [])) || [];
      const agentId = agents.find((a) => a.id !== "jishu-self" && a.health?.installed)?.id ?? null;
      if (!agentId) ctx.skip("没有别的已安装智能体，登记不了一次性项目（内置智能体的添加项目要等第一条会话记录）");
      const dir = unhideProjectDir();
      ctx.state.skUnhide = { dir };
      // 系统目录选择框自动化驱动不了：加项目走后端命令（界面「添加项目」选完目录后调的就是同一条）
      await app.invoke("add_project", { agentId, path: dir });
      const name = path.basename(dir);
      await removeProjectViaGui(ctx, name, { dir });

      const section = page.getByTestId("hidden-projects-section");
      await expect(section, "移除后页面上没有「已隐藏的项目」区块").toBeVisible({ timeout: 5000 });
      const title = await section.getByRole("button", { name: /已隐藏的项目/ }).textContent();
      await ctx.shot("SK-CG-1-移除后出现已隐藏区块");
      await section.getByRole("button", { name: /已隐藏的项目/ }).click();
      const unhide = section.getByRole("button", { name: `取消隐藏: ${name}`, exact: true });
      await expect(unhide, "展开后没有这个项目的「取消隐藏」").toBeVisible({ timeout: 5000 });
      await ctx.shot("SK-CG-1-展开后的隐藏清单");
      await unhide.click();
      await expect(unhide).toHaveCount(0, { timeout: 8000 });
      await expect(projectCardByDir(page, dir), "取消隐藏后项目卡片没有回来").toBeVisible({ timeout: 10000 });
      await ctx.shot("SK-CG-1-取消隐藏后项目回来");
      // 刷新一次再认：清单是从后端重扫的，不是页面残留
      await page.reload({ waitUntil: "domcontentloaded" });
      await app.ensureWorkspace();
      await openManage(ctx);
      await expect(projectCardByDir(page, dir), "整页刷新后项目又不见了").toBeVisible({ timeout: 15000 });
      return { project: name, sectionTitle: (title || "").trim(), back: true };
    },
    restore: async (ctx) => {
      const { app, page } = ctx;
      const { dir } = ctx.state.skUnhide || {};
      if (!dir) return "没有要收尾的";
      // 项目留着会污染用户的项目清单：再经界面移除一次（= 隐藏，来源目录随后删掉，这条隐藏记录就不会再列出来）
      if (!ctx.keepData) {
        await app.ensureWorkspace().catch(() => {});
        const name = path.basename(dir);
        const stillListed = await projectCardByDir(page, dir).isVisible().catch(() => false);
        if (stillListed) await removeProjectViaGui(ctx, name, { dir }).catch((e) => ctx.warn(`收尾时没能再移除一次性项目：${e?.message || e}`));
      }
      let removed = false;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        removed = true;
      } catch {
        /* 被占用就留着 */
      }
      delete ctx.state.skUnhide;
      return `一次性项目目录${removed ? "已删除" : "没删掉（被占用）"}`;
    },
  },
  {
    id: "SK-CG-2",
    name: "首次右键菜单丢失：整页重载后立刻打开会话并右键，菜单 500ms 后仍在（短 / 长 / 带图片三种会话）",
    feature: "会话页右键菜单",
    steps: "对三种会话各做一遍：整页重载 → 立刻点开 → 消息一出来就选中文字右键 → 之后 1.5 秒里每 50ms 看菜单在不在，并记下每个 scroll 事件",
    expect: "三种会话右键后 500ms 菜单都还在、1.5 秒内没有用户输入就不消失（哪怕这段时间里来了程序滚动）；再用滚轮滚一下，菜单关闭（用户自己滚动才关）",
    needs: "none",
    timeoutMs: 240000,
    run: async (ctx) => {
      const { app, page } = ctx;
      await settleWorkspace(ctx);
      const { info, switched } = await pickProjectWithSessions(ctx);
      const stats = projectSessionStats(info.path).filter((s) => s.id);
      if (!stats.length) ctx.skip(`项目「${info.name}」在会话目录里没有落盘会话`);
      const bySize = [...stats].sort((a, b) => a.bytes - b.bytes);
      const short = bySize.find((s) => s.bytes > 2000) ?? bySize[0];
      const long = bySize[bySize.length - 1];
      const withImage = stats.find((s) => fileHasImage(s.file)) ?? null;
      const scenarios = [
        { label: "短会话", stat: short },
        ...(long.id !== short.id ? [{ label: "长会话", stat: long }] : []),
        ...(withImage ? [{ label: "带图片", stat: withImage }] : []),
      ];
      if (!withImage) ctx.warn?.("会话目录里没有带图片的会话——「带图片」这一种由 closeout-live 现造一个会话再测");
      const facts = [];
      for (const { label, stat } of scenarios) {
        facts.push(await firstOpenRightClick(ctx, stat, label));
      }
      // 用户自己滚动：菜单应当关闭（滚轮在消息区上滚一下）
      await settleWorkspace(ctx);
      const anyStat = scenarios[0].stat;
      await openSessionById(ctx, anyStat.id);
      await sleep(1500);
      let picked = await page.evaluate(pickVisibleText).catch(() => null);
      if (picked) {
        await page.mouse.click(picked.x, picked.y, { button: "right" });
        const menu = menuBox(page);
        if (await menu.isVisible().catch(() => false)) {
          // 滚轮要落在菜单以外（菜单从右键点往右下展开）：同一行文字、右键点左边 60 像素
          await page.mouse.move(picked.x - 60, picked.y);
          await page.mouse.wheel(0, 120);
          await sleep(400);
          facts.push({ label: "滚轮之后", wheelClosesMenu: !(await menu.isVisible().catch(() => false)) });
        } else facts.push({ label: "滚轮之后", wheelClosesMenu: null, note: "这次右键菜单没弹出来（等了 1.5 秒再右键的）" });
      }
      await ctx.shot("SK-CG-2-三种会话的右键菜单");
      // 判定：三种会话右键后菜单都弹出、且 1.5 秒内没有用户输入就不消失；再用滚轮滚一下菜单关闭
      const bad = facts.filter((f) => f.error || f.visibleAt500ms === false || (f.menuShown && f.menuHiddenAtMs !== null));
      const wheel = facts.find((f) => f.label === "滚轮之后");
      if (wheel && wheel.wheelClosesMenu !== true) bad.push({ label: "滚轮之后", error: wheel.wheelClosesMenu === null ? "滚轮那一步没测到（菜单没弹出来）" : "滚轮之后菜单没有关闭" });
      const summary = facts.map((f) => {
        if (f.error) return `${f.label}：${f.error}`;
        if (f.label === "滚轮之后") return `${f.label}：${f.wheelClosesMenu === null ? "没测到（这次右键菜单没弹出来）" : `滚轮后菜单${f.wheelClosesMenu ? "关闭" : "还开着"}`}`;
        const n = f.scrollsAfterPick ? f.scrollsAfterPick.filter((s) => s.dt >= f.rightClickAtMsAfterPick) : 0;
        const scrollText = (f.scrollsAfterPick || []).map((s) => `+${s.dt}ms ${s.target} top=${s.top}/${s.h}(视口${s.ch})`).join("，");
        return `${f.label}：500ms 时${f.visibleAt500ms ? "在" : "没了"}（选好文字到右键 ${f.pickToRightClickMs}ms，右键时选区「${f.selectionAtClick}」，菜单${f.menuShown ? `选好后 ${f.menuShownAtMs}ms 出现${f.menuHiddenAtMs !== null ? `、${f.menuHiddenAtMs}ms 消失` : "、一直没消失"}` : "从没出现"}；点开到选中之间 scroll ${f.scrollsBetweenOpenAndPick.length} 次，选中之后 scroll ${n} 次${scrollText ? `：【${scrollText}】` : ""}）`;
      });
      ctx.app.log(`SK-CG-2 事实：${summary.join("；")}`);
      ctx.app.log(`SK-CG-2 明细：${JSON.stringify(facts)}`);
      if (bad.length) {
        throw new Error(`首次右键菜单丢失在 ${bad.length} 种会话上复现：${JSON.stringify(bad)}`);
      }
      return { project: info.name, switched, scenarios: facts.length, facts };
    },
    restore: async (ctx) => {
      const { from } = ctx.state.skProjectSwitch || {};
      delete ctx.state.skProjectSwitch;
      if (!from) return "没切过项目";
      await switchToProjectByEnc(ctx, from).catch((e) => ctx.warn(`没能切回原项目：${e?.message || e}`));
      return `已切回原项目 ${from}`;
    },
  },
  {
    id: "SK-CM-7",
    name: "T1：对内容不多的会话发 /compact 制造一次压缩失败，分隔线下面不出现引擎英文原话（中英各一次；不需要模型）",
    feature: "会话压缩失败提示",
    steps: "打开一条消息很少的会话（校验落点）→ 输入 /compact 点发送 → 等压缩分隔线或「压缩失败」弹窗 → 记分隔线文字、分隔线下的红框文字、弹窗文字 → 切英文再做一次 → 切回中文",
    expect: "中文界面：分隔线下与弹窗里没有人读不懂的英文原话（如 Compaction failed: Nothing to compact），有中文说明；英文界面记下实际显示的文字",
    needs: "none",
    timeoutMs: 240000,
    run: async (ctx) => {
      const { app, page } = ctx;
      await settleWorkspace(ctx);
      const { info, switched } = await pickProjectWithSessions(ctx);
      const stats = projectSessionStats(info.path).filter((s) => s.id).sort((a, b) => a.bytes - b.bytes);
      if (!stats.length) ctx.skip("没有落盘会话");
      // 消息最少的那个会话：引擎对「没什么可压缩」的会话直接报错（Nothing to compact），不用模型就能造出一次压缩失败。
      // 侧栏里点不开就顺延到下一条（小会话可能不在侧栏可见行里）
      let target = null;
      for (const stat of stats.slice(0, 5)) {
        if (await openSessionById(ctx, stat.id)) {
          target = stat;
          break;
        }
      }
      if (!target) ctx.skip("侧栏里点不开任何一个落盘会话");
      await sleep(1500);
      const dividers = () => page.locator('[data-phase="compaction"]');
      const dialog = () => page.getByRole("dialog").first();
      const readErrorBoxes = () =>
        page.evaluate(() =>
          [...document.querySelectorAll('[data-turn-scope="main"] [class*="bg-destructive/10"]')]
            .map((el) => (el.textContent || "").replace(/\s+/g, " ").trim())
            .filter(Boolean),
        );
      const results = {};
      for (const lang of ["zh", "en"]) {
        if (lang === "en") await switchToEnglish(ctx);
        await settleWorkspace(ctx);
        // 切语言后页面重建：必须重新落回目标会话（没有选中会话时 /compact 只会弹「命令不可用」）
        let opened = await openSessionById(ctx, target.id);
        if (!opened) {
          await settleWorkspace(ctx);
          opened = await openSessionById(ctx, target.id);
        }
        if (!opened) throw new Error(`${lang}：侧栏里点不开目标会话 ${target.id.slice(0, 8)}`);
        const head = await app.sessionHeader();
        await sleep(1500);
        const before = await dividers().count();
        // 命令面板会把回车当成「选中这一项」：带结尾空格关掉面板，再点发送钮（与 compact 场景包同一个做法）
        await app.type("/compact ");
        await page.locator(`button[title="${lang === "zh" ? "发送" : "Send"}"]`).first().click();
        await expect(app.composer()).toHaveValue("", { timeout: 8000 });
        // 结果二选一（多半两个都有）：新的压缩分隔线、弹窗；最多等 60 秒，出现后再留 3 秒让另一个也到
        const deadline = Date.now() + 60000;
        let dividerText = "";
        while (Date.now() < deadline) {
          const count = await dividers().count();
          if (count > before) dividerText = ((await dividers().last().textContent()) || "").trim();
          if (dividerText && await dialog().isVisible().catch(() => false)) break;
          await sleep(300);
        }
        await sleep(3000);
        const count = await dividers().count();
        if (count > before) dividerText = ((await dividers().last().textContent()) || "").trim();
        const dialogVisible = await dialog().isVisible().catch(() => false);
        const dialogText = dialogVisible ? ((await dialog().textContent()) || "").replace(/\s+/g, " ").trim() : "";
        const errorBoxes = await readErrorBoxes();
        await ctx.shot(`SK-CM-7-${lang === "zh" ? "中文" : "英文"}-压缩失败`);
        if (dialogVisible) {
          await dialog().getByRole("button").last().click().catch(() => {});
          await expect(dialog()).toHaveCount(0, { timeout: 5000 }).catch(() => {});
        }
        // 引擎英文原话（出现即不合格）；英文界面里反过来记中文
        const texts = [dividerText, ...errorBoxes, dialogText].filter(Boolean);
        const english = texts.filter((s) => /Compaction failed|Nothing to compact|Already compacted|session too small/.test(s));
        const chinese = lang === "en" ? texts.filter((s) => /[\u4e00-\u9fff]/.test(s)) : [];
        results[lang] = { session: target.id.slice(0, 8), sessionHeader: head?.id ?? null, divider: dividerText || null, errorBoxes, dialogText, english, chineseInEnglishUi: chinese };
      }
      ctx.app.log(`SK-CM-7 事实：${JSON.stringify(results)}`);
      await ctx.shot("SK-CM-7-压缩失败分隔线下的文案");
      const made = Object.values(results).some((r) => r.divider || r.dialogText);
      if (!made) ctx.skip("60 秒内既没有压缩分隔线也没有弹窗——压缩失败没造出来，这一条没测到");
      if (results.zh?.english.length) throw new Error(`压缩失败的提示里有英文原话直出：${JSON.stringify(results.zh.english)}`);
      return { project: info.name, switched, ...results };
    },
    restore: async (ctx) => {
      const notes = [];
      notes.push((await restoreChinese(ctx)) ?? "");
      const { from } = ctx.state.skProjectSwitch || {};
      delete ctx.state.skProjectSwitch;
      if (from) await switchToProjectByEnc(ctx, from).catch((e) => ctx.warn(`没能切回原项目：${e?.message || e}`));
      return notes.join("；");
    },
  },
  {
    id: "SK-CG-4",
    name: "整页报错界面（中英各一次）",
    feature: "错误页",
    steps: "触发一次整页报错",
    expect: "标题与两个按钮跟界面语言一致",
    needs: "none",
    run: async (ctx) =>
      ctx.skip("开发实例里没有安全的整页崩溃入口（不能往产品代码里塞测试钩子）；文案由单测 SK-CU-1 盖住（中英各一条）"),
  },
];

export const closeoutModelCases = [];
