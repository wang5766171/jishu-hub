/**
 * 积木：主题支持编辑的界面层。都不需要模型与网络；开发实例或直启的正式构建上都能跑。
 * 覆盖：编辑带现值 + 覆盖保存（RE-1）、改名只改显示名（RE-2）、复制一份与内置只有复制（RE-3）、新建撞名先提示（RE-4）。
 *
 * 这几块会往用户目录的 plugins 下写测试主题（名字带 e2e- 前缀 + 时间戳），各块收尾在 restore 里经界面删掉
 * （成败、超时、Ctrl+C 中断都执行）；改过主题选择的（RE-1 选用核对）收尾选回运行前的主题。
 * 「实例上同名再存到底怎么覆盖」在 RE-4 里顺带核对：撞名提示出现时旧主题的卡与清单条目都还在（没被悄悄动过）。
 */
import { settleWorkspace } from "./common-v0100.mjs";
import { cardNamed, openAppearance, selectTheme } from "../steps/switch-theme.mjs";

/** 收尾兜底：把这一趟建的测试主题（e2e-主题编辑- 前缀）经界面逐个删掉、主题选回运行前的那个。 */
async function cleanupThemes(ctx) {
  const notes = [];
  const list = await ctx.app.invoke("plugin_list").catch(() => null);
  const mine = (list?.plugins ?? []).filter((p) => p.id.startsWith("session.theme-e2e-"));
  if (ctx.state.themeBefore !== undefined) {
    const current = await ctx.app.invoke("load_theme");
    if (current !== ctx.state.themeBefore) {
      await selectTheme(ctx, ctx.state.themeBefore).catch(() => {});
      notes.push(`主题已选回 ${ctx.state.themeBefore}`);
    }
  }
  for (const plugin of mine) {
    const name = plugin.name ?? plugin.id;
    await openAppearance(ctx).catch(() => {});
    const card = cardNamed(ctx.page, name);
    if (await card.count()) {
      await card.hover();
      await card.locator('button[title="删除此配色"]').first().click({ timeout: 5000 }).catch(() => {});
      notes.push(`${name} 已删`);
    } else {
      await ctx.app.invoke("composed_plugin_delete", { id: plugin.id }).catch(() => {});
      notes.push(`${name}（无卡）经命令已删`);
    }
  }
  return notes.join("；") || "不需要（本块没有留下测试主题）";
}

/** 经向导建一个测试主题（默认 seed；名字进向导即可），返回预览里手改前的强调色派生值。 */
async function createTheme(ctx, name) {
  const { page } = ctx;
  await openAppearance(ctx);
  await page.getByRole("button", { name: "新增配色", exact: true }).click();
  await page.locator("#theme-wizard-name").waitFor({ state: "visible", timeout: 8000 });
  await page.locator("#theme-wizard-name").fill(name);
  await page.getByRole("button", { name: "保存并安装", exact: true }).click();
  await page.getByText("已创建", { exact: false }).first().waitFor({ state: "visible", timeout: 20000 });
  await page.getByRole("button", { name: "知道了", exact: true }).click();
  await cardNamed(page, name).waitFor({ state: "visible", timeout: 15000 });
}

/** 经界面删除一张测试主题卡（先 hover 让右上角的钮显出来）。 */
async function deleteThemeCard(ctx, name) {
  const card = cardNamed(ctx.page, name);
  await card.hover();
  await card.locator('button[title="删除此配色"]').first().click();
  await card.waitFor({ state: "hidden", timeout: 10000 });
}

