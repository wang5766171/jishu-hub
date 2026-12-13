#!/usr/bin/env node
/**
 * style-preview.mjs —— 风格对照截图：同一屏，先拍「现状」，再把覆盖样式注入页面拍「覆盖后」的样子。
 *
 * 刷界面（改令牌、行系统、气泡这些）之前，先用它在真实页面上看方向对不对，免得改完代码才发现走偏；
 * 改完代码也可以用它拍改前改后（两轮各拍一次到不同目录）。覆盖样式只是注进页面的一份 <style>，刷新即失，不改任何源码和设置；
 * 配色会临时切换（走外观页的主题卡，和用户点卡是同一条路），拍完切回运行前的那一张并读回。
 *
 * 用法（开发实例带调试口起好，或 node scripts/e2e/start.mjs 起好；要拍的项目不在当前标签时先用 open-project.mjs）：
 *   node scripts/e2e/style-preview.mjs --out <目录> --session <会话标题关键词>
 *     [--css <覆盖样式文件>]...     可给多份，每份各拍一张；不给就只拍现状
 *     [--theme <配色名>]...         要拍的配色（外观页主题卡上的名字，如 浅色 / 彩色 / 深色）；不给就只拍当前配色
 *     [--page <页面>]...            要拍的页面，可多个（见下表）；不给就只拍会话页，文件名也和以前一样不带页面名
 *     [--label <文件名前缀>]        默认 style
 *     [--width 1440] [--height 900]
 * 文件名：<前缀>-<配色>[-<页面>]-现状.png、<前缀>-<配色>[-<页面>]-<样式文件名>.png；
 * 另写 <前缀>-result.json 记每张图的配色、页面，以及会话页拍的是哪个会话、看板拍的是哪个任务——前后两轮拿它对一下是不是同一个。
 *
 * 页面（--page 的取值）：
 *   session     会话页：标题含 --session 关键词的那个会话（不给 --session 就拍当前停着的会话）
 *   chat        新对话页：侧栏点「新对话」
 *   board       指挥台看板：档案里标题最长的那个任务（一个任务都没有时拍的是新建表单）
 *   plugins     插件中心（等插件清单和已装扩展清单都读到）
 *   memory      管理 → 记忆与进化（等列表读到）
 *   appearance  外观页（主题卡就在这一页）
 *   form-error  指挥台新建任务表单、目标留空点「开始任务」：页面内那一条提示（看错误文字在各配色下是什么样；不建任务）
 *
 * 拍的时候把会动的动画定住（氛围光斑停在原地、呼吸 / 旋转不再动）：不然前后两张里光斑各在各的位置，
 * 逐像素比出来的差别就不全是改动的差别。定住用的是另一份 <style>，同样刷新即失。
 */
import fs from "node:fs";
import path from "node:path";
import { escapeRegExp, expect, open } from "./lib-pw.mjs";
import { manageMenu, openManage, settleWorkspace, waitSessionTitles } from "./blocks/common-v0100.mjs";
import { appearanceEntry } from "./steps/switch-theme.mjs";
import { ccPage, openCommand, openCreateForm, showBoard } from "./blocks/command-center.mjs";

const PAGES = ["session", "chat", "board", "plugins", "memory", "appearance", "form-error"];
const opt = { css: [], theme: [], page: [], width: 1440, height: 900, label: "style" };
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  const value = () => {
    if (i + 1 >= process.argv.length) {
      console.error(`${arg} 后面少一个值`);
      process.exit(2);
    }
    return process.argv[++i];
  };
  if (arg === "--out") opt.out = path.resolve(value());
  else if (arg === "--css") opt.css.push(path.resolve(value()));
  else if (arg === "--theme") opt.theme.push(value());
  else if (arg === "--page") opt.page.push(value());
  else if (arg === "--session") opt.session = value();
  else if (arg === "--label") opt.label = value();
  else if (arg === "--width") opt.width = Number(value());
  else if (arg === "--height") opt.height = Number(value());
  else {
    console.error(`不认识的参数：${arg}`);
    process.exit(2);
  }
}
if (!opt.out) {
  console.error("用法：node scripts/e2e/style-preview.mjs --out <目录> --session <会话标题关键词> [--css <样式>]... [--theme <配色名>]... [--page <页面>]...");
  process.exit(2);
}
for (const file of opt.css) {
  if (!fs.existsSync(file)) {
    console.error(`样式文件不存在：${file}`);
    process.exit(2);
  }
}
for (const p of opt.page) {
  if (!PAGES.includes(p)) {
    console.error(`不认识的页面：${p}（可以给：${PAGES.join(" / ")}）`);
    process.exit(2);
  }
}
// 不给 --page 就是原来的样子：只拍会话页，文件名里不带页面名
const pages = opt.page.length ? opt.page : ["session"];
const pageInName = Boolean(opt.page.length);
fs.mkdirSync(opt.out, { recursive: true });

const app = await open({ viewport: { width: opt.width, height: opt.height } });
const { page, sleep, close } = app;
const ctx = { app, page };

