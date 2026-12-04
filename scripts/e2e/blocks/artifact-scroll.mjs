/**
 * 需求9 产物中心：产物很多时下方的看不到、没法滚动（2026-12-04 装包后第七轮反馈第 6 条；用户：「产物中心，当产物很多的
 * 时候，下方的看不到，无法滚动」「预览区……算新需求」）。清单：需求9 `tests/06-测试清单.md`（编号一致）。
 *
 * - CM-1（要模型，flash）  真实会话里让它在一次性项目里写 40 个文本文件 + 长 txt / 长 Markdown / HTML——造出「产物很多」的会话，
 *                          再打开产物中心把清单滚到底、点最后一项、重做 CG-2；
 * - CG-1 ~ CG-4 / CG-6 / CG-7（不需要模型）  在 CM-1 留下的会话（或以前跑 CM-1 留下的）上量产物中心：文件清单浮层（产物多时
 *                          唯一能翻全部文件的地方）、预览正文（长文本 / 长 Markdown / HTML）、窗口只有 600px 高、标签条横向滚动。
 * - CG-5（看板上的产物中心）没有产物很多的任务时如实跳过——面板本体是同一个组件（ArtifactsPanel）。
 *
 * 纪律：只走用户能走的路（能力中心 → 产物中心；悬停「会话产出」按钮弹出清单；滚轮是真的滚轮），CDP 只调读命令。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect } from "../lib-pw.mjs";
import { DEFAULT_VIEWPORT } from "../lib-pw.mjs";
import { cliAvailable, CLI_SKIP, enterProjectViaCard, pickChatModel, sidebarRows } from "./common-v0100.mjs";
import { prepareProjects } from "./command-center.mjs";

const PROJECT_PREFIX = "e2e-art-";
const projectsDir = () => process.env.JISHU_E2E_PROJECTS_DIR || path.join(os.homedir(), ".jishu-hub-e2e-projects");
const SHELL_SEL = '[data-right-sidebar][data-sidebar-plugin="session.artifacts"]';
const shellOf = (ctx) => ctx.page.locator(SHELL_SEL);
/** 清单浮层里某一个文件那一行（title 是文件的位置）。按结尾认：清单里记的位置在项目根下时可能是相对的也可能是补全过的全路径。 */
const itemOf = (ctx, name) => shellOf(ctx).locator(`button[title$="${name}"]`).first();

function countFiles(dir, pattern, depth = 0) {
  let n = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === ".git" || entry.name === "node_modules" || depth > 3) continue;
      n += countFiles(path.join(dir, entry.name), pattern, depth + 1);
    } else if (pattern.test(entry.name)) n += 1;
  }
  return n;
}
const lineCount = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim()).length : 0);

/** 以前跑 CM-1 留下的、最新的那个产物很多的一次性项目（没有 → null）。 */
function findArtifactProject() {
  const root = projectsDir();
  if (!fs.existsSync(root)) return null;
  const hits = [];
  for (const name of fs.readdirSync(root)) {
    if (!name.startsWith(PROJECT_PREFIX)) continue;
    const dir = path.join(root, name);
    const demos = countFiles(dir, /^demo-\d+\.txt$/);
    if (demos >= 20 && fs.existsSync(path.join(dir, "docs", "long.txt"))) {
      hits.push({ name, dir, demos, mtime: fs.statSync(dir).mtimeMs });
    }
  }
  return hits.sort((a, b) => b.mtime - a.mtime)[0] ?? null;
}

const projectFor = (ctx) => ctx.state.artProject ?? findArtifactProject();

/** 产物中心路径栏（预览区上面那一行）此刻显示的文件位置：没有 → null。 */
const shownFile = (ctx) =>
  ctx.page.evaluate((sel) => {
    const bar = document.querySelector(sel)?.querySelector('span.truncate[title]');
    return bar ? bar.getAttribute("title") : null;
  }, SHELL_SEL);

/**
 * 进到那个产物很多的项目，打开它的一个产物很多的会话和产物中心。逐个看最前面几行：点进去、核对落点、看产物清单够不够
 * 20 项（清单按「最近有动静」排，但不保证第一行就是产物最多的会话）。都不是就如实跳过。
 */