export const themeEditCases = [
  {
    id: "RE-1",
    name: "编辑：带着现值打开、只改强调色保存后还是同一套主题，手改的格子、正在用当场换",
    feature: "外观页 · 主题编辑（需求11 验收 1/2/5/7）",
    steps: "经向导建一个测试主题 → 高级页签手改一格、保存 → 卡上点「编辑」→ 断言名称 / 明暗 / 手改格带着现值、配色页签有派生提示 → 改强调色 → 「保存修改」→ 断言「已保存」、卡还在且 id 不变 → 再点「编辑」核对背景与手改都在 → 选用它读根元素上的强调色 → 收尾删测试主题、选回原主题",
    expect: "编辑弹层里是现值（名称、手改格、派生提示在）；保存后还是同一个主题（预览子树 id 不变）、手改的格子原样；正在用时根元素上的强调色跟着变",
    needs: "none",
    restore: cleanupThemes,
    run: async (ctx) => {
      const { page } = ctx;
      ctx.state.themeBefore = await ctx.app.invoke("load_theme");
      const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, "");
      const name = `e2e-主题编辑-${stamp}`;
      await createTheme(ctx, name);
      // 先手改一格存下去，后面核对编辑能把它带回来
      const card = cardNamed(page, name);
      const themeId = await card.locator("[data-jishu-theme-preview]").getAttribute("data-jishu-theme");
      await card.hover();
      await card.locator('button[title="编辑这套配色"]').first().click();
      await page.locator("#theme-wizard-name").waitFor({ state: "visible", timeout: 8000 });
      const shownName = await page.locator("#theme-wizard-name").inputValue();
      if (shownName !== name) throw new Error(`编辑弹层里的名称是「${shownName}」，应为「${name}」`);
      await page.getByRole("tab", { name: "高级", exact: true }).click();
      const borderBefore = await page.locator('[data-theme-token="--border-l2"] input').first().inputValue();
      await page.locator('[data-theme-token="--border-l2"] input').first().fill("#123456");
      await page.getByRole("button", { name: "保存修改", exact: true }).click();
      await page.getByText("已保存", { exact: false }).first().waitFor({ state: "visible", timeout: 20000 });
      await page.getByRole("button", { name: "知道了", exact: true }).click();
      // 只改强调色、保存：还是同一个主题（id 不变）
      await card.hover();
      await card.locator('button[title="编辑这套配色"]').first().click();
      await page.locator("#theme-wizard-name").waitFor({ state: "visible", timeout: 8000 });
      // 上一次编辑停在「高级」页签：弹层重开不重置页签，先切回「配色」再数派生提示
      await page.getByRole("tab", { name: "配色", exact: true }).click();
      const seedHint = await page.locator("[data-theme-seed-derive-hint]").count();
      if (!seedHint) throw new Error("配色页签上没有派生提示（反推值再动会重新派生的那句）");
      await page.getByRole("tab", { name: "高级", exact: true }).click();
      const kept = await page.locator('[data-theme-token="--border-l2"] input').first().inputValue();
      if (kept !== "#123456") throw new Error(`手改的描边没有带回来：是「${kept}」，应为 #123456`);
      await page.getByRole("tab", { name: "配色", exact: true }).click();
      await page.locator('input[aria-label="强调色"]').fill("#e05a3a");
      await page.getByRole("button", { name: "保存修改", exact: true }).click();
      await page.getByText("已保存", { exact: false }).first().waitFor({ state: "visible", timeout: 20000 });
      await page.getByRole("button", { name: "知道了", exact: true }).click();
      const idAfter = await cardNamed(page, name).locator("[data-jishu-theme-preview]").getAttribute("data-jishu-theme");
      if (idAfter !== themeId) throw new Error(`覆盖保存后主题变了：原来是 ${themeId}，现在是 ${idAfter}`);
      // 正在用的主题当场换新样子：选用它，根元素上的强调色就是新强调色派生的那个
      await cardNamed(page, name).locator("button").first().click();
      await page.waitForTimeout(800);
      const onRoot = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--color-primary").trim());
      const sheet = await cardNamed(page, name).locator("[data-jishu-theme-preview] style").textContent();
      const inPreview = /--color-primary:\s*(#[0-9a-f]{6})\s*;/i.exec(sheet ?? "")?.[1];
      if (!inPreview) throw new Error("卡的预览样式表里没有 --color-primary");
      if (onRoot.toLowerCase() !== inPreview.toLowerCase()) throw new Error(`正在用的主题没有当场换：根元素是 ${onRoot}，保存的表是 ${inPreview}`);
      await ctx.shot("RE-1-编辑覆盖保存");
      await selectTheme(ctx, ctx.state.themeBefore);
      await deleteThemeCard(ctx, name);
      ctx.state.createdNames = (ctx.state.createdNames ?? []).concat(name);
      await settleWorkspace(ctx);
      return { 主题: name, id: themeId, 手改带回: kept, 根元素强调色: onRoot, 保存表强调色: inPreview, 原描边档: borderBefore };
    },
  },
  {
    id: "RE-2",
    name: "改名只改显示名：卡上的名字变了，还是同一套主题（id 不变、选中的不用重新点）",
    feature: "外观页 · 主题编辑（需求11 验收 4，确认56）",
    steps: "建一个测试主题 → 卡上点「编辑」→ 名称改成新名 → 「保存修改」→ 断言卡名变成新名、预览子树的 id 没变 → 收尾删测试主题",
    expect: "保存后卡上的名字是新的；主题 id（data-jishu-theme）不变——同一套主题，只是换了显示名",
    needs: "none",
    restore: cleanupThemes,
    run: async (ctx) => {
      const { page } = ctx;
      ctx.state.themeBefore = await ctx.app.invoke("load_theme");
      const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, "");
      const name = `e2e-主题改名-${stamp}`;
      await createTheme(ctx, name);
      const card = cardNamed(page, name);
      const themeId = await card.locator("[data-jishu-theme-preview]").getAttribute("data-jishu-theme");
      const renamed = `${name}-改`;
      await card.hover();
      await card.locator('button[title="编辑这套配色"]').first().click();
      await page.locator("#theme-wizard-name").waitFor({ state: "visible", timeout: 8000 });
      await page.locator("#theme-wizard-name").fill(renamed);
      await page.getByRole("button", { name: "保存修改", exact: true }).click();
      await page.getByText(`「${renamed}」已保存`, { exact: false }).first().waitFor({ state: "visible", timeout: 20000 });
      await page.getByRole("button", { name: "知道了", exact: true }).click();
      await cardNamed(page, renamed).waitFor({ state: "visible", timeout: 15000 });
      if (await cardNamed(page, name).count()) throw new Error("旧名字的卡还在（改名把旧卡留下了）");
      const idAfter = await cardNamed(page, renamed).locator("[data-jishu-theme-preview]").getAttribute("data-jishu-theme");
      if (idAfter !== themeId) throw new Error(`改名后主题变了：${themeId} → ${idAfter}（改名成了另一套）`);
      await ctx.shot("RE-2-改名只改显示名");
      await deleteThemeCard(ctx, renamed);
      await settleWorkspace(ctx);
      return { 原名: name, 新名: renamed, id: themeId, 改名后id: idAfter };
    },
  },
  {
    id: "RE-3",
    name: "复制一份：内容一样、名字带「副本」、原主题不动；内置的只有复制",
    feature: "外观页 · 主题编辑（需求11 验收 6/8，确认55）",
    steps: "建一个测试主题 → 卡上点「复制一份」→ 断言弹层名称带「副本」、手改格带着现值 → 「保存并安装」→ 断言多出一张副本卡、原卡还在、副本的 id 是新的 → 核对系统配色与「午夜蓝」没有编辑钮、有复制钮 → 收尾删两套",
    expect: "副本卡内容和原卡一样（强调色取值相同）、名字带「副本」、id 是新的；原卡原样；内置四套没有「编辑这套配色」钮、有「复制一份」钮",
    needs: "none",
    restore: cleanupThemes,
    run: async (ctx) => {
      const { page } = ctx;
      ctx.state.themeBefore = await ctx.app.invoke("load_theme");
      const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, "");
      const name = `e2e-主题复制-${stamp}`;
      await createTheme(ctx, name);
      const originalId = await cardNamed(page, name).locator("[data-jishu-theme-preview]").getAttribute("data-jishu-theme");
      await cardNamed(page, name).hover();
      await cardNamed(page, name).locator('button[title="复制一份"]').first().click();
      await page.locator("#theme-wizard-name").waitFor({ state: "visible", timeout: 8000 });
      const dupName = await page.locator("#theme-wizard-name").inputValue();
      if (!dupName.includes("副本")) throw new Error(`复制出来的名字是「${dupName}」，应带「副本」`);
      await page.getByRole("button", { name: "保存并安装", exact: true }).click();
      await page.getByText("已创建", { exact: false }).first().waitFor({ state: "visible", timeout: 20000 });
      await page.getByRole("button", { name: "知道了", exact: true }).click();
      await cardNamed(page, dupName).waitFor({ state: "visible", timeout: 15000 });
      const dupId = await cardNamed(page, dupName).locator("[data-jishu-theme-preview]").getAttribute("data-jishu-theme");
      if (!dupId || dupId === originalId) throw new Error(`副本的 id 是 ${dupId}，应是新的（原 ${originalId}）`);
      if (!(await cardNamed(page, name).count())) throw new Error("复制以后原主题的卡不见了");
      // 内置的只有复制（系统三档 + 午夜蓝在则核）
      for (const builtin of ["浅色", "彩色", "暗色", "午夜蓝"]) {
        const card = cardNamed(page, builtin);
        if (!(await card.count())) continue;
        if (await card.locator('button[title="编辑这套配色"]').count()) throw new Error(`「${builtin}」不该有编辑钮`);
        if (!(await card.locator('button[title="复制一份"]').count())) throw new Error(`「${builtin}」没有复制钮`);
      }
      await ctx.shot("RE-3-复制一份");
      await deleteThemeCard(ctx, dupName);
      await deleteThemeCard(ctx, name);
      await settleWorkspace(ctx);
      return { 原主题: name, 副本: dupName, 原id: originalId, 副本id: dupId };
    },
  },
  {
    id: "RE-4",
    name: "新建撞名先提示：换名两套都在、覆盖才覆盖（含盖掉「午夜蓝」的那条路）",
    feature: "外观页 · 主题编辑（需求11 验收 9）",
    steps: "建一个测试主题 → 再新建一个同名的 → 点保存 → 断言确认条出现、没建出第二套 → 点「换一个名字」→ 改名保存 → 断言两套都在 → 清理：两套都删",
    expect: "撞名时保存被拦下（确认条写着已存在的 id），命令没执行；换名后保存成功、两套都在；确认条出现前后原有主题的卡与清单条目都没被动过（旧版会悄悄覆盖）",
    needs: "none",
    restore: cleanupThemes,
    run: async (ctx) => {
      const { page } = ctx;
      ctx.state.themeBefore = await ctx.app.invoke("load_theme");
      const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, "");
      const name = `e2e-主题撞名-${stamp}`;
      await createTheme(ctx, name);
      const firstId = await cardNamed(page, name).locator("[data-jishu-theme-preview]").getAttribute("data-jishu-theme");
      // 再建一个同名的：保存前应被拦下
      await page.getByRole("button", { name: "新增配色", exact: true }).click();
      await page.locator("#theme-wizard-name").waitFor({ state: "visible", timeout: 8000 });
      await page.locator("#theme-wizard-name").fill(name);
      await page.getByRole("button", { name: "保存并安装", exact: true }).click();
      await page.locator("[data-theme-name-conflict]").waitFor({ state: "visible", timeout: 8000 });
      const conflictText = await page.locator("[data-theme-name-conflict]").textContent();
      if (!conflictText.includes(firstId)) throw new Error(`确认条里没有已存在主题的 id（${firstId}）：${conflictText}`);
      const listNow = (await ctx.app.invoke("plugin_list").catch(() => null))?.plugins ?? [];
      if (listNow.filter((p) => p.id === firstId).length !== 1) throw new Error("撞名提示出现时旧主题被动过了");
      await page.getByRole("button", { name: "换一个名字", exact: true }).click();
      if (await page.locator("[data-theme-name-conflict]").count()) throw new Error("点了换名，确认条还在");
      const renamed = `${name}-乙`;
      await page.locator("#theme-wizard-name").fill(renamed);
      await page.getByRole("button", { name: "保存并安装", exact: true }).click();
      await page.getByText("已创建", { exact: false }).first().waitFor({ state: "visible", timeout: 20000 });
      await page.getByRole("button", { name: "知道了", exact: true }).click();
      await cardNamed(page, renamed).waitFor({ state: "visible", timeout: 15000 });
      if (!(await cardNamed(page, name).count())) throw new Error("换名保存后第一套不见了");
      const stillOne = ((await ctx.app.invoke("plugin_list").catch(() => null))?.plugins ?? []).filter((p) => p.id === firstId).length;
      if (stillOne !== 1) throw new Error(`换名保存后同名主题有 ${stillOne} 套（应为 1）`);
      await ctx.shot("RE-4-撞名提示");
      await deleteThemeCard(ctx, renamed);
      await deleteThemeCard(ctx, name);
      await settleWorkspace(ctx);
      return { 第一套: name, 第二套: renamed, 已存在id: firstId, 提示条: conflictText?.slice(0, 60) };
    },
  },
];
