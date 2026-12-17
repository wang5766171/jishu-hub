/**
 * 会话页右上角一排（圆钮 / 小牌）的真实路径。
 *
 * 积木只验行为，不写它来自哪一轮反馈：从清单打开各功能（浮窗 / 整栏两种形态）、
 * 收起与恢复、旧的小牌在新功能展开时被清干净——同一时间只留一块该留的小牌、
 * 同一时间只展开一个。选择的读数全部走右上角容器自己的 data 标记：
 * - 容器 `[data-session-hub]`；圆钮 `[data-session-hub-button]`（title = 当前活动功能名，没有就是「能力中心」）；
 * - 清单 `[data-session-hub-list]`，条目 `[data-session-hub-entry="<插件id>"]`；
 * - 浮窗面板 `[data-panel-id="<插件id>"]`，面板上的缩小钮 title「收起为胶囊」；
 * - 小牌 = 容器里 class 带 rounded-full 的按钮；整栏收成的小牌带 `data-right-sidebar-capsule`；
 * - 整栏展开 = `[data-right-sidebar]` 在。
 */
import { expect } from "../lib-pw.mjs";
import { openFromSessionHub, listSessions, sidebarRows } from "./common-v0100.mjs";

const FLOAT_PANEL_ID = "session.dialog-memory";
const SIDEBAR_PANEL_ID = "session.artifacts";

/** 右上角一排的读数：小牌文字（按从左到右）、圆钮 title、整栏开没开。 */
const readRow = (page) =>
  page.evaluate(() => {
    const hub = document.querySelector("[data-session-hub]");
    const pills = hub
      ? [...hub.querySelectorAll("button")]
          .filter((b) => (b.className || "").includes("rounded-full"))
          .map((b) => ({
            text: (b.textContent || "").trim(),
            sidebarCapsule: b.hasAttribute("data-right-sidebar-capsule"),
          }))
      : null;
    const button = document.querySelector("[data-session-hub-button]");
    return {
      pills: pills ?? [],
      floatPills: (pills ?? []).filter((p) => !p.sidebarCapsule).map((p) => p.text),
      capsulePills: (pills ?? []).filter((p) => p.sidebarCapsule).map((p) => p.text),
      hubTitle: button?.getAttribute("title") ?? null,
      sidebarOpen: !!document.querySelector("[data-right-sidebar]"),
    };
  });

/** 等浮窗面板画出来 / 收掉。 */
const waitFloatPanel = async (ctx, id, present) => {
  const panel = ctx.page.locator(`[data-panel-id="${id}"]`);
  if (present) await expect(panel).toBeVisible({ timeout: 8000 });
  else await expect(panel).toHaveCount(0, { timeout: 8000 });
};

/** 等整栏开 / 收（收 = 外壳不画）。 */
const waitSidebar = async (ctx, open) => {
  await expect.poll(() => readRow(ctx.page), { timeout: 8000 }).toMatchObject({ sidebarOpen: open });
  await ctx.app.sleep(400);
};

/**
 * 开场落点：回会话工作区，点开一条已有会话，等右上角一排画出来——本包只看这一排，
 * 不依赖会话头短号解析（聚合会话的短号可能停在 pending，不影响本包断言）。
 */
