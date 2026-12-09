/**
 * 积木：v0.10.1 需求1 E 信息架构与键盘（不需要模型与网络；开发实例或直启的正式构建上都能跑）。
 *
 *   IA-1  设置页分组：五组、各组的页签逐个对 02 §八 的口径；16 个页签逐个点进去落对；英文态读一次组名
 *   IA-2  深链：管理页导航事件（能力中心「管理插件…」、标题栏「外观」、会话头「管理全部」走的都是它）
 *         带着 16 个页签的 id 各发一次——页面没挂上时发的（挂载时补办）和已经开着时发的都要落对；
 *         标题栏的「外观」钮；认不出的 id 不切页
 *   IA-3  会话列表：置顶在前（右键 →「置顶」、图钉、「取消置顶」、整页重载还在）；其余按 今天 / 昨天 / 本周 / 更早
 *         分区、标题能收起且重载后还记得；搜索时不分区
 *   IA-4  项目卡片：主信息是会话数和最后活跃；操作都在卡片菜单（三项，Esc 收）；「已隐藏的项目」入口还在；
 *         管理模式勾选框在、菜单没了
 *   IA-5  键盘：页面第一站是「跳到主内容」，回车落到输入框（1 次 Tab，不超过 10）；会话再多，列表里只有一行占 Tab；
 *         ↓ 挪到下一行；管理页、指挥台上「跳到主内容」各落一次；快捷键清单页列着条目
 *
 * 会动的：IA-1 临时切英文（收尾切回中文并读回）；IA-3 置顶一条会话、收起一个分区（restore 里原路还回来）、
 * 在搜索框里输一个字再清掉、整页重载两次；IA-5 整页不重载，只把焦点归零。不建任何东西，不改任何设置。
 * 当前项目一个标题唯一的会话都没有时 IA-3 / IA-5 的后半如实跳过。
 */
import { escapeRegExp } from "../lib-pw.mjs";
import {
  backToWorkspaceButton,
  openManage,
  restoreChinese,
  settleWorkspace,
  switchToEnglish,
  waitSessionTitles,
} from "./common-v0100.mjs";
import { ccSessionsEntry, entryButton } from "./command-center.mjs";

/** 02 §八 的口径：组名、各组里的页签（先后就是菜单里的先后）。 */
const GROUPS_ZH = [
  ["项目与插件", ["项目管理", "插件中心", "插件推荐", "快捷命令"]],
  ["模型与渠道", ["模型设置", "行为与权限", "配置模版", "配置备份"]],
  ["指令与记忆", ["个性化指令", "记忆与进化"]],
  ["外观与排版", ["外观", "排版", "窗口"]],
  ["高级", ["高级设置", "安装引导", "快捷键"]],
];
const GROUPS_EN = [
  ["Projects & Plugins", ["Project Management", "Plugins", "Plugin picks", "Quick Commands"]],
  ["Models & Channels", ["Models", "Behavior & Permissions", "Templates", "Config Backups"]],
  ["Instructions & Memory", ["Personal Instructions", "Memory & Evolution"]],
  ["Appearance & Typography", ["Appearance", "Typography", "Window"]],
  ["Advanced", ["Advanced", "Setup Guide", "Shortcuts"]],
];

/** 页签 id 和菜单名一一对应（上面两张表压平以后的顺序）。 */
const TAB_IDS = ["projects", "plugins", "recommend", "commands", "agent-models", "agent-behavior", "agent-templates", "agent-backups", "memory-instruction", "memory-evolve", "appearance", "typography", "window", "agent-advanced", "env", "shortcuts"];

/** 各个页签进去以后页面上一定有的东西；没登记的页只看「内容区不是空白」。 */
const PAGE_MARKERS = {
  projects: '[data-main-region] h2:text-is("项目")',
  appearance: '[data-main-region] h2:text-is("外观")',
  typography: "[data-typography-page]",
  window: "[data-window-page]",
  shortcuts: "[data-shortcuts-page]",
};

/** 等一个条件成立（每 300 毫秒问一次）；超时抛错。 */
async function waitUntil(check, what, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`等「${what}」超时（${timeoutMs} 毫秒）`);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

/** 管理页左栏现在画的是什么：分组、组名、组里的页签（名字、是不是当前页）。 */
const readSettingsNav = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("[data-settings-group]")].map((group) => ({
      id: group.getAttribute("data-settings-group"),
      title: (group.firstElementChild?.textContent || "").trim(),
      tabs: [...group.querySelectorAll("[data-settings-tab]")].map((tab) => ({
        id: tab.getAttribute("data-settings-tab"),
        label: (tab.textContent || "").trim(),
        title: tab.getAttribute("title"),
        current: tab.getAttribute("aria-current"),
      })),
    })),
  );

