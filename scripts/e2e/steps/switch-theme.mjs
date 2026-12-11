/**
 * 功能脚本：切换主题（v0.10.1「脚本按功能组织」，2026-12-11 用户裁决：「我测试不同主题对话页面的场景时候，就可以引入
 * 这个脚本 + 主题切换到脚本，两个脚本就能完成不同主题对话页面这个场景」）。
 *
 * 只放「怎么做一件事」和落点校验：进外观页、选一个主题、等它真的生效、读当前主题。场景自己的断言（主题卡长得对不对、
 * 像素对不对）写在场景脚本里。从 `blocks/appearance.mjs` 抽出来的，那边改为从这里引入。
 *
 * 用法（场景脚本里）：
 *   import { currentTheme, selectTheme } from "../steps/switch-theme.mjs";
 *   const before = await currentTheme(ctx);
 *   await selectTheme(ctx, "dark");
 *   // ……这里做场景自己的事（比如发一句话看对话页面）
 *   await selectTheme(ctx, before);   // 收尾选回原来的
 */
import { settleWorkspace } from "../blocks/common-v0100.mjs";

/** 标题栏的「外观」钮（读屏名字随语言变；title 不变）。 */
export const appearanceEntry = (app) => app.page.locator('button[title="外观设置"]').first();

/** 内置的三档配色：id → 外观页上卡的名字。 */
export const BUILTIN_NAMES = { light: "浅色", colorful: "彩色", dark: "暗色" };

export const isBuiltin = (theme) => theme in BUILTIN_NAMES;

/** 进外观页，等密度那一组画出来（它读完设置才画）。 */
export async function openAppearance(ctx) {
  await settleWorkspace(ctx);
  await appearanceEntry(ctx.app).click();
  await ctx.app.page.locator("[data-density-setting] [data-density-option]").first().waitFor({ state: "visible", timeout: 20000 });
}

/** 名字正好是 name 的那张主题卡。 */
export const cardNamed = (page, name) => page.locator("[data-theme-card]").filter({ has: page.getByText(name, { exact: true }) }).first();

/** 预览子树上带着这个主题 id 的那张卡。 */
export const cardOfTheme = (page, theme) => page.locator("[data-theme-card]").filter({ has: page.locator(`[data-jishu-theme="${theme}"]`) }).first();

/** 根元素上现在生效的是什么（内置档在 data-theme 上，插件主题在 data-jishu-theme 上）。 */
export const activeOnRoot = (page) =>
  page.evaluate(() => ({
    base: document.documentElement.getAttribute("data-theme"),
    plugin: document.documentElement.getAttribute("data-jishu-theme"),
  }));

/** 等某个主题真的生效：内置档 = 根元素上是它且没有插件痕迹；插件主题 = 根元素上挂着它的 id。 */
export async function waitThemeActive(page, theme, what = theme) {
  const active = () =>
    page.evaluate((want) => {
      const root = document.documentElement;
      const plugin = root.getAttribute("data-jishu-theme");
      if (want === "light" || want === "colorful" || want === "dark") return plugin === null && root.getAttribute("data-theme") === want;
      return plugin === want;
    }, theme);
  const deadline = Date.now() + 15000;
  for (;;) {
    if (await active()) return;
    if (Date.now() > deadline) throw new Error(`等「${what}」生效超时：根元素上是 ${JSON.stringify(await activeOnRoot(page))}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

/** 经界面选一个主题（内置档按名字，插件主题按预览子树上的 id），等它真的生效。 */
export async function selectTheme(ctx, theme) {
  await openAppearance(ctx);
  const card = isBuiltin(theme) ? cardNamed(ctx.page, BUILTIN_NAMES[theme]) : cardOfTheme(ctx.page, theme);
  if (!(await card.count())) throw new Error(`外观页上找不到主题 ${theme} 的卡`);
  await card.locator("button").first().click();
  await waitThemeActive(ctx.page, theme, theme);
}

/** 当前选的主题（问后端，只读）。点完那一瞬间根元素就换了，后端落盘要再晚一点——要拿它下结论时多读几遍。 */
export const currentTheme = (ctx) => ctx.app.invoke("load_theme");
