/**
 * 积木：v0.10.1 需求1 D 部分「自定义外观」的界面层（不需要模型与网络；开发实例或直启的正式构建上都能跑）。
 * 覆盖主题卡 = 界面预览（TH-1）、界面密度三档（TH-2）、回落态与一键启用（TH-3）、主题向导（TH-4 / TH-5）。
 *
 * 这几块会动真实设置，各块收尾在 restore 里调回并读回（成败、超时、Ctrl+C 中断都执行）：
 * - TH-2 真的改一次界面密度，收尾选回运行前的那一档；
 * - TH-3 真的停用一次随包的示范主题「午夜蓝」再经界面启用，收尾把主题选回运行前的那个；
 * - TH-5 经向导真的建一个主题插件（写在用户目录的 plugins 下）、选用、再经界面删掉；
 * - TH-6 真的改一次两个字号档位，收尾写回运行前的值。
 */
import { settleWorkspace } from "./common-v0100.mjs";

/** 标题栏的「外观」钮（读屏名字随语言变；title 不变）。 */
const appearanceEntry = (app) => app.page.locator('button[title="外观设置"]').first();
const BUILTIN_NAMES = { light: "浅色", colorful: "彩色", dark: "暗色" };
const DEMO_THEME = "session.theme-midnight";
const isBuiltin = (theme) => theme in BUILTIN_NAMES;

/** 进外观页，等密度那一组画出来（它读完设置才画）。 */
async function openAppearance(ctx) {
  await settleWorkspace(ctx);
  await appearanceEntry(ctx.app).click();
  await ctx.app.page.locator("[data-density-setting] [data-density-option]").first().waitFor({ state: "visible", timeout: 20000 });
}

/** 名字正好是 name 的那张主题卡。 */
const cardNamed = (page, name) => page.locator("[data-theme-card]").filter({ has: page.getByText(name, { exact: true }) }).first();

/** 预览子树上带着这个主题 id 的那张卡。 */
const cardOfTheme = (page, theme) => page.locator("[data-theme-card]").filter({ has: page.locator(`[data-jishu-theme="${theme}"]`) }).first();

/** 根元素上现在生效的是什么。 */
const activeOnRoot = (page) =>
  page.evaluate(() => ({
    base: document.documentElement.getAttribute("data-theme"),
    plugin: document.documentElement.getAttribute("data-jishu-theme"),
  }));

