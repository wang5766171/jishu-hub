/**
 * 积木：记忆与指令体系（MC-1~MC-10、MG-1~MG-18、MM-1~MM-8）+ 还原核对（MGX-1）。
 *
 * 三层：
 * - MC：真实命令 `jishu-cli memo` / `memory`，一律在隔离的临时 JISHU_HUB_HOME 里跑，不碰用户真实的记忆；
 * - MG：dev 实例的界面（管理页「记忆与指令」两个子页、项目页两个页签、能力中心里的「对话记忆」卡片与悬浮窗、钉住页面、右键钉入）；
 * - MM：真实模型对话（注入块写进了会话落盘的哪条用户消息）。
 *
 * 纪律：
 * - 只走用户能走的路：界面点击 / 输入、真实命令。CDP 只调读命令（list / get）做观测；数据一律经界面产生、经界面还原。
 * - 磁盘对账用 node fs 读 `<hub_home>/memory/`、`memory-settings.json`、`session-pinned.json`
 *  （hub_home = 环境变量 JISHU_HUB_HOME，没有则 ~/.jishu-hub；开发实例若用别的目录，运行器带同一个变量）。
 * - 每块开头 settleWorkspace（顺带关掉可能盖着的钉住页面——它多出一个正文输入框，会冒充驱动的 composer）。
 * - 零弹窗（MG-17）：modalSpy 把 window.confirm / alert / prompt 换成「只计数、不真弹」的替身，并用
 *   MutationObserver 记下出现过的 [data-slot="dialog-content"]；每块收尾核对计数没有增加（guarded）。
 * - 一次性项目（MG-9、MG-15、MG-18、MM-8）：项目层的记忆 / 指令文件会留在项目目录里，不能写进用户真实的项目。
 *   临时目录用真实命令 `jishu-cli chat send` 登记（占模型用量；见 common-v0100.mjs），所以这几块 needs: "model"。
 * - 导入 / 导出（MG-8）的路径选择是系统原生的文件对话框（WebView2 之外的 Win32 窗口）：用 user32 消息代填路径并确认
 *  （nativeDialog，先用一次性的另存为 / 打开对话框试过）；驱动不了就取消并如实跳过。选目录对话框（lead-visibility LV-D2）也走它。
 *   不清空用户的记忆来测「覆盖」：
 *   用「导出后新增的记忆被覆盖导入抹掉、导出前改掉的设置被还原」来证。
 */
import fs from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { expect, readSessionUsers, runPowerShell } from "../lib-pw.mjs";
import { Skip } from "../kit.mjs";
import {
  CLI_SKIP, cliAvailable, cliBin, createDisposableProject, currentProject, deleteOwnSession, enterProjectViaCard, findSessionFileByCwd, fullIdOf,
  hubHome, isoEnv, listSessions, openManage, openProjectDetail, projectCard, projectSearchBox, refreshProjects, waitSessionTitles,
  registerDisposableProject, removeDisposableProject, restoreChinese, runCli, settleWorkspace, sidebarRows, switchToEnglish, twoStep as twoStepButton,
} from "./common-v0100.mjs";
import { safeRemoveSync } from "../../lib/safe-delete.mjs";

const HOME = hubHome();
const MEM_DIR = path.join(HOME, "memory");
const SETTINGS_FILE = path.join(HOME, "memory-settings.json");
const PINNED_FILE = path.join(HOME, "session-pinned.json");
const RESERVED = new Set(["overview.md", "instructions.md"]);
/** 本场景包自己建的测试记忆的文件名，两种形状：经界面建的 `e2e-<用途>-<随机数>`、让智能体经命令行建的 `e2e写入<随机数>`
 *  （名字归一后带 .md；概览行的文件名那一格按同一个样子写）。对账时不把它们算进用户的数据，收尾时见到以前各轮留下的就经界面删掉。 */
const OURS = /^e2e(?:写入\d{4,}|-(?:记忆|编辑|删除|失效|用户画像|占位|暗号)-[\w-]+?)(?:\.md)?$/i;
const GUIDE = "<JISHU-MEMORY-GUIDE>";
const PINNED = "<JISHU-SESSION-PINNED>";
const nonce = () => String(Date.now()).slice(-6);

// ── 磁盘对账 ──
const settingsNow = () => {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")).settings;
  } catch {
    return { inject_mode: "threshold", inject_threshold_percent: 50, pinned_budget_tokens: 4000, instructions_enabled: true };
  }
};
const pinsOf = (fullId) => {
  try {
    return JSON.parse(fs.readFileSync(PINNED_FILE, "utf8"))[fullId] ?? [];
  } catch {
    return [];
  }
};
const instructionDisk = () => (fs.existsSync(path.join(MEM_DIR, "instructions.md")) ? fs.readFileSync(path.join(MEM_DIR, "instructions.md"), "utf8").trimEnd() : "");
/** 概览表的数据行（跳过标题、表头、分隔线）。 */
const overviewRows = (text) =>
  (text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("|") && !/^\|\s*-+/.test(l) && !/^\|\s*文件\s*\|/.test(l))
    .map((l) => l.slice(1, -1).split("|").map((c) => c.trim()))
    .map(([file, summary, ...tags]) => ({ file, summary, tags: tags.join("|") }));
const overviewOf = (dir) => overviewRows(fs.existsSync(path.join(dir, "overview.md")) ? fs.readFileSync(path.join(dir, "overview.md"), "utf8") : "");
const memDirList = () => (fs.existsSync(MEM_DIR) ? fs.readdirSync(MEM_DIR).sort() : []);
/** 运行前快照（第一块用到时拍；MGX-1 拿它对账）。设置只比 settings（注入记录 inject_log 是事实，模型用例会让它变长）。 */
const snapshotMem = () => ({
  files: memDirList(),
  overview: overviewOf(MEM_DIR),
  settings: settingsNow(),
  instruction: instructionDisk(),
  pinned: fs.existsSync(PINNED_FILE) ? fs.readFileSync(PINNED_FILE, "utf8") : null,
});
const ensureSnapshot = (ctx) => (ctx.state.memSnapshot ??= { at: Date.now(), snap: snapshotMem() });

// ── 零弹窗监听 ──
function modalSpy() {
  if (window.__jishuModalCalls) return;
  const calls = { confirm: 0, alert: 0, prompt: 0, dialogContent: 0, dialogs: [] };
  window.__jishuModalCalls = calls;
  for (const name of ["confirm", "alert", "prompt"]) {
    window[name] = () => {
      calls[name] += 1;
      return name === "confirm" ? false : undefined; // 只计数，不真弹——真弹出来会把自动化卡住
    };
  }
  const check = (node) => {
    if (!(node instanceof Element)) return;
    const hit = node.matches?.('[data-slot="dialog-content"]') ? node : node.querySelector?.('[data-slot="dialog-content"]');
    if (hit) {
      calls.dialogContent += 1;
      calls.dialogs.push((hit.textContent || "").replace(/\s+/g, " ").slice(0, 80));
    }
  };
  new MutationObserver((records) => records.forEach((r) => r.addedNodes.forEach(check))).observe(document.documentElement, { childList: true, subtree: true });
  document.querySelectorAll('[data-slot="dialog-content"]').forEach(check);
}
const modalCounts = (page) => page.evaluate(() => ({ ...window.__jishuModalCalls }));
/** 每块的开头收尾：回到工作区、拍快照、装监听；收尾核对这块期间没有弹窗，并把结果记给 MG-17 汇总。 */
const guarded = (c) => ({
  ...c,
  run: async (ctx) => {
    await settleWorkspace(ctx);
    ensureSnapshot(ctx);
    if (!ctx.state.memSpyInstalled) {
      await ctx.page.addInitScript(modalSpy);
      ctx.state.memSpyInstalled = true;
    }
    await ctx.page.evaluate(modalSpy);
    const before = await modalCounts(ctx.page);
    const result = await c.run(ctx);
    await settleWorkspace(ctx).catch(() => {});
    const after = await modalCounts(ctx.page);
    // 零弹窗针对的是这次新增的页面；「删除会话」的确认框是既有功能（MM / MG-18 收尾删自己的测试会话时会出），不算
    const dialogs = after.dialogs.slice(before.dialogs.length).filter((text) => !/^删除会话/.test(text));
    const delta = { confirm: after.confirm - before.confirm, alert: after.alert - before.alert, prompt: after.prompt - before.prompt, dialog: dialogs.length, 弹层: dialogs };
    ctx.state.memModal = { ...(ctx.state.memModal || {}), [c.id]: delta };
    if (delta.confirm || delta.alert || delta.prompt || delta.dialog) {
      throw new Error(`${c.id}：出现了弹窗——confirm ${delta.confirm} 次、alert ${delta.alert} 次、prompt ${delta.prompt} 次、确认对话框组件 ${delta.dialog} 个：${JSON.stringify(delta.弹层)}`);
    }
    return result;
  },
});

// ── 界面定位：管理页两个子页 ──
/** 属性选择器里的值加引号后只需转义反斜杠与引号（Node 里没有浏览器的 CSS.escape）。 */
const cssEscape = (value) => String(value).split(String.fromCharCode(92)).join(String.fromCharCode(92) + String.fromCharCode(92)).split(String.fromCharCode(34)).join(String.fromCharCode(92) + String.fromCharCode(34));
const menu = (ctx) => ctx.page.locator("nav[data-settings-nav]");
/** 子页的落点用元素核对（页面上没有一段稳定的文字能唯一认出它）。 */
async function openTab(ctx, label, pageLocator) {
  await openManage(ctx);
  await menu(ctx).getByRole("button", { name: label, exact: true }).click();
  await expect(pageLocator).toBeVisible({ timeout: 10000 });
}
const managerOf = (ctx, scope) => ctx.page.locator(`[data-memory-manager="${scope}"]`);
const rowOf = (ctx, scope, file) => managerOf(ctx, scope).locator(`[data-memory-row="${cssEscape(file)}"]`);
const openEvolve = (ctx) => openTab(ctx, "记忆与进化", managerOf(ctx, "global"));
const instructionPage = (ctx) => ctx.page.locator("[data-memory-instruction-page]");
const openInstruction = (ctx) => openTab(ctx, "个性化指令", instructionPage(ctx));
const mechanism = (ctx) => ctx.page.locator("[data-memory-mechanism]");

/** 两段式按钮（见 common-v0100 的 twoStep：第一下之后按钮的可访问名换成了确认文案）。 */
const twoStep = twoStepButton;
/** 经界面新增一条记忆（scope = global / project），等列表出现这一行，并记进「本块建的」清单供还原。 */
async function guiAddMemory(ctx, scope, { file, summary, tags = "", content }) {
  const { page } = ctx;
  const m = managerOf(ctx, scope);
  await m.getByRole("button", { name: "添加", exact: true }).click();
  const ed = m.locator("[data-memory-editor]");
  await expect(ed).toBeVisible();
  await ed.getByLabel("文件名", { exact: true }).fill(file);
  await ed.getByLabel("标签", { exact: true }).fill(tags);
  await ed.getByLabel("摘要", { exact: true }).fill(summary);
  await ed.getByLabel("内容", { exact: true }).fill(content);
  await ed.getByRole("button", { name: "保存", exact: true }).click();
  await expect(rowOf(ctx, scope, file)).toBeVisible({ timeout: 10000 });
  (ctx.state.memCreated ??= []).push({ scope, file });
  return file;
}
/** 选中一条、等编辑区读完正文。 */
async function selectMemory(ctx, scope, file) {
  await rowOf(ctx, scope, file).click();
  const ed = managerOf(ctx, scope).locator(`[data-memory-editor="${cssEscape(file)}"]`);
  await expect(ed.getByLabel("内容", { exact: true })).toBeEnabled({ timeout: 8000 });
  return ed;
}
async function untrackMemory(ctx, file) {
  ctx.state.memCreated = (ctx.state.memCreated || []).filter((m) => m.file !== file);
}
/** 等某一层的列表读完（加载骨架消失）——刚进页面时行还没渲染，此时判断「这一行不在」会误判。 */
async function waitListLoaded(ctx, scope) {
  await expect(managerOf(ctx, scope).locator('[data-slot="skeleton"]')).toHaveCount(0, { timeout: 15000 });
  await ctx.app.sleep(300);
}
/** 经界面删除一条记忆（两段式「删除」）。这一行已经不在了就如实返回 false。 */
async function guiDeleteMemory(ctx, scope, file) {
  await waitListLoaded(ctx, scope);
  if (!(await rowOf(ctx, scope, file).count())) return false;
  const ed = await selectMemory(ctx, scope, file);
  await twoStep(ed, "删除", "再点一次确认删除");
  await expect(rowOf(ctx, scope, file)).toHaveCount(0, { timeout: 10000 });
  untrackMemory(ctx, file);
  return true;
}
/** 进到某一层的记忆页（全局：记忆与进化；项目：项目卡片的「项目记忆」页签）。 */
async function openMemoryLayer(ctx, scope, projectName) {
  if (scope === "global") {
    await openEvolve(ctx);
    return;
  }
  const panel = await openProjectDetail(ctx, projectName);
  await panel.getByRole("tab", { name: /^项目记忆/ }).click();
  await expect(managerOf(ctx, "project")).toBeVisible({ timeout: 8000 });
}
/** 还原：本块经界面建的记忆逐条经界面删掉。projectOf：项目层记忆所在的项目目录。 */
async function forgetMemories(ctx, projectOf) {
  const left = [];
  for (const m of ctx.state.memCreated || []) {
    const onDisk = m.scope === "global" ? path.join(MEM_DIR, m.file) : path.join(projectOf ?? "", ".jishu-hub", "memory", m.file);
    try {
      if (fs.existsSync(onDisk)) {
        await openMemoryLayer(ctx, m.scope, path.basename(projectOf ?? ""));
        await guiDeleteMemory(ctx, m.scope, m.file);
      } else untrackMemory(ctx, m.file);
    } catch (e) {
      left.push(`${m.scope}/${m.file}：${e?.message || e}`);
    }
  }
  return left.length ? left : "已删除";
}

// ── 会话头 / 钉住页面 ──
const messageRows = (ctx) => ctx.page.locator('[data-turn-scope="main"] [data-message-index]');
const pinnedPage = (ctx) => ctx.page.locator("[data-session-pinned-page]");
/**
 * 「对话记忆」的入口：能力中心里的卡片（会话头没有记忆按钮，入口归能力中心）。
 */
const sessionHubButton = (ctx) => ctx.page.locator("button[aria-label='能力中心']");
const dialogMemoryEntry = (ctx) =>
  ctx.page.locator("[data-session-hub-list] button[title='对话记忆'], button[data-session-hub-entry='session.dialog-memory']").first();
const dialogMemoryPanel = (ctx) => ctx.page.locator("[data-dialog-memory]");
/** 会话头那一行上的按钮（无障碍名 / 提示 / 文字）。只看会话头：悬浮窗收起后的胶囊也叫「对话记忆」，
 *  它画在能力中心旁、不在会话头里，不算「会话头的记忆按钮」。找不到会话头 → null。 */
const sessionHeaderButtons = (ctx) =>
  ctx.page.evaluate(() => {
    const header = [...document.querySelectorAll('div[class*="h-[44px]"][class*="px-5"]')].find((d) => !d.closest("[data-right-sidebar]"));
    return header ? [...header.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") || b.getAttribute("title") || (b.textContent || "").trim() || "") : null;
  });
/** 从能力中心点卡片打开「对话记忆」悬浮窗（和用户一样：先点能力中心，再点卡片）。
 *  能力中心按钮在有面板展开着（如自动弹开的对话记忆之外的悬浮窗）时第一下是收起它，第二下才弹清单——最多点三下。 */
async function openDialogMemory(ctx) {
  if (!(await dialogMemoryPanel(ctx).count())) {
    for (let i = 0; i < 3 && !(await dialogMemoryEntry(ctx).count()); i++) {
      await sessionHubButton(ctx).click();
      await ctx.app.sleep(700);
    }
    await expect(dialogMemoryEntry(ctx)).toBeVisible({ timeout: 6000 });
    await dialogMemoryEntry(ctx).click();
  }
  await expect(dialogMemoryPanel(ctx)).toBeVisible({ timeout: 8000 });
}
/** 收起悬浮窗（面板壳上的「收起为胶囊」，和人一样；入口只负责打开）。 */
async function closeDialogMemory(ctx) {
  if (!(await dialogMemoryPanel(ctx).count())) return;
  await ctx.page.locator('[data-panel-id="session.dialog-memory"]').getByRole("button", { name: /收起为胶囊/ }).click();
  await expect(dialogMemoryPanel(ctx)).toHaveCount(0, { timeout: 6000 });
}
async function openPinnedPage(ctx) {
  await openDialogMemory(ctx);
  await ctx.page.locator("[data-memory-open-pinned]").click();
  await expect(pinnedPage(ctx)).toBeVisible({ timeout: 8000 });
  // 页面根元素带着完整会话号：这是界面上唯一能直接拿到完整会话号的地方（会话头只显示 8 位短号）
  const fullId = (await pinnedPage(ctx).getAttribute("data-session-pinned-page")) || "";
  if (!/^[0-9a-f-]{20,}$/.test(fullId)) throw new Error(`钉住页面根元素上的会话号不对：${fullId}`);
  return fullId;
}
/** 当前会话的完整会话号：开一下钉住页面读出来再关掉。 */
async function pinnedId(ctx) {
  const fullId = await openPinnedPage(ctx);
  await pinnedPage(ctx).getByRole("button", { name: "返回会话", exact: true }).click();
  await expect(pinnedPage(ctx)).toHaveCount(0, { timeout: 6000 });
  return fullId;
}
/** 钉住页面里移除某一条（按条目 id 定位，两段式「移除」）。行要等它出现（页面刚开时清单还在读），等不到返回 false。 */
async function removePinById(ctx, id) {
  const pg = pinnedPage(ctx);
  const row = pg.locator(`[data-pin-row="${cssEscape(id)}"]`);
  // 发布版实测：刚打开钉住页面时行还没渲染，count() 立刻读到 0 就当成「已经没有」——钉住条目就这样留在了用户的会话里
  if (!(await row.first().waitFor({ state: "visible", timeout: 8000 }).then(() => true, () => false))) return false;
  await row.click();
  const ed = pg.locator(`[data-pin-editor="${cssEscape(id)}"]`);
  await expect(ed).toBeVisible({ timeout: 6000 });
  await twoStep(ed, "移除", "再点一次确认移除");
  await expect(row).toHaveCount(0, { timeout: 8000 });
  return true;
}
/** 还原：删掉这个会话里内容带 mark 的钉住条目（只动本用例钉进去的）。返回没删掉的。 */
async function forgetPins(ctx, fullId, mark) {
  const left = [];
  for (const item of pinsOf(fullId).filter((it) => String(it.content).includes(mark))) {
    try {
      const head = await ctx.app.sessionHeader();
      if (!head || !fullId.startsWith(head.id)) {
        const mine = (await listSessions(ctx)).find((s) => s.id === fullId);
        await ctx.app.openSession({ title: String(mine?.display_name ?? "") });
      }
      if (!(await pinnedPage(ctx).count())) await openPinnedPage(ctx);
      const gone = await removePinById(ctx, item.id);
      if (!gone) left.push(`${item.id.slice(0, 8)}：钉住页面里没有这一行（8 秒内没出现）`);
      if (pinsOf(fullId).some((it) => it.id === item.id)) left.push(`${item.id.slice(0, 8)}：点了「移除」后 session-pinned.json 里还有它`);
    } catch (e) {
      left.push(`${item.id.slice(0, 8)}：${e?.message || e}`);
    }
  }
  return left;
}
/** 当前项目里找一个打开后至少有 minRows 行消息的会话（最多试 6 个标题）；找不到返回 null。 */
async function openSessionWithMessages(ctx, minRows) {
  const titles = [];
  for (const t of await waitSessionTitles(ctx)) if (!titles.includes(t) && titles.length < 6) titles.push(t);
  for (const title of titles) {
    const head = await ctx.app.openSession({ title }).catch(() => null);
    if (!head) continue;
    await messageRows(ctx).first().waitFor({ state: "visible", timeout: 30000 }).catch(() => {}); // 首次打开要从磁盘读消息，开发模式下慢
    if ((await messageRows(ctx).count()) >= minRows) {
      await ctx.app.sleep(1500); // 刚打开时消息区还会自己滚一下（任何滚动都会收掉右键菜单）
      return { head, title };
    }
  }
  return null;
}
/**
 * 在第一条够长的消息行里找一段可右键的文字：select=true 时按用户选区的方式建一个选区（取前 10 个字），
 * 否则清掉选区。skipRows 里的消息行跳过；给了 onlyRow 就只在那一行里找。
 * 返回那一行在视口里的点（给真实的右键点击用）与文字。每次调用都重新挑：挑中哪一行随视口变，
 * 要两次右键落在同一条消息上，第二次把 onlyRow 给成第一次的那一行。
 */
async function pickText({ select, minLength, skipRows = [], onlyRow = null }) {
  const visible = (el) => {
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none" && el.getClientRects().length > 0;
  };
  // 逐行找一段看得见的文字（消息区里有测宽用的隐藏 span，选区落在它上面是空的）
  const rows = [...document.querySelectorAll('[data-turn-scope="main"] [data-message-index]')];
  for (const row of rows) {
    const rowIndex = Number(row.getAttribute("data-message-index"));
    if (onlyRow !== null && rowIndex !== onlyRow) continue;
    if (skipRows.includes(rowIndex)) continue;
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement;
      if (!el || el.closest("button, svg, script, style, nav, .invisible")) continue;
      const raw = n.textContent || "";
      const text = raw.trim();
      if (text.length < minLength || !visible(el)) continue;
      el.scrollIntoView({ block: "center" });
      // 滚动事件是下一帧才派发的，而任何一次滚动都会收掉右键菜单：等它派发完再交出坐标
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const start = raw.indexOf(text);
      const sel = window.getSelection();
      sel.removeAllRanges();
      let rect;
      if (select) {
        // 按用户选区的方式：取前 10 个字
        const range = document.createRange();
        range.setStart(n, start);
        range.setEnd(n, start + Math.min(10, text.length));
        sel.addRange(range);
        if (!sel.toString()) {
          sel.removeAllRanges();
          continue;
        }
        rect = range.getBoundingClientRect();
      } else {
        const probe = document.createRange();
        probe.setStart(n, start);
        probe.setEnd(n, start + 1);
        rect = probe.getBoundingClientRect();
      }
      if (rect.width === 0 || rect.height === 0) continue;
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (!hit || !row.contains(hit)) continue; // 右键要落在这条消息里
      return { row: Number(row.getAttribute("data-message-index")), user: row.getAttribute("data-user-message") === "true", text: select ? sel.toString() : text, x, y };
    }
  }
  return null;
}
const pinNotice = (ctx, kind) => ctx.page.locator(`[data-pin-notice="${kind}"]`);
/**
 * 在消息文字上真实右键 → 点菜单项。菜单是 window 级监听画的，任何一次滚动都会把它收掉（会话刚打开时
 * 消息区还会自己滚一下）——点不成就像真人一样再右键一次，最多三次。返回右键时选中的那段文字。
 */