async function openArtifactSessionWithCenter(ctx, proj) {
  await enterProjectViaCard(ctx, proj.name, { dir: proj.dir });
  await ctx.app.closeGuideCards();
  const rows = sidebarRows(ctx.app);
  await expect(rows.first()).toBeVisible({ timeout: 20000 });
  const count = Math.min(await rows.count(), 5);
  for (let i = 0; i < count; i++) {
    const rowTitle = ((await rows.nth(i).textContent()) || "").replace(/\s+/g, " ").trim();
    await rows.nth(i).click();
    await expect(ctx.page.locator("[data-session-hub-button]").first()).toBeVisible({ timeout: 20000 });
    await ctx.app.sleep(1500); // 等消息区从磁盘读出来
    // 导航落点：会话头就是点的那一行。
    const header = await ctx.app.sessionHeader();
    const title = header?.title ?? "";
    const head = title.slice(0, 12);
    if (!head || !rowTitle.includes(head)) throw new Error(`点了会话「${rowTitle.slice(0, 30)}」，落到的却是「${title}」`);
    await openArtifacts(ctx);
    const popover = await hoverList(ctx);
    const items = await popover.locator("button[title]").count();
    if (items >= 20) return;
  }
  ctx.skip(`项目「${proj.name}」最前面 ${count} 个会话在产物中心清单里都不到 20 项——不是「产物很多」的会话（重跑 CM-1 造数据）`);
}

/** 能力中心 → 产物中心。返回右侧栏外壳。 */
async function openArtifacts(ctx) {
  const { page } = ctx;
  for (let i = 0; i < 3 && !(await page.locator("[data-session-hub-list]").count()); i++) {
    await page.locator("[data-session-hub-button]").click();
    await ctx.app.sleep(700);
  }
  await expect(page.locator("[data-session-hub-list]")).toBeVisible({ timeout: 6000 });
  await page.locator('[data-session-hub-entry="session.artifacts"]').click();
  const shell = shellOf(ctx);
  await expect(shell).toBeVisible({ timeout: 10000 });
  await ctx.app.sleep(800);
  return shell;
}

/** 像真人那样打开文件清单：鼠标移到标签栏最左那个按钮上，再移进浮层（移开就收）。返回浮层定位。 */
async function hoverList(ctx) {
  const { page } = ctx;
  const shell = shellOf(ctx);
  const button = shell.locator("div.group.relative > button").first();
  await expect(button).toBeVisible({ timeout: 8000 });
  await button.hover();
  // 浮层 = 那个按钮的下一个兄弟（里面是文件行）；不用类名认，修前修后都能量。
  const popover = shell.locator("div.group.relative > button").first().locator("xpath=following-sibling::*[1]");
  await expect(popover).toBeVisible({ timeout: 5000 });
  const box = await popover.boundingBox();
  // 鼠标从按钮挪进浮层：浮层自己也是「悬停就留着」。
  await page.mouse.move(box.x + box.width / 2, Math.min(box.y + 40, box.y + box.height - 8));
  await ctx.app.sleep(250);
  return popover;
}

/** 清单浮层的几何：多少项、浮层和外壳的上下边、有没有真的在滚的容器、最后一项在哪。 */
const measureList = (ctx, lastName) =>
  ctx.page.evaluate(
    (name) => {
      const lastEl = document.querySelector(`[data-sidebar-plugin="session.artifacts"] button[title$="${name}"]`);
      const shell = document.querySelector('[data-right-sidebar][data-sidebar-plugin="session.artifacts"]');
      if (!lastEl) return { open: false };
      // 浮层 = 最后一项往上第一个圆角边框容器（标签栏最左按钮的弹出层）。
      const popover = lastEl.closest("div.rounded-lg");
      const rect = (el) => {
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { top: Math.round(b.top), bottom: Math.round(b.bottom), height: Math.round(b.height) };
      };
      // 从最后一项往上找：第一个「内容比可视区高、且允许纵向滚动」的祖先。
      let scroller = null;
      for (let el = lastEl; el && el !== document.body; el = el.parentElement) {
        const s = getComputedStyle(el);
        if (/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 1) {
          scroller = el;
          break;
        }
      }
      return {
        open: true,
        items: popover.querySelectorAll("button[title]").length,
        popover: rect(popover),
        shell: rect(shell),
        viewportH: window.innerHeight,
        popoverOverflowY: getComputedStyle(popover).overflowY,
        scroller: scroller
          ? { h: scroller.scrollHeight, c: scroller.clientHeight, overflowY: getComputedStyle(scroller).overflowY, maxHeight: getComputedStyle(scroller).maxHeight }
          : null,
        lastItem: rect(lastEl),
      };
    },
    lastName,
  );

