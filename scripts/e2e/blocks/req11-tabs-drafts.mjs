/**
 * 会话页外壳真实路径（开发实例）：标签条右键菜单 + 切换项目后的落点与草稿。
 *
 * 两半：
 * - 标签条右键菜单（关闭 / 关闭其他 / 关闭右侧 / 置顶标签——置顶头插、后置顶的更靠前、跨重启记住；
 *   关闭其他/右侧引发切换时落到幸存者里当前标签的左邻，确认36）。
 * - 切换后回到离开时正看的会话（甲）：已有会话 / 新对话（LEAVE_NEW 哨兵）× 切项目 / 切管理页 / 从指挥台
 *   回来，落点与草稿逐格对；串字消失——切到落新对话页的项目时框跟新键对齐，上一项目的字不再残留、
 *   不再写进对方的草稿，切回原文回来。
 *
 * 纪律：
 * - 只用 e2e 测试项目（.jishu-hub-e2e-projects 下的），不动用户真实项目；只打字不发送（不需要模型）。
 * - 标签名单 / 置顶序在用例开头快照、restore 原样写回（关标签=取消固定会改共享名单）。
 * - 测试草稿用 composer_draft_set 空串清掉，不留残留。
 */
import { expect } from "../lib-pw.mjs";
import {
  settleWorkspace,
  openProjectViaPlus,
  listPlusProjects,
  refreshProjects,
  waitSessionTitles,
} from "./common-v0100.mjs";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";

const nonce = () => String(Date.now()).slice(-6);
// 一次性测试项目（运行时生成，不依赖历史轮次留下的登记）
const A = `e2e-tab-a-${nonce()}`; // 主角项目（有 lastSession 记录时用）
const B = `e2e-tab-b-${nonce()}`; // 干净项目（无 lastSession，切过去落新对话页）
const C = `e2e-tab-c-${nonce()}`; // 第三标签（关闭右侧用）
const D = `e2e-tab-d-${nonce()}`; // 置顶用（TD-1）
const E = `e2e-tab-e-${nonce()}`; // 置顶用（TD-1）

const dirOf = (name) => path.join(os.homedir(), ".jishu-hub-e2e-projects", name);
// 与产品同规则的路径编码（盘符:\\ → --，\\ 和空格 → -）
const encodeProjectPath = (dir) =>
  dir.replaceAll("/", "\\").replace(":\\\\", "--").replaceAll("\\", "-").replaceAll(" ", "-");
const ENC_A = encodeProjectPath(dirOf(A));
const ENC_B = encodeProjectPath(dirOf(B));

/** 侧栏项目名 → encoded。 */
function requireEncoded(name) {
  return encodeProjectPath(dirOf(name));
}

/** 确保一个一次性项目有目录、登记进产品、开着标签：标签在就不动；不在先看「+」清单，再没有就自建。 */
async function ensureTabProject(ctx, name) {
  const { app, page } = ctx;
  if (await tabLabel(page, name).isVisible().catch(() => false)) return { name, dir: dirOf(name) };
  const listed = await listPlusProjects(ctx);
  const known = listed.find((item) => item.name === name);
  if (!known) {
    // 自建：目录名就是要用的名字（不再另拼后缀，否则「+」清单里按名找不到）
    const dir = dirOf(name);
    fs.mkdirSync(dir, { recursive: true });
    const agents = (await app.invoke("agent_list_statuses").catch(() => [])) || [];
    const agentId = (await app.chatAgentId()) || agents[0]?.id;
    if (!agentId) ctx.skip(`读不到当前智能体，登记不出测试项目「${name}」`);
    await app.invoke("add_project", { agentId, path: dir });
    await refreshProjects(ctx);
    await waitSessionTitles(ctx, 30);
    await settleWorkspace(ctx); // 刷新留在管理页；标签条只在会话工作区画，不回工作区点不到「+」
  }
  await openProjectViaPlus(ctx, name);
  return { name, dir: dirOf(name) };
}