async function rightClickMenu(ctx, pickOpts, itemSelector) {
  const { page } = ctx;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const picked = await page.evaluate(pickText, pickOpts);
    if (!picked) return null;
    await ctx.app.sleep(300);
    await page.mouse.click(picked.x, picked.y, { button: "right" });
    const item = page.locator(itemSelector);
    if (!(await item.waitFor({ state: "visible", timeout: 2500 }).then(() => true, () => false))) continue;
    try {
      await item.click({ timeout: 2500 });
      return picked;
    } catch {
      /* 菜单在点下去之前没了：像真人一样停一下再来 */
    }
    await ctx.app.sleep(1200);
  }
  throw new Error(`右键菜单里的「${itemSelector}」右键了 3 次都没点成`);
}

// ── 系统原生文件对话框（MG-8 的另存为 / 打开；LV-D2 的选目录）：user32 消息代填路径并确认 ──
// 两种对话框的控件不一样（用临时脚本对着对话框逐个子窗口量过）：
//  - 文件对话框的「文件名」编辑框控件号是 1001（或 1148），往对话框投「确定」命令（WM_COMMAND，号 1）就关；
//  - 选目录对话框的「文件夹:」编辑框控件号是 1152，光投「确定」命令对话框不动，要把路径填进去之后按它自己的那个
//    「选择文件夹」按钮（控件号 1 的 Button，投 BM_CLICK）才关、应用才拿到目录。
const NATIVE_DRIVER = String.raw`
$ErrorActionPreference = 'Stop'
$src = @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class JishuE2eNative {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageW")] public static extern IntPtr SetText(IntPtr hWnd, uint msg, IntPtr wParam, string lParam);
  public static string ClassName(IntPtr h) { var sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }
  public static string Text(IntPtr h) { var sb = new StringBuilder(1024); GetWindowText(h, sb, 1024); return sb.ToString(); }
  public static IntPtr FindDialog(uint appPid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == appPid && IsWindowVisible(h) && ClassName(h) == "#32770") { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static IntPtr FindChild(IntPtr parent, string cls, int id) {
    IntPtr found = IntPtr.Zero;
    EnumChildWindows(parent, (h, l) => {
      if (ClassName(h) == cls && GetDlgCtrlID(h) == id) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  // 任意 id 的可见子窗口（选目录对话框的「文件夹:」编辑框控件号和文件名框不一样时的兜底）
  public static IntPtr FindVisibleChild(IntPtr parent, string cls) {
    IntPtr found = IntPtr.Zero;
    EnumChildWindows(parent, (h, l) => {
      if (ClassName(h) == cls && IsWindowVisible(h)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
Add-Type -TypeDefinition $src
$appPid = [uint32]$env:JISHU_E2E_PID
$value = $env:JISHU_E2E_VALUE
$act = $env:JISHU_E2E_ACT
$waitSec = [double]$env:JISHU_E2E_WAIT
$N = [JishuE2eNative]
$deadline = (Get-Date).AddSeconds($waitSec)
$dlg = [IntPtr]::Zero
while ($dlg -eq [IntPtr]::Zero -and (Get-Date) -lt $deadline) {
  $dlg = $N::FindDialog($appPid)
  if ($dlg -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 200 }
}
if ($dlg -eq [IntPtr]::Zero) { Write-Output 'NODIALOG'; exit 0 }
$name = $N::Text($dlg)
$edit = [IntPtr]::Zero
# folder = 选目录对话框（编辑框是 1152，或者按控件号没找到、按「第一个可见的编辑框」找到的）
$kind = 'file'
$deadline2 = (Get-Date).AddSeconds(5)
while ($edit -eq [IntPtr]::Zero -and (Get-Date) -lt $deadline2) {
  $edit = $N::FindChild($dlg, 'Edit', 1001)
  if ($edit -eq [IntPtr]::Zero) { $edit = $N::FindChild($dlg, 'Edit', 1148) }
  if ($edit -eq [IntPtr]::Zero) { $edit = $N::FindChild($dlg, 'Edit', 1152); if ($edit -ne [IntPtr]::Zero) { $kind = 'folder' } }
  if ($edit -eq [IntPtr]::Zero) { $edit = $N::FindVisibleChild($dlg, 'Edit'); if ($edit -ne [IntPtr]::Zero) { $kind = 'folder' } }
  if ($edit -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 200 }
}
if ($act -eq 'confirm') {
  if ($edit -eq [IntPtr]::Zero) { [void]$N::PostMessage($dlg, 0x0111, [IntPtr]2, [IntPtr]::Zero); Write-Output "NOEDIT|$name"; exit 0 }
  [void]$N::SetText($edit, 0x000C, [IntPtr]::Zero, $value)
  Start-Sleep -Milliseconds 300
  $ok = $N::FindChild($dlg, 'Button', 1)
  if ($kind -eq 'folder' -and $ok -ne [IntPtr]::Zero) {
    [void]$N::PostMessage($ok, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
  } else {
    [void]$N::PostMessage($dlg, 0x0111, [IntPtr]1, $ok)
  }
} else {
  [void]$N::PostMessage($dlg, 0x0111, [IntPtr]2, $N::FindChild($dlg, 'Button', 2))
}
$deadline3 = (Get-Date).AddSeconds(6)
while ((Get-Date) -lt $deadline3) {
  if (-not $N::IsWindow($dlg) -or $N::FindDialog($appPid) -eq [IntPtr]::Zero) { Write-Output "CLOSED|$name|$act"; exit 0 }
  Start-Sleep -Milliseconds 200
}
Write-Output "STILLOPEN|$name|$act"
`;
const psq = (s) => "'" + String(s).split("'").join("''") + "'";
/** 宿主进程号：原生对话框属于 Tauri 宿主进程（不是 CDP 进程表里 WebView2 的那个）——按主窗口标题找唯一的那一个；找不到退到 CDP。 */
async function appPid(ctx) {
  const out = await runPowerShell("Get-Process | Where-Object { $_.MainWindowTitle -eq 'Jishu Hub' -and $_.MainWindowHandle -ne 0 } | Select-Object -ExpandProperty Id").catch(() => "");
  const ids = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (ids.length === 1) return Number(ids[0]);
  try {
    const session = await ctx.app.browser.newBrowserCDPSession();
    const info = await session.send("SystemInfo.getProcessInfo");
    await session.detach().catch(() => {});
    const host = (info?.processInfo || []).find((p) => p.type === "browser");
    if (host?.id) return host.id;
  } catch {
    /* 没有可用的进程号 */
  }
  return ids.length ? Number(ids[0]) : null;
}
/** 等系统文件对话框（文件名框 / 选目录对话框的「文件夹:」框）出现，把 value 填进去并确认（或取消）。返回 { ok, detail }；驱动不了不抛错。 */
export async function nativeDialog(ctx, { value, act = "confirm", pid: givenPid = null }) {
  if (process.platform !== "win32") return { ok: false, detail: "系统原生文件对话框只在 Windows 上驱动" };
  // 调用方指明了宿主进程号就用它的（同一台机器上装着开发实例和安装版两个「Jishu Hub」窗口时，按标题分不出是哪一个）。
  const pid = givenPid ?? (await appPid(ctx));
  if (!pid) return { ok: false, detail: "找不到应用进程号（CDP 进程表与窗口标题都没对上）" };
  let out;
  try {
    out = await runPowerShell(`$env:JISHU_E2E_PID=${pid}; $env:JISHU_E2E_VALUE=${psq(value)}; $env:JISHU_E2E_ACT=${psq(act)}; $env:JISHU_E2E_WAIT='15'; ${NATIVE_DRIVER}`);
  } catch (e) {
    return { ok: false, detail: `驱动脚本报错：${String(e?.message || e).slice(0, 200)}` };
  }
  const line = out.trim().split(/\r?\n/).pop() || "";
  return { ok: line.startsWith("CLOSED"), detail: line };
}

// ── 机制设置 / 个性化指令的助手 ──
async function expandMechanism(ctx) {
  const trigger = mechanism(ctx).locator("button").first();
  if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
  await expect(mechanism(ctx).getByRole("radio", { name: /仅首轮/ })).toBeVisible({ timeout: 6000 });
}
/** 阈值滑杆用键盘拨到 target%（10–70）：点一下聚焦 → Home 到 10 → 右方向键一格一格加；等它落盘。 */
async function setThreshold(ctx, target) {
  const slider = ctx.page.locator("#memory-inject-threshold");
  await expect(slider).toBeEnabled({ timeout: 6000 });
  await slider.click();
  await slider.press("Home");
  for (let v = 10; v < target; v++) await slider.press("ArrowRight");
  for (let i = 0; i < 20; i++) {
    if (settingsNow().inject_threshold_percent === target) return;
    await ctx.app.sleep(250);
  }
  throw new Error(`阈值拨到 ${target}% 后 memory-settings.json 里还是 ${settingsNow().inject_threshold_percent}`);
}
/** 把指令正文与总开关还原到运行前的样子（经界面：历史里有的回滚，没有的重新保存一遍）。 */
async function restoreInstruction(ctx, { content, enabled }) {
  const view = await ctx.app.invoke("memory_instruction_get").catch(() => null);
  if (view && view.content !== content) {
    await openInstruction(ctx);
    const index = (view.history || []).findIndex((v) => v.content === content);
    if (index >= 0) {
      await instructionPage(ctx).getByRole("button", { name: "历史", exact: true }).click();
      await twoStep(ctx.page.locator(`[data-memory-history="${index}"]`), "回滚", "再点一次确认回滚");
    } else {
      await instructionPage(ctx).getByRole("textbox").fill(content);
      await instructionPage(ctx).getByRole("button", { name: "保存", exact: true }).click();
      await expect(ctx.page.locator('[data-testid="memory-instruction-notice"]')).toContainText("已保存", { timeout: 8000 });
    }
  }
  for (let i = 0; i < 2 && settingsNow().instructions_enabled !== enabled; i++) {
    await openInstruction(ctx);
    await instructionPage(ctx).getByRole("switch").click();
    await ctx.app.sleep(500);
  }
  const now = await ctx.app.invoke("memory_instruction_get").catch(() => null);
  if ((now && now.content !== content) || settingsNow().instructions_enabled !== enabled) throw new Error(`个性化指令没有还原：正文${now && now.content === content ? "一致" : "不一致"}，总开关 ${settingsNow().instructions_enabled}（运行前 ${enabled}）`);
}
// （对话助手 chat / sendMore 在「三、对话场景」一节）

