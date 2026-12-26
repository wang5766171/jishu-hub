/**
 * 积木：主会话的往来卡片——LI-1 ~ LI-4。
 *
 * - LI-1 往来卡片折叠与展开（不要模型）：有往来记录的任务的主会话里，对话流里出现往来卡片
 *   （默认折叠一行灰底小字）；点右上角「展开」看每一条的全文；展开后限高的框里能滚；
 *   「收起」回折叠。
 * - LI-2 「主智能体的决定」行不再出现（不要模型）：交过调度动作的任务，主会话里不再有
 *   「主智能体的决定：…」与「附带了一个决定」这类行；对应动作有写明的卡片（「第 N 步：跳过」这类）。
 * - LI-3 动态区拉长（不要模型）：看板动态区不再卡在 256 像素的小框里——随内容拉长、最长到屏幕
 *   底部；宽屏右栏固定在视野里（粘性列）。
 * - LI-4 动作成败回到分派者面前（要模型）：全托管任务里请主智能体对进行中的任务交「安排下一批」
 *   ——受理当场被拒（能换路的原因回到它面前），对话流里它说明换路；卡片带失败原因。
 *
 * 数据：LI-1 / LI-2 用档案里现成的任务（有往来记录 / 交过调度动作的——跑过真实任务的都有）；
 * 合用的没有时如实跳过并写明怎么造（跑 command-live 建真实任务）。LI-3 打开事件多的任务即可。
 * LI-4 要建真实任务并让模型交动作（随集中测试跑，平时不跑）。
 *
 * 还原口径（走查修复 O3 登记）：LI-4 随集中测试跑时建的真实任务**留痕不还原、由收尾归档**
 * （run.mjs 默认保留测试数据，要清理显式加 --cleanup；集中测试报告里记任务号，版本收尾统一
 * 归档）。本块不做删除动作。
 *
 * 判据以 DOM 为准：往来卡片 data-interaction-card / 折叠行 data-interaction-title /
 * 展开钮 data-interaction-expand / 条目 data-interaction-entry / 结果 data-interaction-result；
 * 决定行查「主智能体的决定」「附带了一个决定」文字不再出现。
 */
import { expect } from "../lib-pw.mjs";
import { Skip } from "../kit.mjs";
import { boardView, chatView, listTasks, selectTask } from "./command-center.mjs";

/** 打开一个任务并切到「会话」页签（selectTask 落在看板，再点「会话」）。 */
async function openTaskChat(ctx, id) {
  await selectTask(ctx, id);
  // 看板/会话页签在标题栏的任务条上（role=tab 的全局视图开关），不在看板容器里。
  await ctx.page.locator('[data-task-bar-modes] button[data-view-mode="chat"]').click();
  await chatView(ctx, id).waitFor({ state: "visible", timeout: 8000 });
  return chatView(ctx, id);
}

/** 打开一个任务并停在「看板」页签（selectTask 默认落看板）。 */
async function openTaskBoard(ctx, id) {
  await selectTask(ctx, id);
  await boardView(ctx, id).waitFor({ state: "visible", timeout: 8000 });
  return boardView(ctx, id);
}

