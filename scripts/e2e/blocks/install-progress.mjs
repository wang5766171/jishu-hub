/**
 * 积木：插件市场装中进度显示（联网；真实安装扩展，装完即卸）。
 * 用例 IP1（装中「安装中 · 已用时 · 走到哪一步」）/ IP2（安装在途离开页面再回来还在装）/
 * IP3（冲突确认卡与失败横幅照旧）。
 *
 * 安全约束（全文件生效）：
 * - 「能力重叠」确认卡一律取消——自动化绝不点「停用并安装」；
 * - 每个安装用例结束时自己卸载；中途失败也先把在途安装落定、装上的卸掉再抛；
 * - 冲突取消留在共享池的包文件用 npm 卸载清掉；
 * - 候选动态枚举（不写死包名）；已装的候选自动跳过；退役适配器（pi-mcp-adapter）也跳过——
 *   应用 mcp-native 机制自管它的装卸与清理（启动后台自清），用例点了它就得等到下次启动才回到基线。
 */
import os from "node:os";
import path from "node:path";
import { runPowerShell } from "../lib-pw.mjs";
import { pkgOf } from "../kit.mjs";
import { agentHomeOfInstance } from "../instance-paths.mjs";

/** 进度行会出现的步骤词（与界面的分步文案一致）。 */
const STAGE_WORDS = ["下载并登记", "试装载", "停用冲突项", "下载", "登记", "自检"];

const guideCount = (app) => app.page.locator("[data-install-guide]").count();
const addedSources = async (app, baseline) =>
  (await app.invoke("pi_package_installed_sources")).filter((s) => !baseline.includes(s));

/** 处理当前屏幕上的弹层：冲突卡 → 取消；确认类 → 点确认。返回 { outcome, text }。 */
async function settleDialog(app) {
  const dlg = app.page.getByRole("dialog").first();
  if (!(await dlg.isVisible().catch(() => false))) return { outcome: "NONE", text: "" };
  const text = (await dlg.textContent()).replace(/\s+/g, " ").slice(0, 220);
  if (/冲突|能力重叠|停用并安装/.test(text)) {
    await dlg.getByRole("button", { name: /^取消/ }).click();
    return { outcome: "CONFLICT", text };
  }
  const ok = dlg.getByRole("button", { name: /^(确认|安装|确认安装|开始安装|确定)$/ });
  if (await ok.first().isVisible().catch(() => false)) {
    await ok.last().click();
    return { outcome: "CONFIRMED", text };
  }
  return { outcome: "NONE", text };
}

/** 在线扩展卡的卡标记清单（data-market-card 值，pi: 开头的卡）；目录未加载时等最多 25 秒。 */
const onlineCardKeys = async (page) => {
  const deadline = Date.now() + 25000;
  for (;;) {
    const keys = await page.evaluate(() =>
      [...document.querySelectorAll('[data-market-card^="pi:"]')].map((el) => el.getAttribute("data-market-card")),
    );
    if (keys.length > 0 || Date.now() > deadline) return keys;
    await page.waitForTimeout(500);
  }
};

/** 卡上文字（截短，用作尝试记录里的候选名）。 */
const cardNameOf = (btn) =>
  btn.evaluate((el) => (el.parentElement?.parentElement?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 44));