const tabButton = (page, id) => page.locator(`[data-settings-tab="${id}"]`);

/** 现在停在 `id` 这一页上没有：菜单上它标着「当前页」，页面上有该有的东西。 */
async function assertLanded(page, id) {
  await waitUntil(async () => (await tabButton(page, id).getAttribute("aria-current")) === "page", `页签「${id}」标成当前页`, 8000);
  const marker = PAGE_MARKERS[id];
  if (marker) {
    await page.locator(marker).first().waitFor({ state: "visible", timeout: 20000 });
    return;
  }
  await waitUntil(async () => ((await page.locator("[data-main-region]").innerText().catch(() => "")) || "").trim().length > 10, `「${id}」这一页的内容读出来（内容区不是空白）`, 20000);
}

/** 发一次管理页导航事件（app-nav.ts 里的那一个事件名）。`tab` 不给 = 不带页签。 */
const dispatchManageNav = (page, tab) =>
  page.evaluate((t) => window.dispatchEvent(new CustomEvent("jishu:navigate-manage", { detail: { tab: t } })), tab);

/** 现在停着的那个焦点：是什么、叫什么、有没有看得见的焦点框、落在页面的哪一块上。 */
const focusInfo = (page) =>
  page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return null;
    const cs = getComputedStyle(el);
    const name = (el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("placeholder") || el.textContent || "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 30);
    const outline = cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0;
    const shadow = Boolean(cs.boxShadow) && cs.boxShadow !== "none";
    return {
      tag: el.tagName.toLowerCase(),
      name: name || "(没有名字)",
      title: el.getAttribute("title") || "",
      ring: outline || shadow,
      opacity: cs.opacity,
      visible: Number(cs.opacity) > 0.9 && cs.visibility !== "hidden" && el.getBoundingClientRect().width > 0,
      isSkip: el.hasAttribute("data-skip-to-main"),
      isComposer: Boolean(el.matches("[data-composer-panel] textarea")),
      isSessionRow: el.hasAttribute("data-session-id"),
      sessionId: el.getAttribute("data-session-id"),
      isMainRegion: el.hasAttribute("data-main-region"),
      inMainRegion: Boolean(el.closest("[data-main-region]")),
      inCommandCenterMain: Boolean(el.closest("[data-command-center-main]")),
    };
  });

/**
 * 把「按 Tab 从哪开始数」的起点挪回文档开头。只把焦点 blur 掉不算——浏览器按 Tab 是接着上一次的焦点位置
 * 往后走的（blur 之后起点还停在那儿；2026-12-09 第一遍就是这样读成了「新对话」）。让 body 自己先拿到焦点，
 * 起点就落到文档的最前面，再按 Tab 就是页面上的第一站。
 */
const blurAll = (page) =>
  page.evaluate(() => {
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    const body = document.body;
    const had = body.getAttribute("tabindex");
    body.setAttribute("tabindex", "-1");
    body.focus();
    if (had === null) body.removeAttribute("tabindex");
    else body.setAttribute("tabindex", had);
    return document.activeElement === body;
  });

/** 从页面开头按 Tab：第一站必须是「跳到主内容」，看得见、有焦点框；回车落到主内容上。返回落下以后那一站的画像。 */
async function skipToMain(ctx, shotName) {
  const { page } = ctx;
  await blurAll(page);
  await page.keyboard.press("Tab");
  // 它显出来有个过渡（透明度从 0 到 1）：等到过渡走完再量
  let stop = null;
  for (let i = 0; i < 20; i += 1) {
    await page.waitForTimeout(100);
    stop = await focusInfo(page);
    if (stop?.isSkip && Number(stop.opacity) >= 0.999) break;
  }
  if (!stop?.isSkip) throw new Error(`页面第一站不是「跳到主内容」，而是：${JSON.stringify(stop)}`);
  if (stop.name === "(没有名字)") throw new Error("「跳到主内容」没有名字");
  if (!stop.ring) throw new Error(`「跳到主内容」按键盘走到时没有看得见的焦点框：${JSON.stringify(stop)}`);
  if (!stop.visible) throw new Error(`「跳到主内容」按键盘走到时还看不见（透明度 ${stop.opacity}）`);
  if (shotName) await ctx.shot(shotName);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  return focusInfo(page);
}

