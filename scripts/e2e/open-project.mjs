#!/usr/bin/env node
/**
 * open-project.mjs —— 经标题栏「+」把一个还没打开的项目加成标签（供场景包在指定项目里跑）。
 *
 * run.mjs 的 --project 只在已经打开的标签之间切。隔离开的浏览器配置下应用往往只开着一个项目，
 * 冒烟里「切会话 / 切项目标签」这类用例的前提就不成立（如实跳过）。这个脚本按项目名或路径的一部分
 * 找到项目、经界面加成标签（和用户点「+」是同一条路），之后用 run.mjs --project <项目名> 在它里面跑。
 * 只读清单、不加别的：对不上或者对上多个就报错列出候选，不猜。
 *
 * 用法（先 node scripts/e2e/start.mjs 起好带调试口的实例）：
 *   node scripts/e2e/open-project.mjs <项目名或路径的一部分>
 * 已经打开着的项目不会重复加：脚本照常点一次「+」，菜单里那一项点下去只是切过去。
 */
import { open, DEFAULT_VIEWPORT } from "./lib-pw.mjs";

const [fragment] = process.argv.slice(2);
if (!fragment) {
  console.error("用法：node scripts/e2e/open-project.mjs <项目名或路径的一部分>");
  process.exit(2);
}

const app = await open({ viewport: DEFAULT_VIEWPORT });
const { page, sleep, close } = app;
try {
  // 指挥台页没有「+」，先回会话工作区
  const center = page.locator('[data-page="command-center"]').first();
  if (await center.isVisible().catch(() => false)) {
    await page.locator('[data-page="command-center"] [data-workspace-entry="sessions"]').first().click();
    await center.waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
  }
  await page.locator("[data-tab-new]").first().click();
  const menu = page.locator("[data-tab-new-menu]").first();
  await menu.waitFor({ state: "visible", timeout: 8000 });
  const items = menu.locator("[data-tab-new-project]");
  // 每一项 = 项目名（第一个 span）+ 路径（第二个 span，title 里也是它）
  const listed = await items.evaluateAll((els) =>
    els.map((el, at) => ({ at, name: (el.firstElementChild?.textContent || "").trim(), dir: el.getAttribute("title") || "" })),
  );
  const slash = (s) => s.replaceAll("\\", "/");
  const hit = (item) => item.name === fragment || slash(item.dir) === slash(fragment);
  const part = (item) => item.name.includes(fragment) || slash(item.dir).includes(slash(fragment));
  const exact = listed.filter(hit);
  const partial = listed.filter(part);
  const picked = exact.length === 1 ? exact : exact.length === 0 && partial.length === 1 ? partial : [];
  if (!picked.length) {
    const many = exact.length > 1 || partial.length > 1;
    console.error(`${many ? "对上多个项目" : "「+」菜单里没有这样的项目"}：${fragment}`);
    for (const item of many ? [...exact, ...partial.filter((x) => !exact.includes(x))] : listed) console.error(`  ${item.name}    ${item.dir}`);
    process.exitCode = 1;
  } else {
    await items.nth(picked[0].at).click();
    await menu.waitFor({ state: "detached", timeout: 8000 }).catch(() => {});
    // 刚打开时侧栏清单还在读：等到有会话行，或者到时间为止
    let rows = 0;
    for (let i = 0; i < 20 && !rows; i++) {
      await sleep(500);
      rows = await page.locator(".chat-sidebar button.flex-col.items-start").count();
    }
    const landed = await app.currentProjectName();
    console.log(`已加成标签：${picked[0].name}（${picked[0].dir}）；标题栏当前项目「${landed}」，侧栏会话行 ${rows}`);
    if (landed !== picked[0].name) {
      console.error("落点不对：标题栏当前项目不是刚才加的那个");
      process.exitCode = 1;
    }
  }
} finally {
  // 没选（报错退出）时「+」菜单还开着：按产品的办法点一下侧栏把它收掉，别留给下一个脚本
  if (await page.locator("[data-tab-new-menu]").first().isVisible().catch(() => false)) await app.dismiss().catch(() => {});
  await close();
}