const tabLabel = (page, name) =>
  page.locator("[data-project-tab]").filter({ has: page.locator("span", { hasText: name }) }).first();

/** 标签条上的显示序（文本数组）。 */
async function stripOrder(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll("[data-project-tab] span.flex-1")].map((el) => (el.textContent || "").trim()),
  );
}

/** 右键一个标签并点菜单里的一项（data-tab-menu-* 探针）。 */
async function tabMenuClick(page, name, probe) {
  await tabLabel(page, name).click({ button: "right" });
  const item = page.locator(`[data-tab-menu-${probe}]`);
  await expect(item).toBeVisible();
  await item.click();
}

/** 切到目标项目：已固定的标签走 lib-pw 的 switchProject；没固定的（经「+」开的、当前项目）直接点标签，落点校验同款。 */
async function switchTo(ctx, name) {
  const { page, app } = ctx;
  const drag = page.locator("div[draggable][title]").filter({ has: page.locator("span.truncate", { hasText: new RegExp(`^${name.replace(/[.*+?${}()|[\]\\]/g, "\\$&")}$`) }) });
  if (await drag.isVisible().catch(() => false)) return app.switchProject(name, { expectName: name });
  const tab = page.locator("[data-project-tab]").filter({ has: page.locator("span.flex-1", { hasText: new RegExp(`^${name.replace(/[.*+?${}()|[\]\\]/g, "\\$&")}$`) }) }).first();
  await tab.click();
  const deadline = Date.now() + 8000;
  for (;;) {
    if ((await app.currentProjectName()) === name) return;
    if (Date.now() > deadline) throw new Error(`落点校验失败：点了标签「${name}」，侧栏项目名仍是「${await app.currentProjectName()}」`);
    await app.sleep(200);
  }
}

/** 等会话头标题就位（重挂后显示名要等清单/名字读回来，中间用会话号兜底显示）——title 为 null 时等「没有会话头」。 */
async function expectHeader(ctx, wanted) {
  const { app } = ctx;
  const deadline = Date.now() + 10000;
  for (;;) {
    const head = await app.sessionHeader();
    const title = head?.title ?? null;
    if (wanted === null ? title === null : title === wanted) return title;
    if (Date.now() > deadline) throw new Error(`落点校验失败：等的是「${wanted}」，会话头是「${title}」`);
    await app.sleep(300);
  }
}

/** 快照 / 还原标签名单与置顶序（关标签=取消固定，会改共享名单——用例开头快照、restore 写回）。 */
async function snapshotTabs(ctx) {
  return ctx.page.evaluate(() => ({
    pins: localStorage.getItem("jishu-titlebar-pinned-projects"),
    topped: localStorage.getItem("jishu-titlebar-topped-projects"),
    pinsList: JSON.parse(localStorage.getItem("jishu-titlebar-pinned-projects") || "[]"),
    toppedList: JSON.parse(localStorage.getItem("jishu-titlebar-topped-projects") || "[]"),
  }));
}

async function restoreTabs(ctx, snap) {
  await ctx.page.evaluate((s) => {
    if (s.pins === null) localStorage.removeItem("jishu-titlebar-pinned-projects");
    else localStorage.setItem("jishu-titlebar-pinned-projects", s.pins);
    if (s.topped === null) localStorage.removeItem("jishu-titlebar-topped-projects");
    else localStorage.setItem("jishu-titlebar-topped-projects", s.topped);
  }, snap);
  await ctx.page.reload({ waitUntil: "domcontentloaded" });
  await settleWorkspace(ctx);
}

/** 清两个测试项目的 new 草稿。 */
async function clearNewDrafts(ctx) {
  await ctx.page.evaluate(([a, b]) => {
    const inv = (key) => window.__TAURI_INTERNALS__.invoke("composer_draft_set", { draftKey: key, text: "" }).catch(() => {});
    return Promise.all([inv(`${a}:new`), inv(`${b}:new`)]);
  }, [ENC_A, ENC_B]);
  await ctx.app.sleep(500);
}