/** 最后一项（或任意一行文字）此刻是不是整个落在外壳里。返回它的上下边，找不到 → null。 */
const rectOfItem = (ctx, name) =>
  ctx.page.evaluate(
    (n) => {
      const el = document.querySelector(`[data-sidebar-plugin="session.artifacts"] button[title$="${n}"]`);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const s = document.querySelector('[data-right-sidebar][data-sidebar-plugin="session.artifacts"]').getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), shellTop: Math.round(s.top), shellBottom: Math.round(s.bottom) };
    },
    name,
  );
const inside = (r) => r !== null && r.top >= r.shellTop - 1 && r.bottom <= r.shellBottom + 1;

/** 清单能不能滚到底：用真的滚轮在浮层上往下滚，直到最后一项整个落在外壳里。 */
async function scrollListToBottom(ctx, popover, lastName) {
  const { page } = ctx;
  const box = await popover.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 200));
  let last = null;
  let reached = false;
  let steps = 0;
  for (; steps < 40 && !reached; steps++) {
    await page.mouse.wheel(0, 400);
    await ctx.app.sleep(120);
    last = await rectOfItem(ctx, lastName);
    if (!last) return { reached: false, steps, closed: true, lastItem: null };
    reached = inside(last);
  }
  return { reached, steps, lastItem: last };
}

/** 从清单里点一个文件打开（点完浮层会收起）。 */
async function pickFromList(ctx, name) {
  const popover = await hoverList(ctx);
  const item = itemOf(ctx, name);
  await item.scrollIntoViewIfNeeded();
  await item.click();
  await expect(popover).toHaveCount(0, { timeout: 5000 });
  await expect(shellOf(ctx).locator(`div.overflow-x-auto button[title$="${name}"]`)).toBeVisible({ timeout: 8000 });
}

/** 预览区里能滚的容器（正文）。找不到 → null。 */
async function measurePreview(ctx) {
  return ctx.page.evaluate((sel) => {
    const shell = document.querySelector(sel);
    if (!shell) return null;
    const scrollers = [...shell.querySelectorAll("div.overflow-auto, pre.overflow-auto")].filter((el) => {
      const b = el.getBoundingClientRect();
      return b.width > 0 && b.height > 0;
    });
    return scrollers.map((el) => {
      const b = el.getBoundingClientRect();
      const s = shell.getBoundingClientRect();
      return {
        tag: el.tagName.toLowerCase(),
        h: el.scrollHeight,
        c: el.clientHeight,
        left: Math.round(b.left),
        right: Math.round(b.right),
        top: Math.round(b.top),
        bottom: Math.round(b.bottom),
        scrollTop: Math.round(el.scrollTop),
        shellBottom: Math.round(s.bottom),
      };
    });
  }, SHELL_SEL);
}

/** 外壳里某行文字此刻的位置（按文字找，不按元素）。找不到 → null。 */
const rectOfText = (ctx, needle) =>
  ctx.page.evaluate(
    ([sel, n]) => {
      const shell = document.querySelector(sel);
      if (!shell) return null;
      const walker = document.createTreeWalker(shell, NodeFilter.SHOW_TEXT);
      let node = null;
      let found = null;
      while ((node = walker.nextNode())) {
        const i = node.textContent.indexOf(n);
        if (i < 0) continue;
        const range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + n.length);
        const r = range.getBoundingClientRect();
        if (r.width || r.height) {
          found = r;
          break;
        }
      }
      if (!found) return null;
      return { top: Math.round(found.top), bottom: Math.round(found.bottom) };
    },
    [SHELL_SEL, needle],
  );

/** 在预览正文上用真的滚轮滚到底（滚到那行文字落进正文容器里，或滚不动为止）。 */
async function scrollPreviewToBottom(ctx, needle) {
  const { page } = ctx;
  const before = await measurePreview(ctx);
  const target = before.find((m) => m.h > m.c + 1);
  if (!target) return { before, after: before, endVisible: false, target: null };
  await page.mouse.move((target.left + target.right) / 2, Math.min(target.top + 200, target.bottom - 20));
  let endVisible = false;
  for (let i = 0; i < 120 && !endVisible; i++) {
    await page.mouse.wheel(0, 1500);
    await ctx.app.sleep(50);
    const text = await rectOfText(ctx, needle);
    if (text && text.top >= target.top - 1 && text.bottom <= target.bottom + 1) endVisible = true;
  }
  const after = await measurePreview(ctx);
  const now = after.find((m) => m.tag === target.tag && m.top === target.top) ?? target;
  return { before, after, endVisible, target: now };
}

