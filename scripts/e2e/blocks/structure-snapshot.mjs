/**
 * 积木：结构快照——纯重构（只搬位置、不改行为）的前后对照用。
 *
 * 一个页面在若干个「镜头」下各存一份 outerHTML。重构前跑一轮、重构后再跑一轮，拿
 * scripts/e2e/compare-structure.mjs 把两轮逐字节比对：
 *   重构前：node scripts/e2e/run.mjs --suite structure --out <目录A>
 *   重构后：node scripts/e2e/run.mjs --suite structure --out <目录B>
 *   比对：  node scripts/e2e/compare-structure.mjs <目录A> <目录B>
 *
 * 镜头怎么选：要动哪块，就让它会变的样子各出一个镜头——默认态、激活态（选了筛选片 / 输了搜索词）、
 * 弹窗。只拍默认态的话，点了才有差别的那些代码搬错了也看不出来。
 * 快照存在 <out>/结构快照/<镜头名>.html，每个镜头另截一张同名截图。
 *
 * 拍之前等数据读完（2026-12-08 拆插件中心页面文件时踩过）：清单晚到的那一下拍下来和读到之后不一样
 * （扩展包页签的计数先是「–」〔2026-12-08 前是 0〕、清单到了才是真实数量）。两道保险：进页面时等「读完了」的迹象，拍每个镜头时
 * 隔一会儿连拍两次、一样才算数。弹窗的 id 是每次打开现编的号（Radix），两次打开同一个弹窗存下来的 HTML
 * 不逐字节相同——由比对脚本抹平后再比。
 *
 * 这个场景包里的用例自己只判「每个镜头都拍到了、内容不为空、连拍两次一样」；重构前后是否一致由比对脚本判。
 * 要给别的页面加镜头：在 structurePages 里照「插件中心」「应用外壳」的写法加一项（open = 怎么进到这个页面并等数据读完，
 * walk = 怎么一步一步走、走到哪一步拍哪个镜头），用例表自动跟着多一条。
 */
import fs from "node:fs";
import path from "node:path";
import { expect } from "../lib-pw.mjs";
import { manageMenu, openManage, settleWorkspace } from "./common-v0100.mjs";

/** 快照在各轮输出目录下的子目录名（比对脚本认的是同一个名字）。 */
export const SNAPSHOT_DIR = "结构快照";

/** 拍一个镜头：隔一会儿连拍两次、一样才算数；存到 <out>/结构快照/<镜头名>.html。返回 { key, bytes }。 */
export async function captureStructure(ctx, key, locator) {
  const htmlOf = () => locator.evaluate((el) => el.outerHTML);
  let html = await htmlOf();
  const deadline = Date.now() + 15000;
  for (;;) {
    await ctx.page.waitForTimeout(700);
    const again = await htmlOf();
    if (again === html) break;
    html = again;
    if (Date.now() > deadline) throw new Error(`镜头「${key}」15 秒内没稳定下来（连拍两次一直不一样）`);
  }
  if (html.length < 200) throw new Error(`镜头「${key}」几乎没内容（${html.length} 字节）——要拍的那块没画出来`);
  const file = path.join(ctx.cfg.out, SNAPSHOT_DIR, `${key}.html`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, html);
  await ctx.shot(key).catch(() => {});
  return { key, bytes: html.length };
}

/** 插件中心的五个分类页签（名字随界面语言变；运行器默认先把界面切到中文）。 */
const PLUGIN_TABS = [
  ["核心引擎", /^(核心引擎|Core engines?)/],
  ["技能", /^(技能|Skills)/],
  ["MCP", /^MCP/],
  ["扩展包", /^(扩展包|Extensions?)/],
  ["自定义与外观", /^(自定义与外观|Custom & appearance|Custom)/],
];

/**
 * 页面表：每项 { id, name, minViews, steps, expect, open, walk }。
 * open(ctx) 进到这个页面、等数据读完，返回给 walk 用的句柄；walk(ctx, 句柄, capture) 一步一步走，
 * 走到哪一步拍哪个镜头。镜头名用「种类-名字」，两轮对得上就行。
 */
