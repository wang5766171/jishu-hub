/**
 * 积木：8 镜头——验收口径「五个面各过 8 镜头；800 宽 + 右栏展开不破版；英文态零中文」
 * （镜头：空态 / 首次使用 / 加载中 / 出错 / 长内容 / 窄宽 800 + 右栏展开 / 中英 / 键盘）。
 *
 * 每个面一条用例：能走真实路径走到的镜头就拍下来，走不到的如实写「没拍到：为什么」，不冒充。
 * 用例自己只判三件能量的事，其余镜头是拍给人看的：
 *   - 窄宽：800 宽 + 右栏展开时页面不出横向滚动条、面里的东西不被挤出视口；
 *   - 键盘：Tab 走一遍，每个停下来的地方都有看得见的焦点框（outline 或 ring）、有名字；
 *   - 英文态（LS-6）：界面自己的文字（排除用户和模型产生的数据）里没有汉字。
 * 截图文件名是「LS<编号>-<面>-<镜头>[-<说明>].png」，返回值里逐个镜头写明拍到了什么、没拍到为什么。
 *
 * 镜头怎么加：照 lensCases 里的写法——把页面带到那个状态，然后 ctx.shot(…)；窄宽和键盘有现成的 narrowLens / tabWalk。
 * 只走用户能走的路：不造数据、不改设置；要临时改的（视口、语言）由 restore 钩子调回。
 * 三个配色的默认态截图不在这里：用 scripts/e2e/style-preview.mjs（--theme × --page）。
 */
import { escapeRegExp, expect } from "../lib-pw.mjs";
import {
  backToWorkspaceButton,
  currentProject,
  manageMenu,
  openFromSessionHub,
  restoreChinese,
  settleWorkspace,
  switchToEnglish,
  waitSessionTitles,
} from "./common-v0100.mjs";
import { clearFormDraftViaCancel, newTaskButton, openCommand, startPage } from "./command-center.mjs";

/** 插件中心五个分类页签（名字随界面语言变）。 */
const PLUGIN_TABS = [
  ["核心引擎", /^(核心引擎|Core engines?)/],
  ["技能", /^(技能|Skills?)/],
  ["MCP", /^MCP/],
  ["扩展包", /^(扩展包|Extensions?)/],
  ["自定义与外观", /^(自定义与外观|Custom)/],
];

// ── 公共小件 ──

/** 页面有没有横向破版：整页出没出横向滚动条、面里有没有东西被挤出视口（被滚动容器裁掉的不算）。 */
export async function overflowReport(page) {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const bad = [];
    for (const el of document.body.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.right <= vw + 1) continue;
      // 往上找：哪一层祖先自己会横向裁（overflow 不是 visible）而它自己在视口里——那是滚动区 / 渐隐区，不算破版
      let clipped = false;
      for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
        const o = getComputedStyle(a).overflowX;
        if (o === "auto" || o === "scroll" || o === "hidden" || o === "clip") {
          if (a.getBoundingClientRect().right <= vw + 1) {
            clipped = true;
            break;
          }
        }
      }
      if (clipped) continue;
      const cls = typeof el.className === "string" ? el.className.split(/\s+/).filter(Boolean).slice(0, 2).join(".") : "";
      bad.push(`${el.tagName.toLowerCase()}${cls ? "." + cls : ""} 右缘 ${Math.round(r.right)}（视口宽 ${vw}）「${(el.textContent || "").trim().slice(0, 24)}」`);
      if (bad.length >= 8) break;
    }
    return { docScrollW: document.documentElement.scrollWidth, vw, bad };
  });
}

/**
 * 页面上看得见的文字里哪些带汉字。excludeSelectors 里的元素整块跳过（用户和模型产生的数据：
 * 会话标题、消息正文、任务标题、记忆的文件名和摘要、项目名……）。dataNames 里的字串先从文字里划掉再判
 *（项目名这类数据会和界面词拼在同一句话里，比如新对话页标题「What should we build in <项目名>?」——
 * 落在叫「默认空间」的项目上时，这句话不是没翻译）。返回 [{ text, where }]。
 */
export async function cjkReport(page, excludeSelectors, dataNames = []) {
  return page.evaluate(
    ({ excludeSelectors, dataNames }) => {
      const cjk = /[\u3400-\u9fff]/;
      const names = dataNames.filter(Boolean);
      const skip = (node) =>
        excludeSelectors.some((sel) => {
          const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
          return el ? el.closest(sel) : false;
        });
    const where = (el) => {
      const data = el && [...el.attributes].find((a) => a.name.startsWith("data-"));
      return `${el.tagName.toLowerCase()}${el.className && typeof el.className === "string" ? "." + el.className.split(/\s+/).slice(0, 2).join(".") : ""}${data ? "[" + data.name + "]" : ""}`;
    };
    const out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = (node.textContent || "").trim();
      if (!text || skip(node)) continue;
      const said = names.reduce((t, name) => t.split(name).join(""), text);
      if (!cjk.test(said)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      out.push({ text: text.replace(/\s+/g, " ").slice(0, 40), where: where(node.parentElement) });
      if (out.length >= 40) break;
    }
    return out;
  }, { excludeSelectors, dataNames });
}

/** 页面上此刻带「正在… / 读取中 / 加载中」的文字（看加载态有没有出现）。 */
const loadingWords = (page) => page.evaluate(() => (document.body.innerText.match(/正在[^\n]{0,14}|读取中[^\n]{0,8}|加载中[^\n]{0,8}/g) || []).slice(0, 4));

/**
 * 真的被截断了（文字比格子长）、鼠标放上去却看不到全称的元素：自己和祖先都没有 title / aria-label。
 * 「会截断的地方都有悬浮全称」是这类走查立的尺子；英文比中文长，这个镜头最容易撞上。
 */
export async function truncatedNoTitle(page, excludeSelectors) {
  return page.evaluate((excludeSelectors) => {
    const out = [];
    for (const el of document.querySelectorAll(".truncate, .text-ellipsis, [class*='line-clamp']")) {
      if (excludeSelectors.some((sel) => el.closest(sel))) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1) continue;
      let has = false;
      for (let a = el; a && a !== document.body; a = a.parentElement) {
        if (a.getAttribute("title") || a.getAttribute("aria-label") || a.getAttribute("aria-labelledby")) {
          has = true;
          break;
        }
      }
      if (!has) out.push(`${el.tagName.toLowerCase()}「${(el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 30)}」`);
      if (out.length >= 20) break;
    }
    return out;
  }, excludeSelectors);
}