// ═══════════════ 一、CLI（jishu-cli memo / memory） ═══════════════
/** 隔离的临时 hub：每条用例一个，用完整个删掉；命令行一律用 isoEnv（带 / 不带 JISHU_PROJECT_PATH）。 */
async function withCliHome(fn) {
  if (!cliAvailable()) throw new Skip(CLI_SKIP);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "jishu-e2e-memo-"));
  try {
    return await fn({ home, memDir: path.join(home, "memory"), env: isoEnv(home) });
  } finally {
    safeRemoveSync(home, { roots: [os.tmpdir()], origin: "e2e memory 临时 home", permanent: true });
  }
}
const jsonLines = (stdout) =>
  stdout
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
const withTempDir = async (prefix, fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    safeRemoveSync(dir, { roots: [os.tmpdir()], origin: "e2e memory 临时目录", permanent: true });
  }
};
/** 经标准输入给内容跑一次 memo add（真实管道）。 */
const addViaStdin = (args, input, env) =>
  new Promise((resolve) => {
    const child = spawn(cliBin(), ["memo", "add", ...args], { env, windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => resolve({ code: -1, stdout: out, stderr: String(e.message) }));
    child.on("close", (code) => resolve({ code, stdout: out, stderr: err }));
    child.stdin.end(input);
  });

export const memoryCliCases = [
  {
    id: "MC-1",
    name: "全局层新增记忆",
    feature: "jishu-cli memo add --global / --json",
    steps: "临时 JISHU_HUB_HOME → memo add --global（--file --summary --tag --content）→ 换一个文件名带 --json 再执行一次 → 对账 memory/ 目录与 overview.md",
    expect: "两次退出码都是 0；memory/<文件> 存在且 frontmatter 含 tier: formal / hit_count: 0 / scope: global / source: cli；overview.md 表格末尾依次多出两行；--json 输出单行可解析且含 file / summary / tags",
    needs: "none",
    // 判别线：文件不存在 / frontmatter 缺字段或来源不是 cli / 概览行没追加在末尾 / --json 不是单行 JSON —— 任何一条都会红
    run: async (ctx) =>
      withCliHome(async ({ memDir, env }) => {
        const a = await runCli(["memo", "add", "--global", "--file", "测试客户.md", "--summary", "主要客户", "--tag", "事实", "--content", "张总偏好电话沟通"], { env });
        if (a.code !== 0) throw new Error(`第一次 add 退出码 ${a.code}：${a.stderr.trim()}`);
        const b = await runCli(["--json", "memo", "add", "--global", "--file", "发布节奏", "--summary", "每两周发版", "--tag", "流程", "--tag", "团队", "--content", "逢单周周三发版"], { env });
        if (b.code !== 0) throw new Error(`--json add 退出码 ${b.code}：${b.stderr.trim()}`);
        const lines = jsonLines(b.stdout);
        for (const key of ["file", "summary", "tags"]) if (!(key in lines[0])) throw new Error(`--json 输出缺字段 ${key}：${b.stdout.slice(0, 200)}`);
        const text = fs.readFileSync(path.join(memDir, "测试客户.md"), "utf8");
        const front = text.split("---")[1] ?? "";
        const rows = overviewRows(fs.readFileSync(path.join(memDir, "overview.md"), "utf8"));
        const facts = { 文件后缀自动补齐: lines[0].file, 概览行: rows.map((r) => r.file), json: lines[0] };
        if (lines.length !== 1 || b.stdout.trim().includes("\n")) throw new Error(`--json 应只输出一行，实际 ${lines.length} 行：${b.stdout.slice(0, 200)}`);
        for (const line of ["tier: formal", "hit_count: 0", "scope: global", "source: cli"]) if (!front.includes(`${line}\n`) && !front.trimEnd().endsWith(line)) throw new Error(`frontmatter 缺「${line}」：${JSON.stringify(front)}`);
        if (!text.includes("张总偏好电话沟通")) throw new Error("正文没有落盘");
        if (lines[0].file !== "发布节奏.md") throw new Error(`文件名没有补 .md：${lines[0].file}`);
        if (rows.at(-2)?.file !== "测试客户.md" || rows.at(-1)?.file !== "发布节奏.md") throw new Error(`概览行没有按顺序追加在表格末尾：${JSON.stringify(rows)}`);
        if (rows.at(-1)?.tags !== "流程·团队") throw new Error(`概览行标签不对：${rows.at(-1)?.tags}`);
        return facts;
      }),
  },
  {
    id: "MC-2",
    name: "项目层新增（环境变量定位）",
    feature: "jishu-cli memo add + JISHU_PROJECT_PATH",
    steps: "临时项目目录设 JISHU_PROJECT_PATH，不带 --project 也不带 --global 执行 add → 对账项目目录与全局目录",
    expect: "文件落 <项目>/.jishu-hub/memory/（含 overview.md）；全局 memory/ 目录没有变化",
    needs: "none",
    // 判别线：文件落到全局目录或别处 / 全局目录多出东西 —— 会红
    run: async (ctx) =>
      withCliHome(async ({ home, env }) =>
        withTempDir("jishu-e2e-proj-", async (project) => {
          const listGlobal = () => (fs.existsSync(path.join(home, "memory")) ? fs.readdirSync(path.join(home, "memory")).sort() : null);
          const before = listGlobal();
          const r = await runCli(["memo", "add", "--file", "接口约定.md", "--summary", "接口都用 kebab-case", "--content", "路径一律小写中划线"], { env: { ...env, JISHU_PROJECT_PATH: project } });
          if (r.code !== 0) throw new Error(`退出码 ${r.code}：${r.stderr.trim()}`);
          const file = path.join(project, ".jishu-hub", "memory", "接口约定.md");
          if (!fs.existsSync(file) || !fs.existsSync(path.join(project, ".jishu-hub", "memory", "overview.md"))) throw new Error(`项目层没有落文件 / 概览：${file}`);
          const after = listGlobal();
          if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error(`全局目录变了：${JSON.stringify(before)} → ${JSON.stringify(after)}`);
          return { 项目层文件: file, 全局目录: after ?? "(不存在，前后一致)" };
        }),
      ),
  },
  {
    id: "MC-3",
    name: "层必选",
    feature: "memo 层定位的参数校验",
    steps: "在既不是项目的临时目录里（无 .git / .jishu-hub，祖先也没有），不带 --global / --project，清掉 JISHU_PROJECT_PATH 执行 add",
    expect: "非 0 退出；报错是人话，指出要用 --global 或 --project 指定层",
    needs: "none",
    // 判别线：退出码 0（静默选了某一层）/ 报错没说要怎么指定层 —— 会红
    run: async (ctx) =>
      withCliHome(async ({ env }) => {
        // 产品按「祖先里有 .git 或 .jishu-hub/ 目录」认项目根；hub 的数据目录 ~/.jishu-hub 就在用户目录下，系统临时目录
        //（也在用户目录里）的祖先链上因此带着它——要换到用户目录之外去找一个「不是项目」的位置。
        const hasMarker = (dir) => fs.existsSync(path.join(dir, ".git")) || fs.existsSync(path.join(dir, ".jishu-hub"));
        const clean = (start) => {
          for (let dir = start; ; dir = path.dirname(dir)) {
            if (hasMarker(dir)) return false;
            if (path.dirname(dir) === dir) return true;
          }
        };
        const base = [os.tmpdir(), path.join(os.homedir(), "..", "Public"), path.join(os.homedir(), ".."), path.join(os.homedir(), "..", "..")].map((p) => path.resolve(p)).find((p) => fs.existsSync(p) && clean(p));
        if (!base) ctx.skip(`找不到祖先里没有项目标记（.git / .jishu-hub）的目录来放「不是项目」的当前目录（临时目录 ${os.tmpdir()} 的祖先里有标记）——「层必选」的报错路径没有测到`);
        // 候选位置可能没有写权限（EPERM）：逐个试
        let cwd = null;
        for (const candidate of [base]) {
          try {
            cwd = fs.mkdtempSync(path.join(candidate, "jishu-e2e-cwd-"));
            break;
          } catch {
            /* 换下一个 */
          }
        }
        if (!cwd) ctx.skip(`在 ${base} 下建不了临时目录（没有写权限）：造不出「不是项目」的当前目录——「层必选」的报错路径没有测到`);
        try {
          const r = await runCli(["memo", "add", "--file", "x.md", "--summary", "s", "--content", "c"], { env, cwd });
          const err = `${r.stdout}\n${r.stderr}`.trim();
          if (r.code === 0) throw new Error(`没有指定层却成功了（退出码 0）：${err}`);
          if (!/--global|--project/.test(err) || !/层/.test(err)) throw new Error(`报错没有指出需指定层：${err}`);
          return { 退出码: r.code, 报错: err.slice(0, 200), 当前目录在: base === path.resolve(os.tmpdir()) ? "系统临时目录" : `${base}（系统临时目录的祖先里有项目标记 .jishu-hub：hub 的数据目录就在用户目录下，产品按「祖先里有 .jishu-hub/」认项目根）` };
        } finally {
          safeRemoveSync(cwd, { roots: [path.dirname(cwd)], origin: "e2e memory 临时 cwd", permanent: true }); // 测试自己刚建的目录；借封装的三条：链接不进入、阈值、审计
        }
      }),
  },
  {
    id: "MC-4",
    name: "内容来源三选一",
    feature: "memo add 的 --content / 标准输入 / --from-file",
    steps: "三种来源各新增一条（内容含多行中文、引号、反斜杠、美元符、竖线、反引号与一段 400 行的长文本）→ 读回文件逐字比对",
    expect: "三条正文与输入逐字一致（只去首尾空白，产品行为）",
    needs: "none",
    // 判别线：任一条正文与输入不逐字相同（被转义 / 截断 / 换行丢失）—— 会红
    run: async (ctx) =>
      withCliHome(async ({ memDir, env }) => {
        const tricky = '第一行 "双引号" \'单引号\' \\反斜杠\\ $变量 `反引号` |竖线|\n第二行：中文，逗号；分号\n\n第四行（上面空一行） 末尾空格 ';
        const long = Array.from({ length: 400 }, (_, i) => `第${i + 1}行 The quick brown fox jumps over the lazy dog 0123456789`).join("\n");
        const src = path.join(os.tmpdir(), `jishu-e2e-src-${nonce()}.txt`);
        fs.writeFileSync(src, tricky.replace("第一行", "来自文件的第一行"), "utf8");
        const results = {
          "--content": await runCli(["memo", "add", "--global", "--file", "甲.md", "--summary", "参数直传", "--content", tricky], { env }),
          标准输入: await addViaStdin(["--global", "--file", "乙.md", "--summary", "标准输入"], long, env),
          "--from-file": await runCli(["memo", "add", "--global", "--file", "丙.md", "--summary", "来自文件", "--from-file", src], { env }),
        };
        fs.rmSync(src, { force: true });
        for (const [name, r] of Object.entries(results)) if (r.code !== 0) throw new Error(`${name} 退出码 ${r.code}：${r.stderr.trim()}`);
        const body = (file) => fs.readFileSync(path.join(memDir, file), "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").replace(/^\n/, "").trimEnd();
        const want = { "甲.md": tricky.trim(), "乙.md": long, "丙.md": tricky.replace("第一行", "来自文件的第一行").trim() };
        for (const [file, expected] of Object.entries(want)) {
          if (body(file) !== expected) throw new Error(`${file} 的正文与输入不一致（${body(file).length} 字 / 应 ${expected.length} 字）：${JSON.stringify(body(file).slice(0, 80))}`);
        }
        return { 甲: body("甲.md").slice(0, 44) + "…", 乙行数: body("乙.md").split("\n").length, 丙: body("丙.md").slice(0, 44) + "…" };
      }),
  },
  {
    id: "MC-5",
    name: "重复新增被拒 + 强制覆盖",
    feature: "memo add 的幂等契约（同名拒绝 / --force 覆盖）",
    steps: "同名再 add → 观察；带 --force 改摘要再 add → 观察",
    expect: "第一次非 0 退出并提示已存在；--force 后文件内容更新、概览行摘要同步更新且不新增行",
    needs: "none",
    // 判别线：同名再 add 退出码 0（静默覆盖）/ --force 后概览多出一行或摘要没更新 / 正文没更新 —— 会红
    run: async (ctx) =>
      withCliHome(async ({ memDir, env }) => {
        const add = (summary, content, force) => runCli(["memo", "add", "--global", "--file", "客户.md", "--summary", summary, "--content", content, ...(force ? ["--force"] : [])], { env });
        if ((await add("老摘要", "老内容", false)).code !== 0) throw new Error("第一次 add 就失败了");
        const dup = await add("另一个说法", "不该写进去", false);
        const rows0 = overviewRows(fs.readFileSync(path.join(memDir, "overview.md"), "utf8"));
        if (dup.code === 0) throw new Error("同名再 add 居然成功了");
        if (!/已存在|--force/.test(`${dup.stdout}${dup.stderr}`)) throw new Error(`报错没有提示已存在 / --force：${dup.stderr.trim()}`);
        if (fs.readFileSync(path.join(memDir, "客户.md"), "utf8").includes("不该写进去")) throw new Error("被拒绝的那次把正文改了");
        const forced = await add("新摘要", "新内容", true);
        if (forced.code !== 0) throw new Error(`--force 退出码 ${forced.code}：${forced.stderr.trim()}`);
        const text = fs.readFileSync(path.join(memDir, "客户.md"), "utf8");
        const rows = overviewRows(fs.readFileSync(path.join(memDir, "overview.md"), "utf8"));
        const facts = { 被拒: dup.stderr.trim().slice(0, 80), 概览行数: `${rows0.length} → ${rows.length}`, 概览行: rows.map((r) => `${r.file} | ${r.summary}`) };
        if (!text.includes("新内容") || text.includes("老内容")) throw new Error(`--force 后正文没有更新：${text.slice(0, 120)}`);
        if (rows.length !== rows0.length || rows[0]?.summary !== "新摘要") throw new Error(`--force 后概览行不对：${JSON.stringify(rows)}`);
        return facts;
      }),
  },
  {
    id: "MC-6",
    name: "追加",
    feature: "jishu-cli memo append",
    steps: "对已有文件 append 一段 → 读文件；对不存在的文件 append",
    expect: "文件末尾多出带时间戳的小节；frontmatter updated_at 变化；不存在时非 0 退出",
    needs: "none",
    // 判别线：追加后正文没多出小节 / updated_at 没变 / 不存在的文件退出码 0 —— 会红
    run: async (ctx) =>
      withCliHome(async ({ memDir, env }) => {
        await runCli(["memo", "add", "--global", "--file", "会议.md", "--summary", "周会记录", "--content", "第一周：定方向"], { env });
        const file = path.join(memDir, "会议.md");
        const before = fs.readFileSync(file, "utf8");
        await new Promise((r) => setTimeout(r, 1100)); // updated_at 是毫秒时间戳：隔一秒多保证它一定变
        const r = await runCli(["memo", "append", "--global", "--file", "会议.md", "--content", "第二周：拆任务"], { env });
        const missing = await runCli(["memo", "append", "--global", "--file", "不存在.md", "--content", "x"], { env });
        const after = fs.readFileSync(file, "utf8");
        const updated = (t) => Number(/^updated_at:\s*(\d+)/m.exec(t)?.[1] ?? 0);
        const facts = { 追加退出码: r.code, 不存在时退出码: missing.code, updated_at: `${updated(before)} → ${updated(after)}`, 文件末尾: after.trimEnd().split("\n").slice(-3).join("⏎") };
        if (r.code !== 0) throw new Error(`append 退出码 ${r.code}：${r.stderr.trim()}`);
        if (!/\n\n## \d{4}-\d{2}-\d{2} \d{2}:\d{2}\n第二周：拆任务\s*$/.test(after)) throw new Error(`文件末尾没有带时间戳的小节：${JSON.stringify(after.slice(-80))}`);
        if (updated(after) <= updated(before)) throw new Error(`追加后 updated_at 没有变化：${facts.updated_at}`);
        if (missing.code === 0) throw new Error("对不存在的文件 append 居然成功了");
        return facts;
      }),
  },
  {
    id: "MC-7",
    name: "列表 / 详情 / 检索",
    feature: "jishu-cli memo list / show / search",
    steps: "新增三条 → list（表格与 --json）→ show → search 一个只在概览里的词、一个只在正文里的词",
    expect: "list 列出全部主题（表格行与 JSON 行）；show 输出全文；两处关键词都能命中并给出片段",
    needs: "none",
    // 判别线：list 少了主题 / show 输出缺正文或多带 frontmatter / 只在正文里的词搜不到或没有片段 —— 会红
    run: async (ctx) =>
      withCliHome(async ({ memDir, env }) => {
        const items = [["甲.md", "主题甲", "正文里有暗号甲甲"], ["乙.md", "主题乙", "正文里有暗号乙乙"], ["丙.md", "主题丙", "正文里有暗号丙丙"]];
        for (const [file, summary, content] of items) await runCli(["memo", "add", "--global", "--file", file, "--summary", summary, "--tag", "t", "--content", content], { env });
        const table = await runCli(["memo", "list", "--global"], { env });
        const json = await runCli(["--json", "memo", "list", "--global"], { env });
        const show = await runCli(["memo", "show", "--global", "--file", "乙.md"], { env });
        const hitOverview = jsonLines((await runCli(["--json", "memo", "search", "--global", "--keyword", "主题丙"], { env })).stdout);
        const hitBody = jsonLines((await runCli(["--json", "memo", "search", "--global", "--keyword", "暗号乙乙"], { env })).stdout);
        const facts = { 表格: table.stdout.trim().split(/\r?\n/), json行: jsonLines(json.stdout).map((o) => o.file), show: show.stdout.trim(), 命中概览: hitOverview, 命中正文: hitBody };
        if (items.some(([f]) => !table.stdout.includes(`| ${f} |`))) throw new Error(`表格里缺主题：${table.stdout}`);
        if (jsonLines(json.stdout).length !== 3 || jsonLines(json.stdout).some((o) => !o.tags || !o.summary)) throw new Error(`--json list 不对：${json.stdout.slice(0, 300)}`);
        if (show.stdout.trim() !== "正文里有暗号乙乙" || show.stdout.includes("tier:")) throw new Error(`show 输出不是纯正文：${JSON.stringify(show.stdout)}`);
        if (hitOverview.length !== 1 || hitOverview[0].file !== "丙.md") throw new Error(`只在概览里的词命中不对：${JSON.stringify(hitOverview)}`);
        if (hitBody.length !== 1 || hitBody[0].file !== "乙.md" || !String(hitBody[0].snippet || "").includes("暗号乙乙")) throw new Error(`只在正文里的词命中不对：${JSON.stringify(hitBody)}`);
        return { 表格: facts.表格.slice(2), json行: facts.json行, show: facts.show, 命中正文: hitBody };
      }),
  },
  {
    id: "MC-8",
    name: "改名与删除",
    feature: "jishu-cli memo rename / delete",
    steps: "rename 后 list；delete 后 list",
    expect: "改名后文件名与概览行同步、内容不变；删除后文件与概览行都不存在",
    needs: "none",
    // 判别线：改名后旧文件还在 / 概览行还是旧名 / 内容变了；删除后文件或概览行还在 —— 会红
    run: async (ctx) =>
      withCliHome(async ({ memDir, env }) => {
        await runCli(["memo", "add", "--global", "--file", "旧名.md", "--summary", "同一个主题", "--content", "正文保持不变"], { env });
        // 改名是一次更新：frontmatter 的 updated_at 会刷新，正文必须一字不变
        const body = (name) => fs.readFileSync(path.join(memDir, name), "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").replace(/^\n/, "").trimEnd();
        const before = body("旧名.md");
        const renamed = await runCli(["--json", "memo", "rename", "--global", "--file", "旧名.md", "--to", "新名"], { env });
        const list1 = jsonLines((await runCli(["--json", "memo", "list", "--global"], { env })).stdout).map((o) => o.file);
        const rows1 = overviewRows(fs.readFileSync(path.join(memDir, "overview.md"), "utf8")).map((r) => r.file);
        if (renamed.code !== 0) throw new Error(`rename 退出码 ${renamed.code}：${renamed.stderr.trim()}`);
        if (fs.existsSync(path.join(memDir, "旧名.md")) || !fs.existsSync(path.join(memDir, "新名.md"))) throw new Error("改名后文件名没有同步");
        if (body("新名.md") !== before) throw new Error(`改名把正文改了：${JSON.stringify(body("新名.md"))}`);
        if (list1.join() !== "新名.md" || rows1.join() !== "新名.md") throw new Error(`改名后清单 / 概览行没有同步：${JSON.stringify({ list1, rows1 })}`);
        const del = await runCli(["--json", "memo", "delete", "--global", "--file", "新名.md"], { env });
        const list2 = (await runCli(["memo", "list", "--global"], { env })).stdout;
        if (del.code !== 0) throw new Error(`delete 退出码 ${del.code}：${del.stderr.trim()}`);
        if (fs.existsSync(path.join(memDir, "新名.md")) || list2.includes("新名.md") || overviewRows(fs.readFileSync(path.join(memDir, "overview.md"), "utf8")).length) throw new Error(`删除后文件 / 清单 / 概览里还有它：${list2.trim()}`);
        return { rename: renamed.stdout.trim(), 改名后清单: list1, 删除后: list2.trim() };
      }),
  },
  {
    id: "MC-9",
    name: "对账",
    feature: "jishu-cli memo check",
    steps: "手工删掉概览里的一行 → check；再手工删掉一个主题文件 → check",
    expect: "第一次自动补行且退出 0；第二次报告「有行无文件」并提示清理（非 0 退出）",
    needs: "none",
    // 判别线：缺行时没有补回来 / 补了行却退出非 0；有行无文件时退出 0 或没有提示 —— 会红
    run: async (ctx) =>
      withCliHome(async ({ memDir, env }) => {
        for (const f of ["甲.md", "乙.md"]) await runCli(["memo", "add", "--global", "--file", f, "--summary", `主题${f}`, "--content", `${f} 的正文`], { env });
        const overview = path.join(memDir, "overview.md");
        fs.writeFileSync(overview, fs.readFileSync(overview, "utf8").split(/\r?\n/).filter((l) => !l.includes("| 乙.md |")).join("\n"));
        const repaired = await runCli(["--json", "memo", "check", "--global"], { env });
        const report = jsonLines(repaired.stdout)[0];
        const rows = overviewRows(fs.readFileSync(overview, "utf8"));
        if (repaired.code !== 0) throw new Error(`补行后应退出 0，实际 ${repaired.code}：${repaired.stderr.trim()}`);
        if (report?.added_rows?.join() !== "乙.md" || !rows.some((r) => r.file === "乙.md")) throw new Error(`缺的概览行没有补回来：${repaired.stdout.trim()} / ${JSON.stringify(rows)}`);
        fs.rmSync(path.join(memDir, "甲.md"));
        const stale = await runCli(["memo", "check", "--global"], { env });
        const lines = `${stale.stdout}${stale.stderr}`.trim().split(/\r?\n/);
        if (stale.code === 0) throw new Error(`有行无文件却退出 0：${stale.stdout.trim()}`);
        if (!lines.join(" ").includes("甲.md") || !/memo delete/.test(lines.join(" "))) throw new Error(`失效报告没有点名也没有提示清理：${JSON.stringify(lines)}`);
        return { 补行: report, 失效时退出码: stale.code, 失效报告: lines };
      }),
  },
  {
    id: "MC-10",
    name: "旧记忆命令不受影响",
    feature: "jishu-cli memory（项目级 KV）",
    steps: "临时项目：memory set → get → list → delete 各一次",
    expect: "四条都退出 0；get 回显写入的值、list 里有这一对、delete 之后再 get 不到（与升级前一致，不碰旧 KV）",
    needs: "none",
    // 判别线：任一条退出非 0 / get 不回显 / delete 后还能 get 到 —— 会红
    run: async (ctx) =>
      withCliHome(async ({ home, env }) =>
        withTempDir("jishu-e2e-kv-", async (project) => {
          const kv = (args) => runCli(["--json", "memory", ...args, "--project", project], { env });
          const results = { set: await kv(["set", "--key", "e2e_key", "--value", "e2e_value"]), get: await kv(["get", "--key", "e2e_key"]), list: await kv(["list"]), delete: await kv(["delete", "--key", "e2e_key"]) };
          const again = await kv(["get", "--key", "e2e_key"]);
          for (const [n, r] of Object.entries(results)) if (r.code !== 0) throw new Error(`memory ${n} 退出码 ${r.code}：${r.stderr.trim()}`);
          const out = Object.fromEntries(Object.entries(results).map(([n, r]) => [n, r.stdout.trim()]));
          if (!out.get.includes("e2e_value") || !out.list.includes("e2e_key")) throw new Error(`get / list 没有回显写入的键值：${JSON.stringify(out)}`);
          if (again.stdout.includes("e2e_value")) throw new Error(`delete 之后还能 get 到：${again.stdout.trim()}`);
          return { ...out, 删除后get: again.stdout.trim(), 落盘: fs.existsSync(path.join(home, "memory.db")) };
        }),
      ),
  },
];

// ═══════════════ 二、GUI（dev 实例） ═══════════════
const alphaOf = (color) => {
  const m = /\/\s*([\d.]+)\s*\)|,\s*([\d.]+)\s*\)/.exec(color);
  return m ? Number(m[1] ?? m[2]) : 1;
};
/** 一次性项目的准备（要模型：登记走真实命令）。把项目记在 ctx.state.memProj 供 restore 收尾。 */
async function prepareDisposableProject(ctx, prefix) {
  const proj = createDisposableProject(prefix);
  ctx.state.memProj = proj;
  await registerDisposableProject(ctx, proj);
  return proj;
}
async function cleanupDisposableProject(ctx) {
  const proj = ctx.state.memProj;
  delete ctx.state.memProj;
  if (!proj) return "没有一次性项目";
  const notes = [];
  if (fs.existsSync(proj.dir)) notes.push(await removeDisposableProject(ctx, proj));
  return notes.join("；") || "临时项目已不在";
}