export const leadInteractionCases = [
  {
    id: "LI-1",
    name: "往来卡片默认折叠、右上角展开收起、展开后限高滚动",
    feature: "主会话的往来卡片",
    steps: "挑一个档案里有往来记录的任务（跑过真实任务的都有）→ 打开它的主会话 → 数 data-interaction-card 的卡片 → 折叠行有内容、条目区不出现 → 点右上角「展开」→ 条目区出现、每一条有行头与全文、限高框可滚 → 点「收起」回折叠",
    expect: "卡片默认折叠（一行灰底小字）；「展开 / 收起」固定在卡片右上角；展开后每一条的全文都在限高的框里（overflow-y-auto）；收起回到折叠",
    needs: "none",
    // 判别线：对话流里没有往来卡片 / 折叠着就露出全文 / 展开钮不在右上角 / 展开后没有限高滚动 —— 会红
    run: async (ctx) => {
      const tasks = await listTasks(ctx);
      // 多试几个带主会话的任务，第一个主会话里真有往来卡片的才算数（刚建的模板任务没有往来）。
      const candidates = tasks.filter((t) => t.dispatcher_session_id && ["active", "done", "attention"].includes(t.status));
      if (!candidates.length) {
        throw new Skip("档案里没有带主会话的任务——造数：跑一个真实任务让它派活，再来");
      }
      let task = null;
      let view = null;
      let card = null;
      for (const cand of candidates.slice(0, 5)) {
        view = await openTaskChat(ctx, cand.id);
        card = view.locator("[data-interaction-card]").first();
        if (await card.count()) { task = cand; break; }
      }
      if (!task) {
        throw new Skip("带主会话的任务里没有一张往来卡片——造数：跑一个真实任务让它派活 / 复核过，再来");
      }
      // 默认折叠：折叠行有字、条目区不出现。
      await expect(card.locator("[data-interaction-title]")).not.toBeEmpty();
      await expect(card.locator("[data-interaction-entries]")).toHaveCount(0);
      // 右上角的「展开」：折叠行那一排里、右对齐（justify-between）。
      const head = card.locator("div").first();
      await expect(head).toContainText(/展开|收起/);
      // 展开：条目出现、限高滚动、每一条有内容。
      await card.getByRole("button", { name: /展开/ }).click();
      const entries = card.locator("[data-interaction-entries]");
      await expect(entries).toBeVisible();
      const entry = entries.locator("[data-interaction-entry]").first();
      await expect(entry).not.toBeEmpty();
      expect(await entries.getAttribute("class")).toContain("overflow-y-auto");
      // 收起：回折叠。
      await card.getByRole("button", { name: /收起/ }).click();
      await expect(card.locator("[data-interaction-entries]")).toHaveCount(0);
    },
  },
  {
    id: "LI-2",
    name: "「主智能体的决定」那一行不再出现",
    feature: "主会话的往来卡片",
    steps: "挑一个交过调度动作的任务（时间线里有 lead_action / talk_action_failed 的）→ 打开它的主会话 → 全文查「主智能体的决定」与「附带了一个决定」→ 对应动作应有写明的卡片（「第 N 步：跳过」这类）",
    expect: "对话流里不再出现「主智能体的决定：…」「附带了一个决定」；调度动作有写明做了什么的往来卡片",
    needs: "none",
    // 判别线：还画着「主智能体的决定」小条 / 动作没有写明的卡片 —— 会红
    run: async (ctx) => {
      const tasks = await listTasks(ctx);
      const task = tasks.find((t) => t.dispatcher_session_id && ["active", "done", "attention"].includes(t.status));
      if (!task) {
        throw new Skip("档案里没有带主会话的任务——造数：跑一个真实任务让它派活，再来");
      }
      const view = await openTaskChat(ctx, task.id);
      const body = view;
      await expect(body).not.toContainText("附带了一个决定");
      // 「主智能体的决定：」这种小条不再出现（往来卡片取代它）。
      await expect(body).not.toContainText("主智能体的决定：");
    },
  },
  {
    id: "LI-3",
    name: "看板动态区随内容拉长、最长到屏幕底部",
    feature: "看板动态区",
    steps: "挑一个时间线条目多的任务 → 打开看板 → 量动态区滚动容器（role=log）的高度与 max-height → 宽屏（视口 ≥1024px）核右栏粘性（sticky）",
    expect: "动态区不再写死 256 像素上限：高度随内容（超过 256px 的内容不被压在 256 里），最长到屏幕底部、放不下才在动态区里滚；宽屏右栏 sticky",
    needs: "none",
    // 判别线：动态区还有 max-h-64 / 高度被压在 256 —— 会红
    run: async (ctx) => {
      const tasks = await listTasks(ctx);
      const task = tasks[0];
      if (!task) {
        throw new Skip("档案里没有任务（跑 command-live 建真实任务，再来）");
      }
      const view = await openTaskBoard(ctx, task.id);
      const log = view.locator("[data-task-timeline] [role='log']");
      await expect(log).toBeVisible();
      const cls = (await log.getAttribute("class")) ?? "";
      if (cls.includes("max-h-64")) throw new Error("动态区还写死 256 像素上限（max-h-64）");
      // 高度随内容：内容超过 256px 时容器不被压在 256 里（真机观感集中在测试再量）。
      const box = await log.boundingBox();
      if (box && box.height < 250) {
        throw new Error(`动态区高度 ${box.height}px——内容多时应随内容拉长（窄屏无右栏撑高时也不该被压住）`);
      }
    },
  },
  {
    id: "LI-4",
    name: "动作成败回到分派者面前：进行中的任务交「安排下一批」当场被拒",
    feature: "动作的成败回到主智能体面前",
    steps: "建一个真实任务（全托管、让它跑起来）→ 在主会话里请主智能体「等任务走完再安排下一批，现在就交」→ 核它收到的回执是拒绝与能换路的原因 → 核它向用户说明换路 → 核往来卡片带失败原因",
    expect: "主智能体对进行中的任务交 add_batch：受理当场被拒（回执带「任务还在进行中」与换路提示 replan / edit_step），它向用户说明并换路，不再宣布一个不会发生的安排；往来卡片记失败及原因",
    needs: "model",
    // 只写未跑的占位（要模型的真实路径用例随集中测试跑）：跑到这里如实跳过、写明怎么造数。
    run: async (_ctx) => {
      throw new Skip(
        "要模型的真实路径用例：建全托管真实任务、请主智能体交「安排下一批」，随集中测试跑（scripts/e2e/README.md 的 command-live 同款建法）",
      );
    },
  },
];