/** 进外观页，等主题卡画出来。 */
async function openAppearance() {
  await openManage(ctx);
  await appearanceEntry(app).click();
  await page.getByRole("heading", { level: 3 }).first().waitFor({ state: "visible", timeout: 20000 });
  await sleep(800);
}
/** 外观页的主题卡：每张卡的根节点带 data-theme-card，选中的那张带 data-selected（系统配色和「我的配色」都一样）。 */
const themeCards = () =>
  page.evaluate(() =>
    [...document.querySelectorAll("[data-theme-card]")].map((card) => ({
      name: (card.querySelector("span.font-medium")?.textContent || "").trim(),
      active: card.hasAttribute("data-selected"),
    })),
  );
const themeAttr = () =>
  page.evaluate(() => ({
    attr: document.documentElement.getAttribute("data-theme") || "",
    custom: document.documentElement.getAttribute("data-jishu-theme") || "",
  }));
/** 点名字全等的那张卡，等它变成选中。 */
async function pick(name) {
  const card = page.locator("button").filter({ has: page.locator(":scope > div > span.font-medium", { hasText: new RegExp("^" + escapeRegExp(name) + "$") }) });
  if ((await card.count()) !== 1) throw new Error(`外观页叫「${name}」的主题卡有 ${await card.count()}张`);
  await card.click();
  for (let i = 0; i < 20; i++) {
    await sleep(300);
    if ((await themeCards()).some((c) => c.name === name && c.active)) return;
  }
  throw new Error(`点了「${name}」，它没有变成选中`);
}
/** 把一份覆盖样式注进页面（null = 撤掉）。定动画的那份一直在，另算。 */
async function inject(file) {
  await page.evaluate((css) => {
    document.getElementById("style-preview")?.remove();
    if (css === null) return;
    const style = document.createElement("style");
    style.id = "style-preview";
    style.textContent = css;
    document.head.appendChild(style);
  }, file ? fs.readFileSync(file, "utf8") : null);
  await sleep(500);
}
/** 把会动的动画定住（null = 撤掉）。 */
async function freeze(on) {
  await page.evaluate((css) => {
    document.getElementById("style-preview-freeze")?.remove();
    if (css === null) return;
    const style = document.createElement("style");
    style.id = "style-preview-freeze";
    style.textContent = css;
    document.head.appendChild(style);
  }, on ? "[data-ambient-blob], [class*='animate-'] { animation: none !important; }" : null);
  await sleep(300);
}

/**
 * 各个页面怎么进。返回一句「拍的是什么」（会话页是会话标题、看板是任务编号），记进 result.json；
 * 前后两轮各跑一次时，拿它核对两轮拍的是不是同一个会话 / 任务。
 */
const openPage = {
  session: async () => {
    await settleWorkspace(ctx);
    if (!opt.session) return "(没指定会话：拍当前停着的会话)";
    await waitSessionTitles(ctx, 30);
    const titles = await app.listSessionTitles(60);
    const hit = titles.find((t) => t.includes(opt.session));
    if (!hit) throw new Error(`侧栏没有标题含「${opt.session}」的会话（前几个：${titles.slice(0, 5).join("、")}）`);
    await app.openSession({ title: hit });
    return hit;
  },
  chat: async () => {
    await settleWorkspace(ctx);
    await app.click("新对话");
    await expect(page.locator("textarea").filter({ visible: true })).toBeVisible();
    return "新对话页";
  },
  board: async () => {
    await openCommand(ctx);
    const cc = page.locator('[data-page="command-center"]');
    const nav = cc.locator('nav[aria-label="任务列表"], nav[aria-label="Tasks"]');
    // 先等任务清单读到（清单没到之前左栏是空的），再切页签
    await cc.locator("[data-task-list-loading]").waitFor({ state: "detached", timeout: 20000 }).catch(() => {});
    await nav.locator("button[data-task-id]").first().waitFor({ state: "attached", timeout: 20000 }).catch(() => {});
    await showBoard(ctx);
    const ids = await nav.locator("button[data-task-id]").evaluateAll((els) => els.map((el) => ({ id: el.getAttribute("data-task-id"), len: (el.textContent || "").trim().length })));
    if (!ids.length) return "(档案里一个任务都没有：拍的是新建表单)";
    // 挑标题最长的那个任务（同 UL-19）：内容多，看板上的卡片、徽标、行都拍得到
    ids.sort((a, b) => b.len - a.len);
    const picked = ids[0].id;
    await nav.locator(`button[data-task-id="${picked}"]`).click();
    // 点了任务落在「会话」页签；等详情读出来再切回看板（两步各 20 秒，同 UL-19：刚起的实例上第一次打开要十来秒）
    await page.locator(`main [data-task-id="${picked}"]`).waitFor({ state: "visible", timeout: 20000 });
    await page.locator("[data-task-bar]").getByRole("tab", { name: /^(看板|Board)$/ }).click();
    await page.locator(`main [data-task-view="board"][data-task-id="${picked}"]`).waitFor({ state: "visible", timeout: 20000 });
    await sleep(1200);
    return `任务 ${picked}`;
  },
  plugins: async () => {
    await openManage(ctx);
    await manageMenu(page).getByRole("button", { name: /^(插件中心|Plugins)/ }).first().click();
    const root = page.locator("div.overflow-y-auto.p-6").filter({ has: page.getByRole("button", { name: /^(核心引擎|Core engines?)/ }) }).first();
    await root.waitFor({ state: "visible", timeout: 15000 });
    // 等数据读完：「重新加载」可点，并且扩展包页签的计数是个数字（没读到之前写「–」）；读不到的机器上等满 8 秒照走
    await expect(root.getByRole("button", { name: /^(重新加载|Reload)/ }).first()).toBeEnabled({ timeout: 20000 });
    await expect(root.getByRole("button", { name: /^(扩展包|Extensions?)/ }).first()).toHaveText(/(?:^|[^\d])\d$/, { timeout: 8000 }).catch(() => {});
    return "插件中心";
  },
  memory: async () => {
    await openManage(ctx);
    await manageMenu(page).getByRole("button", { name: /^(记忆与进化|Memory)/ }).click();
    await page.locator("[data-memory-evolve-page]").waitFor({ state: "visible", timeout: 20000 });
    // 等清单读到再拍（读出来之前列表框是一片空白）：等到「有行」或「有字」为止
    await page.locator("[data-memory-list]").waitFor({ state: "visible", timeout: 20000 });
    await page
      .waitForFunction(
        () => {
          const box = document.querySelector('[data-memory-list] [role="listbox"]');
          return !!box && ((box.textContent || "").trim().length > 0 || document.querySelectorAll("[data-memory-row]").length > 0);
        },
        null,
        { timeout: 20000 },
      )
      .catch(() => {});
    await sleep(300);
    return "记忆与进化";
  },
  appearance: async () => {
    // 上一个页面可能不是这一页（换配色只在这里点卡，但拍页面时已经走到别处去了）：每次都重新进
    await openAppearance();
    return "外观页";
  },
  "form-error": async () => {
    // 目标留空点「开始任务」：页面内出一条提示、不建任务（和场景包 CC-2 走的是同一条路）
    await openCreateForm(ctx);
    await ccPage(ctx).getByRole("button", { name: /^(开始任务|Start task)$/ }).click();
    await expect(ccPage(ctx).getByRole("alert").first()).toBeVisible({ timeout: 5000 });
    return "新建任务表单（目标留空的页面内提示）";
  },
};