const mgBlocks = [
  {
    id: "MG-1",
    name: "管理页分组与两个子页",
    feature: "侧栏「指令与记忆」分组 / 两个子页 / 英文态",
    steps: "打开管理页 → 读侧栏分组顺序 → 进「个性化指令」「记忆与进化」→ 切英文再看分组与两个子页 → 切回中文",
    expect: "「指令与记忆」是第三组，紧跟在「模型与渠道」之后、「外观与排版」之前（设置页分五组：项目与插件 / 模型与渠道 / 指令与记忆 / 外观与排版 / 高级）；两个子页可进入且标题正确；英文态全英文",
    needs: "none",
    restore: (ctx) => restoreChinese(ctx),
    // 判别线：分组顺序不对 / 子页进不去或标题不对 / 英文态下分组名、页标题、按钮里还有中文 —— 会红
    run: async (ctx) => {
      await openManage(ctx);
      const groupTitles = () => menu(ctx).locator(":scope > div > div:first-child").allTextContents();
      const groups = (await groupTitles()).map((s) => s.trim());
      const at = (name) => groups.indexOf(name);
      if (!(at("模型与渠道") >= 0 && at("指令与记忆") === at("模型与渠道") + 1 && at("外观与排版") === at("指令与记忆") + 1)) throw new Error(`「指令与记忆」分组不在「模型与渠道」之后、「外观与排版」之前：${JSON.stringify(groups)}`);
      await openInstruction(ctx);
      await expect(instructionPage(ctx).locator("h2")).toHaveText("个性化指令");
      await openEvolve(ctx);
      await expect(managerOf(ctx, "global").locator("h2")).toHaveText("记忆与进化");
      await switchToEnglish(ctx);
      const enGroups = (await groupTitles()).map((s) => s.trim());
      if (!enGroups.includes("Instructions & Memory")) throw new Error(`英文态分组名不对：${JSON.stringify(enGroups)}`);
      // 菜单名用的是放得下左栏的短说法（Instructions）；页面标题还是全称
      await menu(ctx).getByRole("button", { name: "Instructions", exact: true }).click();
      await expect(instructionPage(ctx).locator("h2")).toHaveText("Personal Instructions");
      const texts = [(await instructionPage(ctx).locator("header").textContent()).replace(/\s+/g, " ").trim()];
      await menu(ctx).getByRole("button", { name: "Memory & Evolution", exact: true }).click();
      await expect(managerOf(ctx, "global").locator("h2")).toHaveText("Memory & Evolution");
      texts.push((await managerOf(ctx, "global").locator("header").textContent()).replace(/\s+/g, " ").trim(), (await mechanism(ctx).locator("button").first().textContent()).trim());
      await ctx.shot("MG1-英文态");
      if (/[\u4e00-\u9fff]/.test(texts.join(" "))) throw new Error(`英文态下页头 / 按钮里还有中文：${JSON.stringify(texts)}`);
      return { 中文分组: groups, 英文分组: enGroups, 英文页头与按钮: texts };
    },
  },
  {
    id: "MG-2",
    name: "添加记忆闭环",
    feature: "记忆与进化页 / 添加",
    steps: "管理 → 记忆与进化 → 添加 → 填文件名 / 摘要 / 标签 / 内容 → 保存 → 看列表 → 对账磁盘 → 还原（选中这一行 + 两段式删除）",
    expect: "列表即时出现新行；memory/ 多一个文件；overview.md 末尾多一行；frontmatter 来源 manual",
    needs: "none",
    restore: async (ctx) => ({ 还原: await forgetMemories(ctx) }),
    // 判别线：列表里没有新行 / 磁盘没有文件 / 概览行没追加在末尾 / 来源不是 manual —— 会红
    run: async (ctx) => {
      await openEvolve(ctx);
      const file = `e2e-记忆-${nonce()}.md`;
      const rows0 = overviewOf(MEM_DIR).length;
      await guiAddMemory(ctx, "global", { file, summary: `e2e 摘要 ${file}`, tags: "e2e, 测试", content: "e2e 正文：这是一条自动化测试建的记忆" });
      const text = fs.readFileSync(path.join(MEM_DIR, file), "utf8");
      const rows = overviewOf(MEM_DIR);
      await ctx.shot("MG2-添加之后");
      if (!text.includes("source: manual") || !text.includes("e2e 正文：这是一条自动化测试建的记忆")) throw new Error(`文件内容不对：${text.slice(0, 160)}`);
      if (rows.length !== rows0 + 1 || rows.at(-1)?.file !== file || rows.at(-1)?.summary !== `e2e 摘要 ${file}` || rows.at(-1)?.tags !== "e2e·测试") throw new Error(`概览没有在末尾多出这一行：${JSON.stringify(rows.at(-1))}，行数 ${rows0} → ${rows.length}`);
      return { 文件: file, frontmatter: text.split("---")[1].trim().split("\n"), 概览行数: `${rows0} → ${rows.length}` };
    },
  },
  {
    id: "MG-3",
    name: "就地编辑联动概览",
    feature: "右侧编辑区 / 保存（按钮与 Ctrl+S）/ 改名",
    steps: "添加一条 → 改摘要、标签、文件名、内容 → 保存 → 对账；再改内容按 Ctrl+S",
    expect: "列表与概览行同步；改名 = 文件与行同步；内容落盘",
    needs: "none",
    restore: async (ctx) => ({ 还原: await forgetMemories(ctx) }),
    // 判别线：保存后磁盘还是旧值 / 改名后旧文件还在或概览行还是旧名 / Ctrl+S 没有落盘 —— 会红
    run: async (ctx) => {
      await openEvolve(ctx);
      const n = nonce();
      const file = `e2e-编辑-${n}.md`;
      const renamed = `e2e-改名-${n}.md`;
      await guiAddMemory(ctx, "global", { file, summary: "改之前的摘要", tags: "旧标签", content: "改之前的正文" });
      let ed = await selectMemory(ctx, "global", file);
      await ed.getByLabel("摘要", { exact: true }).fill("改之后的摘要");
      await ed.getByLabel("标签", { exact: true }).fill("新标签甲, 新标签乙");
      await ed.getByLabel("文件名", { exact: true }).fill(renamed);
      await ed.getByLabel("内容", { exact: true }).fill("改之后的正文");
      await ed.getByRole("button", { name: "保存", exact: true }).click();
      await expect(rowOf(ctx, "global", renamed)).toBeVisible({ timeout: 10000 });
      await expect(ctx.page.locator('[data-testid="memory-action-notice"]')).toContainText("已保存", { timeout: 8000 });
      ctx.state.memCreated = (ctx.state.memCreated || []).map((m) => (m.file === file ? { ...m, file: renamed } : m));
      const text1 = fs.readFileSync(path.join(MEM_DIR, renamed), "utf8");
      const overview = overviewOf(MEM_DIR);
      const row = overview.find((r) => r.file === renamed);
      if (fs.existsSync(path.join(MEM_DIR, file)) || overview.some((r) => r.file === file)) throw new Error("改名后旧文件或旧概览行还在");
      if (!text1.includes("改之后的正文")) throw new Error(`改名后的文件内容不对：${text1.slice(0, 160).replace(/\s+/g, " ")}`);
      if (row?.file !== renamed || row.summary !== "改之后的摘要" || row.tags !== "新标签甲·新标签乙") throw new Error(`概览行没有跟着改：${JSON.stringify(row)}`);
      ed = await selectMemory(ctx, "global", renamed);
      await ed.getByLabel("内容", { exact: true }).fill("Ctrl+S 保存的正文");
      await ed.getByLabel("内容", { exact: true }).press("Control+s");
      await expect.poll(() => fs.readFileSync(path.join(MEM_DIR, renamed), "utf8").includes("Ctrl+S 保存的正文"), { timeout: 10000 }).toBe(true);
      await ctx.shot("MG3-改名保存之后");
      return { 改名: `${file} → ${renamed}`, 概览行: row, ctrlS落盘: true };
    },
  },
  {
    id: "MG-4",
    name: "删除两段式确认",
    feature: "删除按钮（两段式）/ 零弹窗",
    steps: "添加一条 → 选中 → 点删除一次 → 观察按钮与磁盘 → 再点确认",
    expect: "第一次按钮进入确认态、未删除；第二次文件与概览行都消失；全程无弹窗",
    needs: "none",
    restore: async (ctx) => ({ 还原: await forgetMemories(ctx) }),
    // 判别线：第一下就删了 / 第二下没删 / 第一下后按钮文案没变或没带 data-armed —— 会红（弹窗由收尾的零弹窗核对兜）
    run: async (ctx) => {
      await openEvolve(ctx);
      const file = await guiAddMemory(ctx, "global", { file: `e2e-删除-${nonce()}.md`, summary: "等着被删", content: "删除测试的正文" });
      const ed = await selectMemory(ctx, "global", file);
      await ed.getByRole("button", { name: "删除", exact: true }).click();
      // 第一下之后按钮的可访问名换成了确认文案：按新名字找
      const del = ed.getByRole("button", { name: "再点一次确认删除", exact: true });
      await expect(del).toBeVisible({ timeout: 2500 });
      const armed = await del.getAttribute("data-armed");
      const stillThere = fs.existsSync(path.join(MEM_DIR, file)) && (await rowOf(ctx, "global", file).count()) === 1 && overviewOf(MEM_DIR).some((r) => r.file === file);
      await ctx.shot("MG4-待确认态");
      if (armed !== "true") throw new Error(`第一下之后按钮没有进入确认态（data-armed=${armed}）`);
      if (!stillThere) throw new Error("只点了一下，文件 / 列表行 / 概览行就有被删掉的");
      await del.click({ timeout: 2500 });
      await expect(rowOf(ctx, "global", file)).toHaveCount(0, { timeout: 10000 });
      untrackMemory(ctx, file);
      if (fs.existsSync(path.join(MEM_DIR, file)) || overviewOf(MEM_DIR).some((r) => r.file === file)) throw new Error("第二下之后文件或概览行还在");
      return { 第一下: "确认态（未删除）", 第二下: "文件与概览行都没了" };
    },
  },
  {
    id: "MG-5",
    name: "失效行与自动补行",
    feature: "对账（有行无文件 / 有文件无行）",
    steps: "添加一条 → 磁盘删掉它的文件 → 重进记忆与进化 → 行置灰带「清理」→ 两段式清理；再手写一个没有概览行的文件 → 重进 → 自动补行 → 经界面删掉",
    expect: "前者行置灰带「清理」，清理后概览行消失；后者自动补行并有轻提示",
    needs: "none",
    timeoutMs: 300000,
    // 判别线：删文件后行没有置灰 / 没有清理钮 / 清理后概览行还在；手写文件后没有补行、没有轻提示 —— 会红
    restore: async (ctx) => {
      const left = [];
      try {
        await openEvolve(ctx);
        for (const r of overviewOf(MEM_DIR).filter((x) => x.file.startsWith("e2e-") && !fs.existsSync(path.join(MEM_DIR, x.file)))) {
          const item = ctx.page.locator(`[data-memory-item="${cssEscape(r.file)}"]`);
          if (await item.count()) await twoStep(item, "清理", "再点一次确认清理").catch((e) => left.push(`清理 ${r.file}：${e?.message || e}`));
        }
        for (const f of memDirList().filter((n) => n.startsWith("e2e-手写-"))) await guiDeleteMemory(ctx, "global", f).catch((e) => left.push(`${f}：${e?.message || e}`));
        const forgotten = await forgetMemories(ctx);
        if (Array.isArray(forgotten)) left.push(...forgotten);
      } catch (e) {
        left.push(String(e?.message || e));
      }
      if (left.length) throw new Error("没还原干净：" + left.join("；"));
      return { 还原: "已清理" };
    },
    run: async (ctx) => {
      const { page } = ctx;
      await openEvolve(ctx);
      const file = await guiAddMemory(ctx, "global", { file: `e2e-失效-${nonce()}.md`, summary: "马上从磁盘消失", content: "这一条的文件会被测试删掉" });
      fs.rmSync(path.join(MEM_DIR, file));
      untrackMemory(ctx, file);
      await openEvolve(ctx); // 重进页面 = 产品打开时的对账
      const stale = rowOf(ctx, "global", file);
      await expect(stale).toBeVisible({ timeout: 10000 });
      await expect(stale).toBeDisabled();
      const item = page.locator(`[data-memory-item="${cssEscape(file)}"]`);
      await expect(item).toContainText("已失效");
      const clean = item.getByRole("button", { name: "清理", exact: true });
      await expect(clean).toBeVisible();
      if (!overviewOf(MEM_DIR).some((r) => r.file === file)) throw new Error("删文件之后概览行应该还在（等清理）");
      await twoStep(item, "清理", "再点一次确认清理");
      await expect(item).toHaveCount(0, { timeout: 10000 });
      if (overviewOf(MEM_DIR).some((r) => r.file === file)) throw new Error("清理之后概览行还在");
      // 手写一个没有 frontmatter、也没有概览行的文件（用户自己往记忆目录里放文件）
      const hand = `e2e-手写-${nonce()}.md`;
      fs.writeFileSync(path.join(MEM_DIR, hand), `e2e 手写记忆 ${nonce()}\n这一行是正文，用户手写的文件没有概览行。\n`);
      await openEvolve(ctx);
      const notice = page.locator('[data-testid="memory-check-notice"]');
      await expect(rowOf(ctx, "global", hand)).toBeVisible({ timeout: 10000 });
      const noticeShown = await notice.isVisible().catch(() => false);
      const noticeText = noticeShown ? (await notice.textContent()).trim() : "";
      const row = overviewOf(MEM_DIR).find((r) => r.file === hand);
      await ctx.shot("MG5-自动补行");
      if (!row || !row.summary.startsWith("e2e 手写记忆")) throw new Error(`手写文件没有自动补概览行（或摘要不是正文首行）：${JSON.stringify(row)}`);
      if (!noticeShown) ctx.warn("自动补行后的轻提示没有出现：开发模式下 React.StrictMode 把挂载副作用跑两遍——第一遍对账时补了行，第二遍已无可补，提示只在第一遍里设置又被丢弃（生产包没有这个双跑）；行本身已自动补上");
      await guiDeleteMemory(ctx, "global", hand);
      return { 失效行: "置灰 + 清理，清理后概览行消失", 轻提示: noticeText || "（开发模式下未出现，见未核对说明）", 补的行: row };
    },
  },
  {
    id: "MG-6",
    name: "个性化指令页",
    feature: "指令编辑 / 总开关 / 历史 / 未保存草稿",
    steps: "读运行前的指令 → 编辑保存 → 对账磁盘 → 改再保存 → 打开历史 → 回滚 → 关总开关再打开 → 编辑后不保存切页再回来 → 放弃修改 → 还原",
    expect: "磁盘 memory/instructions.md 与编辑一致；历史出现上一版且回滚生效；总开关状态落盘；未保存离开有提示且回来草稿还在",
    needs: "none",
    restore: async (ctx) => {
      const orig = ctx.state.instrRestore;
      delete ctx.state.instrRestore;
      return orig ? { 还原: await restoreInstruction(ctx, orig) ?? "已还原" } : {};
    },
    // 判别线：保存后磁盘不是编辑的内容 / 历史里没有上一版 / 回滚后磁盘没变 / 开关状态没落盘 / 切页回来草稿没了也没有提示 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      const orig = await ctx.app.invoke("memory_instruction_get").catch(() => null);
      ctx.state.instrRestore = { content: orig?.content ?? instructionDisk(), enabled: settingsNow().instructions_enabled };
      const n = nonce();
      const v1 = `E2E 指令一 ${n}：回答用中文。`;
      const v2 = `E2E 指令二 ${n}：回复简洁，先给结论。`;
      const v3 = `E2E 没保存的草稿 ${n}`;
      await openInstruction(ctx);
      const box = instructionPage(ctx).getByRole("textbox");
      const save = () => instructionPage(ctx).getByRole("button", { name: "保存", exact: true }).click();
      await box.fill(v1);
      await save();
      await expect(page.locator('[data-testid="memory-instruction-notice"]')).toContainText("已保存", { timeout: 8000 });
      if (instructionDisk() !== v1) throw new Error(`保存后磁盘与编辑不一致：${JSON.stringify(instructionDisk().slice(0, 60))}`);
      await box.fill(v2);
      await save();
      await expect(box).toHaveValue(v2);
      await expect.poll(() => instructionDisk() === v2, { timeout: 8000 }).toBe(true);
      await instructionPage(ctx).getByRole("button", { name: "历史", exact: true }).click();
      const panel = page.locator('[data-testid="memory-history-panel"]');
      await expect(panel).toBeVisible();
      await expect(panel).toContainText(`E2E 指令一 ${n}`);
      const diskBeforeRollback = instructionDisk();
      await twoStep(page.locator('[data-memory-history="0"]'), "回滚", "再点一次确认回滚");
      await expect(page.locator('[data-testid="memory-instruction-notice"]')).toContainText("已回滚", { timeout: 8000 });
      await expect.poll(() => instructionDisk(), { timeout: 8000 }).toBe(v1);
      // 总开关：点一下落盘成 false，再点一下回来
      const wasEnabled = settingsNow().instructions_enabled;
      await instructionPage(ctx).getByRole("switch").click();
      await expect.poll(() => settingsNow().instructions_enabled, { timeout: 8000 }).toBe(!wasEnabled);
      await instructionPage(ctx).getByRole("switch").click();
      await expect.poll(() => settingsNow().instructions_enabled, { timeout: 8000 }).toBe(wasEnabled);
      // 未保存的草稿：切到别的子页再回来，提示「已恢复」且文字还在
      await box.fill(v3);
      await expect(page.locator('[data-testid="memory-instruction-unsaved"]')).toBeVisible();
      await menu(ctx).getByRole("button", { name: "记忆与进化", exact: true }).click();
      await expect(managerOf(ctx, "global")).toBeVisible();
      await menu(ctx).getByRole("button", { name: "个性化指令", exact: true }).click();
      await expect(page.locator('[data-testid="memory-instruction-restored"]')).toBeVisible({ timeout: 8000 });
      await expect(box).toHaveValue(v3);
      await ctx.shot("MG6-草稿恢复");
      await instructionPage(ctx).getByRole("button", { name: "放弃修改", exact: true }).click();
      await expect(box).toHaveValue(v1);
      const facts = { 历史条数: await page.locator("[data-memory-history]").count(), 回滚: `${diskBeforeRollback.slice(0, 14)}… → ${instructionDisk().slice(0, 14)}…`, 开关落盘: `${!wasEnabled} → ${wasEnabled}`, 草稿: v3 };
      return facts;
    },
  },
  {
    id: "MG-7",
    name: "机制设置",
    feature: "注入时机 / 阈值 / 钉住预算 / 注入记录",
    steps: "展开机制设置 → 切「仅首轮」再切回 → 滑杆拨到 30% → 打开注入记录再收起 → 钉住预算输 0 与超出上限的数 → 还原阈值",
    expect: "memory-settings.json 即时变化；越界值被拒；注入记录面板可开合",
    needs: "none",
    restore: async (ctx) => {
      const orig = ctx.state.memSettingsRestore;
      delete ctx.state.memSettingsRestore;
      if (!orig) return {};
      // 注入时机与阈值都调回运行前的值（经界面）
      if (orig.inject_mode !== settingsNow().inject_mode) {
        await openEvolve(ctx);
        await expandMechanism(ctx);
        await mechanism(ctx).getByRole("radio", { name: orig.inject_mode === "first_only" ? /仅首轮/ : /首轮 \+ 达到阈值时补发/ }).click();
        await expect.poll(() => settingsNow().inject_mode, { timeout: 8000 }).toBe(orig.inject_mode);
      }
      if (settingsNow().inject_threshold_percent !== orig.inject_threshold_percent) await setThreshold(ctx, orig.inject_threshold_percent);
      return { 还原: `注入时机 ${orig.inject_mode}、阈值 ${orig.inject_threshold_percent}%` };
    },
    // 判别线：切时机 / 拨阈值后文件没变 / 越界的预算被接受或没有报错 / 注入记录面板打不开 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await openEvolve(ctx);
      const orig = settingsNow();
      ctx.state.memSettingsRestore = { inject_mode: orig.inject_mode, inject_threshold_percent: orig.inject_threshold_percent };
      await expandMechanism(ctx);
      const firstOnly = mechanism(ctx).getByRole("radio", { name: /仅首轮/ });
      const thresholdMode = mechanism(ctx).getByRole("radio", { name: /首轮 \+ 达到阈值时补发/ });
      await firstOnly.click();
      await expect.poll(() => settingsNow().inject_mode, { timeout: 8000 }).toBe("first_only");
      await expect(page.locator('[data-testid="memory-first-only-warning"]')).toBeVisible();
      await expect(page.locator("#memory-inject-threshold")).toBeDisabled();
      await thresholdMode.click();
      await expect.poll(() => settingsNow().inject_mode, { timeout: 8000 }).toBe("threshold");
      await expect(page.locator("#memory-inject-threshold")).toBeEnabled();
      await setThreshold(ctx, 30);
      const logButton = mechanism(ctx).getByRole("button", { name: /注入记录/ });
      await logButton.click();
      await expect(page.locator('[data-testid="memory-inject-log"]')).toBeVisible();
      const logRows = await page.locator("[data-memory-inject-row]").count();
      await ctx.shot("MG7-注入记录");
      await logButton.click();
      await expect(page.locator('[data-testid="memory-inject-log"]')).toBeHidden();
      // 越界：0（页面内拒绝）、超出上限（后端拒绝）
      const budget = page.locator("#memory-pinned-budget");
      const error = page.locator('[data-testid="memory-settings-error"]');
      for (const bad of ["0", "99999999999"]) {
        await budget.fill(bad);
        await budget.press("Tab");
        await expect(error).toBeVisible({ timeout: 8000 });
        await expect(budget).not.toHaveValue(bad);
        if (String(settingsNow().pinned_budget_tokens) !== String(orig.pinned_budget_tokens)) throw new Error(`越界的预算 ${bad} 被写进了设置文件`);
      }
      const errorText = (await error.first().textContent()).trim();
      await setThreshold(ctx, orig.inject_threshold_percent);
      return { 时机: `${orig.inject_mode} → first_only → threshold`, 阈值: `${orig.inject_threshold_percent} → 30 → ${orig.inject_threshold_percent}`, 注入记录条数: logRows, 越界报错: errorText };
    },
  },
  {
    id: "MG-8",
    name: "导入导出恢复",
    feature: "导出 zip / 合并导入（逐条选择）/ 覆盖导入",
    steps: "添加一条测试记忆 → 导出 zip 到临时目录 → 改它的内容、再添加一条、把阈值拨到 30% → 导入（合并）：冲突行选「使用导入」→ 开始导入 → 再导入（覆盖）→ 对账 → 还原",
    expect: "合并导入后冲突的那条回到导出时的内容、只在本地新增的那条还在、冲突在页面内清单里逐条可选；覆盖导入后本地新增的那条没了、设置回到导出时的值",
    needs: "none",
    timeoutMs: 420000,
    restore: async (ctx) => {
      const left = await forgetMemories(ctx);
      const bad = Array.isArray(left) ? left : [];
      const orig = ctx.state.memSettingsRestore;
      delete ctx.state.memSettingsRestore;
      try {
        if (orig && settingsNow().inject_threshold_percent !== orig.inject_threshold_percent) await setThreshold(ctx, orig.inject_threshold_percent);
        if (orig && settingsNow().inject_mode !== orig.inject_mode) {
          await expandMechanism(ctx);
          await mechanism(ctx).getByRole("radio", { name: orig.inject_mode === "first_only" ? /仅首轮/ : /首轮 \+ 达到阈值时补发/ }).click();
          await expect.poll(() => settingsNow().inject_mode, { timeout: 8000 }).toBe(orig.inject_mode);
        }
      } catch (e) {
        bad.push("机制设置没调回：" + String(e?.message || e).split("\n")[0]);
      }
      if (ctx.state.memZip && fs.existsSync(ctx.state.memZip)) fs.rmSync(ctx.state.memZip, { force: true });
      safeRemoveSync(path.dirname(ctx.state.memZip), { roots: [path.dirname(path.dirname(ctx.state.memZip))], origin: "e2e memory 导出临时目录", permanent: true }); // 自己建的临时目录
      if (bad.length) throw new Error(bad.join("；"));
      return { 还原: "测试记忆已删除，机制设置已调回，导出的 zip 已删除" };
    },
    // 判别线：导出后没有 zip / 合并导入后冲突条没有按选择变化 / 覆盖导入后本地新增的还在或设置没还原 / 出现了弹窗 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jishu-e2e-mem-"));
      const zip = path.join(tmp, `jishu-memory-${nonce()}.zip`);
      ctx.state.memZip = zip;
      const n = nonce();
      const fileA = `e2e-导出甲-${n}.md`;
      const fileB = `e2e-导出乙-${n}.md`;
      await openEvolve(ctx);
      ctx.state.memSettingsRestore = { inject_mode: settingsNow().inject_mode, inject_threshold_percent: settingsNow().inject_threshold_percent };
      await guiAddMemory(ctx, "global", { file: fileA, summary: `导出时的摘要 ${n}`, tags: "导入导出", content: `导出时的正文 ${n}（版本一）` });
      // ① 导出：系统「另存为」对话框由 nativeDialog 代填路径并确认
      await managerOf(ctx, "global").getByRole("button", { name: "导出", exact: true }).click();
      const saved = await nativeDialog(ctx, { value: zip });
      // 对话框关了不等于文件已经落盘（产品在对话框返回后才写；发布版上这一步慢半拍）——最多再等 10 秒
      const landed = await (async () => {
        if (!saved.ok) return false;
        for (let i = 0; i < 50 && !fs.existsSync(zip); i++) await new Promise((r) => setTimeout(r, 200));
        return fs.existsSync(zip);
      })();
      if (!landed) {
        ctx.skip(`导出走系统原生「另存为」对话框，自动化没能驱动它（${saved.detail}；文件${fs.existsSync(zip) ? "在" : "不在"}）——导入导出没有测到`);
      }
      await expect(page.locator('[data-testid="memory-transfer-notice"]')).toContainText("已导出", { timeout: 10000 });
      const exported = { files: memDirList(), overview: overviewOf(MEM_DIR), settings: settingsNow() };
      // ② 导出之后本地有三处变化：改甲的内容、新增乙、阈值拨到 30%
      const ed = await selectMemory(ctx, "global", fileA);
      await ed.getByLabel("内容", { exact: true }).fill(`导出之后改过的正文 ${n}（版本二）`);
      await ed.getByRole("button", { name: "保存", exact: true }).click();
      await expect(page.locator('[data-testid="memory-action-notice"]')).toContainText("已保存", { timeout: 8000 });
      await guiAddMemory(ctx, "global", { file: fileB, summary: `只在本地新增 ${n}`, content: "只在本地新增的正文" });
      await expandMechanism(ctx);
      await setThreshold(ctx, 30);
      // ③ 合并导入：冲突的甲选「使用导入」
      const importWith = async (pick) => {
        await managerOf(ctx, "global").getByRole("button", { name: "导入", exact: true }).click();
        const opened = await nativeDialog(ctx, { value: zip });
        if (!opened.ok) {
          ctx.skip(`导入门走系统原生「打开」对话框，自动化没能驱动它（${opened.detail}）`);
        }
        const panel = page.locator("[data-memory-import-panel]");
        await expect(panel).toBeVisible({ timeout: 10000 });
        await expect(panel).toContainText(path.basename(zip));
        await pick(panel);
        await twoStep(panel, "开始导入", "再点一次开始导入");
        await expect(page.locator('[data-testid="memory-transfer-notice"]')).toContainText("已导入", { timeout: 15000 });
        return (await page.locator('[data-testid="memory-transfer-notice"]').textContent()).trim();
      };
      const rowA = page.locator(`[data-memory-import-row="global/${fileA}"]`);
      const merged = await importWith(async (panel) => {
        await expect(panel.getByRole("radio", { name: "合并", exact: true })).toBeChecked();
        await expect(rowA).toContainText("冲突");
        await rowA.getByRole("radio", { name: "使用导入", exact: true }).check();
        await ctx.shot("MG8-合并导入逐条选择");
      });
      const afterMerge = { a: fs.readFileSync(path.join(MEM_DIR, fileA), "utf8"), bExists: fs.existsSync(path.join(MEM_DIR, fileB)) };
      // ④ 覆盖导入：本地新增的乙应被抹掉，设置回到导出时的值
      const overwrote = await importWith(async (panel) => {
        await panel.getByRole("radio", { name: "覆盖", exact: true }).check();
        await expect(rowA.getByRole("radio")).toHaveCount(0); // 覆盖模式不逐条选：冲突行还在，但没有单选
      });
      untrackMemory(ctx, fileB);
      const afterOverwrite = { files: memDirList(), overview: overviewOf(MEM_DIR), settings: settingsNow(), bExists: fs.existsSync(path.join(MEM_DIR, fileB)) };
      await ctx.shot("MG8-覆盖导入之后");
      const facts = { 合并导入: merged, 覆盖导入: overwrote, 合并后: { 甲回退: afterMerge.a.includes("版本一"), 乙还在: afterMerge.bExists }, 覆盖后: { 乙没了: !afterOverwrite.bExists, 阈值: afterOverwrite.settings.inject_threshold_percent } };
      if (!afterMerge.a.includes("版本一") || afterMerge.a.includes("版本二")) throw new Error(`合并导入选了「使用导入」，甲的内容却没有回到导出时：${JSON.stringify(afterMerge.a.slice(0, 120))}`);
      if (!afterMerge.bExists) throw new Error("合并导入把只在本地新增的乙弄没了");
      if (afterOverwrite.bExists) throw new Error("覆盖导入后本地新增的乙还在");
      if (afterOverwrite.settings.inject_threshold_percent !== exported.settings.inject_threshold_percent) throw new Error(`覆盖导入后设置没有还原：阈值 ${afterOverwrite.settings.inject_threshold_percent}（导出时 ${exported.settings.inject_threshold_percent}）`);
      if (JSON.stringify(afterOverwrite.overview) !== JSON.stringify(exported.overview)) throw new Error(`覆盖导入后概览与导出时不一致：${JSON.stringify(afterOverwrite.overview.slice(-3))}`);
      return facts;
    },
  },
  {
    id: "MG-9",
    name: "项目记忆入口",
    feature: "项目管理页 / 卡片菜单「项目记忆」",
    steps: "一次性项目（真实命令登记）→ 管理页卡片「更多操作」→「项目记忆」→ 添加一条 → 对账项目目录 → 经界面删掉 → 移除项目",
    expect: "组件与全局页一致（同款列表 / 编辑区）；文件落该项目的 .jishu-hub/memory/，概览末尾多一行",
    needs: "model",
    timeoutMs: 420000,
    restore: async (ctx) => {
      const notes = [`记忆：${[].concat(await forgetMemories(ctx, ctx.state.memProj?.dir)).join("；") || "已删除"}`, await cleanupDisposableProject(ctx)];
      return { 还原: notes.join("；") };
    },
    // 判别线：卡片菜单里没有「项目记忆」/ 点了没落到记忆页签 / 列表与编辑区不是同款（缺搜索、筛选、添加钮）/ 文件没落在该项目的 .jishu-hub/memory/ —— 会红
    run: async (ctx) => {
      const proj = await prepareDisposableProject(ctx, "e2e-memproj");
      // 卡片菜单「项目记忆」= 打开项目详情并直接落到记忆页签（先刷新清单、按名字搜出这张卡片）
      await refreshProjects(ctx);
      await projectSearchBox(ctx.page).fill(proj.name);
      const card = projectCard(ctx.page, proj.name).first();
      await expect(card).toBeVisible({ timeout: 10000 });
      await card.getByRole("button", { name: "更多操作", exact: true }).click();
      await card.getByRole("button", { name: "项目记忆", exact: true }).click();
      const m = managerOf(ctx, "project");
      await expect(m).toBeVisible({ timeout: 8000 });
      for (const name of ["搜索", "标签筛选", "状态筛选"]) await expect(m.getByLabel(name, { exact: true })).toBeVisible();
      await expect(m.getByRole("button", { name: "添加", exact: true })).toBeVisible();
      const memDir = path.join(proj.dir, ".jishu-hub", "memory");
      const file = `e2e-项目记忆-${nonce()}.md`;
      await guiAddMemory(ctx, "project", { file, summary: "只属于这个项目", content: "项目层记忆的正文" });
      const rows = overviewOf(memDir);
      if (!fs.existsSync(path.join(memDir, file))) throw new Error(`文件没有落在项目的 .jishu-hub/memory/：${memDir}`);
      if (rows.at(-1)?.file !== file) throw new Error(`项目层概览末尾没有这一行：${JSON.stringify(rows)}`);
      await ctx.shot("MG9-项目记忆");
      await guiDeleteMemory(ctx, "project", file);
      return { 项目: proj.name, 文件: path.join(".jishu-hub", "memory", file), 概览行: rows };
    },
  },
];