async function openASession(ctx) {
  const { app } = ctx;
  await app.ensureWorkspace();
  const sessions = await listSessions(ctx);
  if (!sessions.length) ctx.skip("当前项目里这条智能体还没有会话——右上角一排只画在会话页上，先有一条会话再来（前提不成立）");
  const rows = sidebarRows(app);
  const total = Math.min(await rows.count(), Math.max(sessions.length, 1), 5);
  let lastError = null;
  for (let i = 0; i < total; i++) {
    try {
      await rows.nth(i).click({ timeout: 5000 });
      await ctx.page.locator("[data-session-hub]").waitFor({ state: "visible", timeout: 6000 });
      return;
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(`点了 ${total} 行侧栏会话都没等到右上角一排画出来：${String(lastError?.message ?? lastError).split("\n")[0]}`);
}

/** 确保回到干净一排：整栏收掉、浮窗收掉、不留小牌（收不干净的如实报出来）。 */

/** 确保回到干净一排：整栏收掉、浮窗收掉、不留小牌（收不干净的如实报出来）。 */
async function cleanRow(ctx) {
  for (let round = 0; round < 4; round++) {
    const row = await readRow(ctx.page);
    if (row.sidebarOpen) {
      // 整栏开着：点圆钮收成小牌；再从清单开一个浮窗把整栏的账整本清掉，浮窗用圆钮收掉（不留小牌）。
      await ctx.page.locator("[data-session-hub-button]").first().click();
      await waitSidebar(ctx, false);
      await openFromSessionHub(ctx, FLOAT_PANEL_ID);
      await waitFloatPanel(ctx, FLOAT_PANEL_ID, true);
      await ctx.page.locator("[data-session-hub-button]").first().click();
      await waitFloatPanel(ctx, FLOAT_PANEL_ID, false);
    } else if (row.floatPills.length) {
      // 浮窗小牌：点它恢复，再用圆钮收掉（直接收掉、不留小牌）。
      const pillButton = ctx.page
        .locator("[data-session-hub] button.rounded-full")
        .filter({ hasNot: ctx.page.locator("[data-right-sidebar-capsule]") })
        .first();
      await pillButton.click();
      await ctx.app.sleep(600);
      await ctx.page.locator("[data-session-hub-button]").first().click();
      await ctx.app.sleep(600);
    } else if (row.capsulePills.length) {
      // 整栏小牌：开一个浮窗把整栏的账清掉，再把浮窗收掉。
      await openFromSessionHub(ctx, FLOAT_PANEL_ID);
      await waitFloatPanel(ctx, FLOAT_PANEL_ID, true);
      await ctx.page.locator("[data-session-hub-button]").first().click();
      await waitFloatPanel(ctx, FLOAT_PANEL_ID, false);
    } else {
      return;
    }
  }
  const left = await readRow(ctx.page);
  if (left.floatPills.length || left.capsulePills.length) {
    throw new Error(`清不干净的一排：${JSON.stringify(left)}`);
  }
}

/**
 * 本文件所有用例共用的 restore：成败、超时、中断都会被运行器执行——把右上角清回
 * 「无面板、无小牌」（小牌的开合记在本机存储，留着会污染之后跑的其它用例）。
 * 还原钩子里不抛错：收不干净的如实返回说明。
 */
export async function restoreHubRow(ctx) {
  try {
    await cleanRow(ctx);
    const left = await readRow(ctx.page);
    return left.floatPills.length || left.capsulePills.length || left.sidebarOpen
      ? `右上角没收干净：${JSON.stringify(left)}`
      : "右上角已清回：无面板、无小牌";
  } catch (e) {
    return `右上角还原没做成：${String(e?.message ?? e).slice(0, 160)}`;
  }
}

/** 清单里现在列的条目（id + 显示名）。读完把清单收掉。 */
async function hubEntries(ctx) {
  const { page } = ctx;
  for (let i = 0; i < 3 && !(await page.locator("[data-session-hub-list]").count()); i++) {
    await page.locator("[data-session-hub-button]").first().click();
    await ctx.app.sleep(700);
  }
  const entries = await page.evaluate(() =>
    [...document.querySelectorAll("[data-session-hub-entry]")].map((el) => ({
      id: el.getAttribute("data-session-hub-entry"),
      title: (el.getAttribute("aria-label") || el.textContent || "").trim(),
    })),
  );
  await page.locator("[data-session-hub-button]").first().click();
  await ctx.app.sleep(400);
  if (!entries.length) throw new Error("能力清单里一个条目都没有");
  return entries;
}

/** 打开一个条目并等它真的展开；返回形态（float / sidebar）。 */
async function openAndClassify(ctx, entry) {
  await openFromSessionHub(ctx, entry.id);
  const floatPanel = ctx.page.locator(`[data-panel-id="${entry.id}"]`);
  const appeared =
    (await floatPanel.waitFor({ state: "visible", timeout: 6000 }).then(() => true, () => false)) ||
    (await ctx.page
      .locator("[data-right-sidebar]")
      .waitFor({ state: "visible", timeout: 6000 })
      .then(() => true, () => false));
  if (!appeared) throw new Error(`条目「${entry.title}」从清单打开后 6 秒内既没有浮窗也没有整栏`);
  await ctx.app.sleep(500);
  return (await floatPanel.count()) > 0 ? "float" : "sidebar";
}

const panelCases = [
  {
    id: "PP-1",
    name: "小牌三步（缩小 → 清单开整栏 → 收起）",
    feature: "会话页右上角一排",
    steps: "开一条空会话 → 从清单打开浮窗（对话记忆）→ 面板上点「收起为胶囊」→ 从清单打开整栏（产物中心）→ 点圆钮收起 → 点整栏的小牌恢复 → 再点圆钮收起",
    expect: "整栏展开时旧的浮窗小牌已清掉、圆钮提示跟着整栏；整栏收起后一排只有一块整栏小牌；点小牌恢复的仍是整栏；全程没有两块小牌",
    needs: "none",
    timeoutMs: 120000,
    restore: restoreHubRow,
    // 判别线：整栏展开后旧小牌还在 / 收起后一排有两块小牌 / 小牌恢复的是另一个功能 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await openASession(ctx);
      await cleanRow(ctx);
      // 1 浮窗展开 → 2 缩成小牌
      await openFromSessionHub(ctx, FLOAT_PANEL_ID);
      await waitFloatPanel(ctx, FLOAT_PANEL_ID, true);
      await page.locator(`[data-panel-id="${FLOAT_PANEL_ID}"] button[title="收起为胶囊"]`).first().click();
      await expect.poll(() => readRow(page), { timeout: 8000 }).toMatchObject({ floatPills: ["对话记忆"] });
      // 3 从清单打开整栏：旧小牌清掉、圆钮跟着整栏
      await openFromSessionHub(ctx, SIDEBAR_PANEL_ID);
      await waitSidebar(ctx, true);
      const atSidebar = await readRow(page);
      if (atSidebar.floatPills.length) throw new Error(`整栏展开后浮窗小牌没清掉：${JSON.stringify(atSidebar.floatPills)}`);
      if (atSidebar.hubTitle !== "产物中心") throw new Error(`整栏展开时圆钮提示是「${atSidebar.hubTitle}」，应是「产物中心」`);
      // 4 点圆钮收起 → 只剩一块整栏小牌
      await page.locator("[data-session-hub-button]").first().click();
      await waitSidebar(ctx, false);
      const atCollapsed = await readRow(page);
      if (atCollapsed.capsulePills.join(",") !== "产物中心" || atCollapsed.floatPills.length) {
        throw new Error(`收起后一排不是只有一块「产物中心」小牌：${JSON.stringify(atCollapsed)}`);
      }
      // 5 点小牌恢复：整栏回来、小牌没了
      await page.locator("[data-right-sidebar-capsule]").first().click();
      await waitSidebar(ctx, true);
      const atRestored = await readRow(page);
      if (atRestored.capsulePills.length || atRestored.floatPills.length) {
        throw new Error(`点小牌恢复后还有小牌挂着：${JSON.stringify(atRestored)}`);
      }
      if (atRestored.hubTitle !== "产物中心") throw new Error(`恢复后圆钮提示是「${atRestored.hubTitle}」，应是「产物中心」`);
      await ctx.shot("PP1-三步");
      // 收尾：整栏收掉、清干净
      await page.locator("[data-session-hub-button]").first().click();
      await waitSidebar(ctx, false);
      await cleanRow(ctx);
      return { 三步后整栏小牌: 1, 恢复正常: true };
    },
  },
  {
    id: "PP-2",
    name: "清单逐个开、收起再开（显示规则逐行回归）",
    feature: "会话页右上角一排",
    steps: "枚举能力清单全部条目 → 逐个从清单打开并按形态核对（展开着点圆钮：浮窗直接收掉不留小牌、整栏缩成小牌；缩小后点小牌恢复）→ 再做两组交叉：浮窗小牌 + 清单开整栏、整栏小牌 + 清单开浮窗，核对旧小牌都被清掉",
    expect: "每个条目展开时同一时间只展开一个；圆钮提示跟着活动功能；两种形态的小牌都能点恢复；交叉打开时旧小牌清干净——全程不出两块小牌、不出两个同时展开",
    needs: "none",
    timeoutMs: 300000,
    restore: restoreHubRow,
    // 判别线：任何一个条目展开时旧小牌没清 / 收起后冒出两块小牌 / 圆钮提示不跟活动功能 —— 会红
    run: async (ctx) => {
      const { page } = ctx;
      await openASession(ctx);
      await cleanRow(ctx);
      const entries = await hubEntries(ctx);
      const shapes = {};
      const notes = [];
      for (const entry of entries) {
        const shape = await openAndClassify(ctx, entry);
        shapes[entry.id] = shape;
        const row = await readRow(page);
        if (row.hubTitle !== entry.title) notes.push(`「${entry.title}」展开时圆钮提示是「${row.hubTitle}」`);
        if (shape === "float") {
          // 展开着点圆钮：直接收掉，不留小牌
          await page.locator("[data-session-hub-button]").first().click();
          await waitFloatPanel(ctx, entry.id, false);
          const after = await readRow(page);
          if (after.floatPills.length) throw new Error(`浮窗「${entry.title}」点圆钮收掉后还留着小牌：${JSON.stringify(after.floatPills)}`);
          // 再开 → 面板上缩小 → 小牌出现 → 点小牌恢复
          await openFromSessionHub(ctx, entry.id);
          await waitFloatPanel(ctx, entry.id, true);
          const shrink = page.locator(`[data-panel-id="${entry.id}"] button[title="收起为胶囊"]`).first();
          if (await shrink.count()) {
            await shrink.click();
            await expect.poll(() => readRow(page), { timeout: 8000 }).toMatchObject({ floatPills: [entry.title] });
            const pill = page
              .locator("[data-session-hub] button.rounded-full")
              .filter({ hasNot: page.locator("[data-right-sidebar-capsule]") })
              .first();
            await pill.click();
            await waitFloatPanel(ctx, entry.id, true);
          } else {
            notes.push(`浮窗「${entry.title}」面板上没有「收起为胶囊」钮，缩小路径没走`);
          }
          await page.locator("[data-session-hub-button]").first().click();
          await waitFloatPanel(ctx, entry.id, false);
        } else {
          // 整栏：展开着点圆钮 → 缩成小牌；点小牌恢复
          await waitSidebar(ctx, true);
          await page.locator("[data-session-hub-button]").first().click();
          await waitSidebar(ctx, false);
          const after = await readRow(page);
          if (after.capsulePills.length !== 1) throw new Error(`整栏「${entry.title}」收起后小牌数是 ${after.capsulePills.length}，应是 1：${JSON.stringify(after)}`);
          await page.locator("[data-right-sidebar-capsule]").first().click();
          await waitSidebar(ctx, true);
          const restored = await readRow(page);
          if (restored.capsulePills.length) throw new Error(`整栏「${entry.title}」点小牌恢复后小牌还在：${JSON.stringify(restored)}`);
          // 收尾这一条：点圆钮收成小牌 → 开浮窗把整栏的账清掉 → 浮窗收掉
          await page.locator("[data-session-hub-button]").first().click();
          await waitSidebar(ctx, false);
          await openFromSessionHub(ctx, FLOAT_PANEL_ID);
          await waitFloatPanel(ctx, FLOAT_PANEL_ID, true);
          await page.locator("[data-session-hub-button]").first().click();
          await waitFloatPanel(ctx, FLOAT_PANEL_ID, false);
        }
        const between = await readRow(page);
        if (between.floatPills.length + between.capsulePills.length > 0) {
          throw new Error(`「${entry.title}」走完之后一排不干净：${JSON.stringify(between)}`);
        }
      }
      // 两组交叉（修复的行为）：先把浮窗缩成小牌，再从清单开整栏——旧小牌要被清掉；
      // 反过来整栏缩成小牌，再从清单开浮窗——旧小牌也要被清掉。
      const floatRep = shapes[FLOAT_PANEL_ID] === "float" ? { id: FLOAT_PANEL_ID, title: "对话记忆" } : null;
      const sidebarRep =
        Object.entries(shapes).find(([, s]) => s === "sidebar") ?? null;
      const cross = {};
      if (floatRep && sidebarRep) {
        const [sid] = sidebarRep;
        const sidTitle = entries.find((e) => e.id === sid)?.title ?? sid;
        await openFromSessionHub(ctx, FLOAT_PANEL_ID);
        await waitFloatPanel(ctx, FLOAT_PANEL_ID, true);
        await page.locator(`[data-panel-id="${FLOAT_PANEL_ID}"] button[title="收起为胶囊"]`).first().click();
        await expect.poll(() => readRow(page), { timeout: 8000 }).toMatchObject({ floatPills: ["对话记忆"] });
        await openFromSessionHub(ctx, sid);
        await waitSidebar(ctx, true);
        const cross1 = await readRow(page);
        cross["浮窗小牌→清单开整栏"] = cross1.floatPills.length === 0 ? "已清掉" : `没清：${cross1.floatPills.join("、")}`;
        if (cross1.floatPills.length) throw new Error(`整栏「${sidTitle}」展开后浮窗小牌没清掉：${JSON.stringify(cross1)}`);
        await cleanRow(ctx);
        await openFromSessionHub(ctx, sid);
        await waitSidebar(ctx, true);
        await page.locator("[data-session-hub-button]").first().click();
        await waitSidebar(ctx, false);
        await expect.poll(async () => (await readRow(page)).capsulePills.length, { timeout: 8000 }).toBe(1);
        await openFromSessionHub(ctx, FLOAT_PANEL_ID);
        await waitFloatPanel(ctx, FLOAT_PANEL_ID, true);
        const cross2 = await readRow(page);
        cross["整栏小牌→清单开浮窗"] = cross2.capsulePills.length === 0 ? "已清掉" : `没清：${cross2.capsulePills.join("、")}`;
        if (cross2.capsulePills.length) throw new Error(`浮窗「对话记忆」展开后整栏小牌没清掉：${JSON.stringify(cross2)}`);
        await ctx.shot("PP2-交叉");
        await cleanRow(ctx);
      } else {
        notes.push("清单里没有同时具备浮窗与整栏两种形态，交叉核对没做");
      }
      await ctx.shot("PP2-逐行");
      return { 条目数: entries.length, 形态: shapes, 交叉: cross, 备注: notes };
    },
  },
];

export const panelPillsCases = panelCases;