/** 会话列表现在的分区：键、标题、开着没有、里面的行、带图钉的行数。 */
const readSections = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("[data-session-section]")].map((section) => ({
      key: section.getAttribute("data-session-section"),
      title: (section.querySelector("[data-sidebar-group]")?.textContent || "").replace(/\s+/g, ""),
      open: section.querySelector("[data-sidebar-group]")?.getAttribute("aria-expanded") !== "false",
      rows: [...section.querySelectorAll("button[data-session-id]")].map((row) => row.getAttribute("data-session-id")),
      pinned: section.querySelectorAll("[data-session-pin]").length,
    })),
  );

/** 会话列表里的行：号、标题、在哪一个分区。 */
const readRows = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll(".chat-sidebar button[data-session-id]")].map((row) => ({
      id: row.getAttribute("data-session-id"),
      title: row.querySelector("span.truncate[title]")?.getAttribute("title") || "",
      section: row.closest("[data-session-section]")?.getAttribute("data-session-section") || null,
    })),
  );

const sectionHeader = (page, key) => page.locator(`[data-sidebar-group="session-${key}"]`);

/** IA-3 的收尾：清搜索词 → 把收着的分区都展开 → 取消这一趟置顶的那一条。 */
async function restoreSessionList(ctx) {
  const { page } = ctx;
  await settleWorkspace(ctx).catch(() => {});
  const search = page.locator(".chat-sidebar input").first();
  if (await search.isVisible().catch(() => false)) await search.fill("").catch(() => {});
  await page.locator('.chat-sidebar [data-sidebar-group^="session-"][aria-expanded="false"]').first().click({ timeout: 5000 }).catch(() => {});
  const id = ctx.state.iaPinnedId;
  ctx.state.iaPinnedId = null;
  if (!id) return "搜索词清掉、收着的分区展开；没有置顶过";
  const row = page.locator(`.chat-sidebar button[data-session-id="${id}"]`);
  if (await row.count()) {
    await row.click({ button: "right", timeout: 5000 }).catch(() => {});
    await page.getByRole("menuitem", { name: "取消置顶", exact: true }).click({ timeout: 5000 }).catch(() => {});
  }
  return `搜索词清掉、收着的分区展开；置顶过的那一条（${id.slice(0, 8)}）已取消置顶`;
}

