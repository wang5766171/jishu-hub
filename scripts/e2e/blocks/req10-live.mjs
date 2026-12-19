/**
 * 积木：会话列表局部刷新（行级更新）的真实路径。
 *
 * - RQ10-1 老会话今天聊一轮：发出消息那一刻不点刷新就归「今天」、行尾时间变「刚刚」；
 *   正在看的会话不被打扰（既有消息气泡一个不少、选中的还是这条）；回合结束后仍留在「今天」。
 *   （要模型，一律 flash；测试自己新建的会话）
 * - RQ10-2 单行「刷新会话」：右键刷新一条不是正在看的会话——该行留在原分区，
 *   正在看的会话与清单分区都不被打扰。（不要模型）
 *
 * 构造：在 e2e 测试项目里新建会话发一轮（落盘）→ 把这个会话文件的修改时间改到
 * 八天前（构造「更早」的老会话）→ 点侧栏刷新 → 该行落进「更早」（构造完成，断言）。
 * 之后发消息会真实落盘、修改时间自然恢复到现在，收尾不需要还原；测试会话留着不删
 * （与其他真实路径用例同一规矩），不删任何会话、不动用户真实项目。
 *
 * 「别的行不重画」的渲染次数层面由组件单测（chat-sidebar-row-isolation.test.tsx，
 * Profiler 探针数行渲染提交）钉住；这里只验用户可感知的行为（分区、时间、消息、选中）。
 */
import fs from "node:fs";
import { listSessions, openProjectViaPlus, settleWorkspace } from "./common-v0100.mjs";
import { nonce as nonceOf } from "./command-center.mjs";
import { sendText, waitReply } from "../steps/stream-chat.mjs";

const PROJECT = "e2e-fb3-1--458708";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 数 list_sessions 被调用了几次：经调试口的网络事件数（IPC 走 http://ipc.localhost/<命令>）。
 *  `__TAURI_INTERNALS__.invoke` 是不可写的属性（writable: false），在页面里给它换包装是静默无效的，
 *  计数永远是 0——要数命令被调了几次，在网络事件这一侧数。 */
const listSessionRequests = (ctx) => {
  if (!ctx.listSessionRequests) {
    const state = { count: 0 };
    state.listener = (req) => {
      let pathname = "";
      try {
        pathname = new URL(req.url()).pathname;
      } catch {
        return; // 不是 http 地址的请求不管
      }
      if (pathname === "/list_sessions") state.count += 1;
    };
    ctx.page.on("request", state.listener);
    ctx.listSessionRequests = state;
  }
  return ctx.listSessionRequests;
};

/** 读当前计数（装计数器就是挂上那个监听）。 */
const armListSessionCounter = async (ctx) => listSessionRequests(ctx).count;

/** 读 list_sessions 计数器的当前值。 */
const listSessionCount = (ctx) => Promise.resolve(listSessionRequests(ctx).count);

const sidebar = (ctx) => ctx.page.locator(".chat-sidebar");
const sessionRow = (ctx, id) => sidebar(ctx).locator(`button[data-session-id="${id}"]`);

const waitSessionList = async (ctx) => {
  await ctx.page.locator('[data-session-sections][data-sessions-loaded="true"]').first().waitFor({ state: "attached", timeout: 20000 });
};

/** 现在画出来的分区先后。 */
const sessionSections = (ctx) =>
  ctx.page.evaluate(() => [...document.querySelectorAll("[data-session-section]")].map((node) => node.getAttribute("data-session-section")));

/** 一行现在落在哪个分区；不画着返回 null。 */
const sectionOfRow = (ctx, id) =>
  ctx.page.evaluate((sessionId) => {
    const row = document.querySelector(`button[data-session-id="${sessionId}"]`);
    return row?.closest("[data-session-section]")?.getAttribute("data-session-section") ?? null;
  }, id);

/** 等一行落进指定分区（列表重渲染即达，不等网络）。 */
const waitRowInSection = async (ctx, id, wanted, timeoutMs = 10000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const section = await sectionOfRow(ctx, id);
    if (section === wanted) return section;
    await sleep(150);
  }
  throw new Error(`等了 ${Math.round(timeoutMs / 1000)} 秒，会话行没有落进「${wanted}」分区`);
};