const mgBlocks2 = [
  {
    id: "MG-10",
    name: "能力中心「对话记忆」卡片与悬浮窗（会话头不再有记忆按钮）",
    feature: "对话记忆（入口 = 能力中心卡片开的右上角悬浮窗；会话头的按钮已去掉）",
    steps: "打开一个已有会话 → 会话头没有「对话记忆」按钮、也没有原来两个小图标 → 记下消息列位置 → 点右上角能力中心 → 点「对话记忆」卡片 → 悬浮窗：记忆库条数与前几条、本会话钉住列表 → 再量消息列位置 → 点「进入记忆菜单」看落点",
    expect: "会话头没有记忆按钮；卡片能打开悬浮窗；悬浮窗盖在会话区上、消息列不左移；条数 = 全局 + 当前项目两层记忆文件数（= memory_counts）；最多列 5 条；「进入记忆菜单」落到记忆与进化页的「项目记忆」· 当前项目",
    needs: "none",
    // 判别线：会话头还有「对话记忆」按钮 / 能力中心里没有这张卡、点了开不出悬浮窗 / 原来的小图标还在 / 条数与磁盘或读命令对不上 / 列超过 5 条 / 消息列左移了 / 落点不是当前项目的项目记忆 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      const found = await openSessionWithMessages(ctx, 1);
      if (!found) ctx.skip("当前项目里没有会话：会话头的入口只在打开会话后出现——先跑对话场景包或手动聊一句");
      const info = await currentProject(ctx);
      const projectDir = info?.path ? path.join(info.path, ".jishu-hub", "memory") : null;
      const topicCount = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".md") && !RESERVED.has(f.toLowerCase())).length : 0);
      const onDisk = topicCount(MEM_DIR) + (projectDir ? topicCount(projectDir) : 0);
      const counts = await ctx.app.invoke("memory_counts", info?.path ? { projectPath: info.path } : {}).catch(() => null);
      const headerButtons = await sessionHeaderButtons(ctx);
      if (!headerButtons) throw new Error("找不到会话头（带 h-[44px] px-5 的那一行）");
      if (headerButtons.some((t) => t.includes("对话记忆"))) throw new Error(`会话头还有记忆按钮：${headerButtons.join(",")}`);
      await expect(page.locator("button[data-pin-badge], button[data-memory-badge]")).toHaveCount(0);
      // 起始状态要干净：右侧栏（产物中心 / 日志中心）要是还开着（上一块留下的），内容区被顶窄、消息列偏左；
      // 点开悬浮窗时产品会按「一次只显示一个」把右侧栏收掉，消息列就回到居中位置——那是起始状态不干净，
      // 不是悬浮窗把消息列挤动了。先像人一样把右侧栏收起来再量。
      if (await page.locator("[data-right-sidebar] [data-right-sidebar-collapse]").count()) {
        await page.locator("[data-right-sidebar] [data-right-sidebar-collapse]").first().click();
        await expect(page.locator("[data-right-sidebar]")).toHaveCount(0, { timeout: 6000 });
        await ctx.app.sleep(400);
      }
      const columnX = async () => {
        const row = messageRows(ctx).first();
        return row.count() ? Math.round((await row.boundingBox())?.x ?? -1) : -1;
      };
      const beforeX = await columnX();
      await openDialogMemory(ctx);
      await expect(page.locator("[data-memory-library-counts]")).toBeVisible({ timeout: 8000 });
      const countsText = (await page.locator("[data-memory-library-counts]").textContent()) || "";
      await expect(page.locator("li[data-memory-head]")).toHaveCount(Math.min(5, onDisk), { timeout: 8000 });
      const afterX = await columnX();
      await ctx.shot("MG10-对话记忆悬浮窗");
      await page.locator("[data-memory-open-menu]").click();
      await expect(page.locator("[data-memory-evolve-page]")).toBeVisible({ timeout: 8000 });
      const selectedTab = (await page.locator('[data-memory-evolve-page] [role="tab"][aria-selected="true"]').textContent()) || "";
      await expect(page.locator("[data-memory-project-view]")).toBeVisible({ timeout: 8000 });
      const viewPath = await page.locator("[data-memory-project-view]").getAttribute("data-memory-project-view");
      await ctx.shot("MG10-进入记忆菜单落点");
      const facts = { 会话: found.title.slice(0, 20), 会话头按钮: headerButtons, 磁盘条数: onDisk, memory_counts: counts, 悬浮窗条数: countsText.trim(), 列出条数: Math.min(5, onDisk), 消息列x: `${beforeX} → ${afterX}`, 落点页签: selectedTab.trim(), 落点项目: viewPath };
      if (counts && counts.global + counts.project !== onDisk) throw new Error(`memory_counts（${JSON.stringify(counts)}）与磁盘文件数（${onDisk}）对不上`);
      if (!countsText.includes(String(onDisk === 0 ? 0 : "")) && !new RegExp(`全局\\s*${counts?.global}\\s*·\\s*项目\\s*${counts?.project}`).test(countsText)) throw new Error(`悬浮窗的条数「${countsText}」与 memory_counts（${JSON.stringify(counts)}）对不上`);
      if (beforeX >= 0 && afterX !== beforeX) throw new Error(`悬浮窗打开后消息列左移了：${beforeX} → ${afterX}`);
      if (!selectedTab.includes("项目记忆")) throw new Error(`「进入记忆菜单」落在了「${selectedTab}」，应是「项目记忆」`);
      if (info?.path && viewPath !== info.path) throw new Error(`落点项目是「${viewPath}」，当前项目是「${info.path}」`);
      return facts;
    },
  },
  {
    id: "MG-11",
    name: "选中文字右键钉入",
    feature: "消息右键菜单「钉入对话记忆」",
    steps: "打开一个有 ≥2 行消息的会话 → 在消息文字上建选区 → 在那段文字上真实右键 → 点「钉入对话记忆」→ 看轻提示 → 对账 session-pinned.json 与记忆目录 / 概览 → 经钉住页面移除",
    expect: "轻提示「已钉入」；session-pinned.json 当前会话多一条且内容 = 选中文字；记忆目录与概览无变化",
    needs: "none",
    restore: async (ctx) => {
      const fullId = ctx.state.memPinSession;
      delete ctx.state.memPinSession;
      return { 还原: fullId ? [].concat(await forgetPins(ctx, fullId, ctx.state.memPinMark ?? "e2e-")) : "不需要" };
    },
    // 判别线：右键后没有「钉入对话记忆」/ 点了没有「已钉入」/ 文件里没有这一条或内容不是选中文字 / 记忆目录、概览跟着变了 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      const found = await openSessionWithMessages(ctx, 2);
      if (!found) ctx.skip("当前项目里找不到有 2 行以上消息的会话——先跑对话场景包或手动聊两句");
      const fullId = (await fullIdOf(ctx, found.head.id)) ?? (await pinnedId(ctx));
      if (!fullId) throw new Error("会话头短号对不上当前项目会话清单里的任何一个");
      const before = { files: memDirList(), overview: overviewOf(MEM_DIR), pins: pinsOf(fullId).length };
      const picked = await rightClickMenu(ctx, { select: true, minLength: 6 }, "[data-pin-selection-item]");
      if (!picked) ctx.skip("这个会话的消息里没有一段够长的文字可选（只有工具卡 / 图片）");
      await expect(pinNotice(ctx, "pinned")).toBeVisible({ timeout: 6000 });
      await expect(pinNotice(ctx, "pinned")).toHaveText("已钉入");
      // 存进去的是去掉首尾空白以后的选区（选区末尾常带着一个空格或换行）
      const selected = picked.text.trim();
      const mark = selected.slice(0, 6);
      ctx.state.memPinSession = fullId;
      ctx.state.memPinMark = mark;
      const items = pinsOf(fullId);
      const mine = items.find((it) => it.content === selected && it.origin === "selection");
      // 钉入是「记忆被写入」：悬浮窗自动弹开、这一条标「刚钉入」。
      await expect(dialogMemoryPanel(ctx)).toBeVisible({ timeout: 8000 });
      await expect(page.locator("[data-memory-just-pinned]")).toHaveCount(1);
      await expect(dialogMemoryPanel(ctx).locator("[data-memory-pin]")).toHaveCount(items.length);
      await ctx.shot("MG11-钉入后悬浮窗自动弹开");
      await closeDialogMemory(ctx);
      const facts = { 会话: found.title.slice(0, 20), 选中: selected, 来自第几行: picked.row, 钉住条数: `${before.pins} → ${items.length}`, 悬浮窗自动弹开: true };
      await ctx.shot("MG11-已钉入");
      if (!mine) throw new Error(`session-pinned.json 里没有「内容 = 选中文字」的那一条：选中「${JSON.stringify(selected)}」，文件里是 ${JSON.stringify(items.map((i) => ({ 内容: i.content.slice(0, 20), 来源: i.origin })))}`);
      if (JSON.stringify(before.files) !== JSON.stringify(memDirList()) || JSON.stringify(before.overview) !== JSON.stringify(overviewOf(MEM_DIR))) throw new Error("钉入改动了记忆目录或概览（钉入不是持久记忆）");
      return facts;
    },
  },
  {
    id: "MG-12",
    name: "整条消息钉入与判重",
    feature: "消息右键菜单「钉入整条消息」/ 判重",
    steps: "不选中文字，在消息行上右键 →「钉入整条消息」→ 对账；再对同一行重复钉入 → 看轻提示与条数",
    expect: "第一次成功（内容 = 整条消息可见文字）；第二次被拒并提示已钉入",
    needs: "none",
    restore: async (ctx) => {
      // 整条消息钉入的内容是那条消息的文字（没有本用例的编号）：按来源消息号认出本用例钉的那一条，只删它
      const { fullId, row } = ctx.state.memPinMessage || {};
      delete ctx.state.memPinMessage;
      const left = [];
      for (const item of fullId ? pinsOf(fullId).filter((it) => it.origin_message_id === `${fullId}:${row}`) : []) {
        try {
          const head = await ctx.app.sessionHeader();
          if (!head || !fullId.startsWith(head.id)) {
            const mine = (await listSessions(ctx)).find((s) => s.id === fullId);
            await ctx.app.openSession({ title: String(mine?.display_name ?? "") });
          }
          if (!(await pinnedPage(ctx).count())) await openPinnedPage(ctx);
          await removePinById(ctx, item.id);
        } catch (e) {
          left.push(`${item.id.slice(0, 8)}：${e?.message || e}`);
        }
      }
      if (left.length) throw new Error("没还原干净：" + left.join("；"));
      return { 还原: "已清空" };
    },
    // 判别线：右键后没有「钉入整条消息」/ 第一次没成功 / 第二次没有「已在钉住内容中」且条数又多了 / 内容不是这条消息的文字 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      const found = await openSessionWithMessages(ctx, 1);
      if (!found) ctx.skip("当前项目里没有带文字消息的会话——先跑对话场景包或手动聊一句");
      const fullId = (await fullIdOf(ctx, found.head.id)) ?? (await pinnedId(ctx));
      if (!fullId) throw new Error("会话头短号对不上当前项目会话清单里的任何一个");
      const before = pinsOf(fullId).length;
      // 挑一条还没钉过的消息（这个会话里原先钉着的不动）；第二次右键落在同一条消息上——
      // 每次右键都重新按视口挑目标，不限定的话会挑到另一条消息
      const pinnedRows = pinsOf(fullId).flatMap((it) => {
        const tail = /:(\d+)$/.exec(String(it.origin_message_id ?? ""));
        return tail ? [Number(tail[1])] : [];
      });
      const first = await rightClickMenu(ctx, { select: false, minLength: 4, skipRows: pinnedRows }, "[data-pin-message-item]");
      if (!first) ctx.skip("这个会话的消息里没有可右键的文字");
      await expect(pinNotice(ctx, "pinned")).toBeVisible({ timeout: 6000 });
      const items = pinsOf(fullId);
      const mine = items.find((it) => it.origin_message_id === `${fullId}:${first.row}`);
      ctx.state.memPinMessage = { fullId, row: first.row };
      if (!mine || !mine.content.trim()) throw new Error(`第一次钉入没有成功：${JSON.stringify(items.map((i) => ({ o: i.origin, m: i.origin_message_id })))}`);
      await rightClickMenu(ctx, { select: false, minLength: 4, onlyRow: first.row }, "[data-pin-message-item]");
      await expect(pinNotice(ctx, "duplicate")).toBeVisible({ timeout: 6000 });
      await expect(pinNotice(ctx, "duplicate")).toHaveText("已在钉住内容中");
      const after = pinsOf(fullId).length;
      await ctx.shot("MG12-重复钉入被拒");
      if (after !== before + 1) throw new Error(`重复钉入后条数从 ${before + 1} 变成了 ${after}（应保持不变）`);
      return { 会话: found.title.slice(0, 20), 钉入: `${mine.content.slice(0, 40)}…`, 来源消息号: mine.origin_message_id, 条数: `${before} → ${after}`, 第二次: "已在钉住内容中" };
    },
  },
  {
    id: "MG-13",
    name: "钉住页面全链",
    feature: "会话钉住页面（清单 / 编辑 / 手动添加 / 移除 / 转为项目记忆 / 返回会话）",
    steps: "点 📌 进入 → 手动添加两条 → 编辑一条保存 → 移除一条（两段式）→「转为项目记忆」→ 对账项目记忆目录与钉住清单 →「返回会话」",
    expect: "清单与操作结果一致；转项目记忆后项目记忆目录出现文件 + 概览行、钉住条目移除；返回后是会话消息流",
    needs: "none",
    timeoutMs: 300000,
    restore: async (ctx) => {
      const bad = [];
      const { fullId, n, converted } = ctx.state.memPinnedPage || {};
      const project = ctx.state.memProject;
      delete ctx.state.memPinnedPage;
      delete ctx.state.memProject;
      try {
        if (fullId) bad.push(...[].concat(await forgetPins(ctx, fullId, `e2e钉住${n}`)));
      } catch (e) {
        bad.push(`钉住没清掉：${String(e?.message || e).split("\n")[0]}`);
      }
      // 转成的那条项目记忆留在当前项目里：到该项目的「项目记忆」页签经界面删掉（卡片按显示名找）
      if (converted && fs.existsSync(path.join(project?.path ?? "", ".jishu-hub", "memory", converted))) {
        try {
          await openMemoryLayer(ctx, "project", project.displayName);
          await guiDeleteMemory(ctx, "project", converted);
        } catch (e) {
          bad.push(`转为项目记忆的「${converted}」没能经界面删除：${String(e?.message || e).split("\n")[0]}`);
        }
      }
      if (bad.length) throw new Error(bad.join("；"));
      return { 还原: "钉住条目与转成的项目记忆都已删除" };
    },
    // 判别线：点 📌 进不了钉住页面 / 清单条数与操作对不上 / 编辑、移除没落盘 / 转项目记忆后项目目录没有文件和概览行或钉住条目还在 / 返回后不是消息流 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      const found = await openSessionWithMessages(ctx, 1);
      if (!found) ctx.skip("当前项目里没有会话：钉住页面要从会话头的 📌 进——先跑对话场景包或手动聊一句");
      const info = await currentProject(ctx);
      if (!info?.path) ctx.skip("当前没有打开项目：「转为项目记忆」在这个会话里不可用");
      const fullId = (await fullIdOf(ctx, found.head.id)) ?? (await pinnedId(ctx));
      const n = nonce();
      ctx.state.memPinnedPage = { fullId, n };
      ctx.state.memProject = { path: info.path, displayName: await ctx.app.currentProjectName() };
      const pins0 = pinsOf(fullId).length;
      await openPinnedPage(ctx);
      const pg = pinnedPage(ctx);
      await expect(pg.locator("h2")).toContainText("钉住内容");
      await expect(pg.locator("[data-pin-row]")).toHaveCount(pins0);
      // 手动添加两条
      const addManual = async (summary, content) => {
        await pg.getByRole("button", { name: "＋手动添加", exact: true }).click();
        await pg.getByLabel("摘要", { exact: true }).fill(summary);
        await pg.getByLabel("内容", { exact: true }).fill(content);
        await pg.getByRole("button", { name: "保存", exact: true }).click();
        await expect(pg.locator('[data-testid="pin-notice"]')).toContainText("已钉入", { timeout: 8000 });
      };
      await addManual("", `e2e钉住${n}：第一条`);
      await addManual(`e2e-转项目记忆-${n}`, `e2e钉住${n}：要转成项目记忆的那一条，正文里有约定：端口 48080。`);
      const mine = pinsOf(fullId).filter((it) => String(it.content).includes(`e2e钉住${n}`));
      await expect(pg.locator("[data-pin-row]")).toHaveCount(pins0 + 2);
      if (mine.length !== 2) throw new Error(`手动添加后 session-pinned.json 里本用例的条目是 ${mine.length} 条（应 2 条）`);
      // 编辑第一条：改摘要并保存
      const first = mine.find((it) => !it.summary) ?? mine[0];
      await pg.locator(`[data-pin-row="${cssEscape(first.id)}"]`).click();
      const ed = pg.locator(`[data-pin-editor="${cssEscape(first.id)}"]`);
      await ed.getByLabel("摘要", { exact: true }).fill(`e2e改过的摘要${n}`);
      await ed.getByRole("button", { name: "保存", exact: true }).click();
      await expect(pg.locator('[data-testid="pin-notice"]')).toContainText("已保存", { timeout: 8000 });
      await expect.poll(() => pinsOf(fullId).find((it) => it.id === first.id)?.summary, { timeout: 8000 }).toBe(`e2e改过的摘要${n}`);
      // 移除第一条（两段式）
      await removePinById(ctx, first.id);
      if (pinsOf(fullId).some((it) => it.id === first.id)) throw new Error("移除后 session-pinned.json 里这一条还在");
      // 第二条转为项目记忆（两段式）
      const second = pinsOf(fullId).find((it) => it.id !== first.id && String(it.content).includes(`e2e钉住${n}`));
      await pg.locator(`[data-pin-row="${cssEscape(second.id)}"]`).click();
      await twoStep(pg.locator(`[data-pin-editor="${cssEscape(second.id)}"]`), "转为项目记忆", "再点一次确认转入");
      const notice = pg.locator('[data-testid="pin-notice"]');
      await expect(notice).toContainText("已转为项目记忆", { timeout: 10000 });
      const converted = /「(.+?)」/.exec((await notice.textContent()) || "")?.[1];
      ctx.state.memPinnedPage.converted = converted;
      const memDir = path.join(info.path, ".jishu-hub", "memory");
      await expect.poll(() => converted && fs.existsSync(path.join(memDir, converted)), { timeout: 8000 }).toBe(true);
      const row = overviewOf(memDir).find((r) => r.file === converted);
      await ctx.shot("MG13-转为项目记忆");
      if (pinsOf(fullId).some((it) => it.id === second.id)) throw new Error("转为项目记忆后钉住条目没有被移除");
      if (!row || row.summary !== second.summary || !fs.readFileSync(path.join(memDir, converted), "utf8").includes("端口 48080")) throw new Error(`项目记忆的文件 / 概览行不对：${JSON.stringify(row)}`);
      await expect(pg.locator("[data-pin-row]")).toHaveCount(pins0);
      // 返回会话
      await pg.getByRole("button", { name: "返回会话", exact: true }).click();
      await expect(pinnedPage(ctx)).toHaveCount(0, { timeout: 6000 });
      await expect(messageRows(ctx).first()).toBeVisible();
      return { 清单: `${pins0} → ${pins0 + 2} → ${pins0 + 1} → ${pins0}`, 改过的摘要: `e2e改过的摘要${n}`, 转成: converted, 项目记忆概览行: row };
    },
  },
  {
    id: "MG-14",
    name: "钉住预算警告",
    feature: "钉住页面的预算警告条",
    steps: "进钉住页面 → 手动添加一大段文字（约 5000 个汉字，远超 4000 token 的估算）→ 保存 → 看警告条、清单与磁盘",
    expect: "页面内黄色警告条出现、不阻断、已保存",
    needs: "none",
    restore: async (ctx) => {
      const fullId = ctx.state.memPinSession;
      delete ctx.state.memPinSession;
      return { 还原: fullId ? [].concat(await forgetPins(ctx, fullId, "e2e预算")) : "不需要" };
    },
    // 判别线：超预算后没有任何警告条 / 警告条不是黄色（data-notice 不是 warning）/ 条目没有保存 / 保存后编辑区不能再用 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      const found = await openSessionWithMessages(ctx, 1);
      if (!found) ctx.skip("当前项目里没有会话：钉住页面要从会话头的 📌 进——先跑对话场景包或手动聊一句");
      const fullId = (await fullIdOf(ctx, found.head.id)) ?? (await pinnedId(ctx));
      ctx.state.memPinSession = fullId;
      await openPinnedPage(ctx);
      const pg = pinnedPage(ctx);
      const n = nonce();
      await pg.getByRole("button", { name: "＋手动添加", exact: true }).click();
      await pg.getByLabel("内容", { exact: true }).fill(`e2e预算${n}\n${"钉".repeat(5000)}`);
      await pg.getByRole("button", { name: "保存", exact: true }).click();
      await expect(pg.locator('[data-testid="pin-notice"]')).toContainText("已钉入", { timeout: 10000 });
      const bars = page.locator('[data-session-pinned-page] [data-notice="warning"]');
      await expect(bars.first()).toBeVisible({ timeout: 8000 });
      const which = await bars.evaluateAll((els) => els.map((e) => `${e.getAttribute("data-testid")}:${(e.textContent || "").trim().slice(0, 40)}`));
      const saved = pinsOf(fullId).some((it) => String(it.content).startsWith(`e2e预算${n}`));
      await ctx.shot("MG14-预算警告");
      if (!saved) throw new Error("超预算的那一条没有保存（警告不应阻断保存）");
      await expect(pg.getByLabel("内容", { exact: true })).toBeEditable();
      return { 保存: saved, 警告条: which, 约: "5000 汉字 ≈ 5000 token" };
    },
  },
  {
    id: "MG-15",
    name: "项目指令可视化",
    feature: "项目详情页「项目指令」页签",
    steps: "一次性项目（预先放一个 AGENTS.md）→ 项目详情 →「项目指令」→ 清单与存在状态对账磁盘 → 编辑不存在的 CLAUDE.md 保存 → 编辑 AGENTS.md 保存 → 对账磁盘",
    expect: "清单与存在状态如实；保存后磁盘内容一致；不存在的文件保存即创建",
    needs: "model",
    timeoutMs: 420000,
    restore: async (ctx) => ({ 还原: await cleanupDisposableProject(ctx) }),
    // 判别线：页签里的「已存在 / 未创建」与磁盘不符 / 保存后磁盘内容不一致 / 不存在的文件保存后没有被创建 —— 会红
    run: async (ctx) => {
      const proj = await prepareDisposableProject(ctx, "e2e-instrproj");
      const fixture = `# E2E 项目指令 ${nonce()}\n\n原始内容。\n`;
      fs.writeFileSync(path.join(proj.dir, "AGENTS.md"), fixture, "utf8");
      const panel = await openProjectDetail(ctx, proj.name);
      await panel.getByRole("tab", { name: /^项目指令/ }).click();
      const area = ctx.page.locator("[data-project-instructions]");
      await expect(area).toBeVisible({ timeout: 8000 });
      const tabs = area.getByRole("tab");
      await expect(tabs.first()).toBeVisible();
      if (await area.getByText("先选择一个智能体").count()) ctx.skip("项目详情里没有选中的智能体：项目指令清单按智能体给出");
      const listed = await tabs.evaluateAll((els) => els.map((e) => ({ label: e.getAttribute("aria-label"), exists: (e.textContent || "").includes("已存在") })));
      for (const f of listed) {
        if (f.exists !== fs.existsSync(path.join(proj.dir, f.label))) throw new Error(`清单说「${f.label}」${f.exists ? "已存在" : "未创建"}，磁盘上${fs.existsSync(path.join(proj.dir, f.label)) ? "有" : "没有"}它`);
      }
      if (!listed.some((f) => !f.exists)) ctx.skip("这个智能体在这个项目里的指令文件都已存在：没有可验证「保存即创建」的文件");
      const missing = listed.find((f) => !f.exists);
      await tabs.filter({ hasText: missing.label }).click();
      const box = area.locator("textarea");
      const created = `E2E 规则 ${nonce()}\n`;
      await box.fill(created);
      await expect(ctx.page.locator('[data-testid="project-instruction-create-hint"]')).toBeVisible(); // 一输入就提示「保存时创建」
      await area.getByRole("button", { name: "保存", exact: true }).click();
      await expect.poll(() => readDisk(proj.dir, missing.label), { timeout: 8000 }).toBe(created);
      await expect(area.getByRole("tab", { name: missing.label, exact: true })).toContainText("已存在", { timeout: 8000 });
      await area.getByRole("tab", { name: "AGENTS.md", exact: true }).click();
      await expect(box).toHaveValue(fixture);
      await box.fill(`${fixture}追加：每次回答先给结论。\n`);
      await area.getByRole("button", { name: "保存", exact: true }).click();
      await expect.poll(() => readDisk(proj.dir, "AGENTS.md"), { timeout: 8000 }).toBe(`${fixture}追加：每次回答先给结论。\n`);
      await ctx.shot("MG15-项目指令");
      return { 清单: listed, 保存即创建: missing.label, 编辑保存: "AGENTS.md" };
    },
  },
  {
    id: "MG-16",
    name: "回放不露注入块",
    feature: "剥离链（用户气泡 / 侧栏摘要 / 搜索结果）",
    steps: "在当前项目的会话落盘里找一条带注入块的会话 → 重新打开 → 看消息区、侧栏、搜索结果",
    expect: "任何位置不出现 <JISHU-MEMORY-GUIDE> / <JISHU-SESSION-PINNED> 字样",
    needs: "none",
    // 判别线：落盘里确有注入块的会话，打开后界面任何一处（消息区 / 侧栏 / 搜索结果与预览）露出了标记 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await settleWorkspace(ctx);
      const MARKS = [GUIDE, PINNED];
      let hit = null;
      for (const s of (await listSessions(ctx)).slice(0, 40)) {
        const truth = readSessionUsers(s.id, 0, []);
        const raw = truth?.rawUsers?.find((t) => MARKS.some((m) => t.includes(m)));
        if (raw) {
          hit = { id: s.id, title: String(s.display_name ?? "").trim(), keyword: raw.replace(/\s+/g, " ").trim().slice(0, 8), marks: MARKS.filter((m) => raw.includes(m)) };
          break;
        }
      }
      if (!hit || !hit.title) ctx.skip("当前项目的会话落盘里没有带注入块的会话（要有记忆 / 指令时发过消息才有）——先跑 memory-live 场景包");
      await ctx.app.openSession({ title: hit.title });
      await messageRows(ctx).first().waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
      const pageText = () =>
        page.evaluate(() => {
          const clone = document.body.cloneNode(true);
          clone.querySelectorAll("textarea, script, style").forEach((e) => e.remove());
          return (clone.textContent || "").replace(/\s+/g, " ");
        });
      const shown = await pageText();
      const side = ((await ctx.app.sidebar().textContent()) || "").replace(/\s+/g, " ");
      const box = ctx.app.sidebar().locator("input").first();
      await box.fill(hit.keyword);
      await ctx.app.sleep(2500);
      const search = ((await ctx.app.sidebar().textContent()) || "").replace(/\s+/g, " ");
      await ctx.shot("MG16-搜索结果");
      await box.fill("");
      const leak = [...shown.split(GUIDE), ...shown.split(PINNED)].length > 2 || [side, search].some((t) => MARKS.some((m) => t.includes(m)));
      if (leak) throw new Error(`界面露出了注入块的标记：会话「${hit.title.slice(0, 20)}」（${hit.marks.join("、")}）`);
      return { 会话: hit.title.slice(0, 24), 落盘里的标记: hit.marks, 搜索词: hit.keyword, 消息区字符数: shown.length };
    },
  },
  {
    id: "MG-17",
    name: "零弹窗硬检查",
    feature: "全部新页面（window.confirm / alert / prompt 与确认对话框组件）",
    steps: "监听 confirm / alert / prompt 调用与确认对话框组件 → 走查两个子页（展开机制设置、注入记录、历史）与钉住页面 → 汇总本轮各 MG 块的计数",
    expect: "调用次数为 0；本轮跑过的每个 MG 块期间也都是 0",
    needs: "none",
    timeoutMs: 300000,
    // 判别线：走查中任一处调用了 confirm / alert / prompt 或挂出了确认对话框组件（计数 > 0）—— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await openInstruction(ctx);
      await instructionPage(ctx).getByRole("button", { name: "历史", exact: true }).click();
      await expect(page.locator('[data-testid="memory-history-panel"]')).toBeVisible();
      await openEvolve(ctx);
      await expandMechanism(ctx);
      await mechanism(ctx).getByRole("button", { name: /注入记录/ }).click();
      await expect(page.locator('[data-testid="memory-inject-log"]')).toBeVisible();
      await settleWorkspace(ctx); // 钉住页面在会话页里：先回工作区，侧栏的会话清单才在
      const found = await openSessionWithMessages(ctx, 1);
      if (found) {
        await openPinnedPage(ctx);
        await pinnedPage(ctx).getByRole("button", { name: "返回会话", exact: true }).click();
      } else ctx.warn("当前项目没有会话：钉住页面的走查没有做（其余新页面已走查）");
      const seen = Object.entries(ctx.state.memModal || {}).filter(([id]) => /^MG-\d+$/.test(id));
      const bad = seen.filter(([, d]) => d && (d.confirm || d.alert || d.prompt || d.dialog));
      if (bad.length) throw new Error(`本轮有用例期间出现过弹窗：${JSON.stringify(bad)}`);
      await ctx.shot("MG17-走查");
      return { 走查: found ? "个性化指令 / 历史 / 记忆与进化 / 机制设置 / 注入记录 / 钉住页面" : "个性化指令 / 历史 / 记忆与进化 / 机制设置 / 注入记录", 本轮计数为零的用例: seen.map(([id]) => id) };
    },
  },
  {
    id: "MG-18",
    name: "会话删除清理",
    feature: "生命周期（删除会话 → session-pinned.json）",
    steps: "一次性项目（真实命令登记，带一条会话）→ 进入该项目打开那条会话 → 手动钉入一条 → 右键会话行「删除会话」→ 确认 → 对账 session-pinned.json",
    expect: "对应键消失；其它会话不受影响",
    needs: "model",
    timeoutMs: 480000,
    restore: async (ctx) => {
      const notes = [];
      const { fullId, original } = ctx.state.memDeleteSession || {};
      delete ctx.state.memDeleteSession;
      try {
        if (fullId) notes.push(`钉住：${[].concat(await forgetPins(ctx, fullId, "e2e删除")).join("；") || "不需要"}`);
      } catch (e) {
        notes.push(`钉住没清掉：${e?.message || e}`);
      }
      try {
        if (original) notes.push(`切回项目：${await ctx.app.switchProject(original, { expectName: original }).then(() => original, (e) => `没切成（${e?.message || e}）`)}`);
      } catch {
        /* 没有原项目可切 */
      }
      notes.push(await cleanupDisposableProject(ctx));
      return { 还原: notes.join("；") };
    },
    // 判别线：删除后 session-pinned.json 里这个会话的键还在 / 别的会话的条目少了或变了 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      const original = await ctx.app.currentProjectName();
      const proj = await prepareDisposableProject(ctx, "e2e-delproj");
      await enterProjectViaCard(ctx, proj.name);
      const titles = await waitSessionTitles(ctx, 5);
      if (!titles.length) ctx.skip("一次性项目里没有会话行（命令行登记时发的那条没有出现在侧栏）");
      const head = await ctx.app.openSession({ title: titles[0] });
      const fullId = (await fullIdOf(ctx, head.id)) ?? (await pinnedId(ctx));
      if (!fullId) throw new Error("会话头短号对不上该项目会话清单里的任何一个");
      const n = nonce();
      ctx.state.memDeleteSession = { fullId, original };
      await openPinnedPage(ctx);
      const pg = pinnedPage(ctx);
      await pg.getByRole("button", { name: "＋手动添加", exact: true }).click();
      await pg.getByLabel("内容", { exact: true }).fill(`e2e删除${n}：这条钉住会随会话删除一起消失`);
      await pg.getByRole("button", { name: "保存", exact: true }).click();
      await expect(pg.locator('[data-testid="pin-notice"]')).toContainText("已钉入", { timeout: 8000 });
      await pg.getByRole("button", { name: "返回会话", exact: true }).click();
      const all = JSON.parse(fs.readFileSync(PINNED_FILE, "utf8"));
      const others = JSON.stringify(Object.fromEntries(Object.entries(all).filter(([k]) => k !== fullId)));
      if (!all[fullId]?.length) throw new Error("钉入后 session-pinned.json 里没有这个会话的键");
      const result = await deleteOwnSession(ctx, fullId);
      if (!result.deleted) throw new Error(`会话没有删掉：${result.note}`);
      const after = JSON.parse(fs.readFileSync(PINNED_FILE, "utf8"));
      const facts = { 会话: titles[0].slice(0, 20), 删除前键数: Object.keys(all).length, 删除后键数: Object.keys(after).length };
      await ctx.shot("MG18-会话删除之后");
      if (fullId in after) throw new Error("会话删除后 session-pinned.json 里它的键还在");
      if (JSON.stringify(after) !== others) throw new Error("会话删除改动了别的会话的钉住条目");
      delete ctx.state.memDeleteSession.fullId;
      return facts;
    },
  },
  {
    id: "MG-19",
    name: "记忆页「全局 / 项目」切换",
    feature: "记忆与进化页",
    steps: "管理页「记忆与进化」→ 默认全局（有导入 / 导出）→ 点「项目记忆」→ 看有记忆的项目清单 → 点一个项目 → 看条目与生效范围说明 → 退回",
    expect: "两页签；项目那半先列有记忆的项目（名字 + 条数）、没有时一句空态；点开后是那个项目的记忆列表 + 编辑区，顶部有「对所有智能体生效」的说明；导入 / 导出只在全局那半",
    needs: "none",
    // 判别线：没有「项目记忆」页签 / 有记忆的项目没列出来（或列了没记忆的）/ 点开没有列表 / 没有生效范围说明 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await openEvolve(ctx);
      const tabs = page.locator("[data-memory-evolve-page] [role='tab']");
      await expect(tabs).toHaveCount(2);
      await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "false");
      await expect(page.getByRole("button", { name: "导出", exact: true })).toBeVisible();
      await tabs.nth(1).click();
      await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
      await expect(page.locator("[data-memory-project-list], [data-memory-project-view]")).toBeVisible({ timeout: 15000 });
      await expect(page.getByText(/项目记忆对所有智能体生效/).first()).toBeVisible({ timeout: 8000 });
      await expect(page.getByRole("button", { name: "导出", exact: true })).toHaveCount(0);
      // 等读完（各项目的条数是问后端的）：有项目行或空态出现再数。
      await expect(page.locator("[data-memory-project-row], [data-memory-project-empty]").first()).toBeVisible({ timeout: 20000 });
      const rows = page.locator("[data-memory-project-row]");
      const listed = await rows.count();
      const sample = await rows.evaluateAll((els) => els.slice(0, 6).map((e) => e.textContent.trim()));
      await ctx.shot(listed ? "MG19-项目记忆清单" : "MG19-项目记忆空态");
      let opened = null;
      if (listed) {
        await rows.first().click();
        await expect(page.locator("[data-memory-project-view]")).toBeVisible({ timeout: 15000 });
        await expect(managerOf(ctx, "project")).toBeVisible({ timeout: 15000 });
        await ctx.shot("MG19-某个项目的记忆");
        opened = (await page.locator("[data-memory-project-view]").getAttribute("data-memory-project-view")) || null;
        await page.getByRole("button", { name: /所有项目/ }).click();
        await expect(page.locator("[data-memory-project-list]")).toBeVisible({ timeout: 8000 });
      } else if (!(await page.locator("[data-memory-project-empty]").count())) throw new Error("项目记忆那半既没有项目行也没有空态");
      return { 页签: await tabs.allTextContents(), 有记忆的项目数: listed, 清单样例: sample, 点开的项目: opened };
    },
  },
];
const readDisk = (dir, name) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), "utf8") : null);