let ok = true;
const shots = [];
let start = null;
try {
  await openAppearance();
  start = { name: (await themeCards()).find((c) => c.active)?.name ?? "", ...(await themeAttr()) };
  if (!start.name) throw new Error("外观页没有选中的主题卡");
  const themes = [];
  for (const name of opt.theme) {
    if (!(await themeCards()).some((c) => c.name === name)) throw new Error(`外观页没有叫「${name}」的配色（有：${(await themeCards()).map((c) => c.name).join("、")}）`);
    themes.push(name);
  }
  if (!themes.length) themes.push(start.name);
  await freeze(true);

  for (const name of themes) {
    // 换配色只能在外观页点卡：每个配色都先回到这一页
    await openAppearance();
    if (!(await themeCards()).some((c) => c.name === name && c.active)) await pick(name);
    const now = await themeAttr();
    for (const key of pages) {
      const subject = await openPage[key]();
      await sleep(900);
      for (const [variant, file] of [["现状", null], ...opt.css.map((f) => [path.basename(f, path.extname(f)), f])]) {
        await inject(file);
        const file2 = path.join(opt.out, `${opt.label}-${name}${pageInName ? `-${key}` : ""}-${variant}.png`);
        await app.shot(file2);
        shots.push({ file: path.basename(file2), theme: name, themeAttr: now.attr, custom: now.custom, variant, page: key, subject });
        console.log("已拍", path.basename(file2), `（配色「${name}」，页面 ${key}${subject ? `：${subject}` : ""}）`);
      }
      await inject(null);
    }
  }
} catch (error) {
  ok = false;
  console.error("中途出错：", String(error?.message ?? error).slice(0, 400));
} finally {
  try {
    await inject(null);
    await freeze(false);
    if (start?.name) {
      // 还在外观页（每个配色都从这里开始）；万一不在，先进去
      if (!(await page.getByRole("heading", { level: 3 }).first().isVisible().catch(() => false))) await openAppearance();
      if (!(await themeCards()).some((c) => c.name === start.name && c.active)) await pick(start.name);
      const end = await themeAttr();
      if (end.attr !== start.attr || end.custom !== start.custom) throw new Error(`配色没有切回：运行前 ${start.attr}/${start.custom}，现在 ${end.attr}/${end.custom}`);
      console.log(`配色已切回「${start.name}」`);
    }
    await settleWorkspace(ctx);
  } catch (error) {
    ok = false;
    console.error("收尾出错：", String(error?.message ?? error).slice(0, 300));
  }
  fs.writeFileSync(path.join(opt.out, `${opt.label}-result.json`), JSON.stringify({ at: new Date().toISOString(), ok, viewport: [opt.width, opt.height], shots }, null, 1), "utf8");
  await close();
  process.exit(ok ? 0 : 1);
}