/** 侧栏顶上的「刷新列表」按钮。 */
const refreshList = async (ctx) => {
  await ctx.page.locator('button[title="刷新列表"], button[title="Refresh list"]').first().click({ timeout: 6000 });
  await waitSessionList(ctx);
  await sleep(400);
};

/** 侧栏里的用户气泡：正文文本（去掉多余空白），带出现先后。 */
const bubbleTexts = (ctx) =>
  ctx.page.evaluate(() =>
    [...document.querySelectorAll('[data-user-message="true"]')].map(
      (node) => (node.textContent || "").replace(/\s+/g, " ").trim(),
    ),
  );

/** 一行是不是正在看的那一行（选中态色块 bg-active 只挂在选中行上）。 */
const rowSelected = (ctx, id) =>
  ctx.page.evaluate((sessionId) => {
    const row = document.querySelector(`button[data-session-id="${sessionId}"]`);
    return Boolean(row?.className?.includes?.("bg-active"));
  }, id);

/** 新会话发一轮（flash），等回合结束，返回清单里这条会话（带磁盘路径）。 */
const createSessionAndTurn = async (ctx, tag) => {
  const { app, page } = ctx;
  const nonce = nonceOf(tag);
  await app.newConversation();
  ctx.since = Date.now();
  await app.send(`只回答两个字：收到。不要调用任何工具。本次对话记号：${nonce}`);
  const started = await app.awaitTurnStart(20000);
  if (!started) ctx.skip("模型不可用：消息发出后 20 秒内回合未启动");
  await waitReply(ctx, page.locator("body"), { budgetMs: 120000, what: "第一轮回答" });
  const sessions = await listSessions(ctx);
  const created = sessions.find((s) => JSON.stringify(s.messages || []).includes(nonce));
  if (!created) throw new Error(`清单里找不到带记号 ${nonce} 的新会话（清单 ${sessions.length} 条）`);
  if (!created.path || !fs.existsSync(created.path)) {
    throw new Error(`新会话的落盘文件不存在：${created.path ?? "(清单没带回路径)"}`);
  }
  return { nonce, created };
};