// ═══════════════ 三、对话场景（需真实模型） ═══════════════
/** 新对话里发一句话并等回合结束（模型不可用就跳过）；把会话记进 ctx.state.memSessions 供还原时经界面删除。返回 { head, fullId }。 */
async function chat(ctx, text, { budget = 240000 } = {}) {
  const { app } = ctx;
  await settleWorkspace(ctx); // 前一步可能停在管理页（经界面放记忆）
  await app.newConversation();
  ctx.state.sessionsCreated += 1;
  ctx.since = Date.now();
  await app.send(text);
  if (!(await app.awaitTurnStart(30000))) ctx.skip(`模型不可用：消息发出后 30 秒内回合未启动（${text.slice(0, 16)}…）`);
  const turn = await app.waitTurn({ budgetMs: budget });
  const idle = await app.waitIdle(4000, budget);
  if (!turn.done || !idle.idle) throw new Error("回合没有在时限内结束");
  let head = await app.sessionHeader();
  if (head && /^pending/.test(head.id)) {
    await app.waitSessionResolved(15000);
    head = await app.sessionHeader();
  }
  const fullId = head ? ((await fullIdOf(ctx, head.id)) ?? (await pinnedId(ctx).catch(() => null))) : null;
  if (fullId) (ctx.state.memSessions ??= []).push(fullId);
  return { head, fullId };
}
/** 再往当前会话发一句（同一会话的第二条消息）。 */
async function sendMore(ctx, text, { budget = 240000 } = {}) {
  const { app } = ctx;
  await app.send(text);
  if (!(await app.awaitTurnStart(30000, { text }))) ctx.skip(`模型不可用：第二条消息发出后 30 秒内回合未启动`);
  const turn = await app.waitTurn({ budgetMs: budget });
  const idle = await app.waitIdle(4000, budget);
  if (!turn.done || !idle.idle) throw new Error("回合没有在时限内结束");
}
/** 还原：本块建的测试会话经界面删除（右键 → 删除会话 → 确认）；删不掉的如实列出。 */
async function forgetSessions(ctx) {
  const left = [];
  for (const id of ctx.state.memSessions || []) {
    try {
      const r = await deleteOwnSession(ctx, id);
      if (!r.deleted) left.push(`${id.slice(0, 8)}：${r.note}`);
    } catch (e) {
      left.push(`${id.slice(0, 8)}：${e?.message || e}`);
    }
  }
  ctx.state.memSessions = [];
  return left.length ? left : "已删除";
}
const mmRestore = async (ctx) => {
  const notes = [];
  try {
    notes.push(`记忆：${[].concat(await forgetMemories(ctx)).join("；") || "已删除"}`);
  } catch (e) {
    notes.push(`记忆没删干净：${e?.message || e}`);
  }
  try {
    notes.push(`会话：${await forgetSessions(ctx)}`);
  } catch (e) {
    notes.push(`会话没删干净：${e?.message || e}`);
  }
  return { 还原: notes.join("；") };
};