/** 现在停着的那个焦点：是什么、叫什么、有没有看得见的焦点框。 */
const focusInfo = (page) =>
  page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return null;
    const cs = getComputedStyle(el);
    const name = (el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("placeholder") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 30);
    const outline = cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0;
    const shadow = Boolean(cs.boxShadow) && cs.boxShadow !== "none";
    return { tag: el.tagName.toLowerCase(), name: name || "(没有名字)", 焦点框: outline || shadow, outline: `${cs.outlineStyle} ${cs.outlineWidth}` };
  });

/**
 * 键盘镜头：从 fromSelector 那个元素（不给就从页面开头）按 Tab 走 steps 步，记下每一站；在第 shotAt 站截一张图。
 * 「没有名字」「没有焦点框」的站由 judgeKeyboard 挑出来。
 */
async function tabWalk(ctx, steps, shotAt, shotName, fromSelector) {
  const { page } = ctx;
  if (fromSelector) await page.locator(fromSelector).first().focus();
  // 焦点从页面开头算起：让 body 拿回焦点（不点页面——点下去焦点会落到输入框）
  else
    await page.evaluate(() => {
      if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    });
  const stops = [];
  for (let i = 1; i <= steps; i++) {
    await page.keyboard.press("Tab");
    await page.waitForTimeout(120);
    const info = await focusInfo(page);
    stops.push(info ? { 站: i, ...info } : { 站: i, what: "(焦点离开了页面)" });
    if (i === shotAt) await ctx.shot(shotName);
  }
  return stops;
}

/** 键盘镜头的判别：落在页面上的每一站都要有名字、有看得见的焦点框。往 got.键盘 写小结，问题追加到 bad；返回每一站。 */
function judgeKeyboard(got, bad, label, stops) {
  const landed = stops.filter((s) => s.what === undefined);
  const unnamed = landed.filter((s) => s.name === "(没有名字)");
  const noRing = landed.filter((s) => !s.焦点框);
  got.键盘 = `Tab 走 ${stops.length} 站：${landed.length} 站落在页面上，其中 ${landed.length - unnamed.length} 站有名字、${landed.length - noRing.length} 站有看得见的焦点框`;
  if (unnamed.length) bad.push(`${label} 键盘：这些停下来的地方没有名字——第 ${unnamed.map((s) => s.站).join("、")} 站（${unnamed.map((s) => s.tag).join("、")}）`);
  if (noRing.length) bad.push(`${label} 键盘：这些停下来的地方没有看得见的焦点框——${noRing.map((s) => `第 ${s.站} 站 ${s.tag}「${s.name}」outline ${s.outline}`).join("；")}`);
  return landed.map((s) => `${s.站}. ${s.tag}「${s.name}」`);
}

/** 窄宽镜头：视口压到 800（高度不变），量有没有横向破版、截一张图，再把视口调回。小结追加到 got.窄宽，问题追加到 bad。 */
async function narrowLens(ctx, got, bad, label, shotName) {
  const { page } = ctx;
  const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  await ctx.app.setViewport({ width: 800, height: viewport.height });
  await ctx.app.sleep(900);
  const of = await overflowReport(page);
  await ctx.shot(shotName);
  got.窄宽 = `${got.窄宽 ? `${got.窄宽}；` : ""}${label}：整页滚动宽 ${of.docScrollW}（视口 ${of.vw}），被挤出视口的 ${of.bad.length} 处`;
  if (of.docScrollW > of.vw + 1) bad.push(`${label}：整页出了横向滚动条（滚动宽 ${of.docScrollW}，视口 ${of.vw}）`);
  if (of.bad.length) bad.push(`${label}：这些东西被挤出视口——${of.bad.join("；")}`);
  await ctx.app.setViewport(viewport);
  await ctx.app.sleep(400);
}

/** 进管理页（中英都认）：驱动库的 openManage 落点认的是中文的「返回工作区」，英文态下这里自己走。 */
async function openManageAny(ctx) {
  await settleWorkspace(ctx);
  await ctx.page.locator("[data-titlebar-left-full]").getByRole("button", { name: /^(设置|Settings)$/ }).click();
  await backToWorkspaceButton(ctx.page).first().waitFor({ state: "visible", timeout: 15000 });
  await ctx.app.sleep(500);
}

/** 标题唯一的会话标题（前 limit 个里挑），没有就空数组。 */
async function uniqueTitles(ctx, limit = 40) {
  await waitSessionTitles(ctx, limit).catch(() => {});
  const titles = await ctx.app.listSessionTitles(limit);
  return titles.filter((t) => titles.indexOf(t) === titles.lastIndexOf(t));
}

/** 量一个打开着的会话的消息区有多长（滚动的那个容器的 scrollHeight）；没有消息区返回 0。 */
const messageLength = (page) =>
  page.evaluate(() => {
    const any = document.querySelector("[data-message-index]");
    let s = any;
    while (s && !/auto|scroll/.test(getComputedStyle(s).overflowY)) s = s.parentElement;
    return s ? s.scrollHeight : 0;
  });

/** 每个面的用例共用的收尾：视口恢复、右侧栏要是还开着就整页重载收掉、回会话工作区。 */
async function restoreShell(ctx) {
  await ctx.app.setViewport({ width: 1440, height: 900 }).catch(() => {});
  if (await ctx.page.locator("[data-right-sidebar]").count()) {
    await ctx.page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
    await ctx.app.sleep(2500);
  }
  await settleWorkspace(ctx);
  return "视口恢复、右侧栏收掉、回会话工作区";
}

/** 插件中心那一块的根（等着能点「重新加载」、扩展包页签的计数是个数字——清单读完了）。 */
async function openPluginCenter(ctx) {
  const { page } = ctx;
  await openManageAny(ctx);
  await manageMenu(page).getByRole("button", { name: /^(插件中心|Plugins)/ }).first().click();
  const root = page.locator("div.overflow-y-auto.p-6").filter({ has: page.getByRole("button", { name: PLUGIN_TABS[0][1] }) }).first();
  await root.waitFor({ state: "visible", timeout: 15000 });
  await expect(root.getByRole("button", { name: /^(重新加载|Reload)/ }).first()).toBeEnabled({ timeout: 20000 });
  await expect(root.getByRole("button", { name: PLUGIN_TABS[3][1] }).first()).toHaveText(/(?:^|[^\d])\d$/, { timeout: 8000 }).catch(() => {});
  return root;
}