export const req10Cases = [
  {
    id: "RQ10-1",
    name: "老会话今天聊一轮：发出消息那一刻就归「今天」，正在看的会话不被打扰",
    feature: "会话列表 × 局部刷新",
    steps: "e2e 测试项目里新建会话发一轮（flash）落盘 → 把它的落盘文件修改时间改到八天前 → 点「刷新列表」，这一行落进「更早」（构造完成）→ 点开它，记下正文气泡与选中态 → 再发一句话，不点任何刷新 → 立刻看侧栏这一行 → 等回合结束再看一次",
    expect: "发出消息那一刻（不等回答）：这一行出现在「今天」、行尾时间写着「刚刚」；正在看的还是这条会话、发出去之前已有的气泡一条不少；回合结束后这一行仍在「今天」",
    needs: "model",
    timeoutMs: 300000,
    async run(ctx) {
      const { page } = ctx;
      await settleWorkspace(ctx);
      await openProjectViaPlus(ctx, PROJECT);
      await settleWorkspace(ctx);
      await waitSessionList(ctx);

      // 构造「老会话」：新会话发一轮落盘，再把文件的修改时间拨到八天前
      const { nonce, created } = await createSessionAndTurn(ctx, "rq10");
      const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000);
      fs.utimesSync(created.path, eightDaysAgo, eightDaysAgo);
      await refreshList(ctx);
      // 手动刷新是整表重读，但按钮先走 app 层那串重扫（scan_projects 在项目多的机器上
      // 要一两秒）才轮到 list_sessions——等这一行真的落进「更早」，不按固定毫数量早了。
      const sectionBefore = await waitRowInSection(ctx, created.id, "earlier", 20000);

      // 点开这条老会话，记正文基线
      await sessionRow(ctx, created.id).click();
      await ctx.page.locator('[data-user-message="true"]').first().waitFor({ state: "visible", timeout: 15000 });
      await sleep(500);
      const bubblesBefore = await bubbleTexts(ctx);

      // 发第二句，不点任何刷新：发出那一刻这一行就该自己归「今天」
      await sendText(ctx, page.locator("body"), `只回答一个字：好。记号：${nonce}`);
      await waitRowInSection(ctx, created.id, "today", 10000);

      // 行尾时间写着「刚刚」；正在看的还是这条会话；发出去之前已有的气泡一条不少
      const rowText = (await sessionRow(ctx, created.id).textContent()) || "";
      if (!rowText.includes("刚刚")) throw new Error(`行尾时间不是「刚刚」：行文本「${rowText.slice(0, 80)}」`);
      if (!(await rowSelected(ctx, created.id))) throw new Error("发出消息后选中的会话变了（这一行不再是正在看的那一行）");
      const bubblesAfter = await bubbleTexts(ctx);
      const missing = bubblesBefore.filter((text) => !bubblesAfter.includes(text));
      if (missing.length > 0) {
        throw new Error(`发出消息后既有气泡少了 ${missing.length} 条：${JSON.stringify(missing.slice(0, 2))}`);
      }
      const sectionsAtSend = await sessionSections(ctx);
      const rowInSection = await sectionOfRow(ctx, created.id);

      // 回合结束后仍在「今天」（回合结束的收口补丁不再把它挪回去）
      await waitReply(ctx, page.locator("body"), { budgetMs: 120000, what: "第二轮回答" });
      const sectionAfterTurn = await sectionOfRow(ctx, created.id);
      if (sectionAfterTurn !== "today") {
        throw new Error(`回合结束后这一行落在「${sectionAfterTurn}」，不是「今天」`);
      }

      return {
        构造分区: sectionBefore,
        发出即归位: rowInSection,
        分区先后: sectionsAtSend,
        行尾时间: "刚刚",
        既有气泡数: bubblesBefore.length,
        回合结束后分区: sectionAfterTurn,
      };
    },
    async restore() {
      // 落盘修改时间已被真实的第二轮发送自然带回到现在；会话留着不删（与其他真实路径用例同一规矩）
      return { 会话: "留着，不删" };
    },
  },
  {
    id: "RQ10-2",
    name: "单行「刷新会话」：只刷这一行，正在看的会话与清单分区不被打扰",
    feature: "会话列表 × 局部刷新",
    steps: "当前项目里挑一条不是正在看的会话，记下正文气泡数与分区先后 → 右键它点「刷新会话」→ 等行上的转圈结束 → 看这一行的分区、正在看的会话的气泡、整份清单的分区先后",
    expect: "这一行留在原来的分区；正在看的会话气泡一条不少；整份清单的分区与行数没变（刷新一行不再把整张清单重拉一遍——行级实现由组件单测钉住，这里验用户可感知的行为）",
    needs: "none",
    timeoutMs: 120000,
    async run(ctx) {
      const { page } = ctx;
      await settleWorkspace(ctx);
      if (!(await sidebar(ctx).isVisible().catch(() => false))) {
        await openProjectViaPlus(ctx, PROJECT);
        await settleWorkspace(ctx);
      }
      await waitSessionList(ctx);

      // 挑一条不是正在看的会话（逐条判定：要查它在不在画着、是不是选中态）
      const sessions = await listSessions(ctx);
      let target = null;
      for (const s of sessions) {
        if (s.archived) continue;
        if (!(await sessionRow(ctx, s.id).count())) continue;
        if (await rowSelected(ctx, s.id)) continue;
        target = s;
        break;
      }
      if (!target) ctx.skip("当前项目挑不出一条「不是正在看、且画在列表上」的会话");

      const sectionsBefore = await sessionSections(ctx);
      const sectionBefore = await sectionOfRow(ctx, target.id);
      const bubblesBefore = await bubbleTexts(ctx);
      const rowCountBefore = await page.evaluate(() => document.querySelectorAll("button[data-session-id]").length);

      // 右键 → 刷新会话；等行上的转圈（刷新态）结束
      // 直接判据：刷新一行不再调 list_sessions（整表重拉的话这个数一定涨）
      const countBeforeRefresh = await armListSessionCounter(ctx);
      const row = sessionRow(ctx, target.id);
      await row.click({ button: "right" });
      const item = page.getByRole("menuitem", { name: /^(刷新会话|Refresh session)$/ });
      await item.waitFor({ state: "visible", timeout: 6000 });
      await item.click();
      await row.locator(".animate-spin").first().waitFor({ state: "detached", timeout: 20000 }).catch(() => {});
      await sleep(500);

      const sectionAfter = await sectionOfRow(ctx, target.id);
      if (sectionAfter !== sectionBefore) {
        throw new Error(`刷新后这一行从「${sectionBefore}」挪到了「${sectionAfter}」——刷新一行不该动它的分区`);
      }
      const bubblesAfter = await bubbleTexts(ctx);
      const missing = bubblesBefore.filter((text) => !bubblesAfter.includes(text));
      if (missing.length > 0) {
        throw new Error(`刷新别的会话时，正在看的会话气泡少了 ${missing.length} 条`);
      }
      const sectionsAfter = await sessionSections(ctx);
      const rowCountAfter = await page.evaluate(() => document.querySelectorAll("button[data-session-id]").length);
      if (JSON.stringify(sectionsAfter) !== JSON.stringify(sectionsBefore)) {
        throw new Error(`刷新一行把整份清单的分区动了：${JSON.stringify(sectionsBefore)} → ${JSON.stringify(sectionsAfter)}`);
      }
      if (rowCountAfter !== rowCountBefore) {
        throw new Error(`刷新一行后清单行数变了：${rowCountBefore} → ${rowCountAfter}`);
      }
      const countAfterRefresh = await listSessionCount(ctx);
      if (countAfterRefresh !== countBeforeRefresh) {
        throw new Error(`「刷新会话」把整张清单重拉了（list_sessions 多调 ${countAfterRefresh - countBeforeRefresh} 次）——刷新一行不该整表重读`);
      }

      return { 刷新前分区: sectionBefore, 刷新后分区: sectionAfter, 正文气泡数: bubblesAfter.length, 清单行数: rowCountAfter, 整表重拉次数: countAfterRefresh - countBeforeRefresh };
    },
    async restore() {
      return { 无副作用: "刷新只读，不动数据" };
    },
  },
  {
    id: "RQ10-3",
    name: "顶部「刷新列表」仍是整表重读（行为保持）",
    feature: "会话列表 × 手动刷新",
    steps: "装上 list_sessions 计数器 → 点侧栏顶部的「刷新列表」→ 读计数器",
    expect: "list_sessions 调用数增加——手动刷新就是整表重读，这条行为保持不变",
    needs: "none",
    timeoutMs: 120000,
    async run(ctx) {
      await settleWorkspace(ctx);
      if (!(await sidebar(ctx).isVisible().catch(() => false))) {
        await openProjectViaPlus(ctx, PROJECT);
        await settleWorkspace(ctx);
      }
      const before = await armListSessionCounter(ctx);
      await ctx.page.locator('button[title="刷新列表"], button[title="Refresh list"]').first().click({ timeout: 6000 });
      await waitSessionList(ctx);
      // 刷新按钮先重扫项目清单（项目多的机器上一两秒）才发 list_sessions——轮询等计数
      // 真的涨，不按固定毫数量早了。
      const deadline = Date.now() + 15000;
      let after = before;
      while (Date.now() < deadline && after <= before) {
        await sleep(300);
        after = await listSessionCount(ctx);
      }
      if (after <= before) {
        throw new Error(`点「刷新列表」后 15 秒内 list_sessions 没有被调用（${before} → ${after}）——手动刷新的整表重读丢了`);
      }
      await ctx.shot("RQ10-3-手动刷新整表");
      return { 刷新前计数: before, 刷新后计数: after };
    },
    async restore() {
      return { 无副作用: "刷新只读，不动数据" };
    },
  },
];