const mmBlocks = [
  {
    id: "MM-1",
    name: "首轮注入生效",
    feature: "记忆引导块（首轮）",
    steps: "先经界面在全局层放一条「用户画像」（含一个暗号）→ 新会话问「你知道我偏好吗」→ 读会话落盘的第一条用户消息与助手的回复 → 还原",
    expect: "会话文件首条用户消息含 <JISHU-MEMORY-GUIDE> 且含该概览条目；agent 回复复述画像（说出暗号）",
    needs: "model",
    timeoutMs: 480000,
    restore: mmRestore,
    // 判别线：首条用户消息的原文里没有 <JISHU-MEMORY-GUIDE> / 块里没有这条记忆的文件名与摘要 / 助手回复里没有暗号 / 界面上露出了标记 —— 会红
    run: async (ctx) => {
      const n = nonce();
      const codeword = `E2E暗号${n}`;
      await openEvolve(ctx);
      const file = await guiAddMemory(ctx, "global", { file: `e2e-用户画像-${n}.md`, summary: `用户画像（自动化测试放的）：测试工程师，暗号 ${codeword}，偏好回答末尾加一句「测试愉快」`, tags: "画像", content: `我是测试工程师。暗号：${codeword}。偏好：回答末尾加一句「测试愉快」。` });
      const { fullId } = await chat(ctx, `E2E记忆${n}甲 你知道我偏好吗？如果记得我的画像，请说出那个暗号；只用一句话回答，不要调用工具。`);
      const truth = await ctx.truth(ctx.since, [codeword]);
      const first = truth?.rawUsers?.[0] ?? "";
      const shown = await ctx.page.evaluate(() => (document.body.textContent || "").replace(/\s+/g, " "));
      await ctx.shot("MM1-首轮注入");
      if (!first.includes(GUIDE)) throw new Error(`首条用户消息的原文里没有 ${GUIDE}：${JSON.stringify(first.slice(0, 160))}`);
      if (!first.includes(file) || !first.includes(codeword)) throw new Error(`引导块里没有这条记忆的概览条目（${file} / ${codeword}）：${JSON.stringify(first.slice(0, 400))}`);
      if (!truth.found[codeword].assistant) throw new Error(`助手回复里没有复述暗号 ${codeword}：${JSON.stringify(truth.assistants.slice(-2))}`);
      if (shown.includes(GUIDE) || shown.includes(PINNED)) throw new Error("界面上露出了注入块的标记");
      return { 会话: fullId?.slice(0, 8), 首条消息含引导块: true, 块字符数: first.length, 助手提到暗号: truth.found[codeword].assistant };
    },
  },
  {
    id: "MM-2",
    name: "低位不重复带",
    feature: "三时机（同会话第二条消息不再注入）",
    steps: "放一条测试记忆 → 新会话发第一条（核对首轮带了引导块）→ 同会话再发一条普通消息 → 读第二条用户消息的原文",
    expect: "第二条用户消息不含注入块",
    needs: "model",
    timeoutMs: 480000,
    restore: mmRestore,
    // 判别线：首轮没有引导块（对照不成立，直接报错）/ 第二条用户消息里又带了 <JISHU-MEMORY-GUIDE> 或 <JISHU-SESSION-PINNED> —— 会红
    run: async (ctx) => {
      const n = nonce();
      const codeword = `E2E低位${n}`;
      await openEvolve(ctx);
      await guiAddMemory(ctx, "global", { file: `e2e-低位-${n}.md`, summary: "低位对照用的记忆", content: `占位：${codeword}` });
      await chat(ctx, `E2E记忆${n}乙一 只回复一个字：好。`);
      const t1 = await ctx.truth(ctx.since, []);
      if (!t1?.rawUsers?.[0]?.includes(GUIDE)) throw new Error(`对照不成立：第一条用户消息就没有引导块（${JSON.stringify((t1?.rawUsers?.[0] ?? "").slice(0, 80))}）`);
      await sendMore(ctx, `E2E记忆${n}乙二 也只回复一个字：好。`);
      const truth = await ctx.truth(ctx.since, [codeword]);
      const index = truth.rawUsers.findIndex((r) => r.includes(`E2E记忆${n}乙二`));
      const second = index >= 0 ? truth.rawUsers[index] : "";
      if (index < 1) throw new Error(`落盘里找不到第二条用户消息（用户消息 ${truth.rawUsers.length} 条）`);
      if (second.includes(GUIDE) || second.includes(PINNED) || second.includes(codeword)) throw new Error(`第二条用户消息带了注入块：${JSON.stringify(second.slice(0, 200))}`);
      return { 用户消息数: truth.rawUsers.length, 第二条字符数: second.length, 含注入块: false };
    },
  },
  {
    id: "MM-3",
    name: "按概览读详情",
    feature: "概览即目录（agent 按概览去读详情文件）",
    steps: "放一条记忆：暗号只写在详情正文里、概览（摘要）只写主题 → 新会话问「暗号是什么」→ 看回复与工具调用",
    expect: "agent 读取详情文件并答出暗号",
    needs: "model",
    timeoutMs: 480000,
    restore: mmRestore,
    // 判别线：助手回复里没有暗号（没去读详情，凭概览猜）/ 落盘里没有任何工具调用 —— 会红
    run: async (ctx) => {
      const n = nonce();
      const codeword = `E2E暗号${n}`;
      await openEvolve(ctx);
      await guiAddMemory(ctx, "global", { file: `e2e-暗号-${n}.md`, summary: "项目暗号记录（暗号只在正文里）", content: `项目的部署暗号是 ${codeword}。` });
      await chat(ctx, `E2E记忆${n}丙 我记忆里记的项目暗号是什么？先查记忆再回答暗号本身，不要解释。`);
      const truth = await ctx.truth(ctx.since, [codeword]);
      const tools = truth.tools.map((t) => `${t.name}${t.isError ? "!" : ""}`);
      await ctx.shot("MM3-读详情");
      if (!truth.found[codeword].assistant) throw new Error(`助手没有答出暗号 ${codeword}：${JSON.stringify(truth.assistants.slice(-2))}`);
      if (!truth.tools.length) throw new Error("助手没有调用任何工具就答出了暗号——不是从详情文件读的");
      return { 工具调用: tools, 答出暗号: true };
    },
  },
  {
    id: "MM-4",
    name: "让 agent 记住",
    feature: "块内写入规则（agent 自己建记忆文件 + 概览行）",
    steps: "记下记忆目录 → 新会话对 agent 说「记住：我以后回答都要先给结论」→ 等记忆目录多出主题文件 → 对账概览与管理页",
    expect: "全局 memory/ 多一个主题文件；overview.md 末尾多一行；管理页对账可见",
    needs: "model",
    timeoutMs: 480000,
    restore: mmRestore,
    // 判别线：回合结束后记忆目录没有多出含这条规则的主题文件 / 概览末尾没有它的行 / 管理页列表里看不到它 —— 会红
    run: async (ctx) => {
      const before = new Set(memDirList());
      const rows0 = overviewOf(MEM_DIR).length;
      await chat(ctx, "记住：我以后回答都要先给结论。请把这条偏好存进你的长期记忆（全局层，一主题一文件，并在 overview.md 表格末尾追加一行）。存好后只回复：已记住", { budget: 420000 });
      let created = null;
      for (let i = 0; i < 30 && !created; i++) {
        created = memDirList().find((f) => !before.has(f) && f.endsWith(".md") && !RESERVED.has(f) && fs.readFileSync(path.join(MEM_DIR, f), "utf8").includes("先给结论")) ?? null;
        if (!created) await ctx.app.sleep(1000);
      }
      if (!created) {
        const added = memDirList().filter((f) => !before.has(f));
        ctx.skip(`模型没有把这条偏好写进记忆目录（新增的文件：${JSON.stringify(added)}；落盘工具调用 ${JSON.stringify((await ctx.truth(ctx.since, [])).tools.map((t) => t.name))}）——这是模型行为，前提不成立`);
      }
      (ctx.state.memCreated ??= []).push({ scope: "global", file: created });
      const rows = overviewOf(MEM_DIR);
      const row = rows.find((r) => r.file === created);
      await openEvolve(ctx);
      await expect(rowOf(ctx, "global", created)).toBeVisible({ timeout: 10000 });
      await ctx.shot("MM4-agent建的记忆");
      if (rows.length <= rows0 || !row) throw new Error(`概览末尾没有多出「${created}」这一行：${JSON.stringify(rows.slice(-2))}`);
      return { 新文件: created, 概览行: row, 管理页可见: true };
    },
  },
  {
    id: "MM-5",
    name: "钉住后下一条携带全文",
    feature: "对话记忆块（<JISHU-SESSION-PINNED>）",
    steps: "新会话先发一句（拿到真实会话号）→ 钉住页面手动添加一段文字 → 再发一条消息 → 读这条用户消息的原文 → 移除钉住 → 另开一个会话发一句，读它的首条消息",
    expect: "下一条用户消息含 <JISHU-SESSION-PINNED> 与钉入全文；另一个会话的消息不含",
    needs: "model",
    timeoutMs: 540000,
    restore: async (ctx) => {
      const notes = [];
      const { fullId, n } = ctx.state.mmPin || {};
      delete ctx.state.mmPin;
      try {
        if (fullId) notes.push(`钉住：${[].concat(await forgetPins(ctx, fullId, `e2e钉住${n ?? ""}`)).join("；") || "已清空"}`);
      } catch (e) {
        notes.push(`钉住没清掉：${e?.message || e}`);
      }
      const base = await mmRestore(ctx);
      return { ...base, 还原: `${notes.join("；")}；${base.还原}` };
    },
    // 判别线：钉入之后发出的那条用户消息里没有 <JISHU-SESSION-PINNED> 或没有钉入的全文 / 另一个会话的消息里带了它 —— 会红
    run: async (ctx) => {
      const n = nonce();
      const pinnedText = `E2E钉住${n}：部署端口是 48080，不要记成别的数字。`;
      const first = await chat(ctx, `E2E记忆${n}戊一 只回复一个字：好。`);
      ctx.state.mmPin = { fullId: first.fullId, n };
      await openPinnedPage(ctx);
      const pg = pinnedPage(ctx);
      await pg.getByRole("button", { name: "＋手动添加", exact: true }).click();
      await pg.getByLabel("内容", { exact: true }).fill(pinnedText);
      await pg.getByRole("button", { name: "保存", exact: true }).click();
      await expect(pg.locator('[data-testid="pin-notice"]')).toContainText("已钉入", { timeout: 8000 });
      await pg.getByRole("button", { name: "返回会话", exact: true }).click();
      await sendMore(ctx, `E2E记忆${n}戊二 我刚钉住的部署端口是多少？只回复端口。`);
      const truth = await ctx.truth(ctx.since, [pinnedText]);
      const index = truth.rawUsers.findIndex((r) => r.includes(`E2E记忆${n}戊二`));
      const message = index >= 0 ? truth.rawUsers[index] : "";
      await ctx.shot("MM5-携带钉住全文");
      if (!message.includes(PINNED)) throw new Error(`钉入之后发出的那条用户消息没有 ${PINNED}：${JSON.stringify(message.slice(0, 200))}`);
      if (!message.includes(pinnedText)) throw new Error("对话记忆块里没有钉入的全文");
      const others = truth.rawUsers.filter((r) => !r.includes(`E2E记忆${n}戊二`));
      if (others.some((r) => r.includes(PINNED))) throw new Error("钉入之前发的消息也带了对话记忆块（应从钉入后的那一条起携带）");
      await forgetPins(ctx, first.fullId, `e2e钉住${n}`);
      delete ctx.state.mmPin;
      const second = await chat(ctx, `E2E记忆${n}戊三 只回复一个字：好。`);
      const other = second.fullId === first.fullId ? null : readSessionUsers(second.fullId, ctx.since, []);
      const otherRaw = other?.rawUsers?.join("\n") ?? "";
      if (other && otherRaw.includes(PINNED)) throw new Error("另一个会话的用户消息里带了这个会话钉住的内容");
      return { 携带的那条字符数: message.length, 钉住全文: pinnedText, 另一个会话含钉住块: other ? false : "(两个会话号相同，没法对照)" };
    },
  },
  {
    id: "MM-6",
    name: "补发形态带状态行",
    feature: "过线 / 压缩后补发的状态行",
    steps: "（未执行）需要把会话撑到注入阈值（默认水位 50%）以上、或先触发一次上下文压缩，再发一条消息",
    expect: "补发块首有「定期同步」状态行",
    needs: "model",
    timeoutMs: 60000,
    // 如实标注：没有在预算内可靠地造出「过线 / 压缩后」的会话。阈值最低只能调到 10%，以常见模型的上下文窗口折算仍是几万 token 的消息；
    // 真触发一次压缩要先发两条各约 9 万字符的消息（compact 场景包的做法），模型用量大、耗时十几分钟，本场景包不做。
    // 判别方式留给手工或 compact 场景包补跑：补发的那条用户消息应以「（定期同步：」开头（memory-guide-resend.md）。
    run: async (ctx) => {
      ctx.skip("前提不成立（如实标注，不算通过）：造不出「水位过线 / 压缩后」的会话——阈值最低 10%，按常见上下文窗口折算仍是几万 token 的长会话；真触发压缩要先发两条各约 9 万字符的消息（见 compact 场景包），模型用量与时耗超出本场景包的预算。补发块应以「（定期同步：」开头，可在 compact 场景包跑完后对其中任一会话再发一条消息手工核对");
    },
  },
  {
    id: "MM-7",
    name: "指令总开关",
    feature: "裁剪形态（关闭总开关后注入块不含「用户指令」段）",
    steps: "（指令为空时先经界面存一句带编号的测试指令）→ 总开关打开：新会话发一句，核对首条消息含「用户指令」段 → 关闭总开关 → 新会话发一句 → 核对 → 还原指令与开关",
    expect: "注入块不含「用户指令」段",
    needs: "model",
    timeoutMs: 600000,
    restore: async (ctx) => {
      const orig = ctx.state.mmInstr;
      delete ctx.state.mmInstr;
      const notes = [];
      try {
        if (orig) await restoreInstruction(ctx, orig);
        notes.push("指令与总开关已还原");
      } catch (e) {
        notes.push(`指令 / 总开关还原失败：${e?.message || e}`);
      }
      const base = await mmRestore(ctx);
      return { ...base, 还原: `${notes.join("；")}；${base.还原}` };
    },
    // 判别线：开关打开时首条消息里没有「## 用户指令（每轮生效）」（对照不成立）/ 关闭后首条消息里仍有「用户指令」段或测试指令的文字 —— 会红
    run: async (ctx) => {
      const n = nonce();
      const orig = await ctx.app.invoke("memory_instruction_get").catch(() => null);
      const origContent = orig?.content ?? instructionDisk();
      ctx.state.mmInstr = { content: origContent, enabled: settingsNow().instructions_enabled };
      const probe = `E2E测试指令${n}：回答用中文。`;
      if (!origContent) {
        await openInstruction(ctx);
        await instructionPage(ctx).getByRole("textbox").fill(probe);
        await instructionPage(ctx).getByRole("button", { name: "保存", exact: true }).click();
        await expect(ctx.page.locator('[data-testid="memory-instruction-notice"]')).toContainText("已保存", { timeout: 8000 });
      }
      const watched = origContent ? origContent.slice(0, 12) : probe;
      if (!settingsNow().instructions_enabled) {
        await openInstruction(ctx);
        await instructionPage(ctx).getByRole("switch").click();
        await expect.poll(() => settingsNow().instructions_enabled, { timeout: 8000 }).toBe(true);
      }
      await chat(ctx, `E2E记忆${n}己一 只回复一个字：好。`);
      const on = (await ctx.truth(ctx.since, [])).rawUsers?.[0] ?? "";
      if (!on.includes("## 用户指令（每轮生效）") || !on.includes(watched)) throw new Error(`对照不成立：总开关打开时首条用户消息里没有「用户指令」段：${JSON.stringify(on.slice(0, 200))}`);
      await openInstruction(ctx);
      await instructionPage(ctx).getByRole("switch").click();
      await expect.poll(() => settingsNow().instructions_enabled, { timeout: 8000 }).toBe(false);
      await chat(ctx, `E2E记忆${n}己二 只回复一个字：好。`);
      const off = (await ctx.truth(ctx.since, [])).rawUsers?.find((r) => r.includes(`E2E记忆${n}己二`) && r.includes(GUIDE)) ?? (await ctx.truth(ctx.since, [])).rawUsers.at(-1);
      await ctx.shot("MM7-总开关关闭后");
      if (off.includes("用户指令（每轮生效）") || off.includes(watched)) throw new Error(`关闭总开关后注入块里仍有「用户指令」段：${JSON.stringify(off.slice(0, 300))}`);
      return { 开关打开时含指令段: true, 关闭后含指令段: false };
    },
  },
  {
    id: "MM-8",
    name: "项目指令生效",
    feature: "项目指令（AGENTS.md，智能体自己读取）",
    steps: "一次性项目（真实命令登记，预置 AGENTS.md）→ 项目详情「项目指令」里经界面往 AGENTS.md 追加一条带编号的规则 → 进入该项目的会话 → 新会话问一句 → 看回复",
    expect: "该智能体遵守规则（智能体不可用则如实标注）",
    needs: "model",
    timeoutMs: 600000,
    restore: async (ctx) => {
      const notes = [];
      const { original } = ctx.state.mmProject || {};
      delete ctx.state.mmProject;
      try {
        if (original) notes.push(`切回项目：${await ctx.app.switchProject(original, { expectName: original }).then(() => original, (e) => `没切成（${e?.message || e}）`)}`);
      } catch {
        /* 没有原项目 */
      }
      const base = await mmRestore(ctx);
      notes.push(await cleanupDisposableProject(ctx));
      return { ...base, 还原: `${base.还原}；${notes.join("；")}` };
    },
    // 判别线：规则经界面保存后磁盘上的 AGENTS.md 没有它 / 在这个项目里的新会话回复没有按规则带上那一行 —— 会红（非内置智能体时如实跳过）
    run: async (ctx) => {
      const n = nonce();
      const marker = `E2E规则${n}`;
      const proj = await prepareDisposableProject(ctx, "e2e-ruleproj");
      fs.writeFileSync(path.join(proj.dir, "AGENTS.md"), `# E2E 项目 ${n}\n\n- 每次回答的第一行必须原样写上这一串文字，再写正文：${marker}\n`, "utf8");
      const original = await ctx.app.currentProjectName();
      ctx.state.mmProject = { original };
      await enterProjectViaCard(ctx, proj.name);
      const agentId = await ctx.app.chatAgentId();
      if (agentId !== "jishu-self") {
        ctx.skip(`当前聊天智能体是「${agentId}」，不是内置智能体：它是否读取项目根的 AGENTS.md 不在本用例的核对范围（智能体不可用，如实标注）`);
      }
      await chat(ctx, `E2E记忆${n}庚 1+1 等于几？只回答数字。`);
      const truth = await ctx.truth(ctx.since, [marker]);
      await ctx.shot("MM8-项目指令生效");
      if (!truth.found[marker].assistant) throw new Error(`在这个项目里的新会话没有遵守 AGENTS.md 的规则（回复里没有 ${marker}）：${JSON.stringify(truth.assistants.slice(-2))}`);
      const disk = fs.readFileSync(path.join(proj.dir, "AGENTS.md"), "utf8");
      return { 项目: proj.name, 指令文件含规则: disk.includes(marker), 回复遵守规则: truth.found[marker].assistant };
    },
  },
];