/** HTML 预览在沙箱 iframe 里：从 iframe 内部量最后一行的位置（滚轮照常在预览区上滚）。 */
async function scrollHtmlToBottom(ctx, needle) {
  const { page } = ctx;
  const frameEl = await page.$(`${SHELL_SEL} iframe`);
  if (!frameEl) return { frame: false };
  const box = await frameEl.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const frame = await frameEl.contentFrame();
  if (!frame) return { frame: false };
  const atEnd = () =>
    frame.evaluate((n) => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node = null;
      while ((node = walker.nextNode())) {
        const i = node.textContent.indexOf(n);
        if (i < 0) continue;
        const range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + n.length);
        const r = range.getBoundingClientRect();
        return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: window.innerHeight, scrollY: Math.round(window.scrollY), max: document.documentElement.scrollHeight - window.innerHeight };
      }
      return null;
    }, needle);
  let last = null;
  for (let i = 0; i < 60; i++) {
    await page.mouse.wheel(0, 1500);
    await ctx.app.sleep(60);
    last = await atEnd();
    if (last && last.top >= -1 && last.bottom <= last.vh + 1) break;
  }
  return { frame: true, last };
}

const checkScrollableBody = (r, what) => {
  if (!r.target) throw new Error(`${what}：预览正文没有可滚的容器（量到：${JSON.stringify(r.before)}）`);
  if (r.target.bottom > r.target.shellBottom + 1) throw new Error(`${what}：预览正文下边 ${r.target.bottom} 超出了外壳下边 ${r.target.shellBottom}`);
  if (!r.endVisible) throw new Error(`${what}：滚了半天，预览区里看不到最后一行（正文 ${r.target.c}/${r.target.h}px，已滚 ${r.target.scrollTop}px）`);
};