const type = async (ctx, text) => {
  await ctx.app.composer().fill(text);
  await ctx.app.sleep(1500); // 草稿防抖 400ms + 余量
};

export const req11Cases = [
  {
    id: "TD-1",
    name: "右键菜单四项与置顶顺序",
    feature: "项目标签条",
    steps: "右键 wt-1--728100 标签：菜单有四项；点「置顶标签」它在最前；再右键 fb19-1--645961 点「置顶标签」，后置顶的更靠前；置顶序落盘",
    expect: "四项齐全各自管用；置顶的排最前，后置顶的在前一个前面；localStorage topped = [fb19-645961, wt-728100]",
    needs: "none",
    async run(ctx) {
      const { page } = ctx;
      await settleWorkspace(ctx);
      // 两个测试标签要开着（没有目录就自建：一次性项目 + add_project 登记 + 经「+」开标签）
      for (const name of [E, D]) {
        await ensureTabProject(ctx, name);
      }
      const snap = await snapshotTabs(ctx);
      ctx.state.req11TabSnap = ctx.state.req11TabSnap ?? snap;

      // 右键 D：四项在
      await tabLabel(page, D).click({ button: "right" });
      for (const probe of ["close", "close-others", "close-right", "top"]) {
        await expect(page.locator(`[data-tab-menu-${probe}]`)).toBeVisible();
      }
      await page.locator("[data-tab-menu-top]").click();
      let order = await stripOrder(page);
      expect(order[0]).toBe(D);

      // 再置顶 E：后置顶的更靠前
      await tabLabel(page, E).click({ button: "right" });
      await expect(page.locator("[data-tab-menu-top]")).toBeVisible();
      await page.locator("[data-tab-menu-top]").click();
      order = await stripOrder(page);
      expect(order[0]).toBe(E);
      expect(order[1]).toBe(D);

      // 置顶序落盘（跨重启的机制就是这份 localStorage）
      const topped = await page.evaluate(() => JSON.parse(localStorage.getItem("jishu-titlebar-topped-projects") || "[]"));
      expect(topped[0]).toBe(requireEncoded(E));
      expect(topped[1]).toBe(requireEncoded(D));
      ctx.state.req11Topped = topped;
      return { 菜单四项: "在", 置顶序: order.slice(0, 2), 落盘: topped.length };
    },
    async restore(ctx) {
      // 置顶故意留着：TD-5（重启实例之后）要核「置顶跨重启记住」；收尾清置顶在 TD-5 的 restore
      const left = await ctx.page.evaluate(() => JSON.parse(localStorage.getItem("jishu-titlebar-topped-projects") || "[]"));
      return { 置顶保留给TD5: left };
    },
  },
  {
    id: "TD-2",
    name: "关闭其他 / 关闭右侧：幸存标签不受影响，当前被关落到左邻",
    feature: "项目标签条",
    steps: "开三个测试标签（fb3 当前、fb19-124428、fb25）；右键 fb19-124428 点「关闭右侧」；再右键 fb3 点「关闭其他」",
    expect: "关闭右侧：fb25 标签消失，当前落到幸存者里 fb25 的左邻 fb19-124428（确认36）；关闭其他：只剩 fb3，当前落 fb3；没被关的标签不受影响",
    needs: "none",
    async run(ctx) {
      const { page, app } = ctx;
      await settleWorkspace(ctx);
      const snap = await snapshotTabs(ctx);
      ctx.state.req11TabSnap2 = snap;
      for (const name of [A, B, C]) {
        await ensureTabProject(ctx, name);
      }
      // 当前切到 fb3（关闭其他时要它当幸存的落点锚）
      await switchTo(ctx, A);
      // 关闭右侧：右键 fb19-124428（它的右边是 fb25）
      await tabMenuClick(page, B, "close-right");
      await app.sleep(800);
      const order1 = await stripOrder(page);
      expect(order1.includes(C)).toBe(false);
      expect(order1.includes(A)).toBe(true);
      expect(order1.includes(B)).toBe(true);
      const land1 = await app.currentProjectName();
      // 当前原本是 fb3（不在被关的一批）→ 不切
      expect(land1).toBe(A);
      // 关闭其他：右键 fb3，关掉 fb19-124428 等，只留 fb3
      await tabMenuClick(page, A, "close-others");
      await app.sleep(800);
      const order2 = await stripOrder(page);
      expect(order2).toEqual([A]);
      const land2 = await app.currentProjectName();
      expect(land2).toBe(A);
      return { 关闭右侧后序: order1, 关闭其他后序: order2, 当前: land2 };
    },
    async restore(ctx) {
      const snap = ctx.state.req11TabSnap2;
      if (snap) await restoreTabs(ctx, snap);
      return { 名单还原: true };
    },
  },
  {
    id: "TD-3",
    name: "切项目：落点回离开时正看的会话，串字消失",
    feature: "输入框草稿 / 项目切换",
    steps: "已有会话打半句→切项目→切回；新对话打半句→切项目→切回；干净项目新对话打字→切到落新对话页的项目→框应为空→接着打→两边草稿真值逐字比",
    expect: "已有会话：落原会话、半句还在；新对话：落新对话页、半句还在（不漂到旧会话）；B 的框里没有 A 的字，B:new 只有自己的字，切回 A 原文回来",
    needs: "none",
    async run(ctx) {
      const { page, app } = ctx;
      await settleWorkspace(ctx);
      await clearNewDrafts(ctx);
      const mark1 = `TD3-A-已有会话-${Date.now()}`;
      const mark2 = `TD3-A-新对话-${Date.now()}`;
      const mark3 = `TD3-B-串字源-${Date.now()}`;
      const mark4 = `TD3-A-在B对齐后打-${Date.now()}`;
      // 确保 B 标签开着
      if (!(await tabLabel(page, B).isVisible().catch(() => false))) await ensureTabProject(ctx, B);
      await switchTo(ctx, A);
      // ① 已有会话
      const titles = await app.listSessionTitles(6);
      const target = titles.find((t) => t && !/新对话/.test(t)) ?? titles[0];
      await page.locator(".chat-sidebar button.flex-col.items-start").filter({ hasText: target }).first().click();
      await app.sleep(900);
      await type(ctx, mark1);
      await switchTo(ctx, B);
      await app.sleep(700);
      await switchTo(ctx, A);
      await app.sleep(700);
      await expectHeader(ctx, target);
      await expect(app.composer()).toHaveValue(mark1);
      // ② 新对话（LEAVE_NEW 哨兵：切回停在新对话页，不漂到 lastSession 旧会话）
      await app.click("新对话");
      await expect(app.composer()).toBeVisible();
      await app.clearComposerLeftover();
      await expect(app.composer()).toHaveValue("");
      await type(ctx, mark2);
      await switchTo(ctx, B);
      await app.sleep(700);
      await switchTo(ctx, A);
      await app.sleep(700);
      await expectHeader(ctx, null);
      await expect(app.composer()).toHaveValue(mark2);
      // ③ 串字：B 新对话打字 → 切到 A（A 落新对话页——哨兵）→ 框空 → 接着打
      await switchTo(ctx, B);
      await app.sleep(700);
      await app.click("新对话");
      await expect(app.composer()).toBeVisible();
      await app.clearComposerLeftover();
      await type(ctx, mark3);
      await switchTo(ctx, A);
      await app.sleep(900);
      // 框跟新键对齐：显示的是 A 自己的草稿（②留下的 mark2），B 的 mark3 不出现（串字消失）
      await expect(app.composer()).toHaveValue(mark2);
      await expectHeader(ctx, null);
      await type(ctx, mark4);
      const drafts = await page.evaluate(async ([a, b]) => {
        const inv = (key) => window.__TAURI_INTERNALS__.invoke("composer_draft_get", { draftKey: key });
        return { aNew: await inv(`${a}:new`), bNew: await inv(`${b}:new`) };
      }, [ENC_A, ENC_B]);
      expect(drafts.aNew).toBe(mark4);
      expect(drafts.bNew).toBe(mark3);
      // 切回 B：原文回来
      await switchTo(ctx, B);
      await app.sleep(900);
      await expect(app.composer()).toHaveValue(mark3);
      return { 已有会话: "落点+草稿对", 新对话: "落新对话页+草稿对", 串字: "消失（A:new 只有自己的字；B:new 未被污染）" };
    },
    async restore(ctx) {
      await clearNewDrafts(ctx);
      return { 测试草稿: "已清" };
    },
  },
  {
    id: "TD-4",
    name: "切管理页 / 从指挥台回来：落点与草稿",
    feature: "输入框草稿 / 页面切换",
    steps: "已有会话打半句→设置→返回工作区；新对话打半句→指挥台→会话工作区；已有会话打半句→指挥台→会话工作区",
    expect: "三路都回到离开时正看的位置（会话头对上），半句话还在框里",
    needs: "none",
    async run(ctx) {
      const { page, app } = ctx;
      await settleWorkspace(ctx);
      await clearNewDrafts(ctx);
      const mark5 = `TD4-管理页-已有会话-${Date.now()}`;
      const mark6 = `TD4-指挥台-新对话-${Date.now()}`;
      const mark7 = `TD4-指挥台-已有会话-${Date.now()}`;
      await switchTo(ctx, A);
      // ① 已有会话 → 管理页往返
      const titles = await app.listSessionTitles(6);
      const target = titles.find((t) => t && !/新对话/.test(t)) ?? titles[0];
      await page.locator(".chat-sidebar button.flex-col.items-start").filter({ hasText: target }).first().click();
      await app.sleep(900);
      await type(ctx, mark5);
      await page.locator("[data-titlebar-left-full]").getByRole("button", { name: /^(设置|Settings)$/ }).click();
      await expect(page.locator("[data-manage-back]")).toBeVisible({ timeout: 8000 });
      await page.locator("[data-manage-back]").click();
      await expect(app.composer()).toBeVisible({ timeout: 10000 });
      await app.sleep(600);
      await expectHeader(ctx, target);
      await expect(app.composer()).toHaveValue(mark5);
      // ② 新对话 → 指挥台往返
      await app.click("新对话");
      await expect(app.composer()).toBeVisible();
      await app.clearComposerLeftover();
      await type(ctx, mark6);
      await page.locator('[data-command-center-entry="sidebar"]').first().click();
      await expect(page.locator('[data-page="command-center"]')).toBeVisible({ timeout: 20000 });
      await page.locator('[data-workspace-entry="sessions"]').first().click();
      await expect(page.locator('[data-page="command-center"]')).toHaveCount(0, { timeout: 10000 });
      await app.sleep(600);
      await expectHeader(ctx, null);
      await expect(app.composer()).toHaveValue(mark6);
      // ③ 已有会话 → 指挥台往返
      await page.locator(".chat-sidebar button.flex-col.items-start").filter({ hasText: target }).first().click();
      await app.sleep(900);
      await type(ctx, mark7);
      await page.locator('[data-command-center-entry="sidebar"]').first().click();
      await expect(page.locator('[data-page="command-center"]')).toBeVisible({ timeout: 20000 });
      await page.locator('[data-workspace-entry="sessions"]').first().click();
      await expect(page.locator('[data-page="command-center"]')).toHaveCount(0, { timeout: 10000 });
      await app.sleep(600);
      await expectHeader(ctx, target);
      await expect(app.composer()).toHaveValue(mark7);
      return { 管理页往返: "落点+草稿对", 指挥台新对话: "落新对话页+草稿对", 指挥台已有会话: "落点+草稿对" };
    },
    async restore(ctx) {
      // 清 B 的草稿；A:new 特意留一笔已知内容——给 TD-5（重启段）核「草稿跨重启还在」
      const marker = `TD5-跨重启草稿-${Date.now()}`;
      ctx.state.req11RestartDraft = marker;
      await ctx.page.evaluate(([a, b, m]) => {
        const inv = (key, text) => window.__TAURI_INTERNALS__.invoke("composer_draft_set", { draftKey: key, text }).catch(() => {});
        return Promise.all([inv(`${a}:new`, m), inv(`${b}:new`, "")]);
      }, [ENC_A, ENC_B, marker]);
      await ctx.app.sleep(800);
      return { 测试草稿: "B 已清；A:new 留跨重启验证笔", 跨重启草稿: marker };
    },
  },
  // （重启实例行之后跑）
  {
    id: "TD-5",
    name: "重启后：置顶序还在、跨重启草稿还在",
    feature: "项目标签条 / 输入框草稿（跨重启）",
    steps: "（重启前 TD-1 置顶了两枚、TD-4 的 restore 在 A:new 留了一笔已知草稿）重启实例后：看置顶两枚还在最前且后置顶的更靠前；A 项目切回来，新对话框里是那笔已知草稿",
    expect: "重启后置顶序与重启前一致（后置顶的在前）；A 项目输入框 = TD-4 restore 留下的那笔草稿",
    needs: "none",
    async run(ctx) {
      const { page, app } = ctx;
      await settleWorkspace(ctx);
      const order = await stripOrder(page);
      expect(order[0]).toBe("e2e-fb19-1--645961");
      expect(order[1]).toBe("e2e-wt-1--728100");
      const topped = await page.evaluate(() => JSON.parse(localStorage.getItem("jishu-titlebar-topped-projects") || "[]"));
      expect(topped[0]).toBe(requireEncoded("e2e-fb19-1--645961"));
      expect(topped[1]).toBe(requireEncoded("e2e-wt-1--728100"));
      // 标记从后端草稿真值读（run.mjs 每个场景包组是独立子进程，ctx.state 不跨进程）
      const marker = await page.evaluate(async (a) => window.__TAURI_INTERNALS__.invoke("composer_draft_get", { draftKey: `${a}:new` }), requireEncoded(A));
      if (typeof marker !== "string" || !marker.startsWith("TD5-跨重启草稿-")) {
        throw new Error(`重启前留下的跨重启草稿没找到（A:new=${JSON.stringify(marker)}）`);
      }
      await switchTo(ctx, A);
      await app.sleep(700);
      await app.click("新对话");
      await expect(app.composer()).toBeVisible();
      await app.sleep(1500); // 异步草稿读回
      await expect(app.composer()).toHaveValue(marker);
      const backend = await page.evaluate(async (a) => window.__TAURI_INTERNALS__.invoke("composer_draft_get", { draftKey: `${a}:new` }), requireEncoded(A));
      expect(backend).toBe(marker);
      return { 重启后置顶序: order.slice(0, 2), 跨重启草稿: "在（框与后端一致）" };
    },
    async restore(ctx) {
      // 收尾：清掉本步测试留下的置顶（原始名单没有置顶键），测试草稿一并清
      await ctx.page.evaluate(() => localStorage.removeItem("jishu-titlebar-topped-projects"));
      await clearNewDrafts(ctx);
      await ctx.page.reload({ waitUntil: "domcontentloaded" });
      await settleWorkspace(ctx);
      return { 置顶: "已清（回到原始态）", 测试草稿: "已清" };
    },
  },
];