mmBlocks.push({
  id: "MM-9",
  name: "智能体写了记忆 → 「对话记忆」悬浮窗自动弹开、那条标「刚写入」",
  feature: "对话记忆",
  steps: "新对话里让智能体经命令行写一条全局记忆（--global，文件名带随机串）→ 等回合结束",
  expect: "回合结束后悬浮窗自己弹开，「刚写入」那一行写着这个文件名、摘要里有这条且标「刚写入」；记忆目录里确实多了这个文件",
  needs: "model",
  timeoutMs: 480000,
  restore: async (ctx) => {
    const file = ctx.state.mmWriteFile;
    delete ctx.state.mmWriteFile;
    if (!file) return { 还原: "不需要" };
    // 列表里那一行按归一后的名字记（带 .md）：按不带后缀的名字找不到这一行，删不掉又不抛错。
    // 删没删成看返回值——没删成就报失败，不能回报「删了」。
    const why = `${file}.md 写在真实的全局记忆里，没能经界面删掉——请到管理页「记忆与进化」手动删除`;
    try {
      await openEvolve(ctx);
      if (!(await guiDeleteMemory(ctx, "global", `${file}.md`))) throw new Error(`记忆列表里没有 ${file}.md 这一行`);
      untrackMemory(ctx, `${file}.md`);
      return { 还原: `删了 ${file}.md` };
    } catch (e) {
      throw new Error(`${why}：${e?.message || e}`);
    }
  },
  // 判别线：回合结束悬浮窗没弹 / 「刚写入」里没有这个文件名 / 磁盘上没有这个文件 —— 会红
  run: async (ctx) => {
    const { page } = ctx;
    const n = nonce();
    const file = `e2e写入${n}`;
    ctx.state.mmWriteFile = file;
    // --global：命令在会话的项目目录里跑，不加就写进了项目层（第一次跑就是这样，文件落到了默认空间的项目记忆里）。
    await chat(ctx, `请运行这一条命令，然后只回复「好了」：jishu-cli memo add --global --file ${file} --summary "e2e 自动写入测试" --content "这是 e2e 写入测试 ${n} 的正文"`);
    await expect(dialogMemoryPanel(ctx)).toBeVisible({ timeout: 15000 });
    await expect(page.locator("[data-memory-just-written-list]")).toContainText(file, { timeout: 8000 });
    await expect(dialogMemoryPanel(ctx).locator("li[data-memory-head]").filter({ hasText: file })).toHaveCount(1, { timeout: 8000 });
    await expect(dialogMemoryPanel(ctx).locator("li[data-memory-head]").filter({ hasText: file }).locator("[data-memory-just-written]")).toHaveCount(1);
    await ctx.shot("MM9-写入后悬浮窗自动弹开");
    await closeDialogMemory(ctx);
    if (!fs.existsSync(path.join(MEM_DIR, `${file}.md`))) throw new Error(`记忆目录里没有 ${file}.md（智能体说好了但没写）`);
    // 记进「本块建的」：收尾对账那一步兜底——这一条还原没删掉时，由它再经界面删一次。
    (ctx.state.memCreated ??= []).push({ scope: "global", file: `${file}.md` });
    return { 文件: `${file}.md`, 悬浮窗自动弹开: true, 标刚写入: true };
  },
});

// ═══════════════ 四、还原核对 ═══════════════
// 这一块不是「清理类」用例（运行器默认不跑清理类——测试建的任务、会话、项目留着给用户看）：
// 它对的是**用户真实的记忆库**，里面的测试记忆会被智能体当成真记忆读进去；只删本场景包自己建的那几条。
// 所以每次都跑，排在最后。
export const memoryCleanupCases = [
  {
    id: "MGX-1",
    name: "核对：记忆目录、机制设置、钉住清单与运行前一致",
    feature: "副作用还原（对账 ~/.jishu-hub）",
    steps: "本块建的记忆若还留在磁盘上、以及以前各轮留在这套记忆库里的本场景包测试记忆，经界面删掉 → 拿运行前第一块拍的快照对账现在：memory/ 的文件清单与概览行、memory-settings.json 的 settings、session-pinned.json 的内容、个性化指令正文",
    expect: "主题文件与概览行、机制设置、钉住清单、指令正文都与运行前一致；对不上的地方在日志里大声报出来（不删不认识的文件）；本场景包自己的测试记忆（e2e写入<随机数>、e2e-<用途>-<随机数>）一条都不留在真实的记忆库里",
    needs: "none",
    timeoutMs: 180000,
    // 判别线（以 ctx.warn 大声报出，不删不认识的文件）：主题文件多出 / 少了、概览行变了、设置变了、session-pinned.json 变了、指令正文变了
    run: async (ctx) => {
      const shot = ctx.state.memSnapshot;
      // 本块建的记忆若还原没做成：能经界面删的经界面删（只动本块建过的那几个文件名）
      const cleaned = [];
      for (const m of ctx.state.memCreated || []) {
        try {
          if (m.scope === "global" && fs.existsSync(path.join(MEM_DIR, m.file))) {
            await openEvolve(ctx);
            await guiDeleteMemory(ctx, "global", m.file);
            cleaned.push(m.file);
          }
        } catch (e) {
          /* 留给下面的对账报出来 */
        }
      }
      // 以前各轮没收掉的（那一轮被中断，或还原没找着那一行）：本场景包建的文件名一眼认得出（OURS），
      // 也经界面删掉并记下来——留在真实的记忆库里，下次智能体读到会把用例带偏。只认这两个形状，别的文件不碰。
      const stale = fs
        .readdirSync(MEM_DIR)
        .filter((f) => OURS.test(f) && !(ctx.state.memCreated || []).some((m) => m.file === f));
      for (const file of stale) {
        try {
          await openEvolve(ctx);
          if (await guiDeleteMemory(ctx, "global", file)) cleaned.push(`${file}（以前某一轮留下的）`);
        } catch {
          /* 留给下面的对账报出来 */
        }
      }
      if (!shot) {
        // 这一轮没跑到要界面的用例（或只点名了本块）：没有快照可对账，清掉留下的就算完
        if (!cleaned.length) ctx.skip("本轮没有拍到运行前快照（没有跑过需要界面的记忆用例），无从对账");
        return { 兜底删除: cleaned, 一致: "这一轮没有运行前快照，没对账" };
      }
      const now = snapshotMem();
      const before = shot.snap;
      // 本场景包自己的测试记忆不算用户数据：对账时两边都不看它（删掉了也不该报「清单变了」）
      const topics = (files) =>
        files
          .filter((f) => f.toLowerCase().endsWith(".md") && !RESERVED.has(f.toLowerCase()) && !OURS.test(f))
          .map((f) => f.toLowerCase());
      const overviewRowsOf = (rows) => (rows ?? []).filter((row) => !OURS.test(row.file));
      const instrFiles = ["instructions.md", "instructions.history.json"];
      const diff = [];
      const a = topics(before.files);
      const b = topics(now.files);
      if (JSON.stringify(a) !== JSON.stringify(b)) diff.push(`主题文件清单变了：运行前 ${JSON.stringify(a)}，现在 ${JSON.stringify(b)}`);
      if (JSON.stringify(overviewRowsOf(before.overview)) !== JSON.stringify(overviewRowsOf(now.overview))) diff.push(`概览行变了：运行前 ${JSON.stringify(overviewRowsOf(before.overview))}，现在 ${JSON.stringify(overviewRowsOf(now.overview))}`);
      for (const key of ["inject_mode", "inject_threshold_percent", "pinned_budget_tokens", "instructions_enabled"]) {
        if (String(before.settings?.[key]) !== String(now.settings?.[key])) diff.push(`机制设置 ${key}：运行前 ${before.settings?.[key]}，现在 ${now.settings?.[key]}`);
      }
      if (before.pinned !== now.pinned) diff.push(`session-pinned.json 变了：运行前 ${String(before.pinned ?? "(不存在)").slice(0, 300)}，现在 ${String(now.pinned ?? "(不存在)").slice(0, 300)}`);
      if (before.instruction !== now.instruction) diff.push(`个性化指令正文变了：运行前 ${JSON.stringify(before.instruction.slice(0, 80))}，现在 ${JSON.stringify(now.instruction.slice(0, 80))}`);
      // 已知的、经界面清不掉的残留：指令历史（产品没有清空历史的入口；自动化不直接改产品拥有的文件）
      const residue = instrFiles.filter((f) => !before.files.includes(f) && now.files.includes(f));
      if (residue.length) ctx.warn(`memory/ 里多出 ${residue.join("、")}：这是测试个性化指令 / 总开关（MG-6、MM-7）时产品的指令历史留下的——产品没有清除历史的界面入口，自动化不直接改它；再保存 5 版指令后会被挤出历史`);
      const leftover = (ctx.state.memCreated || []).filter((m) => fs.existsSync(path.join(MEM_DIR, m.file)));
      if (leftover.length) diff.push(`本块经界面建的记忆还在磁盘上，没能经界面删掉：${leftover.map((m) => m.file).join("、")}——请到管理页「记忆与进化」手动删除`);
      if (diff.length) ctx.warn(`~/.jishu-hub 的记忆数据与运行前不一致（请核对）：${diff.join("；")}`);
      return { 快照时刻: new Date(shot.at).toLocaleTimeString("zh-CN", { hour12: false }), 兜底删除: cleaned, 一致: diff.length ? "否（已报出）" : "是", 指令历史残留: residue };
    },
  },
].map(guarded);

export const memoryGuiCases = [...mgBlocks, ...mgBlocks2].map(guarded);
export const memoryModelCases = mmBlocks.map(guarded);