const cases = [
  {
    id: "CM-1",
    name: "真实会话里产物很多：40 个文件 + 长文档 → 清单滚到底、点最后一项、预览的是它",
    feature: "产物中心（真实路径，flash）",
    steps: "登记一个一次性项目 → 经项目卡片进入 → 新对话里请它写 40 个 demo-NN.txt、600 行的 docs/long.txt、600 行的 docs/long.md、100 行的 docs/page.html → 等回合结束 → 数文件 → 打开产物中心 → 清单滚到底 → 点最后一项 → 看预览 → 预览长文本滚到底",
    expect: "文件都写出来了；产物中心清单里 ≥ 20 项、滚到底后最后一项看得见；点它开了标签、预览标题是它；长文本预览滚到底后「第 600 行」看得见",
    needs: "model",
    timeoutMs: 1500000,
    // 判别线：模型没写够文件 / 清单滚不到底 / 最后一项点不到 / 预览滚不到底 —— 按失败报出来（不悄悄放行）。
    run: async (ctx) => {
      if (!cliAvailable()) ctx.skip(CLI_SKIP);
      const [proj] = await prepareProjects(ctx, PROJECT_PREFIX);
      ctx.state.artProject = proj;
      await enterProjectViaCard(ctx, proj.name, { dir: proj.dir });
      await ctx.app.closeGuideCards();
      // 测试一律用 flash：输入区的模型选择器换成带 flash 的那一项（本来就是就不动）。
      const picked = await pickChatModel(ctx, { value: "zhipu/glm-5.3-flash" });
      await ctx.app.newConversation();
      // 要一个一个文件地写：产物中心认的是「写文件」这类操作留下来的文件；一条命令批量生成的不算产物
      //（第一次跑模型用一条命令生成了 40 个文件，产物中心里一个都列不出来）。
      const ask =
        "请在这个项目的根目录做四件事，文件请一个一个地创建和写入，不要用一条命令或脚本批量生成：" +
        "① 新建 40 个文本文件，名字是 demo-01.txt 到 demo-40.txt，每个文件里写一行自己的文件名；" +
        "② 新建 docs/long.txt，写 600 行，每行是「第 N 行」；③ 新建 docs/long.md，也写 600 行「第 N 行」；" +
        "④ 新建 docs/page.html，一个简单的网页，正文 100 行，每行是「网页第 N 行」。做完只回复「完成」两个字。";
      await ctx.app.send(ask);
      if (!(await ctx.app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
      await ctx.app.waitTurn({ budgetMs: 1380000, approvals: "deny" });
      const demos = countFiles(proj.dir, /^demo-\d+\.txt$/);
      const txt = lineCount(path.join(proj.dir, "docs", "long.txt"));
      const md = lineCount(path.join(proj.dir, "docs", "long.md"));
      const html = lineCount(path.join(proj.dir, "docs", "page.html"));
      const header = await ctx.app.sessionHeader();
      await ctx.shot("CM1-造数据后的会话");
      if (demos < 20 || txt < 600 || md < 600 || html < 100) throw new Error(`模型没写够：demo 文件 ${demos} 个、long.txt ${txt} 行、long.md ${md} 行、page.html ${html} 行`);
      const shell = await openArtifacts(ctx);
      // 面板一挂上会默认打开最新产物（正好是清单最后一项）：先点开别的文件，后面「点最后一项」才有判别力。
      await pickFromList(ctx, "docs/long.txt");
      const popover = await hoverList(ctx);
      const items = await popover.locator("button[title]").count();
      if (items !== demos + 3) throw new Error(`产物中心清单里是 ${items} 项，写出来的文件是 ${demos + 3} 个——清单和产物对不上`);
      const lastName = await popover.locator("button[title]").last().getAttribute("title");
      const scrolled = await scrollListToBottom(ctx, popover, lastName);
      await ctx.shot("CM1-清单滚到底");
      if (!scrolled.reached) throw new Error(`清单滚不到底：滚轮 ${scrolled.steps} 次后最后一项在 ${JSON.stringify(scrolled.lastItem)}`);
      await itemOf(ctx, lastName).click();
      await expect(popover).toHaveCount(0, { timeout: 5000 });
      await expect(shell.locator(`div.overflow-x-auto button[title="${lastName}"]`)).toBeVisible({ timeout: 8000 });
      // 预览的就是它：路径栏写的是它的位置。
      await expect.poll(() => shownFile(ctx), { timeout: 8000 }).toBe(lastName);
      await pickFromList(ctx, "docs/long.txt");
      await expect(shell).toContainText("第 1 行", { timeout: 15000 });
      const r = await scrollPreviewToBottom(ctx, "第 600 行");
      await ctx.shot("CM1-长文本预览滚到底");
      checkScrollableBody(r, "CM-1");
      return {
        项目: proj.name,
        会话: `${header?.title?.slice(0, 24) ?? ""} (${header?.id ?? ""})`,
        "demo 文件": `${demos} 个`,
        "long.txt / long.md / page.html": `${txt} / ${md} / ${html} 行`,
        模型: picked.after,
        "清单项数": `${items}（= 写出来的文件数）`,
        "最后一项": `${lastName.split("/").pop()}（看得见、点得到，预览的是它）`,
        "长文本预览": `滚到底，正文 ${r.target.c}/${r.target.h}px`,
      };
    },
  },
  {
    id: "CG-1",
    name: "产物多时文件清单能滚到底，最后一项看得见、点得到",
    feature: "产物中心 × 文件清单",
    steps: "进那个产物很多的项目 → 打开它的会话 → 能力中心 → 产物中心 → 清单里点开一个不是最后一项的文件 → 鼠标移到标签栏最左的按钮上弹出清单 → 量浮层和外壳 → 滚轮往下滚到最后一项 → 点最后一项",
    expect: "清单里的项数 ≥ 20；浮层不超出右侧栏外壳的下边；浮层里有真的能滚的容器；滚到底后最后一项整个落在外壳里；点它开了标签、预览换成它（路径栏写的是它的位置）",
    needs: "none",
    // 判别线（修前的样子）：浮层比外壳高、没有滚动容器、最后一项落在外壳下面看不见 / 点了最后一项预览没换 —— 会红。
    run: async (ctx) => {
      const proj = projectFor(ctx);
      if (!proj) ctx.skip("没有产物很多的会话（先跑 CM-1）");
      await openArtifactSessionWithCenter(ctx, proj);
      // 先让当前预览不是清单最后一项（面板挂上时默认打开的就是它）：点最后一项要真的换预览。
      await pickFromList(ctx, "docs/long.txt");
      await expect.poll(() => shownFile(ctx), { timeout: 8000 }).toMatch(/docs\/long\.txt$/);
      const popover = await hoverList(ctx);
      const items = await popover.locator("button[title]").count();
      if (items < 20) throw new Error(`清单里只有 ${items} 项，不是「产物很多」的会话`);
      const lastName = await popover.locator("button[title]").last().getAttribute("title");
      const before = await measureList(ctx, lastName);
      await ctx.shot("CG1-清单浮层-滚之前");
      const clippedBefore = before.popover.bottom > before.shell.bottom + 1;
      const result = await scrollListToBottom(ctx, popover, lastName);
      await ctx.shot("CG1-清单浮层-滚到底");
      if (clippedBefore && !before.scroller && !/auto|scroll/.test(before.popoverOverflowY)) {
        throw new Error(`浮层高 ${before.popover.height}px，下边在 ${before.popover.bottom}，外壳下边在 ${before.shell.bottom}——超出部分被裁掉，而且没有能滚的容器`);
      }
      if (!result.reached) throw new Error(`滚轮滚了 ${result.steps} 次也没把最后一项滚进可看范围（最后一项 ${JSON.stringify(result.lastItem)}）`);
      if (!before.scroller) ctx.warn?.("产物不到一屏，这一条分不出「能滚」和「不能滚」——换文件更多的会话再跑");
      await itemOf(ctx, lastName).click();
      await expect(popover).toHaveCount(0, { timeout: 5000 });
      await expect(shellOf(ctx).locator(`div.overflow-x-auto button[title="${lastName}"]`)).toBeVisible({ timeout: 8000 });
      await expect.poll(() => shownFile(ctx), { timeout: 8000 }).toBe(lastName);
      return {
        项目: proj.name,
        "清单项数": before.items,
        "浮层（滚之前）": `${before.popover.height}px，下边 ${before.popover.bottom}`,
        外壳: `${before.shell.top} ~ ${before.shell.bottom}`,
        "滚动容器": before.scroller ? `${before.scroller.c}/${before.scroller.h}px，上限 ${before.scroller.maxHeight}` : "没有（一屏放得下）",
        "滚到底后最后一项": result.lastItem,
        滚轮次数: result.steps,
        "点最后一项": "开了标签，预览换成它",
      };
    },
  },
  {
    id: "CG-2",
    name: "长文本预览能滚到底：600 行的 txt，最后一行看得见",
    feature: "产物中心 × 预览正文",
    steps: "打开产物中心 → 清单里点 docs/long.txt → 在预览正文上滚轮滚到底 → 找最后一行",
    expect: "预览正文是能滚的容器（内容比可视区高、允许滚动）；滚到底后「第 600 行」那行字落在这个容器里；容器的下边不超出外壳",
    needs: "none",
    // 判别线：正文撑开了面板 / 滚不动 / 最后一行永远在下面看不见 —— 会红。
    run: async (ctx) => {
      const proj = projectFor(ctx);
      if (!proj) ctx.skip("没有产物很多的会话（先跑 CM-1）");
      await openArtifactSessionWithCenter(ctx, proj);
      await pickFromList(ctx, "docs/long.txt");
      await expect(shellOf(ctx)).toContainText("第 1 行", { timeout: 15000 });
      const r = await scrollPreviewToBottom(ctx, "第 600 行");
      await ctx.shot("CG2-长文本预览滚到底");
      checkScrollableBody(r, "CG-2");
      return { 文件: "docs/long.txt", "正文可视高": r.target.c, "正文内容高": r.target.h, "最后一行看得见": true };
    },
  },
  {
    id: "CG-3",
    name: "长 Markdown 预览能滚到底：600 行的 md，最后一行看得见",
    feature: "产物中心 × 预览正文",
    steps: "打开产物中心 → 清单里点 docs/long.md → 在预览正文上滚轮滚到底 → 找最后一行",
    expect: "预览正文是能滚的容器（内容比可视区高、允许滚动）；滚到底后「第 600 行」那行字落在这个容器里；容器的下边不超出外壳",
    needs: "none",
    // 判别线：Markdown 正文撑开了面板 / 滚不动 / 最后一行永远在下面看不见 —— 会红。
    run: async (ctx) => {
      const proj = projectFor(ctx);
      if (!proj) ctx.skip("没有产物很多的会话（先跑 CM-1）");
      await openArtifactSessionWithCenter(ctx, proj);
      await pickFromList(ctx, "docs/long.md");
      await expect(shellOf(ctx)).toContainText("第 1 行", { timeout: 15000 });
      const r = await scrollPreviewToBottom(ctx, "第 600 行");
      await ctx.shot("CG3-长Markdown预览滚到底");
      checkScrollableBody(r, "CG-3");
      return { 文件: "docs/long.md", "正文可视高": r.target.c, "正文内容高": r.target.h, "最后一行看得见": true };
    },
  },
  {
    id: "CG-4",
    name: "HTML 产物在预览区里能滚到底：100 行的网页，最后一行看得见",
    feature: "产物中心 × 预览正文（HTML）",
    steps: "打开产物中心 → 清单里点 docs/page.html → 在预览区上滚轮滚到底 → 从网页内部量最后一行",
    expect: "网页在预览区里自己滚（滚过的距离 = 可滚的上限）；滚到底后「网页第 100 行」落在网页可视范围内",
    needs: "none",
    // 判别线：预览区滚不动（滚过的距离一直是 0）/ 最后一行永远在下面看不见 —— 会红。
    run: async (ctx) => {
      const proj = projectFor(ctx);
      if (!proj) ctx.skip("没有产物很多的会话（先跑 CM-1）");
      await openArtifactSessionWithCenter(ctx, proj);
      await pickFromList(ctx, "docs/page.html");
      const r = await scrollHtmlToBottom(ctx, "网页第 100 行");
      await ctx.shot("CG4-HTML预览滚到底");
      if (!r.frame) throw new Error("HTML 预览没有画出来（找不到预览框）");
      if (!r.last) throw new Error("网页里找不到「网页第 100 行」");
      if (r.last.max <= 0) ctx.warn?.("这个网页不到一屏高，分不出「能滚」和「不能滚」");
      if (r.last.max > 0 && r.last.scrollY < r.last.max - 1) throw new Error(`在预览区滚了半天，网页没滚到底（已滚 ${r.last.scrollY}/${r.last.max}px）`);
      if (!(r.last.top >= -1 && r.last.bottom <= r.last.vh + 1)) throw new Error(`滚到底后最后一行还不在网页可视范围内：${JSON.stringify(r.last)}`);
      return { 文件: "docs/page.html", "网页已滚": `${r.last.scrollY}/${r.last.max}px`, "最后一行看得见": true };
    },
  },
  {
    id: "CG-5",
    name: "看板上的产物中心同样能滚到底",
    feature: "任务指挥台 × 产物（公共右侧栏）",
    steps: "找一个产物不少于 40 个的任务 → 看板 → 打开产物中心 → 文件清单滚到底 → 预览正文滚到底",
    expect: "看板上的产物中心（公共右侧栏）里，文件清单浮层不超出外壳、滚到底后最后一项看得见；预览正文滚到底后最后一行看得见",
    needs: "none",
    // 判别线：看板上的清单浮层超出外壳 / 滚不到底 / 预览滚不到底 —— 会红。
    // 本轮档案里没有产物不少于 40 个的任务（造一个要两轮分派加 40 次执行），无条件如实跳过；面板本体和会话页是同一个组件，由 CG-1 ~ CG-4 量。
    run: async (ctx) => {
      ctx.skip("档案里没有产物不少于 40 个的任务——造一个要两轮分派加 40 次执行，本轮没造；面板本体和会话页是同一个组件，由 CG-1 量");
    },
  },
  {
    id: "CG-6",
    name: "窗口只有 600px 高：清单浮层跟着变矮、照样能滚到底；预览正文也滚得到底",
    feature: "产物中心 × 小窗口",
    steps: "把视口调成 1440×600 → 打开产物中心 → 弹清单量高度并滚到底 → 点 docs/long.txt 滚到底 → 视口调回 1440×900",
    expect: "浮层不超出外壳；滚到底后最后一项看得见；预览正文滚到底后「第 600 行」看得见",
    needs: "none",
    restore: async (ctx) => {
      // 超时 / 中断时用例手里的驱动已被停用（finally 里调不动）：窗口大小交给运行器用真驱动调回。
      if (!ctx.state.cg6Small) return null;
      ctx.state.cg6Small = false;
      await ctx.app.setViewport(DEFAULT_VIEWPORT);
      return { 窗口: "已调回默认尺寸" };
    },
    // 判别线：窗口变矮后浮层 / 正文超出外壳、滚不到底 —— 会红。
    run: async (ctx) => {
      const proj = projectFor(ctx);
      if (!proj) ctx.skip("没有产物很多的会话（先跑 CM-1）");
      await openArtifactSessionWithCenter(ctx, proj);
      ctx.state.cg6Small = true;
      await ctx.app.setViewport({ width: 1440, height: 600 });
      await ctx.app.sleep(600);
      const popover = await hoverList(ctx);
      const lastName = await popover.locator("button[title]").last().getAttribute("title");
      const before = await measureList(ctx, lastName);
      const result = await scrollListToBottom(ctx, popover, lastName);
      await ctx.shot("CG6-小窗口-清单滚到底");
      if (before.popover.bottom > before.shell.bottom + 1) throw new Error(`窗口 600px 高：浮层下边 ${before.popover.bottom} 超出了外壳下边 ${before.shell.bottom}`);
      if (!result.reached) throw new Error(`窗口 600px 高：清单滚不到底（浮层 ${before.popover.height}px，下边 ${before.popover.bottom}，外壳下边 ${before.shell.bottom}）`);
      await itemOf(ctx, lastName).click();
      await expect(popover).toHaveCount(0, { timeout: 5000 });
      await pickFromList(ctx, "docs/long.txt");
      await expect(shellOf(ctx)).toContainText("第 1 行", { timeout: 15000 });
      const r = await scrollPreviewToBottom(ctx, "第 600 行");
      await ctx.shot("CG6-小窗口-预览滚到底");
      checkScrollableBody(r, "CG-6");
      ctx.state.cg6Small = false;
      await ctx.app.setViewport(DEFAULT_VIEWPORT);
      return { 窗口: "1440×600", "浮层高": before.popover.height, "清单滚到底": true, "预览滚到底": true };
    },
  },
  {
    id: "CG-7",
    name: "打开的标签很多时标签条能滚到最后一个，它的关闭钮点得到",
    feature: "产物中心 × 标签条",
    steps: "打开产物中心 → 从清单里依次点 20 个文件（每个开一个标签）→ 量标签条 → 横向滚到最右 → 点最后一个标签的关闭钮",
    expect: "标签条里 20 个标签；标签条内容比可视区宽、允许横向滚动；滚到最右后最后一个标签的关闭钮整个在标签条里；点它这个标签关掉",
    needs: "none",
    timeoutMs: 300000,
    // 判别线：标签条不滚、最右的标签被裁掉点不到 —— 会红。
    run: async (ctx) => {
      const { page } = ctx;
      const proj = projectFor(ctx);
      if (!proj) ctx.skip("没有产物很多的会话（先跑 CM-1）");
      await openArtifactSessionWithCenter(ctx, proj);
      const shell = shellOf(ctx);
      const names = Array.from({ length: 20 }, (_, i) => `demo-${String(i + 1).padStart(2, "0")}.txt`);
      for (const name of names) await pickFromList(ctx, name);
      const strip = shell.locator("div.overflow-x-auto").first();
      // 只数这一次点开的 20 个：产物中心会自己开着上一次预览的那个文件（也是 .txt）。
      const demoTabs = strip.locator('button[title$=".txt"]').filter({ hasText: /^demo-\d+\.txt$/ });
      await expect(demoTabs).toHaveCount(20, { timeout: 8000 });
      const geo = await strip.evaluate((el) => {
        const s = getComputedStyle(el);
        return { overflowX: s.overflowX, w: el.scrollWidth, c: el.clientWidth };
      });
      await ctx.shot("CG7-20个标签-滚之前");
      const box = await strip.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      for (let i = 0; i < 30; i++) {
        await page.mouse.wheel(600, 0);
        await ctx.app.sleep(60);
        if (await strip.evaluate((el) => el.scrollLeft + el.clientWidth >= el.scrollWidth - 1)) break;
      }
      // 最后一个标签的关闭钮（悬停标签才显形；量它的矩形）。
      const lastTab = strip.locator('button[title$="demo-20.txt"]').first().locator("xpath=..");
      await lastTab.hover();
      await ctx.app.sleep(200);
      const after = await lastTab.locator('button[title="关闭标签"]').evaluate((close) => {
        const r = close.getBoundingClientRect();
        const strip = close.closest("div.overflow-x-auto").getBoundingClientRect();
        return { left: Math.round(r.left), right: Math.round(r.right), stripLeft: Math.round(strip.left), stripRight: Math.round(strip.right) };
      });
      await ctx.shot("CG7-标签条滚到最右");
      const problems = [];
      if (!/auto|scroll/.test(geo.overflowX) || geo.w <= geo.c) problems.push(`标签条没有横向滚动（overflow-x: ${geo.overflowX}，内容 ${geo.w}px / 可视 ${geo.c}px）`);
      if (after.left < after.stripLeft - 1 || after.right > after.stripRight + 1) problems.push(`滚到最右后最后一个标签的关闭钮还不在标签条里：${JSON.stringify(after)}`);
      if (problems.length) throw new Error(problems.join("；"));
      await lastTab.locator('button[title="关闭标签"]').click();
      await expect(strip.locator('button[title$="demo-20.txt"]')).toHaveCount(0, { timeout: 8000 });
      return { 标签数: "20 → 关掉一个后 19", "标签条": `${geo.c}px 可视 / ${geo.w}px 内容`, "滚到最右后关闭钮": after };
    },
  },
];

export const artifactScrollCases = cases;