/** 等某个主题真的生效：内置档 = 根元素上是它且没有插件痕迹；插件主题 = 根元素上挂着它的 id。 */
async function waitActive(page, theme, what) {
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

/** 经界面选一个主题（内置档按名字，插件主题按预览子树上的 id）。 */
async function selectThemeViaUi(ctx, theme) {
  await openAppearance(ctx);
  const card = isBuiltin(theme) ? cardNamed(ctx.page, BUILTIN_NAMES[theme]) : cardOfTheme(ctx.page, theme);
  if (!(await card.count())) throw new Error(`外观页上找不到主题 ${theme} 的卡`);
  await card.locator("button").first().click();
  await waitActive(ctx.page, theme, theme);
}

/** 当前选的主题 + 午夜蓝启没启用（问后端，只读）。 */
async function readThemeState(ctx) {
  const theme = await ctx.app.invoke("load_theme");
  const list = await ctx.app.invoke("plugin_list").catch(() => null);
  const demo = (list?.plugins ?? []).find((p) => p.id === DEMO_THEME) ?? null;
  return { theme, demoPresent: Boolean(demo), demoEnabled: demo ? Boolean(demo.enabled) : null };
}

/** 收尾：主题选回运行前的那个；午夜蓝的启停恢复原样。 */
async function restoreTheme(ctx, before) {
  const notes = [];
  if (before.demoPresent && before.demoEnabled !== null) {
    const now = await readThemeState(ctx);
    if (now.demoEnabled !== before.demoEnabled) {
      await ctx.app.invoke("plugin_set_enabled", { pluginId: DEMO_THEME, enabled: before.demoEnabled });
      notes.push(`午夜蓝${before.demoEnabled ? "启用" : "停用"}已恢复`);
    }
  }
  const current = await ctx.app.invoke("load_theme");
  if (current !== before.theme) {
    await selectThemeViaUi(ctx, before.theme);
    notes.push(`主题已选回 ${before.theme}`);
  }
  // 点完那一瞬间根元素就换了，后端落盘要再晚一点：等它存到再下结论（最多 5 秒）
  const deadline = Date.now() + 5000;
  let after = await ctx.app.invoke("load_theme");
  while (after !== before.theme && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    after = await ctx.app.invoke("load_theme");
  }
  if (after !== before.theme) throw new Error(`主题没有调回来：现在是 ${after}，运行前是 ${before.theme}`);
  return notes.join("；") || "不需要（本块没改主题）";
}

/** 量一个真实的行高（侧栏列表行接的是 --row-h）和根字号。 */
const measureRows = (page) =>
  page.evaluate(() => {
    const row = [...document.querySelectorAll('[class*="h-(--row-h)"], [class*="min-h-(--row-h)"]')].find((el) => el.getBoundingClientRect().height > 0);
    return {
      density: getComputedStyle(document.documentElement).getPropertyValue("--density").trim(),
      rowH: row ? Math.round(row.getBoundingClientRect().height * 100) / 100 : null,
      rootFont: getComputedStyle(document.documentElement).fontSize,
      token: getComputedStyle(document.documentElement).getPropertyValue("--row-h").trim(),
    };
  });

export const appearanceCases = [
  {
    id: "TH-1",
    name: "外观页的主题卡是界面预览的缩小版",
    feature: "外观页 · 主题卡（D-5）",
    steps: "进外观页 → 数系统配色和我的配色的卡 → 量每张卡里的预览框 → 看预览里有没有写死的颜色 → 回工作区",
    expect: "系统配色三张卡，每张里恰好一个 160×100 的预览子树；我的配色每张同样；预览里除了画布的尺寸没有任何行内样式",
    needs: "none",
    run: async (ctx) => {
      await openAppearance(ctx);
      const { page } = ctx;
      const system = ["浅色", "彩色", "暗色"];
      for (const name of system) {
        if (!(await cardNamed(page, name).count())) throw new Error(`外观页上没有「${name}」这张卡`);
      }
      const cards = page.locator("[data-theme-card]");
      const count = await cards.count();
      if (count < 3) throw new Error(`外观页只有 ${count} 张主题卡（系统三张都不够）`);
      const frames = await page.evaluate(() =>
        [...document.querySelectorAll("[data-theme-card]")].map((card) => {
          const frame = card.querySelector("[data-jishu-theme-preview-frame=card]");
          if (!frame) return { name: card.querySelector("span")?.textContent ?? "", frame: null };
          const rect = frame.getBoundingClientRect();
          const root = frame.querySelector("[data-jishu-theme-preview]");
          // 预览里除了画布的尺寸和缩放，不该有任何行内样式（颜色全走令牌）
          const inline = [...root.querySelectorAll("[style]")].length;
          return { name: card.querySelector("span")?.textContent ?? "", frame: { w: rect.width, h: rect.height }, base: root.getAttribute("data-theme"), inline };
        }),
      );
      const broken = frames.filter((f) => !f.frame || f.frame.w !== 160 || f.frame.h !== 100 || f.inline !== 0);
      if (broken.length) throw new Error(`这些卡的预览不对：${JSON.stringify(broken)}`);
      const noPreview = frames.filter((f) => !f.frame);
      if (noPreview.length) throw new Error(`这些卡里没有预览：${noPreview.map((f) => f.name).join("、")}`);
      await ctx.shot("TH-1-外观页-主题卡");
      await settleWorkspace(ctx);
      return { 卡数: count, 卡: frames.map((f) => `${f.name}（基座 ${f.base}）`) };
    },
  },
  {
    id: "TH-2",
    name: "界面密度三档：选了立刻生效、重启保持",
    feature: "外观页 · 界面密度（D-7）",
    steps: "读后端现在的密度 → 回工作区量侧栏行高 → 外观页选「紧凑」→ 再量 → 选「宽松」→ 再量 → 整页重载再量 → 收尾选回运行前的那一档",
    expect: "紧凑 = 0.875（32px 的行变 28px）、宽松 = 1.125（36px）；根字号和圆角不随密度变；后端存的就是选中的；重载后还在",
    needs: "none",
    restore: async (ctx) => {
      const want = ctx.state.densityRestore;
      if (want === undefined) return "不需要（本块没读到运行前的密度）";
      await openAppearance(ctx);
      // 运行前没设置过（null）：界面上选回「标准」——观感和没设置时一样，但状态文件里会多一个显式的「标准」；
      // 要文件也和运行前逐字一样，只能在应用关着的时候把这个键从 state.json 里去掉（打包记录里写着怎么做）。
      await ctx.page.locator(`[data-density-option=${want ?? "standard"}]`).check();
      const read = await ctx.app.invoke("load_density");
      const expected = want ?? "standard";
      if (read !== expected) throw new Error(`密度没有调回来：现在是 ${read}，运行前是 ${want}`);
      return `密度已选回 ${want ?? "标准（运行前没设置过）"}`;
    },
    run: async (ctx) => {
      const { page } = ctx;
      // 开工前先记下运行前的密度；读不到（这个构建没有这对命令）就如实跳过
      const before = await ctx.app.invoke("load_density").catch(() => undefined);
      if (before === undefined) ctx.skip("后端没有 load_density 命令（这不是带 D-7 的构建）");
      ctx.state.densityRestore = before;
      await settleWorkspace(ctx);
      // 先回到标准量一遍基线（行高 32px、根字号）
      await openAppearance(ctx);
      await page.locator("[data-density-option=standard]").check();
      await settleWorkspace(ctx);
      const standard = await measureRows(page);
      if (!standard.rowH) ctx.skip("当前页面上找不到接了 --row-h 的行，量不到");
      if (Math.abs(standard.rowH - 32) > 0.6) throw new Error(`标准密度下侧栏行高是 ${standard.rowH}px，应为 32px`);
      const samples = { standard };
      for (const [level, factor, want] of [["compact", "0.875", 28], ["comfortable", "1.125", 36]]) {
        await openAppearance(ctx);
        await page.locator(`[data-density-option=${level}]`).check();
        const stored = await ctx.app.invoke("load_density");
        if (stored !== level) throw new Error(`选了「${level}」，后端存的是 ${stored}`);
        await settleWorkspace(ctx);
        samples[level] = await measureRows(page);
        if (samples[level].density !== factor) throw new Error(`「${level}」下根元素上的 --density 是 ${samples[level].density}，应为 ${factor}`);
        if (Math.abs(samples[level].rowH - want) > 0.6) throw new Error(`「${level}」下侧栏行高是 ${samples[level].rowH}px，应为 ${want}px`);
        if (samples[level].rootFont !== standard.rootFont) throw new Error(`密度把根字号也改了：${standard.rootFont} → ${samples[level].rootFont}`);
      }
      // 重启保持：整页重载以后还是宽松
      await page.reload();
      await appearanceEntry(ctx.app).waitFor({ state: "visible", timeout: 30000 });
      await settleWorkspace(ctx);
      const afterReload = await measureRows(page);
      if (afterReload.density !== "1.125" || Math.abs(afterReload.rowH - 36) > 0.6) throw new Error(`重载以后密度没保持：${JSON.stringify(afterReload)}`);
      await openAppearance(ctx);
      await ctx.shot("TH-2-外观页-密度宽松");
      await settleWorkspace(ctx);
      return samples;
    },
  },
  {
    id: "TH-3",
    name: "选中的主题被禁用：卡不消失、写明回落到哪一档、一键启用",
    feature: "外观页 · 回落态（D-4 三态）",
    steps: "外观页选「午夜蓝」→ 经后端把它停用 → 回外观页读那张卡 → 点「启用」→ 读根元素 → 收尾把主题选回去",
    expect: "停用后卡还在、灰着不可点，写着「已禁用，当前回落到暗色」，根元素上没有插件痕迹、基座是暗色；点「启用」后它重新生效",
    needs: "none",
    restore: async (ctx) => {
      const before = ctx.state.themeRestore;
      return before ? restoreTheme(ctx, before) : "不需要（本块没改主题）";
    },
    run: async (ctx) => {
      const { page } = ctx;
      const before = await readThemeState(ctx);
      if (!before.demoPresent) ctx.skip("这个实例里没有随包的示范主题「午夜蓝」");
      if (!before.demoEnabled) ctx.skip("「午夜蓝」本来就是停用的（不替用户改主意）");
      if (before.theme === DEMO_THEME) ctx.skip("运行前选的就是「午夜蓝」，停用它会让收尾多绕一步——换个主题再跑");
      ctx.state.themeRestore = before;
      await selectThemeViaUi(ctx, DEMO_THEME);
      // 停用走后端命令（界面上停用主题的入口在插件中心，不在这一块的范围）
      await ctx.app.invoke("plugin_set_enabled", { pluginId: DEMO_THEME, enabled: false });
      await openAppearance(ctx);
      const card = cardOfTheme(page, DEMO_THEME);
      await card.locator("[data-theme-card-fallback]").waitFor({ state: "visible", timeout: 15000 });
      const fallbackText = (await card.locator("[data-theme-card-fallback]").textContent())?.trim() ?? "";
      if (!fallbackText.includes("已禁用，当前回落到暗色")) throw new Error(`回落态写的不是预期的那一句：「${fallbackText}」`);
      if (!(await card.locator("button").first().isDisabled())) throw new Error("被禁用的主题卡还能点");
      const during = await activeOnRoot(page);
      if (during.plugin !== null || during.base !== "dark") throw new Error(`回落期间根元素上是 ${JSON.stringify(during)}，应是暗色且没有插件痕迹`);
      await ctx.shot("TH-3-回落态");
      await card.locator(`[data-theme-enable="${DEMO_THEME}"]`).click();
      await waitActive(page, DEMO_THEME, "一键启用午夜蓝");
      if (await card.locator("[data-theme-card-fallback]").count()) throw new Error("启用以后卡上还写着回落");
      const enabled = (await readThemeState(ctx)).demoEnabled;
      if (!enabled) throw new Error("点「启用」以后后端里午夜蓝还是停用的");
      await ctx.shot("TH-3-启用后");
      await settleWorkspace(ctx);
      return { 回落态: fallbackText, 回落期间: during };
    },
  },
  {
    id: "TH-4",
    name: "主题向导：配色 / 高级两条路径、真实子树预览、没有字号页签",
    feature: "外观页 · 主题向导（D-1 / D-2 / D-3 / D-5 / D-6）",
    steps: "外观页点「新增配色」→ 读页签 → 读预览子树 → 点「高级」数变量行 → 点「取消」→ 核对一个主题都没建",
    expect: "页签是 配色 / 高级 / 背景图 / 自定义 CSS，没有「字号」；预览是带主题属性的真实子树、里面注入了派生出的整张表；高级路径 35 个变量；取消后什么都没建",
    needs: "none",
    run: async (ctx) => {
      await openAppearance(ctx);
      const { page } = ctx;
      const pluginsBefore = ((await ctx.app.invoke("plugin_list").catch(() => null))?.plugins ?? []).length;
      await page.getByRole("button", { name: "新增配色", exact: true }).click();
      await page.locator("#theme-wizard-name").waitFor({ state: "visible", timeout: 8000 });
      const tabs = (await page.getByRole("tab").allTextContents()).map((t) => t.trim());
      const want = ["配色", "高级", "背景图", "自定义 CSS"];
      if (tabs.join("|") !== want.join("|")) throw new Error(`向导的页签是「${tabs.join(" / ")}」，应为「${want.join(" / ")}」`);
      const preview = await page.evaluate(() => {
        const root = document.querySelector('[data-jishu-theme-preview][data-jishu-theme="jishu-theme-draft"]');
        if (!root) return null;
        const css = root.querySelector("style")?.textContent ?? "";
        return { base: root.getAttribute("data-theme"), hasPrimary: css.includes("--color-primary:"), hasInk: css.includes("--color-primary-ink:"), hasFontSize: css.includes("font-size"), inline: root.querySelectorAll("[style]").length };
      });
      if (!preview) throw new Error("向导里找不到预览子树");
      if (!preview.hasPrimary || !preview.hasInk) throw new Error(`预览子树里没有派生出的表：${JSON.stringify(preview)}`);
      if (preview.hasFontSize) throw new Error("主题样式表里写了 font-size（字号不该再进主题）");
      const presets = await page.locator('button[aria-pressed] > [data-jishu-theme-preview-frame="thumb"]').count();
      if (presets !== 6) throw new Error(`向导里有 ${presets} 个预设，应为 6 个`);
      await ctx.shot("TH-4-向导-配色");
      await page.getByRole("tab", { name: "高级", exact: true }).click();
      await page.locator("[data-theme-token]").first().waitFor({ state: "visible", timeout: 5000 });
      const tokens = await page.locator("[data-theme-token]").count();
      // 契约里是 35 个变量（6 + 3 + 6 + 4 + 4 + 6 + 4 + 2，见 src/features/theme/contract.ts 的 THEME_GROUPS）
      if (tokens !== 35) throw new Error(`高级路径有 ${tokens} 行，契约里是 35 个变量`);
      if (!(await page.locator("[data-contrast-all-good]").count())) throw new Error("派生出来的表应该是每一对都够看，但没看到那一句说明");
      await ctx.shot("TH-4-向导-高级");
      await page.getByRole("button", { name: "取消", exact: true }).click();
      await page.locator("#theme-wizard-name").waitFor({ state: "hidden", timeout: 5000 });
      const pluginsAfter = ((await ctx.app.invoke("plugin_list").catch(() => null))?.plugins ?? []).length;
      if (pluginsAfter !== pluginsBefore) throw new Error(`点「取消」以后主题插件数从 ${pluginsBefore} 变成了 ${pluginsAfter}`);
      await settleWorkspace(ctx);
      return { 页签: tabs, 预览基座: preview.base, 高级路径行数: tokens, 预设: presets };
    },
  },
  {
    id: "TH-5",
    name: "主题向导建一个主题：保存后外观页出现、选用后真的生效、能删掉",
    feature: "外观页 · 主题向导（D-2 派生 / D-5 预览同源）",
    steps: "外观页点「新增配色」→ 起名 → 保存并安装 → 在外观页找到新卡（停用着的先启用）→ 点它 → 读根元素上的强调色，和卡里预览样式表写的比 → 选回运行前的主题 → 经界面删除 → 回工作区",
    expect: "保存后外观页出现这张卡；选用后根元素上挂着新主题的 id，根元素上的 --color-primary 和卡里预览注入的那段样式表写的相同；删除后卡消失",
    needs: "none",
    restore: async (ctx) => {
      const notes = [];
      const { name, themeBefore } = ctx.state.createdTheme ?? {};
      if (!name) return "不需要（本块没有走到建主题）";
      if (themeBefore) {
        const current = await ctx.app.invoke("load_theme");
        if (current !== themeBefore) {
          await selectThemeViaUi(ctx, themeBefore).catch(() => {});
          notes.push(`主题已选回 ${themeBefore}`);
        }
      }
      // 半路失败留下测试主题：经界面删掉
      await openAppearance(ctx).catch(() => {});
      const card = cardNamed(ctx.page, name);
      if (await card.count()) {
        await card.hover();
        await card.locator('button[title="删除此配色"]').first().click({ timeout: 5000 }).catch(() => {});
        notes.push("测试主题已删");
      }
      return notes.join("；") || "不需要";
    },
    run: async (ctx) => {
      const { page } = ctx;
      const themeBefore = await ctx.app.invoke("load_theme");
      const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, "");
      const name = `e2e-外观主题-${stamp}`;
      await openAppearance(ctx);
      await page.getByRole("button", { name: "新增配色", exact: true }).click();
      await page.locator("#theme-wizard-name").waitFor({ state: "visible", timeout: 8000 });
      await page.locator("#theme-wizard-name").fill(name);
      // 默认 seed：暗色 / #3b82f6 / 染色 0.5。先把预览里那一段记下来——保存成功后弹窗换成「已创建」，预览就卸载了
      const previewCss = await page.evaluate(() => document.querySelector('[data-jishu-theme-preview][data-jishu-theme="jishu-theme-draft"] style')?.textContent ?? "");
      if (!previewCss) throw new Error("向导里读不到预览的样式表");
      await page.getByRole("button", { name: "保存并安装", exact: true }).click();
      await page.getByText("已创建", { exact: false }).first().waitFor({ state: "visible", timeout: 20000 });
      await page.getByRole("button", { name: "知道了", exact: true }).click();
      ctx.state.createdTheme = { name, themeBefore };
      // 新卡的预览子树上带着新主题的 id
      await cardNamed(page, name).waitFor({ state: "visible", timeout: 15000 });
      const themeId = await cardNamed(page, name).locator("[data-jishu-theme-preview]").getAttribute("data-jishu-theme");
      if (!themeId) throw new Error("新卡的预览子树上没有主题 id");
      // 装完默认是停用的话卡上有「启用」；有就先启用（启用会顺带选上它）
      const enable = cardNamed(page, name).locator(`[data-theme-enable="${themeId}"]`);
      if (await enable.count()) await enable.click();
      else await cardNamed(page, name).locator("button").first().click();
      await waitActive(page, themeId, "选用新建的主题");
      const onRoot = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--color-primary").trim().toLowerCase());
      const inPreview = /--color-primary:\s*(#[0-9a-f]{6})\s*;/i.exec(previewCss)?.[1]?.toLowerCase();
      if (!inPreview) throw new Error("预览的样式表里没有 --color-primary");
      if (onRoot !== inPreview) throw new Error(`根元素上的强调色是 ${onRoot}，预览里写的是 ${inPreview}（预览和真机不是同一份）`);
      await ctx.shot("TH-5-新主题生效");
      // 选回运行前的主题，再经界面删掉测试主题
      await selectThemeViaUi(ctx, themeBefore);
      await cardNamed(page, name).hover();
      await cardNamed(page, name).locator('button[title="删除此配色"]').first().click();
      await cardNamed(page, name).waitFor({ state: "hidden", timeout: 10000 });
      ctx.state.createdTheme = { name, themeBefore, deleted: true };
      const left = ((await ctx.app.invoke("plugin_list").catch(() => null))?.plugins ?? []).some((p) => p.id === themeId);
      if (left) throw new Error(`经界面删除以后后端里还有 ${themeId}`);
      await settleWorkspace(ctx);
      return { 主题: name, id: themeId, 根元素上的强调色: onRoot, 预览里的强调色: inPreview };
    },
  },
  {
    id: "TH-6",
    name: "排版页：界面字号和会话内容字号是全局偏好，换了立刻生效、重启保持",
    feature: "设置 · 排版（D-6 字号迁出主题）",
    steps: "读后端现在的两个档位 → 进「排版」页 → 界面选「大」、会话内容选「特大」→ 量根字号和正文档 → 整页重载再量 → 收尾选回运行前的档位",
    expect: "界面「大」= 根字号 16px；会话内容「特大」= --font-size-prose 18px；后端存的就是选中的；重载后还在；这一页里没有主题和配色的字样",
    needs: "none",
    restore: async (ctx) => {
      const before = ctx.state.fontRestore;
      if (!before) return "不需要（本块没读到运行前的字号档位）";
      const now = await ctx.app.invoke("load_font_sizes").catch(() => null);
      if (!now || (now[0] === before[0] && now[1] === before[1])) return "不需要（本块没改成）";
      // 运行前存的是老一套档位名（s / m / l / xl）或别的认不出的值：界面选不回去，直接经后端写回原值
      await ctx.app.invoke("save_font_sizes", { fontSizeBase: before[0] ?? "standard", fontSizeProse: before[1] ?? "standard" });
      const after = await ctx.app.invoke("load_font_sizes");
      if ((after[0] ?? null) !== (before[0] ?? null) || (after[1] ?? null) !== (before[1] ?? null)) {
        throw new Error(`字号档位没有调回来：现在是 ${JSON.stringify(after)}，运行前是 ${JSON.stringify(before)}`);
      }
      return `字号档位已写回 ${JSON.stringify(before)}`;
    },
    run: async (ctx) => {
      const { page } = ctx;
      const before = await ctx.app.invoke("load_font_sizes").catch(() => undefined);
      if (before === undefined) ctx.skip("后端没有 load_font_sizes 命令");
      ctx.state.fontRestore = before;
      await settleWorkspace(ctx);
      await appearanceEntry(ctx.app).click();
      // 「排版」页签在「外观与排版」组里；按它的菜单名找（读屏名字随语言变，这里只认中文界面）
      const tab = page.locator('button[title="排版"], button:has-text("排版")').first();
      await tab.waitFor({ state: "visible", timeout: 15000 });
      await tab.click();
      await page.locator("[data-font-size-option]").first().waitFor({ state: "visible", timeout: 15000 });
      const pageText = (await page.locator("[data-typography-page]").textContent()) ?? "";
      if (!pageText.includes("排版")) throw new Error("进去的这一页标题里没有「排版」");
      const options = await page.locator("[data-font-size-option]").count();
      if (options !== 8) throw new Error(`排版页有 ${options} 个单选钮，应为两组四选一共 8 个`);
      const read = () =>
        page.evaluate(() => ({
          rootFont: getComputedStyle(document.documentElement).fontSize,
          prose: getComputedStyle(document.documentElement).getPropertyValue("--font-size-prose").trim(),
        }));
      await page.locator('[data-font-size-option="base:standard"]').check();
      await page.locator('[data-font-size-option="prose:standard"]').check();
      const standard = await read();
      if (standard.rootFont !== "15px" || standard.prose !== "14px") throw new Error(`标准档是 ${JSON.stringify(standard)}，应为 15px / 14px`);
      await page.locator('[data-font-size-option="base:large"]').check();
      await page.locator('[data-font-size-option="prose:xlarge"]').check();
      const changed = await read();
      if (changed.rootFont !== "16px") throw new Error(`界面选「大」以后根字号是 ${changed.rootFont}，应为 16px`);
      if (changed.prose !== "18px") throw new Error(`会话内容选「特大」以后正文档是 ${changed.prose}，应为 18px`);
      const stored = await ctx.app.invoke("load_font_sizes");
      if (stored[0] !== "large" || stored[1] !== "xlarge") throw new Error(`后端存的档位是 ${JSON.stringify(stored)}，应为 large / xlarge`);
      await ctx.shot("TH-6-排版页");
      // 重启保持：整页重载以后还在
      await page.reload();
      await appearanceEntry(ctx.app).waitFor({ state: "visible", timeout: 30000 });
      const afterReload = await read();
      if (afterReload.rootFont !== "16px" || afterReload.prose !== "18px") throw new Error(`重载以后字号没保持：${JSON.stringify(afterReload)}`);
      await settleWorkspace(ctx);
      return { 标准: standard, 改后: changed, 重载后: afterReload };
    },
  },
];