export const structurePages = [
  {
    id: "plugins",
    name: "插件中心",
    minViews: 12,
    steps: "管理 → 插件中心 → 等数据读完 → 五个页签各拍一份 → 输搜索词「mcp」→ 核心引擎页签第一张卡的「设置」弹窗 → 三个筛选组各点第二个筛选片、拍完点回「全部」→ 带面板的卡的「面板」弹窗 → 扩展包卡的「详情」弹窗 → 回核心引擎页签",
    expect: "拍到的镜头不少于 12 个，每个内容不为空、隔一会儿连拍两次一样；HTML 存在 <out>/结构快照/ 下。重构前后各跑一轮，用 compare-structure.mjs 比对应当逐字节一致（弹窗现编的 id 抹平后比）——不一致就是搬变了",
    open: async (ctx) => {
      const { page } = ctx;
      await openManage(ctx);
      await manageMenu(page).getByRole("button", { name: /^(插件中心|Plugins)/ }).first().click();
      const root = page.locator("div.overflow-y-auto.p-6").filter({ has: page.getByRole("button", { name: PLUGIN_TABS[0][1] }) }).first();
      await root.waitFor({ state: "visible", timeout: 15000 });
      // 等数据读完：「重新加载」可点，并且扩展包页签的计数是个数字——已装扩展清单要等五个读取里最慢的那个
      //（实装版本要跑 npm）回来才到。没读到之前计数写「–」（2026-12-08 起，D9 丙；以前写 0），所以这里等「是数字」：
      // 读到了是 0 也算，一个扩展包都没装的机器照样等得到。读不到的机器上一直是「–」，等满 8 秒照走。
      await expect(root.getByRole("button", { name: /^(重新加载|Reload)/ }).first()).toBeEnabled({ timeout: 20000 });
      await expect(root.getByRole("button", { name: PLUGIN_TABS[3][1] }).first()).toHaveText(/(?:^|[^\d])\d$/, { timeout: 8000 }).catch(() => {});
      return root;
    },
    walk: async (ctx, root, capture) => {
      const { page } = ctx;
      // 基础弹窗（ui/dialog）和详情抽屉都是 role="dialog"（2026-12-08 起前者也带 aria-modal）——照旧按 role 找最后一个
      const modal = () => page.locator('[role="dialog"]').last();
      const closeDialog = async () => {
        await page.keyboard.press("Escape").catch(() => {});
        await modal().waitFor({ state: "hidden", timeout: 8000 }).catch(() => {});
      };
      const tab = (re) => root.getByRole("button", { name: re }).first();

      for (const [key, re] of PLUGIN_TABS) {
        await tab(re).click();
        await capture(`页签-${key}`, root);
      }

      // 搜索是跨分类的：在核心引擎页签输一个词，别的页签里命中的件也出来
      await tab(PLUGIN_TABS[0][1]).click();
      const search = root.getByPlaceholder(/搜索 id/).first();
      if (await search.isVisible().catch(() => false)) {
        await search.fill("mcp");
        await capture("搜索-mcp", root);
        await search.fill("");
      } else ctx.warn("没找到搜索框：搜索态这个镜头没拍");

      // 卡片详情弹窗：核心引擎页签第一张卡的「设置」
      const settings = root.getByRole("button", { name: /^设置$|^Settings$/ }).first();
      if (await settings.isVisible().catch(() => false)) {
        await settings.click();
        await modal().waitFor({ state: "visible", timeout: 8000 });
        await capture("弹窗-卡片设置", modal());
        await closeDialog();
      } else ctx.warn("核心引擎页签里没找到「设置」按钮：卡片详情弹窗这个镜头没拍");

      // 三个筛选组各点第二个筛选片，拍完点回「全部」
      for (const label of ["实现", "来源", "形态"]) {
        const group = root.locator("span", { hasText: new RegExp(`^${label}$`) }).first().locator("xpath=..");
        const chips = group.locator("button");
        if ((await chips.count()) < 2) {
          ctx.warn(`没找到「${label}」这一组筛选片：这个镜头没拍`);
          continue;
        }
        await chips.nth(1).click();
        await capture(`筛选-${label}`, root);
        await chips.nth(0).click();
      }

      // 声明式面板弹窗：核心引擎页签里带「面板」按钮的卡（哪一张是运行时找的，不写死）
      const panelButton = root.getByRole("button", { name: /^(面板|Panel)$/ }).first();
      if (await panelButton.isVisible().catch(() => false)) {
        await panelButton.click();
        await modal().waitFor({ state: "visible", timeout: 8000 });
        await capture("弹窗-面板", modal());
        await closeDialog();
      } else ctx.warn("核心引擎页签里没有带「面板」按钮的卡：面板弹窗这个镜头没拍");

      // 扩展包详情弹窗：扩展包页签里带「详情」按钮的卡
      await tab(PLUGIN_TABS[3][1]).click();
      const detailButton = root.locator('button[aria-label="详情"]').first();
      if (await detailButton.isVisible().catch(() => false)) {
        await detailButton.click();
        await modal().waitFor({ state: "visible", timeout: 8000 });
        await capture("弹窗-扩展包详情", modal());
        await closeDialog();
      } else ctx.warn("扩展包页签里没有带「详情」按钮的卡：扩展包详情弹窗这个镜头没拍");

      // 页签选择会被记住：回到第一个页签，不给后面的人留下意外
      await tab(PLUGIN_TABS[0][1]).click();
    },
  },
  {
    id: "shell",
    name: "应用外壳（标题栏）",
    minViews: 4,
    steps: "会话工作区（侧栏展开）拍标题栏 → 点「收起侧栏」、等停稳再拍 → 点图标栏的「展开侧栏」展开回去 → 进指挥台拍标题栏（任务条）→ 回会话工作区 → 管理页拍标题栏",
    expect: "拍到的镜头不少于 4 个，每个内容不为空、隔一会儿连拍两次一样。重构前后各跑一轮逐字节比对——标题栏的结构（左区、标签条、窗口键）和拖拽区属性都在快照里，搬动它们时用得上",
    open: async (ctx) => {
      await settleWorkspace(ctx);
      return null;
    },
    walk: async (ctx, _handle, capture) => {
      const { page } = ctx;
      const bar = page.locator("[data-titlebar]").first();
      /** 等侧栏折叠走到停稳的那一步。 */
      const waitStage = (stage) =>
        page.waitForFunction((want) => document.querySelector(".chat-sidebar")?.getAttribute("data-sidebar-stage") === want, stage, { timeout: 8000 });
      await bar.waitFor({ state: "visible", timeout: 10000 });
      await capture("会话工作区-侧栏展开", bar);
      await page.locator('button[title="收起侧栏"]').first().click();
      await waitStage("collapsed");
      await page.waitForTimeout(500);
      await capture("会话工作区-侧栏收起", bar);
      await page.locator('.chat-sidebar [data-sidebar-rail] button[title="展开侧栏"]').first().click();
      await waitStage("expanded");
      await page.waitForTimeout(500);
      await page.locator('[data-workspace-entry="command-center"]').first().click();
      await page.locator('[data-page="command-center"]').first().waitFor({ state: "visible", timeout: 20000 });
      await page.waitForTimeout(1500);
      await capture("指挥台", bar);
      await page.locator('[data-page="command-center"] [data-workspace-entry="sessions"]').first().click();
      await page.locator('[data-page="command-center"]').first().waitFor({ state: "hidden", timeout: 15000 }).catch(() => {});
      await openManage(ctx);
      await capture("管理页", bar);
    },
  },
];

export const structureCases = structurePages.map((p, i) => ({
  id: `SN-${i + 1}`,
  name: `${p.name}的结构快照（纯重构前后对照用）`,
  feature: "测试基建 / 结构快照",
  steps: p.steps,
  expect: p.expect,
  needs: "none",
  restore: async (ctx) => {
    await ctx.page.keyboard.press("Escape").catch(() => {});
    await settleWorkspace(ctx);
    return "关掉可能开着的弹窗，回会话工作区";
  },
  run: async (ctx) => {
    const handle = await p.open(ctx);
    const shot = [];
    await p.walk(ctx, handle, async (key, locator) => {
      shot.push(await captureStructure(ctx, key, locator));
    });
    if (shot.length < p.minViews) throw new Error(`只拍到 ${shot.length} 个镜头（应不少于 ${p.minViews}）`);
    return Object.fromEntries(shot.map((s) => [s.key, `${s.bytes} 字节`]));
  },
}));