export const lensCases = [
  {
    id: "LS-1",
    name: "8 镜头 · 会话页：空态、首次使用（安装引导）、加载中、出错（兜底页）、长内容（最长的会话）、窄宽 800 + 右栏展开（日志中心）、键盘",
    feature: "界面八镜头口径 / 会话页（侧栏、标题栏、输入区、消息区、空态）",
    steps: "新对话页拍空态 → 管理 → 安装引导拍首次使用 → 点开一个会话连拍三张看有没有加载态 → 逐个打开会话挑消息最长的拍顶和底 → 打开日志中心、视口压到 800 拍窄宽并量有没有横向破版 → 整页重载后从开头按 Tab 走 16 步记每一站 → 让页面抛一个异常拍兜底页再重新加载",
    expect: "每个镜头都有截图或写明没拍到的原因；800 宽 + 右栏展开时页面不出横向滚动条、东西不被挤出视口；Tab 走到的每一站都有名字、有看得见的焦点框；兜底页重新加载后回到工作区",
    needs: "none",
    restore: restoreShell,
    run: async (ctx) => {
      const { page } = ctx;
      const got = {};
      const bad = [];
      await settleWorkspace(ctx);

      // ── 空态：新对话页 ──
      await ctx.app.click("新对话");
      await expect(page.locator("[data-start-composer-heading]")).toBeVisible({ timeout: 10000 });
      await ctx.app.sleep(500);
      await ctx.shot("LS1-会话页-空态");
      got.空态 = "新对话页（品牌区 + 推荐条 + 输入区）";

      // ── 首次使用：安装引导（欢迎 / 首启向导） ──
      await openManageAny(ctx);
      await manageMenu(page).getByRole("button", { name: /^(安装引导|Setup Guide)/ }).click();
      await backToWorkspaceButton(page).first().waitFor({ state: "visible", timeout: 10000 });
      await ctx.app.sleep(900);
      await ctx.shot("LS1-会话页-首次使用-安装引导");
      got.首次使用 = "管理 → 安装引导（首启向导第一页：环境检测）";
      await backToWorkspaceButton(page).first().click();
      // 回来的那一下也是加载态（同 D9 丙的规矩）：清单还没读到时一个分区都不画（外面那层
      // 「常规会话 (N)」的标题没有了），任何标题上都不能出现「(0)」——连着采样一秒
      const headerText = () =>
        page.evaluate(() =>
          [...document.querySelectorAll('.chat-sidebar [data-sidebar-group^="session-"]')]
            .map((node) => (node.textContent || "").trim())
            .join("/"),
        );
      const seenHeaders = [];
      for (let i = 0; i < 14; i++) {
        const h = await headerText();
        if (seenHeaders[seenHeaders.length - 1] !== h) seenHeaders.push(h);
        await ctx.app.sleep(70);
      }
      got.首次使用 += `。从管理页点「返回工作区」回来的那一下，侧栏分区标题依次是：${seenHeaders.join(" → ")}`;
      if (seenHeaders.some((h) => /\(0\)/.test(h))) {
        bad.push(`从管理页回来的那一下分区标题出现过「${seenHeaders.find((h) => /\(0\)/.test(h))}」——空的分区不画，更不该写 0`);
      }
      await ctx.app.sleep(600);

      // ── 加载中：点开一个会话，连拍三张、同时读页面上有没有「正在… / 读取中」的字样 ──
      await settleWorkspace(ctx);
      const titles = await uniqueTitles(ctx);
      if (!titles.length) ctx.skip("侧栏一个标题唯一的会话都没有——后面要在会话里拍的镜头都没法拍");
      const seen = new Set();
      // 点了会话行就立刻读、立刻拍（不等落点）：驱动库的 openSession 会等到落定，那就错过加载态了
      await ctx.app.sidebar().locator("span.truncate[title]").filter({ hasText: new RegExp("^" + escapeRegExp(titles[0]) + "$") }).first().click();
      seen.add(JSON.stringify(await loadingWords(page)));
      await ctx.shot("LS1-会话页-加载中-1");
      await ctx.app.sleep(150);
      seen.add(JSON.stringify(await loadingWords(page)));
      await ctx.shot("LS1-会话页-加载中-2");
      await ctx.app.sleep(450);
      seen.add(JSON.stringify(await loadingWords(page)));
      await ctx.shot("LS1-会话页-加载中-3");
      const words = [...new Set([...seen].flatMap((s) => JSON.parse(s)))];
      got.加载中 = words.length ? `点开会话后 0 / 150 / 600 毫秒连拍三张，页面上出现过：${words.join("、")}` : "点开会话后 0 / 150 / 600 毫秒连拍三张，页面上都没有「正在… / 读取中」的字样（这台机器上会话读得快，加载态没抓到）";

      // ── 长内容：逐个打开，挑消息区最长的会话，拍顶和底 ──
      let longest = null;
      for (const title of titles.slice(0, 8)) {
        await ctx.app.openSession({ title });
        await ctx.app.sleep(900);
        const len = await messageLength(page);
        if (len > 0 && (!longest || len > longest.len)) longest = { title, len };
      }
      if (!longest) got.长内容 = "没拍到：前 8 个会话一个都没有消息区";
      else {
        await ctx.app.openSession({ title: longest.title });
        await ctx.app.sleep(1200);
        const scrollMessages = (to) =>
          page.evaluate((to) => {
            const any = document.querySelector("[data-message-index]");
            let s = any;
            while (s && !/auto|scroll/.test(getComputedStyle(s).overflowY)) s = s.parentElement;
            if (s) s.scrollTop = to === "top" ? 0 : s.scrollHeight;
          }, to);
        await scrollMessages("top");
        await ctx.app.sleep(500);
        await ctx.shot("LS1-会话页-长内容-顶部");
        await scrollMessages("bottom");
        await ctx.app.sleep(500);
        await ctx.shot("LS1-会话页-长内容-底部");
        got.长内容 = `前 ${Math.min(8, titles.length)} 个标题唯一的会话里消息区最长的「${longest.title.slice(0, 24)}」（${longest.len}px），拍了顶和底`;
      }

      // ── 窄宽：日志中心开着，视口压到 800 ──
      if (!longest) got.窄宽 = "没拍到：没有能打开的会话";
      else {
        await openFromSessionHub(ctx, "session.dev-log");
        if (await page.locator("[data-dev-log-panel]").waitFor({ state: "visible", timeout: 8000 }).then(() => true).catch(() => false)) {
          await narrowLens(ctx, got, bad, "800 宽 + 日志中心展开", "LS1-会话页-窄宽800-日志中心");
        } else got.窄宽 = "没拍到：日志中心在这台机器上打不开（正式构建里没开「强制开启」时就是这样）";
      }

      // ── 键盘：整页重载把右侧栏和焦点都归零，从开头按 Tab 走 16 步 ──
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector(".chat-sidebar", { timeout: 30000 });
      await ctx.app.sleep(2500);
      const stops = await tabWalk(ctx, 16, 2, "LS1-会话页-键盘-第2站");
      const eachStop = judgeKeyboard(got, bad, "会话页", stops);

      // ── 出错：全局兜底页（同 UL-9） ──
      await settleWorkspace(ctx);
      await page.evaluate(() => setTimeout(() => { throw new Error("界面自动化：故意抛一个异常，看兜底页"); }, 0));
      await page.locator("[data-frontend-error]").waitFor({ state: "visible", timeout: 8000 });
      await ctx.shot("LS1-会话页-出错-兜底页");
      await page.locator("[data-frontend-error-reload]").click();
      await ctx.app.composer().first().waitFor({ state: "visible", timeout: 30000 });
      got.出错 = "全局兜底页（让页面抛了一个异常）；会话页自己的出错态（发不出去、引擎断开）这次没拍到";
      if (bad.length) throw new Error(bad.join("；"));
      return { 项目: (await currentProject(ctx).catch(() => ({}))).name, ...got, 键盘每一站: eachStop };
    },
  },
  {
    id: "LS-2",
    name: "8 镜头 · 指挥台：空态（任务搜索无结果）、首次使用、加载中（新建任务表单的候选没到）、出错、长内容（标题最长的任务的看板）、窄宽 800（+ 产物中心）、键盘",
    feature: "界面八镜头口径 / 指挥台（任务列表、看板、新建任务表单）",
    steps: "进指挥台 → 任务搜索框里输一个不存在的词拍空态、清掉 → 左栏「新建任务」→「看板」页签，表单一出来就读有没有「读取中」并截图，点「取消」→ 选标题最长的任务拍看板 → 视口压到 800 拍窄宽、有「打开产物中心」入口就点开再拍一张 → 整页重载后从指挥台左栏第一个钮开始按 Tab 走 14 步",
    expect: "每个镜头都有截图或写明没拍到的原因；800 宽（有产物中心时加上右栏）不出横向滚动条、东西不被挤出视口；Tab 走到的每一站都有名字、有看得见的焦点框；没有建出任务，表单用「取消」退出",
    needs: "none",
    restore: async (ctx) => {
      const form = await clearFormDraftViaCancel(ctx);
      const shell = await restoreShell(ctx);
      return `${form}；${shell}`;
    },
    run: async (ctx) => {
      const { page } = ctx;
      const got = {};
      const bad = [];
      await openCommand(ctx);
      const cc = page.locator('[data-page="command-center"]');
      const nav = cc.locator('nav[aria-label="任务列表"], nav[aria-label="Tasks"]');
      await cc.locator("[data-task-list-loading]").waitFor({ state: "detached", timeout: 20000 }).catch(() => {});
      await nav.locator("button[data-task-id]").first().waitFor({ state: "attached", timeout: 20000 }).catch(() => {});

      // ── 空态：任务搜索没有结果 ──
      const search = cc.locator('input[placeholder="搜索任务"]');
      if (await search.count()) {
        await search.fill("zz-没有这个任务-8镜头");
        await ctx.app.sleep(700);
        await ctx.shot("LS2-指挥台-空态-搜索无结果");
        got.空态 = "任务列表搜索无结果的那一副";
        await search.fill("");
        await ctx.app.sleep(400);
      } else got.空态 = "没拍到：左栏没有任务搜索框";
      got.首次使用 = "没拍到：档案里有任务，「一个任务都没有」的样子出不来（那副样子 feedback7 的 SF-1 量过）";
      got.出错 = "没拍到：指挥台的出错态（方案卡读不出来、建任务失败）要模型跑失败才出得来（方案卡失败态 C7 那条真实模型用例拍过）";

      // ── 加载中：新建任务表单的候选没到时写「读取中…」——表单一出来就读 ──
      await newTaskButton(ctx).click();
      await startPage(ctx).waitFor({ state: "visible", timeout: 20000 });
      await page.locator("[data-task-bar]").getByRole("tab", { name: /^(看板|Board)$/ }).click();
      await page.locator("#command-center-create-goal").waitFor({ state: "visible", timeout: 20000 });
      const loading = await loadingWords(page);
      await ctx.shot("LS2-指挥台-加载中-新建任务表单");
      got.加载中 = loading.length ? `新建任务表单刚打开：页面上有「${loading.join("、")}」` : "没拍到：新建任务表单一出来候选就已经到了（这台机器上读得快）";
      await cc.getByRole("button", { name: /^(取消|Cancel)$/ }).first().click();
      await ctx.app.sleep(500);

      // ── 长内容：标题最长的任务的看板 ──
      const ids = await nav.locator("button[data-task-id]").evaluateAll((els) => els.map((el) => ({ id: el.getAttribute("data-task-id"), len: (el.textContent || "").trim().length })));
      if (!ids.length) {
        got.长内容 = "没拍到：档案里一个任务都没有";
        got.窄宽 = "没拍到：档案里一个任务都没有，看板上只有新建表单";
      } else {
        ids.sort((a, b) => b.len - a.len);
        const picked = ids[0].id;
        await nav.locator(`button[data-task-id="${picked}"]`).click();
        await page.locator(`main [data-task-id="${picked}"]`).waitFor({ state: "visible", timeout: 20000 });
        await page.locator("[data-task-bar]").getByRole("tab", { name: /^(看板|Board)$/ }).click();
        await page.locator(`main [data-task-view="board"][data-task-id="${picked}"]`).waitFor({ state: "visible", timeout: 20000 });
        await ctx.app.sleep(1200);
        await ctx.shot("LS2-指挥台-长内容-看板");
        got.长内容 = `档案里 ${ids.length} 个任务里标题最长的那一个的看板`;

        // ── 窄宽：800；有「打开产物中心」入口的任务再带上右侧栏拍一张 ──
        await narrowLens(ctx, got, bad, "800 宽的看板", "LS2-指挥台-窄宽800-看板");
        const openArtifacts = cc.getByRole("button", { name: /^(打开产物中心|Open artifact center)/ }).first();
        if (await openArtifacts.isVisible().catch(() => false)) {
          await openArtifacts.click();
          await page.locator("[data-right-sidebar]").first().waitFor({ state: "visible", timeout: 8000 });
          await ctx.app.sleep(900);
          await narrowLens(ctx, got, bad, "800 宽 + 产物中心展开", "LS2-指挥台-窄宽800-产物中心");
        } else got.窄宽 += "；这个任务没有「打开产物中心」的入口，带右侧栏的那一张没拍到";
      }

      // ── 键盘：整页重载归零焦点（重载后回到的是会话工作区），重新进指挥台，从左栏第一个钮开始按 Tab 走 14 步 ──
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector(".chat-sidebar", { timeout: 30000 });
      await ctx.app.sleep(2000);
      await openCommand(ctx);
      await ctx.app.sleep(800);
      const stops = await tabWalk(ctx, 14, 3, "LS2-指挥台-键盘-第3站", '[data-page="command-center"] button');
      const eachStop = judgeKeyboard(got, bad, "指挥台", stops);
      if (bad.length) throw new Error(bad.join("；"));
      return got["键盘"] ? { ...got, 键盘每一站: eachStop } : got;
    },
  },
  {
    id: "LS-3",
    name: "8 镜头 · 记忆：空态、首次使用、加载中（刚进页面那一下）、出错、长内容、窄宽 800（+ 会话里的钉住页）、键盘",
    feature: "界面八镜头口径 / 记忆（记忆与进化、对话记忆面板、钉住页）",
    steps: "管理 → 记忆与进化，一进来就读列表框有没有内容并截图 → 列表是空的就拍空态；不是空的就在搜索框里输一个不存在的词拍搜索无结果 → 拍列表（长内容）→ 视口压到 800 拍窄宽 → 回会话，打开一个会话 → 能力中心 → 对话记忆 → 打开钉住页，800 宽拍一张 → 回管理页的记忆页，从搜索框开始按 Tab 走 10 步",
    expect: "每个镜头都有截图或写明没拍到的原因；800 宽、800 宽 + 钉住页时页面不出横向滚动条、东西不被挤出视口；Tab 走到的每一站都有名字、有看得见的焦点框；不建任何记忆",
    needs: "none",
    restore: restoreShell,
    run: async (ctx) => {
      const { page } = ctx;
      const got = {};
      const bad = [];
      const listText = () => page.evaluate(() => {
        const box = document.querySelector('[data-memory-list] [role="listbox"]');
        return box ? (box.textContent || "").trim().length : -1;
      });

      // ── 加载中：刚进页面那一下列表框是不是空白的（读出来之前） ──
      await openManageAny(ctx);
      await manageMenu(page).getByRole("button", { name: /^(记忆与进化|Memory)/ }).click();
      await page.locator("[data-memory-evolve-page]").waitFor({ state: "visible", timeout: 20000 });
      const at0 = await listText();
      await ctx.shot("LS3-记忆-加载中-刚进页面");
      await ctx.app.sleep(1500);
      const at1500 = await listText();
      got.加载中 =
        at0 < 0
          ? "没拍到：页面上没找到列表框"
          : at0 === 0 && at1500 > 0
            ? "刚进页面那一下列表框是空白的，1.5 秒后才有内容（读出来之前是一片空白，没有「正在读取」）"
            : at0 === 0
              ? "刚进页面和 1.5 秒后列表框都是空白的（这台机器上全局记忆是空的，分不出是没读到还是确实没有）"
              : "没拍到：进来时列表已经读完了";

      // ── 空态 / 长内容 ──
      const rows = await page.locator("[data-memory-row]").count();
      const search = page.locator('[data-memory-list] input[type="search"]');
      if (!rows) {
        await ctx.shot("LS3-记忆-空态");
        got.空态 = "这台机器上全局记忆是空的：空态本来就是现在这一副";
        got.首次使用 = "同空态（第一次用就是没有记忆的样子）";
        got.长内容 = "没拍到：这台机器上全局记忆是空的，没有长条目";
      } else {
        if (await search.count()) {
          await search.fill("zz-没有这条记忆-8镜头");
          await ctx.app.sleep(700);
          await ctx.shot("LS3-记忆-空态-搜索无结果");
          got.空态 = "搜索无结果的那一副";
          await search.fill("");
          await ctx.app.sleep(400);
        } else got.空态 = "没拍到：没找到搜索框";
        got.首次使用 = "没拍到：这台机器上有记忆，「没有记忆」的样子出不来";
        await ctx.shot("LS3-记忆-长内容-列表");
        got.长内容 = `列表里有 ${rows} 条`;
      }
      got.出错 = "没拍到：记忆页的出错态（读不出来、保存失败）这次走不到";

      // ── 窄宽：800 ──
      await narrowLens(ctx, got, bad, "800 宽的记忆页", "LS3-记忆-窄宽800");

      // ── 窄宽 + 右栏：会话里的钉住页 ──
      await settleWorkspace(ctx);
      const titles = await uniqueTitles(ctx);
      if (!titles.length) got.窄宽 += "；当前项目一个标题唯一的会话都没有，钉住页那一张没拍到";
      else {
        await ctx.app.openSession({ title: titles[0] });
        await ctx.app.sleep(1200);
        await openFromSessionHub(ctx, "session.dialog-memory");
        if (await page.locator("[data-memory-open-pinned]").click({ timeout: 6000 }).then(() => true).catch(() => false)) {
          await page.locator("[data-session-pinned-page]").waitFor({ state: "visible", timeout: 10000 });
          await ctx.app.sleep(900);
          await narrowLens(ctx, got, bad, "800 宽 + 钉住页", "LS3-记忆-窄宽800-钉住页");
        } else got.窄宽 += "；对话记忆面板里没找到「打开钉住页」，那一张没拍到";
      }

      // ── 键盘：回记忆页，从搜索框开始按 Tab 走 10 步 ──
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector(".chat-sidebar", { timeout: 30000 });
      await ctx.app.sleep(2000);
      await openManageAny(ctx);
      await manageMenu(page).getByRole("button", { name: /^(记忆与进化|Memory)/ }).click();
      await page.locator("[data-memory-evolve-page]").waitFor({ state: "visible", timeout: 20000 });
      await ctx.app.sleep(800);
      const stops = await tabWalk(ctx, 10, 1, "LS3-记忆-键盘-搜索框", '[data-memory-list] input[type="search"]');
      const eachStop = judgeKeyboard(got, bad, "记忆页", stops);
      if (bad.length) throw new Error(bad.join("；"));
      return { ...got, 键盘每一站: eachStop };
    },
  },
  {
    id: "LS-4",
    name: "8 镜头 · 插件中心：空态（MCP 页签、搜索无结果）、首次使用（插件推荐）、加载中（刚进页面那一下）、出错、长内容（核心引擎页签）、窄宽 800、键盘",
    feature: "界面八镜头口径 / 插件中心",
    steps: "管理 → 插件中心，一点进去就连拍、读有没有「正在读取」→ MCP 页签拍空态 → 搜索框里输一个不存在的词拍无结果、清掉 → 回核心引擎页签拍顶部和底部 → 视口压到 800 拍窄宽 → 管理 → 插件推荐拍首次使用 → 回插件中心，从页签开始按 Tab 走 12 步",
    expect: "每个镜头都有截图或写明没拍到的原因；800 宽不出横向滚动条、东西不被挤出视口；Tab 走到的每一站都有名字、有看得见的焦点框；不改任何插件的开关",
    needs: "none",
    restore: async (ctx) => {
      await ctx.app.setViewport({ width: 1440, height: 900 }).catch(() => {});
      await settleWorkspace(ctx);
      return "视口恢复、回会话工作区";
    },
    run: async (ctx) => {
      const { page } = ctx;
      const got = {};
      const bad = [];

      // ── 加载中：一点进插件中心就读（清单和已装扩展清单没到之前写「正在读取…」） ──
      await openManageAny(ctx);
      await manageMenu(page).getByRole("button", { name: /^(插件中心|Plugins)/ }).first().click();
      const seen = new Set();
      for (let i = 0; i < 4; i++) {
        seen.add(JSON.stringify(await loadingWords(page)));
        if (i === 0) await ctx.shot("LS4-插件中心-加载中-1");
        await ctx.app.sleep(i === 0 ? 120 : 300);
      }
      await ctx.shot("LS4-插件中心-加载中-2");
      const words = [...new Set([...seen].flatMap((s) => JSON.parse(s)))];
      got.加载中 = words.length ? `点进插件中心后 0～1000 毫秒里页面上出现过：${words.join("、")}` : "点进插件中心后 0～1000 毫秒里页面上没有「正在读取」的字样（这台机器上读得快，加载态没抓到）";
      const root = await openPluginCenter(ctx);
      const tab = (re) => root.getByRole("button", { name: re }).first();

      // ── 空态：MCP 页签（这台机器上一个 MCP 都没装）和搜索无结果 ──
      await tab(PLUGIN_TABS[2][1]).click();
      await ctx.app.sleep(500);
      const emptyTab = await root.getByText(/^(暂无插件|No plugins)/).count();
      await ctx.shot(emptyTab ? "LS4-插件中心-空态-MCP页签" : "LS4-插件中心-空态-MCP页签-有插件");
      got.空态 = emptyTab ? "MCP 页签一个插件都没有：空态" : "MCP 页签上有插件，空态没拍到（下面还有搜索无结果的那一张）";
      await tab(PLUGIN_TABS[0][1]).click();
      const search = root.getByPlaceholder(/搜索 id/).first();
      if (await search.isVisible().catch(() => false)) {
        await search.fill("zz-没有这个插件-8镜头");
        await ctx.app.sleep(600);
        await ctx.shot("LS4-插件中心-空态-搜索无结果");
        got.空态 += "；搜索无结果";
        await search.fill("");
        await ctx.app.sleep(400);
      }

      // ── 长内容：核心引擎页签的整页（拍顶部和底部） ──
      const scroller = page.locator("div.overflow-y-auto.p-6").filter({ has: page.getByRole("button", { name: PLUGIN_TABS[0][1] }) }).first();
      await scroller.evaluate((el) => {
        el.scrollTop = 0;
      });
      await ctx.app.sleep(400);
      await ctx.shot("LS4-插件中心-长内容-顶部");
      await scroller.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await ctx.app.sleep(400);
      await ctx.shot("LS4-插件中心-长内容-底部");
      const cards = await page.locator("[data-plugin-card]").count();
      got.长内容 = `核心引擎页签 ${cards} 张卡的整页（拍了顶和底）`;
      got.出错 = "没拍到：插件中心的读不到提示（后端命令失败时的重试那一副）在这台机器上出不来，只有回归用例 P2-1 系列守着";

      // ── 窄宽：800 ──
      await narrowLens(ctx, got, bad, "800 宽的插件中心", "LS4-插件中心-窄宽800");

      // ── 首次使用：插件推荐 ──
      await openManageAny(ctx);
      await manageMenu(page).getByRole("button", { name: /^(插件推荐|Plugin picks)/ }).click();
      await ctx.app.sleep(1200);
      await ctx.shot("LS4-插件中心-首次使用-插件推荐");
      got.首次使用 = "管理 → 插件推荐（给新装的人挑插件的那一页）；装后引导卡要真装一个插件才出得来，没拍到";

      // ── 键盘：回插件中心，从分类页签开始按 Tab 走 12 步 ──
      const root2 = await openPluginCenter(ctx);
      const stops = await tabWalk(ctx, 12, 1, "LS4-插件中心-键盘-页签", "div.overflow-y-auto.p-6 button");
      const eachStop = judgeKeyboard(got, bad, "插件中心", stops);
      if (bad.length) throw new Error(bad.join("；"));
      return { ...got, 键盘每一站: eachStop };
    },
  },
  {
    id: "LS-5",
    name: "8 镜头 · 公共右栏：空态（产物中心没有文件）、首次使用、加载中、出错、长内容（日志中心）、窄宽 800 + 右栏展开、键盘",
    feature: "界面八镜头口径 / 公共右栏（产物中心、日志中心）",
    steps: "打开一个会话 → 能力中心 → 产物中心：一打开就连拍、读有没有「正在读」；是空态就拍空态 → 能力中心 → 日志中心：拍长内容 → 视口压到 800 量有没有横向破版并截图 → 从右栏面板里的第一个钮开始按 Tab 走 10 步 → 收尾整页重载把右栏收掉",
    expect: "每个镜头都有截图或写明没拍到的原因；800 宽 + 右栏展开时页面不出横向滚动条、东西不被挤出视口；Tab 走到的每一站都有名字、有看得见的焦点框",
    needs: "none",
    restore: restoreShell,
    run: async (ctx) => {
      const { page } = ctx;
      const got = {};
      const bad = [];
      await settleWorkspace(ctx);
      const titles = await uniqueTitles(ctx);
      if (!titles.length) ctx.skip("侧栏一个标题唯一的会话都没有——右栏要挂在会话上");
      await ctx.app.openSession({ title: titles[0] });
      await ctx.app.sleep(1200);
      got.首次使用 = "没拍到：右栏没有「第一次用」的样子（产物中心、日志中心都挂在会话上）";
      got.出错 = "没拍到：右栏的出错态（文件预览读不出来）这次走不到";

      // ── 加载中 + 空态：产物中心 ──
      await openFromSessionHub(ctx, "session.artifacts");
      const seen = new Set();
      for (let i = 0; i < 3; i++) {
        seen.add(JSON.stringify(await loadingWords(page)));
        if (i === 0) await ctx.shot("LS5-右栏-加载中-1");
        await ctx.app.sleep(250);
      }
      await ctx.shot("LS5-右栏-加载中-2");
      const words = [...new Set([...seen].flatMap((s) => JSON.parse(s)))];
      got.加载中 = words.length ? `点开产物中心后 0～750 毫秒里页面上出现过：${words.join("、")}` : "点开产物中心后 0～750 毫秒里页面上没有「正在读取」的字样（这台机器上读得快，加载态没抓到）";
      await page.locator("[data-right-sidebar]").first().waitFor({ state: "visible", timeout: 8000 });
      await ctx.app.sleep(900);
      const empty = await page.locator("[data-right-sidebar] [data-artifact-empty]").count();
      await ctx.shot(empty ? "LS5-右栏-空态-产物中心" : "LS5-右栏-产物中心-有文件");
      got.空态 = empty ? "产物中心在这个会话上没有文件：空态" : "这个会话有产物，产物中心的空态没拍到";

      // ── 长内容：日志中心 ──
      await openFromSessionHub(ctx, "session.dev-log");
      if (await page.locator("[data-dev-log-panel]").waitFor({ state: "visible", timeout: 8000 }).then(() => true).catch(() => false)) {
        await ctx.app.sleep(700);
        await ctx.shot("LS5-右栏-长内容-日志中心");
        got.长内容 = "日志中心（这个会话的日志）";

        // ── 窄宽：800 + 右栏展开 ──
        await narrowLens(ctx, got, bad, "800 宽 + 日志中心展开", "LS5-右栏-窄宽800-日志中心");

        // ── 键盘：从右栏面板里的第一个钮开始按 Tab 走 10 步 ──
        const stops = await tabWalk(ctx, 10, 1, "LS5-右栏-键盘-面板第一个钮", "[data-dev-log-panel] button");
        const eachStop = judgeKeyboard(got, bad, "右栏", stops);
        if (bad.length) throw new Error(bad.join("；"));
        return { ...got, 键盘每一站: eachStop };
      }
      got.长内容 = "没拍到：日志中心在这台机器上打不开";
      got.窄宽 = "没拍到：日志中心打不开，带右栏的那一张没拍";
      got.键盘 = "没拍到：日志中心打不开";
      if (bad.length) throw new Error(bad.join("；"));
      return got;
    },
  },
  {
    id: "LS-6",
    name: "8 镜头 · 中英：英文界面下五个面的界面文字里没有汉字（用户和模型产生的数据不算）",
    feature: "界面八镜头口径 / 英文态零中文",
    steps: "切到英文 → 新对话页 → 打开一个会话 → 指挥台 → 管理页的记忆与进化 → 插件中心五个页签 → 外观页；每一处读页面上看得见的文字，列出带汉字的（排除会话标题、消息正文、任务标题、记忆的文件名和摘要、项目名、提供商和模型名、自建插件和配色自己的名字、语言切换钮上另一种语言的名字）→ 每处截一张图 → 切回中文并读回",
    expect: "界面自己的文字里没有汉字：新对话页、会话页（侧栏的时间、输入区）、指挥台（页签、状态、按钮）、记忆页、插件中心五个页签里核心引擎的卡片和各页签的工具行、外观页。其余四个页签里自建的件只列出来给人判断，不判红",
    needs: "none",
    restore: async (ctx) => {
      const r = await restoreChinese(ctx);
      await settleWorkspace(ctx);
      return r;
    },
    // 判别线：界面自己的文字里出现汉字（排除项之外的）—— 会红。排除项只许是用户 / 模型产生的数据或专有名词，不许拿它绕开界面文字。
    run: async (ctx) => {
      const { page } = ctx;
      const bad = [];
      const report = {};
      await switchToEnglish(ctx);
      // 到处都有的数据：项目标签（项目名）、侧栏会话行的标题、会话头里的标题、模型菜单钮和会话头右上角的当前模型
      //（提供商和模型是用户配置里的名字）、消息正文；右栏「对话记忆」里记忆的文件名和摘要（模型写出来的）；还有管理页
      // 左下角的语言钮——它写的是另一种语言自己的名字（「中文」），是专有名词，不算没翻译。
      // 任务条上不再有任务名（只显示状态 + 进度，都是界面词），不用排除。
      const commonData = [
        "[data-project-tab]",
        ".chat-sidebar button.flex-col.items-start span.truncate[title]",
        "div[class*='h-[44px]'] span.font-medium.text-sm",
        "[data-model-trigger]",
        "[data-active-model-label]",
        "[data-memory-just-written-list]",
        "[data-memory-head] > div > span.font-medium",
        "[data-memory-head] > p",
        ".message-stream",
        "[data-turn-scope]",
        "button[title='切换到中文']",
      ];
      // 当前项目自己的名字也是数据（可以是汉字，比如预置名字的「默认空间」）：侧栏左上角那一行、新对话页标题里的那一段
      // 都是它——它和界面词拼在同一句里，按字串从文字里划掉再判，不按元素跳过（那一句里其余的词还是要核）
      const projectName = (await ctx.app.currentProjectName().catch(() => "")) || "";
      const scan = (extraData) => cjkReport(page, [...commonData, ...(extraData || [])], [projectName]);
      const brief = (items) => (items.length ? items.map((o) => `${o.where}「${o.text}」`).join("；") : "没有汉字");
      /** 这一面的界面上有没有「被截断了却看不到全称」的文字。列进报告；judge 为真时判红。 */
      const cutCheck = async (label, extraData, judge = true) => {
        const cut = await truncatedNoTitle(page, [...commonData, ...(extraData || [])]);
        report[`${label} · 截断而无全称`] = cut.length ? cut.join("；") : "没有";
        if (judge && cut.length) bad.push(`${label}：这些文字被截断了、鼠标放上去看不到全称——${cut.join("；")}`);
      };
      /** 标题栏左区（标志 + 管理 / 外观）放不放得下：放内容的整行有没有横向溢出。英文的「Appearance」比中文长。 */
      const titlebarLeftOverflow = () =>
        page.evaluate(() => {
          const row = document.querySelector("[data-titlebar-left-full]");
          return row ? row.scrollWidth - row.clientWidth : null;
        });

      // 1. 新对话页（推荐条里是插件和技能自己的名字，算数据）
      await settleWorkspace(ctx);
      await ctx.app.sidebar().getByRole("button", { name: /^New [Cc]hat$/ }).first().click();
      await expect(page.locator("[data-start-composer-heading]")).toBeVisible({ timeout: 10000 });
      await ctx.app.sleep(500);
      const leftOverflow = await titlebarLeftOverflow();
      if (leftOverflow !== null && leftOverflow > 1) bad.push(`标题栏左区在英文下横向溢出 ${leftOverflow}px（「Appearance」被硬裁）`);
      const start = await scan(["[data-scene-suggest]"]);
      await cutCheck("新对话页", ["[data-scene-suggest]"]);
      await ctx.shot("LS6-英文-新对话页");
      report.新对话页 = brief(start);
      report["标题栏左区（英文）"] = leftOverflow === null ? "没找到左区" : `横向溢出 ${leftOverflow}px`;
      if (start.length) bad.push(`新对话页：${report.新对话页}`);

      // 2. 会话页
      const titles = await uniqueTitles(ctx);
      if (titles.length) {
        await ctx.app.openSession({ title: titles[0] });
        await ctx.app.sleep(900);
        const session = await scan();
        await cutCheck("会话页");
        await ctx.shot("LS6-英文-会话页");
        report.会话页 = brief(session);
        if (session.length) bad.push(`会话页：${report.会话页}`);
      } else report.会话页 = "没拍到：侧栏一个标题唯一的会话都没有";

      // 3. 指挥台：任务行的标题是数据（任务条上已没有任务名——只出状态 + 进度）；步骤卡在会话视图的消息区里（已排除）。
      //    「需要你处理」的卡里还有三行是数据：步骤的标题和项目名（带 title 的那一行）、这一步的报错或结果摘要（也带 title）、
      //    分派者的判断原文（后端 / 模型生成的，始终是中文）。档案里留着人工审核的测试任务时，这三行才出现在这一面上。
      //    任务行第二行的「涉及：项目名」是一整行文字，项目名是数据（有的 hub 目录上有叫「默认空间」的项目，
      //    英文态下这一行是「Involves: 默认空间」）——通用扫描跳过它，话术本身另核：看得见的每一行都要以英文的「Involves: 」开头。
      //    左栏任务行的第一行是任务标题——主智能体照任务目标起的（2026-12-19 开发实例上红过：「e2e 224898：根目录新建 …」），
      //    是数据：跳过它。第二行上的状态词不是它，照旧要核。
      const attentionData = [
        "[data-attention-step-id] > p[title]",
        "[data-dispatcher-note]",
        "[data-task-involves]",
        "button[data-task-id] span.min-w-0.truncate",
      ];
      await page.locator('[data-workspace-entry="command-center"]').first().click();
      await page.locator('[data-page="command-center"]').first().waitFor({ state: "visible", timeout: 20000 });
      await ctx.app.sleep(1500);
      const board = await scan(attentionData);
      const involvesNotTranslated = await page.evaluate(() =>
        [...document.querySelectorAll("span[data-task-involves]")]
          .filter((el) => el.getBoundingClientRect().width > 0)
          .map((el) => (el.textContent || "").trim())
          .filter((text) => text && !text.startsWith("Involves: ")),
      );
      await cutCheck("指挥台", attentionData, false);
      await ctx.shot("LS6-英文-指挥台");
      report["指挥台"] = `${brief(board)}；任务行上「涉及」的话术：${involvesNotTranslated.length ? involvesNotTranslated.slice(0, 3).join("；") : "都是英文"}`;
      if (board.length) bad.push(`指挥台：${brief(board)}`);
      if (involvesNotTranslated.length) bad.push(`指挥台：任务行上「涉及」的话术没翻译——${involvesNotTranslated.slice(0, 3).join("；")}`);

      // 4. 记忆与进化：列表里的文件名、摘要、标签是数据
      await openManageAny(ctx);
      await manageMenu(page).getByRole("button", { name: /^Memory/ }).click();
      await page.locator("[data-memory-evolve-page]").waitFor({ state: "visible", timeout: 20000 });
      await ctx.app.sleep(1500);
      const memory = await cjkReport(page, ["[data-project-tab]", ".chat-sidebar", "[data-memory-row]", '[role="listbox"]', "button[title='切换到中文']"]);
      await cutCheck("记忆与进化", ["[data-project-tab]", ".chat-sidebar", "[data-memory-row]", '[role="listbox"]']);
      await ctx.shot("LS6-英文-记忆与进化");
      report["记忆与进化"] = brief(memory);
      if (memory.length) bad.push(`记忆与进化：${report["记忆与进化"]}`);

      // 5. 插件中心五个页签：核心引擎的卡片也是产品自己的文字（B4-1）；其余四个页签里自建的件算数据，只列出来
      await manageMenu(page).getByRole("button", { name: /^Plugins/ }).click();
      const root = page.locator("div.overflow-y-auto.p-6").filter({ has: page.getByRole("button", { name: PLUGIN_TABS[0][1] }) }).first();
      await root.waitFor({ state: "visible", timeout: 15000 });
      for (const [key, re] of PLUGIN_TABS) {
        await root.getByRole("button", { name: re }).first().click();
        await ctx.app.sleep(600);
        const insideCards = key === "核心引擎";
        const items = await root.evaluate((scope, insideCards) => {
          const cjk = /[\u3400-\u9fff]/;
          const out = [];
          const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const text = (node.textContent || "").trim();
            if (!text || !cjk.test(text)) continue;
            const el = node.parentElement;
            if (!el || (!insideCards && el.closest("[data-plugin-card]"))) continue;
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) continue;
            out.push(`${el.tagName.toLowerCase()}「${text.replace(/\s+/g, " ").slice(0, 30)}」`);
            if (out.length >= 12) break;
          }
          return out;
        }, insideCards);
        await ctx.shot(`LS6-英文-插件中心-${key}`);
        report[`插件中心 · ${key}`] = items.length ? items.join("；") : "没有汉字";
        if (insideCards && items.length) bad.push(`插件中心 · 核心引擎：${report["插件中心 · 核心引擎"]}`);
      }

      // 6. 外观页：主题卡的名字是用户自己起的（「我的配色」），算数据
      await manageMenu(page).getByRole("button", { name: /^Appearance$/ }).click();
      await page.getByRole("heading", { level: 3 }).first().waitFor({ state: "visible", timeout: 20000 });
      await ctx.app.sleep(800);
      const appearance = await cjkReport(page, ["[data-project-tab]", ".chat-sidebar", "button > div > span.font-medium", "button[title='切换到中文']"]);
      await cutCheck("外观页", ["[data-project-tab]", ".chat-sidebar", "button > div > span.font-medium"]);
      await ctx.shot("LS6-英文-外观页");
      report["外观页"] = brief(appearance);
      if (appearance.length) bad.push(`外观页：${report["外观页"]}`);

      if (bad.length) throw new Error(`英文态下不合：${bad.join("。")}`);
      return report;
    },
  },
];