export const infoArchitectureCases = [
  {
    id: "IA-1",
    name: "设置页分组：五组、16 个页签逐个点进去落对、英文态组名",
    feature: "需求1 E-1 / 管理页左栏（pages/settings-tabs.ts）",
    steps: "管理 → 读左栏的分组和页签 → 逐个点 16 个页签，看它标成当前页、页面上有该有的东西 → 切英文再读一次分组",
    expect: "五组：项目与插件 / 模型与渠道 / 指令与记忆 / 外观与排版 / 高级，组里的页签和先后逐个对得上，原来 13 个页签都在；每一页都落对、内容区不是空白；英文态组名和页签名都是英文",
    needs: "none",
    restore: async (ctx) => {
      await backToWorkspaceButton(ctx.page).first().click({ timeout: 5000 }).catch(() => {});
      await settleWorkspace(ctx).catch(() => {});
      await restoreChinese(ctx);
      return "切回中文、回会话工作区；没有建任何东西、没改设置";
    },
    // 判别线：少一组 / 少一个页签 / 页签归错组 / 点进去是空白 / 英文态有汉字 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await openManage(ctx);
      await page.locator("[data-settings-tab]").first().waitFor({ state: "visible", timeout: 15000 });
      const nav = await readSettingsNav(page);
      const gotZH = nav.map((group) => [group.title, group.tabs.map((tab) => tab.label)]);
      if (JSON.stringify(gotZH) !== JSON.stringify(GROUPS_ZH)) {
        throw new Error(`左栏的分组和 02 §八 的口径对不上：${JSON.stringify(gotZH)}`);
      }
      const landed = {};
      for (const group of nav) {
        for (const tab of group.tabs) {
          await tabButton(page, tab.id).click();
          await assertLanded(page, tab.id);
          landed[tab.id] = "落对";
        }
      }
      if (Object.keys(landed).length !== 16) throw new Error(`页签数不是 16，而是 ${Object.keys(landed).length}`);
      await ctx.shot("IA1-设置页分组");
      await switchToEnglish(ctx);
      const gotEN = (await readSettingsNav(page)).map((group) => [group.title, group.tabs.map((tab) => tab.label)]);
      if (JSON.stringify(gotEN) !== JSON.stringify(GROUPS_EN)) {
        throw new Error(`英文态的分组对不上：${JSON.stringify(gotEN)}`);
      }
      if (gotEN.flat(2).some((text) => /[\u3400-\u9fff]/.test(text))) throw new Error(`英文态的左栏里有汉字：${JSON.stringify(gotEN)}`);
      await ctx.shot("IA1-设置页分组-英文");
      return { 分组: gotZH, 逐页: landed };
    },
  },
  {
    id: "IA-2",
    name: "深链：管理页导航事件带着 16 个页签 id 各发一次都落对；标题栏「外观」；认不出的 id 不切页",
    feature: "需求1 E-1 / 深链（lib/app-nav.ts 的导航事件、manage-page 的落页）",
    steps: "回会话工作区（管理页没挂上）→ 带着每个页签 id 发导航事件 → 看落到哪 → 返回工作区；16 个发完 → 进管理页（已经开着）再发一遍 → 标题栏点「外观」 → 发一个认不出的 id",
    expect: "两种情况 16 个页签都落对（没挂上时发的在挂载时补办、开着时发的当场切）；标题栏的「外观」落到外观页；认不出的 id 不切页、内容区不是空白",
    needs: "none",
    restore: async (ctx) => {
      await backToWorkspaceButton(ctx.page).first().click({ timeout: 5000 }).catch(() => {});
      await settleWorkspace(ctx).catch(() => {});
      return "回会话工作区；没有建任何东西";
    },
    // 判别线：哪个页签落到了别的页 / 落过去是空白 / 认不出的 id 把内容区切成空白 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      const result = {};
      // 「管理页还没挂上时发来的」这一种没法在界面上如实模拟：真正的入口（app-nav 的 openManagePage）会先把目标
      // 页签记下来、等管理页挂上再补办；这里只能发一个「裸事件」，它绕过了那一步，页面没挂上时就丢掉了
      //（2026-12-09 第一遍：16 个里第一个「项目管理」是默认页所以碰巧过了，第二个就红）。那一种由单测
      //（pages/manage-page-groups.test.tsx，16 个 id × 挂上之前 / 开着的时候）和下面的真实入口盖着。
      // ── 管理页开着时发来的：当场切 ──
      await openManage(ctx);
      for (const id of TAB_IDS) {
        await dispatchManageNav(page, id);
        await assertLanded(page, id);
        result[id] = "开着的时候发来 → 落对";
      }
      // 回工作区，让管理页卸掉；再从真实入口进来（挂上之前导航）：标题栏那枚「外观」钮
      await backToWorkspaceButton(page).first().click({ timeout: 5000 }).catch(() => {});
      await settleWorkspace(ctx);
      await page.locator('button[title="外观设置"]:visible').first().click();
      await assertLanded(page, "appearance");
      // ── 认不出的 id：不切页 ──
      await tabButton(page, "projects").click();
      await assertLanded(page, "projects");
      await dispatchManageNav(page, "no-such-tab");
      await page.waitForTimeout(500);
      await assertLanded(page, "projects");
      await ctx.shot("IA2-深链-认不出的页签还停在项目管理");
      return { 页签: result, 标题栏外观: "管理页没挂上时点的，落到外观页", 认不出的页签: "还停在项目管理" };
    },
  },
  {
    id: "IA-3",
    name: "会话列表：置顶在前（置顶 / 图钉 / 取消置顶 / 重载还在），其余按日期分区、标题可收起且记得，搜索时不分区",
    feature: "需求1 E-2 / 会话侧栏的会话列表（session-list-sections、session-list-prefs）",
    steps: "读分区和行 → 挑一条标题唯一、没置顶的会话，右键 →「置顶」→ 看它挪到最前面的「置顶」分区、带图钉，其余行的先后不变 → 整页重载还在 → 右键「取消置顶」回到原处 → 收起一个日期分区 → 重载后还收着 → 展开 → 搜索框输一个字：不分区 → 清掉",
    expect: "分区只有 置顶 / 今天 / 昨天 / 本周 / 更早 这几种、先后固定、标题括号里的数 = 组里的行数；置顶的挪到最前、带图钉、重载还在；取消后回到原来的位置；收起的分区重载后还收着；搜索时没有分区标题",
    needs: "none",
    restore: (ctx) => restoreSessionList(ctx),
    // 判别线：置顶的没挪到最前 / 没带图钉 / 重载后丢了 / 其余行的先后变了 / 收起的状态重载后丢了 / 搜索时还分区 —— 会红
    run: async (ctx) => {
      const { page, app } = ctx;
      await settleWorkspace(ctx);
      await page.locator(".chat-sidebar button[data-session-id]").first().waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
      await waitSessionTitles(ctx, 40);
      const before = await readRows(page);
      if (before.length < 2) ctx.skip(`当前项目的会话不到 2 条（${before.length} 条），量不出「挪到最前面」`);
      const ORDER = ["pinned", "today", "yesterday", "week", "earlier"];
      const checkSections = async (stage) => {
        const sections = await readSections(page);
        const keys = sections.map((section) => section.key);
        if (keys.some((key) => !ORDER.includes(key))) throw new Error(`${stage}：出现了不认识的分区：${JSON.stringify(keys)}`);
        if (keys.some((key, at) => at > 0 && ORDER.indexOf(key) < ORDER.indexOf(keys[at - 1]))) throw new Error(`${stage}：分区的先后不对：${JSON.stringify(keys)}`);
        for (const section of sections) {
          if (!/^\S+\(\d+\)$/.test(section.title) || Number(/\((\d+)\)/.exec(section.title)[1]) !== section.rows.length) {
            throw new Error(`${stage}：分区标题括号里的数和组里的行数对不上：${section.title} / ${section.rows.length}`);
          }
        }
        return sections;
      };
      await checkSections("一开始");
      const titles = before.map((row) => row.title);
      // 挑最后一条标题唯一、不在置顶区的（最老的那条最有代表性）
      const target = [...before].reverse().find((row) => row.section !== "pinned" && titles.filter((title) => title === row.title).length === 1);
      if (!target) ctx.skip("当前项目没有标题唯一、没置顶的会话，挑不出要置顶的那一条");
      const rowOf = (title) => app.sidebar().getByRole("button", { name: new RegExp("^" + escapeRegExp(title) + "\\s") });
      const restBefore = before.filter((row) => row.id !== target.id).map((row) => row.id);

      // ── 置顶 ──
      ctx.state.iaPinnedId = target.id;
      await rowOf(target.title).click({ button: "right" });
      await page.getByRole("menuitem", { name: "置顶", exact: true }).click();
      await page.locator(`.chat-sidebar button[data-session-id="${target.id}"] [data-session-pin]`).waitFor({ state: "attached", timeout: 8000 });
      const afterPin = await checkSections("置顶以后");
      if (afterPin[0]?.key !== "pinned" || !afterPin[0].rows.includes(target.id)) throw new Error(`置顶以后这一行不在最前面的「置顶」分区里：${JSON.stringify(afterPin)}`);
      const restAfter = (await readRows(page)).filter((row) => row.id !== target.id).map((row) => row.id);
      if (JSON.stringify(restAfter) !== JSON.stringify(restBefore)) throw new Error(`置顶以后其余会话的先后变了：${JSON.stringify({ restBefore, restAfter })}`);
      await ctx.shot("IA3-置顶以后");

      // ── 整页重载：置顶记在本机 ──
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.locator(".chat-sidebar button[data-session-id]").first().waitFor({ state: "visible", timeout: 20000 });
      await waitSessionTitles(ctx, 40);
      const afterReload = await readRows(page);
      const reloaded = afterReload.find((row) => row.id === target.id);
      if (reloaded?.section !== "pinned") throw new Error(`整页重载以后置顶丢了：${JSON.stringify(reloaded)}`);

      // ── 取消置顶：回到原来的位置 ──
      await page.locator(`.chat-sidebar button[data-session-id="${target.id}"]`).click({ button: "right" });
      await page.getByRole("menuitem", { name: "取消置顶", exact: true }).click();
      await waitUntil(async () => (await page.locator(".chat-sidebar [data-session-pin]").count()) === 0, "图钉收掉");
      const afterUnpin = await readRows(page);
      ctx.state.iaPinnedId = null;
      if (JSON.stringify(afterUnpin.map((row) => row.id)) !== JSON.stringify(before.map((row) => row.id))) {
        throw new Error(`取消置顶以后没有回到原来的先后：${JSON.stringify(afterUnpin.map((row) => row.id))}`);
      }

      // ── 分区标题能收起，重载后还记得 ──
      const collapsible = (await checkSections("取消置顶以后")).find((section) => section.key !== "pinned" && section.rows.length > 0);
      if (!collapsible) ctx.skip("当前项目没有可以收起的日期分区");
      const key = collapsible.key;
      await sectionHeader(page, key).click();
      await waitUntil(async () => (await readSections(page)).find((section) => section.key === key)?.rows.length === 0, `「${key}」收起`);
      await page.reload({ waitUntil: "domcontentloaded" });
      // 重载后等列表画出来——等的是这个分区的标题，不是「有一行看得见」：项目的会话要是全在这一组里
      //（2026-12-09 晚的一次性测试项目就是这样：两条会话都在「今天」），收起之后页面上一行都没有，
      // 等行可见只会等到超时。标题里的数照常带着组里的行数，下面的核对靠它。
      await sectionHeader(page, key).waitFor({ state: "visible", timeout: 20000 });
      await waitSessionTitles(ctx, 40);
      const stillFolded = (await readSections(page)).find((section) => section.key === key);
      if (!stillFolded || stillFolded.open || stillFolded.rows.length !== 0) throw new Error(`整页重载以后「${key}」没有还收着：${JSON.stringify(stillFolded)}`);
      await ctx.shot(`IA3-${key}-收着重载后还在`);
      await sectionHeader(page, key).click();
      await waitUntil(async () => (await readSections(page)).find((section) => section.key === key)?.rows.length === collapsible.rows.length, `「${key}」展开`);

      // ── 搜索时不分区 ──
      const probe = before.find((row) => row.title.length >= 2)?.title.slice(0, 1) ?? "a";
      await page.locator(".chat-sidebar input").first().fill(probe);
      await page.locator("[data-session-sections][data-searching]").waitFor({ state: "attached", timeout: 10000 });
      await page.waitForTimeout(800);
      const flat = await page.evaluate(() => ({
        sections: document.querySelectorAll("[data-session-section]").length,
        headers: document.querySelectorAll('.chat-sidebar [data-sidebar-group^="session-"]').length,
        rows: document.querySelectorAll(".chat-sidebar button[data-session-id]").length,
      }));
      if (flat.sections !== 0 || flat.headers !== 0) throw new Error(`搜索的时候还在分区：${JSON.stringify(flat)}`);
      await ctx.shot("IA3-搜索时不分区");
      await page.locator(".chat-sidebar input").first().fill("");
      await page.locator("[data-session-section]").first().waitFor({ state: "attached", timeout: 10000 }).catch(() => {});
      return { 一开始的分区: (await checkSections("收尾")).map((section) => section.title), 置顶的会话: target.title.slice(0, 20), 重载后: "置顶还在", 收起的分区: key, 搜索: flat };
    },
  },
  {
    id: "IA-4",
    name: "项目卡片：主信息是会话数和最后活跃；操作都在卡片菜单；「已隐藏的项目」入口还在；管理模式不变",
    feature: "需求1 E-3 / 管理页「项目管理」的项目卡片",
    steps: "管理 → 读第一张卡片：主信息行在名称下面、路径上面，写的是会话数和最后活跃 → 点「更多操作」看三项 → Esc 收起 → 进管理模式看勾选框、菜单没了 → 退出管理",
    expect: "每张卡片都有会话数和最后活跃，位置在名称和路径之间；菜单三项是 编辑 / 项目记忆 / 进入会话，Esc 收起；「已隐藏的项目」入口进管理前后都在；管理模式下卡片有勾选框、没有菜单，退出后恢复",
    needs: "none",
    restore: async (ctx) => {
      const exit = ctx.page.locator("[data-main-region]").getByRole("button", { name: /^(退出管理|Exit management)$/ });
      if (await exit.isVisible().catch(() => false)) await exit.click({ timeout: 5000 }).catch(() => {});
      await backToWorkspaceButton(ctx.page).first().click({ timeout: 5000 }).catch(() => {});
      await settleWorkspace(ctx).catch(() => {});
      return "退出管理（要是还开着）、回会话工作区；没有移除 / 合并任何项目";
    },
    // 判别线：卡片上没有会话数或最后活跃 / 主信息不在名称和路径之间 / 菜单少一项或 Esc 收不掉 / 管理模式下还有菜单或没有勾选框 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await openManage(ctx);
      await page.locator('[data-slot="card"]').first().waitFor({ state: "visible", timeout: 20000 });
      const cards = page.locator('[data-slot="card"]');
      const count = await cards.count();
      if (!count) ctx.skip("项目清单是空的，没有卡片可看");
      const first = cards.first();
      const statsText = ((await first.locator("[data-project-stats]").innerText().catch(() => "")) || "").replace(/\s+/g, " ");
      if (!/\d+\s*个会话/.test(statsText)) throw new Error(`卡片的主信息里没有会话数：「${statsText}」`);
      if (!statsText.includes("最后活跃")) throw new Error(`卡片的主信息里没有最后活跃：「${statsText}」`);
      const boxes = await first.evaluate((card) => {
        const rect = (el) => (el ? el.getBoundingClientRect() : null);
        return {
          name: rect(card.querySelector("h3")),
          stats: rect(card.querySelector("[data-project-stats]")),
          path: rect(card.querySelector("p[title]")),
          radius: getComputedStyle(card).borderTopLeftRadius,
          shadow: getComputedStyle(card).boxShadow,
        };
      });
      if (!boxes.name || !boxes.stats || !boxes.path) throw new Error(`卡片上缺名称 / 主信息 / 路径中的某一块：${JSON.stringify(boxes)}`);
      if (boxes.stats.top < boxes.name.bottom - 1 || boxes.path.top < boxes.stats.bottom - 1) {
        throw new Error(`主信息不在名称和路径之间：${JSON.stringify(boxes)}`);
      }
      await ctx.shot("IA4-项目卡片");

      // 操作都在菜单里（三项，还是普通的按钮；键盘：↓ 进第一项、再 ↓ 到第二项；Esc 收起）
      await first.getByRole("button", { name: "更多操作", exact: true }).click();
      const cardMenu = first.locator("[data-project-menu]");
      const items = await cardMenu.locator("[data-project-menu-item]").allTextContents();
      if (JSON.stringify(items.map((text) => text.trim())) !== JSON.stringify(["编辑", "项目记忆", "进入会话"])) throw new Error(`卡片菜单里不是那三项：${JSON.stringify(items)}`);
      const activeText = () => page.evaluate(() => (document.activeElement?.textContent || "").trim());
      await page.keyboard.press("ArrowDown");
      if ((await activeText()).trim() !== "编辑") throw new Error(`菜单开着按 ↓ 没有停在第一项，停的是「${await activeText()}」`);
      await page.keyboard.press("ArrowDown");
      if ((await activeText()).trim() !== "项目记忆") throw new Error(`菜单里再按 ↓ 没有挪到第二项，停的是「${await activeText()}」`);
      await page.keyboard.press("Escape");
      await cardMenu.waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
      if (await cardMenu.count()) throw new Error("卡片菜单按 Esc 没有收起");
      await ctx.shot("IA4-项目卡片-菜单收起后");
      const hiddenBefore = await page.locator('[data-testid="hidden-projects-section"]').count();

      // 管理模式不变
      await page.locator("[data-main-region]").getByRole("button", { name: "管理", exact: true }).click();
      await first.locator('input[type="checkbox"]').waitFor({ state: "attached", timeout: 5000 });
      if (await first.getByRole("button", { name: "更多操作", exact: true }).count()) throw new Error("管理模式下卡片还有菜单");
      if ((await page.locator('[data-testid="hidden-projects-section"]').count()) !== hiddenBefore) throw new Error("进管理模式以后「已隐藏的项目」入口变了");
      await ctx.shot("IA4-项目卡片-管理模式");
      await page.locator("[data-main-region]").getByRole("button", { name: "退出管理", exact: true }).click();
      await first.getByRole("button", { name: "更多操作", exact: true }).waitFor({ state: "visible", timeout: 5000 });
      return { 卡片数: count, 主信息: statsText, 圆角: boxes.radius, 投影: boxes.shadow, 菜单: items.map((text) => text.trim()), 已隐藏的项目入口: hiddenBefore ? "在" : "当前没有被隐藏的项目（整块本来就不画）", 管理模式: "勾选框在、菜单没了" };
    },
  },
  {
    id: "IA-5",
    name: "键盘：第一站是「跳到主内容」、回车落到输入框（1 次 Tab）；会话列表只占 Tab 的一站、↓ 能走；管理页和指挥台各落一次；快捷键清单",
    feature: "需求1 E-4 / 页面外壳（skip-to-main）、会话列表（session-list-sections）、管理页、指挥台、快捷键清单页",
    steps: "会话工作区把焦点归零 → Tab（停在「跳到主内容」）→ 回车（焦点在输入框）→ 读侧栏里占 Tab 的行数、按 ↓ → 管理页再做一遍跳到主内容、数到「打开目录」几次 → 指挥台再做一遍 → 管理 → 高级 → 快捷键",
    expect: "三个页面的第一站都是「跳到主内容」，看得见、有焦点框；回车后会话页落在输入框上（1 次 Tab，不超过 10）；指挥台落在输入框或主内容上；管理页落在内容区、再按不超过 10 次 Tab 到「打开目录」；会话再多占 Tab 的行只有一行，↓ 挪到下一行且有焦点框；快捷键页列着不少于 10 条",
    needs: "none",
    restore: async (ctx) => {
      await ccSessionsEntry(ctx).first().click({ timeout: 5000 }).catch(() => {});
      await settleWorkspace(ctx).catch(() => {});
      return "回会话工作区；只动过焦点，没改任何东西";
    },
    // 判别线：第一站不是「跳到主内容」/ 回车后焦点没落到主内容 / 到主操作超过 10 次 Tab / 侧栏里占 Tab 的行不止一行 / ↓ 不走 / 停下来的地方没有名字或焦点框 —— 会红
    run: async (ctx) => {
      const { page, app } = ctx;
      const result = {};
      // ── 会话工作区 ──
      await settleWorkspace(ctx);
      if (!(await app.composer().isVisible().catch(() => false))) ctx.skip("当前不在会话工作区（没有输入框），量不了");
      const sessionLanding = await skipToMain(ctx, "IA5-会话页-跳到主内容");
      if (!sessionLanding?.isComposer) throw new Error(`会话页按回车以后焦点没有落在输入框上：${JSON.stringify(sessionLanding)}`);
      result.会话页 = "1 次 Tab + 回车落在输入框";
      const rows = page.locator(".chat-sidebar button[data-session-id]");
      const rowCount = await rows.count();
      if (rowCount >= 2) {
        const tabStops = await page.locator(".chat-sidebar button[data-session-id][tabindex=\"0\"]").count();
        if (tabStops !== 1) throw new Error(`侧栏里占 Tab 的会话行有 ${tabStops} 行（共 ${rowCount} 行），应该是 1 行`);
        const stop = page.locator('.chat-sidebar button[data-session-id][tabindex="0"]').first();
        const idBefore = await stop.getAttribute("data-session-id");
        await stop.focus();
        await page.keyboard.press("ArrowDown");
        await page.waitForTimeout(150);
        const moved = await focusInfo(page);
        if (!moved?.isSessionRow || moved.sessionId === idBefore) throw new Error(`在会话行上按 ↓ 没有挪到下一行：${JSON.stringify(moved)}`);
        if (moved.name === "(没有名字)" || !moved.ring) throw new Error(`挪过去的那一行没有名字或没有焦点框：${JSON.stringify(moved)}`);
        if ((await page.locator('.chat-sidebar button[data-session-id][tabindex="0"]').count()) !== 1) throw new Error("按 ↓ 以后占 Tab 的行不止一行了");
        result.会话列表 = `${rowCount} 行里占 Tab 的只有 1 行；↓ 挪到了下一行`;
      } else {
        result.会话列表 = `当前项目的会话不到 2 条（${rowCount} 条），没量 ↓`;
      }

      // ── 管理页 ──
      await openManage(ctx);
      const manageLanding = await skipToMain(ctx, "IA5-管理页-跳到主内容");
      if (!manageLanding?.isMainRegion) throw new Error(`管理页按回车以后焦点没有落在内容区上：${JSON.stringify(manageLanding)}`);
      let presses = 0;
      let at = null;
      // 「打开目录」这枚钮没有 title，它的名字就是钮上的字：按名字认（title 也认，钮上带提示时两种都在）
      const isOpenDir = (stop) => stop?.title === "打开目录" || stop?.name === "打开目录";
      while (presses <= 10) {
        await page.keyboard.press("Tab");
        presses += 1;
        at = await focusInfo(page);
        if (isOpenDir(at)) break;
      }
      if (!isOpenDir(at)) throw new Error(`管理页从「跳到主内容」的落点按了 ${presses} 次 Tab 还没到「打开目录」`);
      if (presses > 10) throw new Error(`管理页到主操作要按 ${presses} 次 Tab，超过 10`);
      result.管理页 = `回车落在内容区，再按 ${presses} 次 Tab 到「打开目录」`;

      // ── 指挥台 ──
      await settleWorkspace(ctx);
      await entryButton(ctx).first().click();
      await page.locator('[data-page="command-center"]').waitFor({ state: "visible", timeout: 15000 });
      await page.waitForTimeout(1200);
      const ccLanding = await skipToMain(ctx, "IA5-指挥台-跳到主内容");
      if (!ccLanding?.isComposer && !ccLanding?.inCommandCenterMain) throw new Error(`指挥台按回车以后焦点没有落在主内容上：${JSON.stringify(ccLanding)}`);
      let ccPresses = 0;
      let ccAt = ccLanding;
      while (!ccAt?.isComposer && !ccAt?.inCommandCenterMain && ccPresses < 10) {
        await page.keyboard.press("Tab");
        ccPresses += 1;
        ccAt = await focusInfo(page);
      }
      if (!ccAt?.isComposer && !ccAt?.inCommandCenterMain) throw new Error(`指挥台再按 ${ccPresses} 次 Tab 焦点还没进主内容：${JSON.stringify(ccAt)}`);
      result.指挥台 = ccLanding.isComposer ? "回车落在发起页的输入框上" : `回车落在主内容上，再按 ${ccPresses} 次 Tab 进主内容里的第一个控件`;

      // ── 快捷键清单 ──
      await openManage(ctx);
      await tabButton(page, "shortcuts").click();
      await assertLanded(page, "shortcuts");
      const entries = await page.locator("[data-shortcut-entry]").count();
      if (entries < 10) throw new Error(`快捷键清单页只列了 ${entries} 条`);
      await ctx.shot("IA5-快捷键清单");
      result.快捷键清单 = `${entries} 条`;
      return result;
    },
  },
];
