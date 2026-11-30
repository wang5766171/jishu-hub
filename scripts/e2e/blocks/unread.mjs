/**
 * 积木：v0.9.8 需求24 行首绿点点击后无法消除（UN-1、UN-2）。
 * 对应需求文档 docs/v0.9.8/需求24-任务会话绿点点击后无法消除/（tests/06-测试清单 第二节）。
 *
 * 行首的绿点 / 红点 = 这个会话有没看过的结果：回合在会话没被查看时结束就记一笔，点开这个
 * 会话就该清掉。怎么造出一笔未读：在会话里发一条慢消息，回合结束前点「新对话」切走——
 * 回合在后台结束，行首出现绿点。
 *
 * 两条都需要可用模型。UN-1 用项目里已有的一个会话（先把它列表里已有的绿点逐个点开核对）；
 * UN-2 新建一个对话。这些会话留在项目里不删。
 *
 * v0.10.0 清除任务实现之后不再有「任务会话」这一类：UN-1 原先往任务会话里发消息、走任务行的
 * 打开路径，现改为已有的普通会话——用例编号与四字段保留，路径换了（打开任何会话是同一条路）。
 */
import { expect } from "../lib-pw.mjs";

// 让回复足够长，切走之后回合才结束（实测 glm-5.3-flash 数到 150 只要 3~8 秒）
const SLOW_MESSAGE = "不要调用任何工具。请从 1 数到 600，每行一个数字，只输出数字。";

/** 侧栏的会话行（标题带完整标题提示的那一类）。 */
const regularRows = (app) => app.sidebar().locator("button.flex-col.items-start").filter({ has: app.page.locator("span.truncate[title]") });

const isUnread = (state) => state === "done" || state === "failed";

/**
 * 在当前会话里发一条慢消息，回合结束前点「新对话」切走。
 * 返回 { started, stateAfterLeave }：回合是否确认启动；切走那一刻这一行的状态——
 * 不是「进行中」就说明回合在切走前结束了，这样造不出「后台完成」的未读。
 */
const sendAndLeave = async (ctx, text, row) => {
  const { app } = ctx;
  await app.send(text);
  const started = await app.awaitTurnStart(20000);
  if (!started) return { started: false, stateAfterLeave: null };
  await app.newConversation();
  return { started: true, stateAfterLeave: await app.rowState(row) };
};

/** 各步耗时（毫秒）——如实记录，卡在哪一步一眼可见。 */
const steps = () => {
  const t0 = Date.now();
  const taken = {};
  let last = t0;
  return {
    mark(name) {
      const now = Date.now();
      taken[name] = now - last;
      last = now;
    },
    done() {
      taken["合计"] = Date.now() - t0;
      return taken;
    },
  };
};

// 收尾：回到新对话页——用例中途失败时不把打开的会话留给下一块
const withCleanup = (c) => ({
  ...c,
  run: async (ctx) => {
    try {
      return await c.run(ctx);
    } finally {
      await ctx.app.newConversation().catch(() => {});
    }
  },
});