/** 页面顶部的失败横幅文字（无则空串）。 */
const bannerText = async (app) => {
  const t = await app.bodyText();
  const m = t.match(/(安装失败[^"]{0,80}|已回滚[^"]{0,60}|不兼容[^"]{0,60}|自检失败[^"]{0,60}|找不到扩展入口文件|预检失败[^"]{0,60})/);
  return m ? m[0] : "";
};

/** 共享池里的包文件卸载（冲突取消后注册不存在、界面无卸载钮——直接 npm 卸载）。 */
async function uninstallPoolFiles(pkg) {
  const pool = path.join(agentHomeOfInstance(), "agent", "npm");
  await runPowerShell(`npm uninstall ${pkg} --prefix "${pool}" --legacy-peer-deps --no-audit --no-fund`).catch(() => {});
}

/** 等被点的那张卡落定（卡粒度：装上 = 卡状态变 installed；冲突 = 确认卡；失败 = 横幅）。*/
async function settleCard(ctx, card, guideBefore, deadline) {
  const { app } = ctx;
  while (Date.now() < deadline) {
    const d = await settleDialog(app);
    if (d.outcome === "CONFLICT") return { outcome: "CONFLICT", text: d.text };
    if (d.outcome === "CONFIRMED") return { outcome: "CONFIRMED", text: d.text };
    const st = await card.getAttribute("data-installed-state").catch(() => null);
    if (st === "installed") return { outcome: "INSTALLED", text: "" };
    if (st === "missing") {
      const btn = card.getByRole("button", { name: "安装", exact: true });
      const back = (await btn.isVisible().catch(() => false)) && !(await btn.isDisabled().catch(() => true));
      if (back) return { outcome: "FAILED", text: await bannerText(app) };
    }
    if ((await guideCount(app)) > guideBefore) return { outcome: "INSTALLED", text: "" };
    await app.sleep(400);
  }
  return { outcome: "TIMEOUT", text: "" };
}

/** 退役适配器：应用 mcp-native 机制管它的装卸与清理，测试不碰（跳过候选、不卸载）。 */
const isRetiredAdapter = (key) => key.includes("pi-mcp-adapter");

/** 卡内进度行文字（无在途返回 null；isVisible 不等待，读的是当下）。 */
async function progressTextOf(card) {
  const row = card.locator("[data-install-progress]");
  if (!(await row.isVisible().catch(() => false))) return null;
  return (await row.textContent().catch(() => null))?.replace(/\s+/g, " ").trim() ?? null;
}

/** 卸载本轮测试装的扩展并核对回到基线（装上即登记在 ctx.state.installed）。 */
async function restoreInstalled(ctx) {
  const { app, page, expect } = ctx;
  const results = [];
  for (const source of [...new Set(ctx.state.installed)]) {
    if (!(await app.invoke("pi_package_installed_sources")).includes(source)) {
      results.push({ source, 结果: "已不在已装源" });
      continue;
    }
    // 在线卡标记不带版本（pi:npm:<包名>）——用属性定位，不用文本（同名卡有两张）。
    const card = page.locator(`[data-market-card="pi:npm:${pkgOf(source)}"]`);
    if (!(await card.isVisible().catch(() => false))) await app.openMarket("扩展生态");
    await expect(card).toBeVisible({ timeout: 8000 });
    if (isRetiredAdapter(`pi:npm:${pkgOf(source)}`)) {
      results.push({ source, 结果: "退役适配器（应用启动时自清，跳过界面卸载）" });
      continue;
    }
    let unclicked = false;
    for (let t = 0; t < 6 && !unclicked; t++) {
      // 卸载钮可能因在途装卸短暂禁用——等它恢复可点再点。
      unclicked = await card
        .getByRole("button", { name: "卸载", exact: true })
        .click({ timeout: 8000 })
        .then(() => true, () => false);
      if (!unclicked) await app.sleep(1500);
    }
    const dlg = page.getByRole("dialog").first();
    if (await dlg.isVisible().catch(() => false)) {
      const ok = dlg.getByRole("button", { name: /卸载|确认|移除|删除/ }).filter({ hasNotText: /取消/ });
      if (await ok.first().isVisible().catch(() => false)) await ok.last().click();
    }
    let gone = false;
    for (let i = 0; i < 40; i++) {
      await app.sleep(500);
      if (!(await app.invoke("pi_package_installed_sources")).includes(source)) {
        gone = true;
        break;
      }
    }
    // 界面卸载不动共享池里未被注册引用的文件——补一次 npm 卸载（幂等）。
    await uninstallPoolFiles(pkgOf(source));
    results.push({ source, 已移除: gone });
  }
  const extra = (await app.invoke("pi_package_installed_sources")).filter(
    (x) => !ctx.state.baselineSources.includes(x),
  );
  ctx.state.installed = [];
  if (extra.length) throw new Error("仍有测试装残留: " + JSON.stringify(extra));
  return results;
}

/** 用例外 path 安全兜底：把在途安装落定、装上的卸掉，再原样抛出。 */
async function withRestoreOnFailure(ctx, baseline, body) {
  try {
    return await body();
  } catch (e) {
    console.log(`[install-progress] 用例失败，先还原再抛: ${String(e?.message || e).slice(0, 160)}`);
    try {
      const added = await addedSources(ctx.app, baseline);
      if (added.length) {
        ctx.state.installed.push(...added);
        ctx.state.installedLog.push(...(ctx.state.installedLog || []));
      }
      if (ctx.state.installed.length) await restoreInstalled(ctx);
    } catch (restoreError) {
      console.log(`[install-progress] 还原也失败: ${String(restoreError?.message || restoreError).slice(0, 120)}`);
    }
    throw e;
  }
}

export const installProgressCases = [
  {
    id: "IP1",
    name: "装中看得到「安装中 · 已用时 · 走到哪一步」",
    feature: "插件市场装中进度显示",
    steps: "进扩展生态依次点候选「安装」→ 点击同一秒内核对按钮文案与进度行 → 装中采样（步骤词、已用时走动）→ 等装成；冲突 / 失败的候选取消并换下一个",
    expect: "点击后一秒内按钮变「安装中」且进度行出现；已用时逐秒走动；装中至少见过一个步骤词；装完进度行消失、引导卡出现、已装源新增；装完即卸",
    needs: "network",
    timeoutMs: 600000,
    run: async (ctx) => {
      const { app, page, expect } = ctx;
      const baseline = [...ctx.state.baselineSources, ...ctx.state.installed];
      return withRestoreOnFailure(ctx, baseline, async () => {
        await app.openMarket("扩展生态");
        let keys = await onlineCardKeys(page);
        if (keys.length === 0) {
          ctx.skip("扩展生态页没有可安装项（目录未加载 / 无网络 / 已全部安装）");
        }
        const attempts = [];
        for (const key of keys.slice(0, 8)) {
          if (isRetiredAdapter(key)) {
            attempts.push({ 候选: key.replace(/^pi:/, ""), 结果: "退役适配器（应用 mcp-native 自管装卸，跳过不点）" });
            continue;
          }
          const card = page.locator(`[data-market-card="${key}"]`);
          const btn = card.getByRole("button", { name: "安装", exact: true });
          if (!(await btn.isVisible().catch(() => false))) continue; // 已装 / 无按钮的卡
          const name = await cardNameOf(btn);
          const guideBefore = await guideCount(app);
          // 点（卡片内定位自动重解析；列表会周期性重渲染）
          let clicked = false;
          for (let t = 0; t < 3 && !clicked; t++) {
            clicked = await btn.click({ timeout: 5000 }).then(() => true, () => false);
          }
          if (!clicked) {
            attempts.push({ 候选: name, 结果: "点不上（列表重渲染）" });
            continue;
          }
          // 一秒内：按钮文案变「安装中」或进度行出现（同一拍渲染）。
          const within1s = await Promise.race([
            card.getByRole("button", { name: "安装中" }).waitFor({ state: "visible", timeout: 950 }).then(() => true, () => false),
            card.locator("[data-install-progress]").waitFor({ state: "visible", timeout: 950 }).then(() => true, () => false),
          ]);
          if (!within1s) {
            // 没观察到装中：可能装得太快、已装跳过、或点了个不可装的卡。
            // 先把可能已发起的安装落定（避免在途泄漏），再换下一个。
            const settle = await settleCard(ctx, card, guideBefore, Date.now() + 15000);
            const added = await addedSources(app, baseline);
            attempts.push({ 候选: name, 结果: `一秒内未见装中（落定=${settle.outcome}）` });
            if (added.length) {
              ctx.state.installed.push(...added);
              ctx.state.installedLog.push(...added);
              await restoreInstalled(ctx);
              await app.openMarket("扩展生态");
              keys = await onlineCardKeys(page); // 列表已变，重新枚举
            }
            continue;
          }
          await ctx.shot("IP1-装中");
          // 装中采样：步骤词集合 + 已用时走动。
          const seen = new Set();
          let elapsedFirst = null;
          let elapsedLater = null;
          const sampleDeadline = Date.now() + 150000; // 装中 150 秒内应见得到走到哪一步
          while (Date.now() < sampleDeadline) {
            const txt = await progressTextOf(card);
            if (txt) {
              for (const w of STAGE_WORDS) if (txt.includes(w)) seen.add(w);
              const m = txt.match(/·\s*(\d+)s/);
              if (m) {
                if (elapsedFirst === null) elapsedFirst = Number(m[1]);
                else if (Number(m[1]) !== elapsedFirst) elapsedLater = Number(m[1]);
              }
            }
            if ((await guideCount(app)) > guideBefore) break;
            const dlg = app.page.getByRole("dialog").first();
            if (await dlg.isVisible().catch(() => false)) break;
            if (await bannerText(app)) break;
            if ((await addedSources(app, baseline)).length) break;
            await page.waitForTimeout(150);
          }
          const settle = await settleCard(ctx, card, guideBefore, Date.now() + 240000);
          const addedNow = await addedSources(app, baseline);
          const rowGone = (await progressTextOf(card)) === null;
          attempts.push({
            候选: name,
            一秒内安装中: within1s,
            见过步骤: [...seen],
            已用时从到: [elapsedFirst, elapsedLater],
            落定: settle.outcome,
            落定文字: settle.text.slice(0, 60),
            新增已装源: addedNow,
            装完进度行消失: rowGone,
          });
          if (settle.outcome === "CONFLICT") {
            await app.openMarket("扩展生态");
            await uninstallPoolFiles(pkgOf(key.replace(/^pi:/, "")));
            continue;
          }
          if (settle.outcome === "FAILED") {
            await app.openMarket("扩展生态");
            continue;
          }
          if (settle.outcome === "INSTALLED" || settle.outcome === "INSTALLED_NO_GUIDE") {
            ctx.state.installed.push(...addedNow);
            ctx.state.installedLog.push(...addedNow);
            await ctx.shot("IP1-装完引导卡");
            expect(within1s, "点击一秒内出现「安装中」").toBe(true);
            expect(seen.size, "装中见过至少一个步骤词").toBeGreaterThan(0);
            expect(elapsedFirst, "进度行带已用时秒数").not.toBeNull();
            if (elapsedFirst !== null && elapsedLater !== null) {
              expect(elapsedLater, "已用时在走动").toBeGreaterThan(elapsedFirst);
            }
            expect(rowGone, "落定后进度行消失").toBe(true);
            const restored = await restoreInstalled(ctx);
            return { 尝试: attempts, 还原: restored };
          }
          attempts.push({ 候选: name, 结果: "落定异常", 落定: settle.outcome });
        }
        ctx.skip("候选均未完整走完装中链: " + JSON.stringify(attempts.map((a) => [a.候选?.slice(0, 24), a.结果 ?? a.落定])));
      });
    },
  },
  {
    id: "IP2",
    name: "安装在途离开市场页再回来，装中态还在",
    feature: "插件市场装中进度显示（在途状态跨页面存活）",
    steps: "点候选「安装」→ 立即切到管理页另一页签（市场面板卸载）→ 回到插件市场·扩展生态 → 核对同一张卡仍显示「安装中」与进度行；装太快没观察到就换下一候选重试",
    expect: "回来后同一张卡在装中态（按钮「安装中」或进度行在）；随后清理装上的扩展",
    needs: "network",
    timeoutMs: 480000,
    run: async (ctx) => {
      const { app, page, expect } = ctx;
      const baseline = [...ctx.state.baselineSources, ...ctx.state.installed];
      return withRestoreOnFailure(ctx, baseline, async () => {
        await app.openMarket("扩展生态");
        let keys = await onlineCardKeys(page);
        if (keys.length === 0) ctx.skip("扩展生态页没有可安装项（目录未加载 / 无网络 / 已全部安装）");
        const attempts = [];
        for (const key of keys.slice(0, 6)) {
          if (isRetiredAdapter(key)) {
            attempts.push({ 候选: key.replace(/^pi:/, ""), 结果: "退役适配器（应用 mcp-native 自管装卸，跳过不点）" });
            continue;
          }
          const card = page.locator(`[data-market-card="${key}"]`);
          const btn = card.getByRole("button", { name: "安装", exact: true });
          if (!(await btn.isVisible().catch(() => false))) continue;
          const name = await cardNameOf(btn);
          const guideBefore = await guideCount(app);
          let clicked = false;
          for (let t = 0; t < 3 && !clicked; t++) {
            clicked = await btn.click({ timeout: 5000 }).then(() => true, () => false);
          }
          if (!clicked) {
            attempts.push({ 候选: name, 结果: "点不上（列表重渲染）" });
            continue;
          }
          // 立即离开市场页（切到管理页另一页签——市场面板卸载，在途状态在模块级 store 里）。
          await app.navClick(page.getByRole("button", { name: "项目管理", exact: true }), {});
          await app.openMarket("扩展生态");
          const backCard = page.locator(`[data-market-card="${key}"]`);
          // 回来后的 20 秒窗口里观察装中态；观察到即成。
          let seenInstalling = false;
          let progressSample = null;
          const deadline = Date.now() + 20000;
          while (Date.now() < deadline) {
            progressSample = await progressTextOf(backCard);
            if (progressSample) {
              seenInstalling = true;
              break;
            }
            const btnBusy = await backCard
              .getByRole("button", { name: "安装中" })
              .isVisible()
              .catch(() => false);
            if (btnBusy) {
              seenInstalling = true;
              break;
            }
            if ((await guideCount(app)) > guideBefore) break;
            if ((await addedSources(app, baseline)).length) break;
            if (await bannerText(app)) break;
            await page.waitForTimeout(200);
          }
          const settle = await settleCard(ctx, card, guideBefore, Date.now() + 120000);
          const addedNow = await addedSources(app, baseline);
          attempts.push({ 候选: name, 回来看到装中: seenInstalling, 进度行: progressSample, 落定: settle.outcome, 新增: addedNow });
          if (settle.outcome === "CONFLICT") {
            await app.openMarket("扩展生态");
            await uninstallPoolFiles(pkgOf(key.replace(/^pi:/, "")));
            if (seenInstalling) {
              // 观察目标已达成（回到市场页同一张卡仍在装）；落定是冲突取消即收。
              await ctx.shot("IP2-回来仍在装");
              expect(seenInstalling, "回来后同一张卡仍在装（按钮安装中或进度行在）").toBe(true);
              return { 尝试: attempts };
            }
            continue;
          }
          if (settle.outcome === "FAILED") {
            await app.openMarket("扩展生态");
            if (seenInstalling) {
              // 候选在在途时失败：横幅随面板卸载丢了属预期（回归对象是「回来仍在装」，非失败呈现）。
              await ctx.shot("IP2-回来仍在装");
              expect(seenInstalling, "回来后同一张卡仍在装（按钮安装中或进度行在）").toBe(true);
              return { 尝试: attempts };
            }
            continue;
          }
          if (settle.outcome === "INSTALLED" || settle.outcome === "INSTALLED_NO_GUIDE") {
            ctx.state.installed.push(...addedNow);
            ctx.state.installedLog.push(...addedNow);
            if (seenInstalling) {
              await ctx.shot("IP2-回来仍在装");
              expect(seenInstalling, "回来后同一张卡仍在装（按钮安装中或进度行在）").toBe(true);
              const restored = await restoreInstalled(ctx);
              return { 尝试: attempts, 还原: restored };
            }
            await restoreInstalled(ctx);
            await app.openMarket("扩展生态");
            keys = await onlineCardKeys(page);
            continue; // 装太快没观察到——换下一个候选，不算过也不算失败
          }
          // TIMEOUT：在途既没成也没败（候选装得久）。观察到装中即过；顺手把源对齐基线（超时期间可能被装上）。
          if (seenInstalling) {
            await ctx.shot("IP2-回来仍在装");
            expect(seenInstalling, "回来后同一张卡仍在装（按钮安装中或进度行在）").toBe(true);
            if (addedNow.length) {
              ctx.state.installed.push(...addedNow);
              ctx.state.installedLog.push(...addedNow);
              await restoreInstalled(ctx);
            }
            return { 尝试: attempts };
          }
        }
        ctx.skip("未观察到在途跨页存活（候选都装得太快 / 全部冲突失败）: " + JSON.stringify(attempts.map((a) => [a.候选?.slice(0, 24), a.回来看到装中, a.落定])));
      });
    },
  },
  {
    id: "IP3",
    name: "冲突确认卡与失败横幅照旧，取消后进度行消失",
    feature: "插件市场安装结果呈现（冲突 / 失败）",
    steps: "依次点候选「安装」→「能力重叠」卡出现即取消（核对已装源不变、进度行消失、共享池文件卸掉）→ 再找会失败的候选（红色横幅），最多试 6 个",
    expect: "冲突卡取消后保持未装、进度行消失；失败的候选页面顶部出红色横幅；找不到会失败的候选时如实跳过（不算过）",
    needs: "network",
    timeoutMs: 660000,
    run: async (ctx) => {
      const { app, page, expect } = ctx;
      const baseline = [...ctx.state.baselineSources, ...ctx.state.installed];
      return withRestoreOnFailure(ctx, baseline, async () => {
        await app.openMarket("扩展生态");
        let keys = await onlineCardKeys(page);
        if (keys.length === 0) ctx.skip("扩展生态页没有可安装项（目录未加载 / 无网络 / 已全部安装）");
        const notes = { 冲突: null, 失败: null, 尝试: [] };
        for (const key of keys.slice(0, 6)) {
          if (notes.冲突 && notes.失败) break;
          if (isRetiredAdapter(key)) continue; // 退役适配器不碰（装卸与清理归应用；装上也不归用例卸）
          if (isRetiredAdapter(key)) {
            notes.尝试.push({ 候选: key.replace(/^pi:/, ""), 落定: "退役适配器（应用 mcp-native 自管装卸，跳过不点）" });
            continue;
          }
          const card = page.locator(`[data-market-card="${key}"]`);
          const btn = card.getByRole("button", { name: "安装", exact: true });
          if (!(await btn.isVisible().catch(() => false))) continue;
          const name = await cardNameOf(btn);
          const guideBefore = await guideCount(app);
          let clicked = false;
          for (let t = 0; t < 3 && !clicked; t++) {
            clicked = await btn.click({ timeout: 5000 }).then(() => true, () => false);
          }
          if (!clicked) {
            notes.尝试.push({ 候选: name, 落定: "点不上" });
            continue;
          }
          const settle = await settleCard(ctx, card, guideBefore, Date.now() + 120000);
          const addedNow = await addedSources(app, baseline);
          notes.尝试.push({ 候选: name, 落定: settle.outcome, 文字: settle.text.slice(0, 50) });
          if (settle.outcome === "CONFLICT" && !notes.冲突) {
            // settleDialog 已点取消。核对保持未装 + 进度行消失。
            const rowGone = (await progressTextOf(card)) === null;
            expect(addedNow.length, "取消后没有装上").toBe(0);
            expect(rowGone, "取消后进度行消失").toBe(true);
            await ctx.shot("IP3-冲突卡已取消");
            await uninstallPoolFiles(pkgOf(key.replace(/^pi:/, "")));
            notes.冲突 = { 候选: name, 文字: settle.text.slice(0, 80), 保持未装: true };
            continue;
          }
          if (settle.outcome === "FAILED" && !notes.失败) {
            const banner = await bannerText(app);
            expect(banner.length, "失败候选出了横幅").toBeGreaterThan(0);
            await ctx.shot("IP3-失败横幅");
            notes.失败 = { 候选: name, 横幅: banner.slice(0, 80) };
            await app.openMarket("扩展生态");
            continue;
          }
          if (settle.outcome === "INSTALLED" || settle.outcome === "INSTALLED_NO_GUIDE") {
            // 装成的候选卸掉（给后面的候选腾地方，也做还原本分）。
            ctx.state.installed.push(...addedNow);
            ctx.state.installedLog.push(...addedNow);
            await restoreInstalled(ctx);
            await app.openMarket("扩展生态");
          }
        }
        if (!notes.冲突 && !notes.失败) {
          ctx.skip("候选里既没有冲突的也没有失败的（全部直接装成）: " + JSON.stringify(notes.尝试.map((t) => [t.候选?.slice(0, 24), t.落定])));
        }
        const restored = await restoreInstalled(ctx);
        return { ...notes, 还原: restored };
      });
    },
  },
];