export const unreadCases = [
  {
    id: "UN-1",
    name: "已有会话的绿点：点开后不再出现",
    feature: "会话行 / 未读标记 / 需求24",
    steps: "已有的绿点：逐个点开再切走 → 打开列表里第一个已有会话发一条慢消息 → 回合结束前点「新对话」切走 → 等这一行出现绿点 → 点这一行 → 再点「新对话」",
    expect: "已有的绿点不再出现；新产生的绿点在点开这个会话又切走后也不出现",
    needs: "model",
    timeoutMs: 480000,
    run: async (ctx) => {
      const { app, page } = ctx;
      const timing = steps();
      await app.ensureWorkspace();
      await app.closeGuideCards();
      timing.mark("准备");
      const rows = regularRows(app);
      await rows.first().waitFor({ state: "visible", timeout: 30000 }).catch(() => {});
      if (!(await rows.count())) ctx.skip("当前项目没有会话，没法在已有会话里发消息");

      // 开始时已经带绿点 / 红点的行：逐个点开再切走，必须不再出现（查看不改顺序，行下标可复用）
      const dotted = [];
      for (let i = 0; i < (await rows.count()); i++) {
        const state = await app.rowState(rows.nth(i));
        if (isUnread(state)) dotted.push(i);
      }
      for (const i of dotted) {
        await rows.nth(i).click();
        await app.newConversation();
        await page.waitForTimeout(800);
        const state = await app.rowState(rows.nth(i));
        if (isUnread(state)) throw new Error(`开始时就带${state === "done" ? "绿" : "红"}点的那一行，点开又切走后还在`);
      }
      timing.mark("处理已有的绿点");

      // 在列表第一个会话里发慢消息：发消息会让它成为最近会话，取第一个则它在列表里的位置不变
      const row = rows.first();
      const before = await app.rowState(row);
      if (before === "streaming") ctx.skip("列表第一个会话的回合正在进行，这时发的消息会进待发送区，造不出未读");
      await row.click();
      const sent = await sendAndLeave(ctx, SLOW_MESSAGE, row);
      timing.mark("发消息并切走");
      if (!sent.started) ctx.skip("模型不可用：消息发出后 20 秒内回合未启动");
      if (sent.stateAfterLeave !== "streaming") {
        ctx.skip(`切走那一刻回合已经不在进行（行状态 ${sent.stateAfterLeave}）——造不出「后台完成」的未读，请把 SLOW_MESSAGE 加长`);
      }
      // 后台回合结束：这一行先蓝后绿
      const state = await app.waitRowState(row, ["done", "failed"], 180000);
      timing.mark("等后台回合结束");
      if (!isUnread(state)) ctx.skip(`回合没有在后台留下未读（最后看到的行状态是 ${state}）`);
      await ctx.shot("UN1-已有会话行出现未读点");

      await row.click();
      await app.newConversation();
      await expect(row).toBeVisible();
      await page.waitForTimeout(800);
      const after = await app.rowState(row);
      timing.mark("点开再切走");
      if (isUnread(after)) throw new Error(`会话行点开又切走后${after === "done" ? "绿" : "红"}点还在`);
      await ctx.shot("UN1-点开切走后");
      return {
        开始时已有的绿点行: dotted.length,
        切走那一刻: sent.stateAfterLeave,
        后台回合留下的: state,
        点开切走后: after,
        各步耗时: timing.done(),
      };
    },
  },
  {
    id: "UN-2",
    name: "新会话的行为不变：绿点点开后不再出现",
    feature: "新会话行 / 未读标记 / 需求24 回归",
    steps: "记下已有绿点的行 → 新对话发一条慢消息 → 回合结束前点「新对话」切走 → 等新会话的行带着绿点出现 → 点开 → 再点「新对话」",
    expect: "新会话行的绿点在点开又切走后不出现",
    needs: "model",
    timeoutMs: 420000,
    run: async (ctx) => {
      const { app, page } = ctx;
      const timing = steps();
      await app.ensureWorkspace();
      await app.closeGuideCards();
      timing.mark("准备");
      // 「新出现的带点行」= 行首有绿 / 红点，且标题不在一开始记下的那批里（行下标供定位用）
      const freshIndex = (known) =>
        page.evaluate((list) => {
          const rows = [...document.querySelectorAll(".chat-sidebar button.flex-col.items-start")];
          return rows.findIndex(
            (row) =>
              row.querySelector("span.rounded-full.bg-emerald-500, span.rounded-full.bg-red-500") &&
              !list.includes(row.querySelector("span.truncate[title]")?.getAttribute("title") ?? ""),
          );
        }, known);
      const known = await page.evaluate(() =>
        [...document.querySelectorAll(".chat-sidebar button.flex-col.items-start")]
          .filter((row) => row.querySelector("span.rounded-full.bg-emerald-500, span.rounded-full.bg-red-500"))
          .map((row) => row.querySelector("span.truncate[title]")?.getAttribute("title") ?? ""),
      );
      await app.newConversation();
      // 新对话发出消息后列表最上面立刻出现它这一行（标题先是「新对话」或消息开头）
      const sent = await sendAndLeave(ctx, SLOW_MESSAGE, regularRows(app).first());
      timing.mark("发消息并切走");
      if (!sent.started) ctx.skip("模型不可用：消息发出后 20 秒内回合未启动");
      if (sent.stateAfterLeave !== "streaming") {
        ctx.skip(`切走那一刻回合已经不在进行（行状态 ${sent.stateAfterLeave}）——造不出「后台完成」的未读，请把 SLOW_MESSAGE 加长`);
      }

      // 回合在后台结束——这一行带着绿点
      const deadline = Date.now() + 180000;
      let idx = await freshIndex(known);
      while (idx < 0 && Date.now() < deadline) {
        await page.waitForTimeout(800);
        idx = await freshIndex(known);
      }
      timing.mark("等后台回合结束");
      if (idx < 0) ctx.skip("后台回合没有留下带绿点的会话行——可能切走前就结束了");
      await ctx.shot("UN2-新会话行出现绿点");

      // 标题可能正被自动改写：落点校验看「会话头标题 = 这一行此刻的标题」
      const row = regularRows(app).nth(idx);
      await row.click();
      await expect
        .poll(
          async () => {
            const head = await app.sessionHeader();
            return Boolean(head) && head.title === ((await row.locator("span.truncate[title]").first().getAttribute("title")) || "").trim();
          },
          { timeout: 10000 },
        )
        .toBe(true);

      await app.newConversation();
      await page.waitForTimeout(800);
      const after = await freshIndex(known);
      timing.mark("点开再切走");
      if (after >= 0) throw new Error("会话行点开又切走后绿点还在");
      await ctx.shot("UN2-点开切走后");
      return { 开始时已有的绿点行: known.length, 切走那一刻: sent.stateAfterLeave, 点开切走后: "没有绿点", 各步耗时: timing.done() };
    },
  },
].map(withCleanup);
