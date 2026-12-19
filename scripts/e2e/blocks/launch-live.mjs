/**
 * 发起任务走普通会话的那条路（v0.10.2 需求2 第 3 件，用例编号 LN-1 起）。
 *
 * 覆盖什么（一律真实模型；用户裁决原话：「我发送之后就走和会话一样的逻辑（这个我强调过很多遍了），页面完全
 * 应该直接第二个图，不应该有第一个图。只是任务会话像你说的一样，会额外走一段创建任务的逻辑，但是那也是
 * 后台的处理，前端的呈现不应该受影响」）：
 * - LN-1 在发起页按回车：页面上从头到尾只有普通会话那一种「正在赶来」（那句话的用户气泡、助手一行、
 *         等待中的气泡），自画的那种（光秃秃一行「正在赶来」）没有了；那句话只出现一次；从第一帧到主智能体
 *         开始回答，那句话的上沿不动（取整造成的 1 像素以内算过）；第一句回答接在同一条直播上。
 *
 * 操作和采样同 NF-L8 的纪律：只走用户能走的路；采样器只读；测试建的任务留着（--keep 要删才有），收尾取消。
 */
import { expect } from "../lib-pw.mjs";
import {
  ccPage,
  ccRestore,
  ensureNotAutoRun,
  listTasks,
  newTaskButton,
  nonce,
  openCommand,
  prepareProjects,
  startPage,
  starter,
  starterInput,
} from "./command-center.mjs";
import { finishTask, getTask, leadConv } from "./seventh-feedback.mjs";

export const launchLiveCases = [
  {
    id: "LN-1",
    name: "发起任务：按回车后直接是普通会话那一屏，只有一种「正在赶来」；那句话只出现一次、上沿不动；第一句回答接上",
    feature: "会话发起任务与普通发送同路（v0.10.2 需求2 第 3 件）",
    steps:
      "「自动执行」弄成不勾 → 左栏「新建任务」→ 在发起页打一句事项明确的话 → 回车，从这一刻起每 50 毫秒采一帧" +
      "（那句话在页面上有几处、头一处的上沿、页面上有没有自画的「正在赶来」、有没有普通会话那种「正在赶来」、" +
      "主智能体开始回答没有）→ 等第一句回答接上 → 取消任务",
    expect:
      "回车之后 1 秒内那句话的用户气泡就出现；从出现到主智能体开始回答，每一帧都只有这一份（不同时两份）、" +
      "上沿变化不超过 1 像素；期间页面上只有普通会话那一种「正在赶来」（直播里的等待气泡），自画的那种没有；" +
      "第一句回答接在同一条直播上（不换页、不重挂）",
    needs: "model",
    timeoutMs: 600000,
    restore: async (ctx) => {
      try {
        return await ccRestore(ctx);
      } finally {
        ctx.state.ln1TaskId = null;
      }
    },
    run: async (ctx) => {
      const { app } = ctx;
      await app.ensureWorkspace();
      await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-ln1-");
      const tag = nonce();
      const goal =
        `在项目「${proj.name}」的 docs 目录下写一份两页的旅行清单 travel-list.md：目的地 3 个，每个列 4 条注意事项，每条一句话；` +
        `只要这一个文件，不要别的。（e2e ${tag}）`;
      await openCommand(ctx);
      const before = new Set((await listTasks(ctx)).map((t) => t.id));
      await newTaskButton(ctx).click();
      await expect(startPage(ctx)).toBeVisible({ timeout: 8000 });
      const input = starterInput(ctx);
      await expect(input).toBeEditable({ timeout: 15000 });
      await input.fill(goal);
      const send = starter(ctx).getByRole("button", { name: /^(发送|Send)$/ });
      await expect(send).toBeEnabled({ timeout: 20000 });

      // 页内采样器（只读）：从按下回车那一刻起每 50 毫秒采一帧，直到主智能体开始回答。
      // - hits：页面上含这句话的用户气泡有几处（直播里的 / 读出来的都算，只数最外层）；
      // - top：头一处气泡的上沿（取整）；
      // - selfWaiting：自画的那种「正在赶来」（老做法的标记；改完应当恒为 0）；
      // - liveWaiting：普通会话那种「正在赶来」（直播里的等待气泡；整个应用里只有直播会写这句话）；
      // - chars：会话区去掉空白后的字数（对比那句话刚出现时的基数，多出来的就是回答）。
      await ctx.page.evaluate((needle) => {
        const visible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (r.width < 8 || r.height < 8) return false;
          const cs = getComputedStyle(el);
          return cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0";
        };
        const st = {
          enterAt: null,
          firstAt: null,
          maxHits: 0,
          topMin: null,
          topMax: null,
          selfWaiting: 0,
          liveWaitingSeen: false,
          assistantStartedAt: null,
          baseChars: null,
          samples: 0,
          timer: null,
          stopped: false,
        };
        window.__ln1 = st;
        document.addEventListener(
          "keydown",
          (e) => {
            if (e.key === "Enter" && st.enterAt === null) st.enterAt = performance.now();
          },
          true,
        );
        const sample = () => {
          if (st.stopped || st.enterAt === null) return;
          const now = performance.now();
          st.samples += 1;
          const marks = '[data-user-message="true"]';
          const roots = [document.querySelector("[data-command-center-start]"), ccRoot(), document.querySelector('[data-task-view="chat"]')].filter(Boolean);
          // 三个根互相包含（发起页在主区里、会话页也在主区里）：同一个气泡会从几个根里各查到一次，去重后再数。
          const nodes = roots
            .flatMap((root) => [...root.querySelectorAll(marks)])
            .filter((n, i, all) => all.indexOf(n) === i)
            .filter(visible)
            .filter((n) => (n.textContent || "").includes(needle))
            .filter((n) => !n.parentElement?.closest(marks));
          if (nodes.length > 0) {
            if (st.firstAt === null) {
              st.firstAt = Math.round(now - st.enterAt);
              st.baseChars = stripped();
            }
            st.maxHits = Math.max(st.maxHits, nodes.length);
            const top = Math.round(nodes[0].getBoundingClientRect().top);
            st.topMin = st.topMin === null ? top : Math.min(st.topMin, top);
            st.topMax = st.topMax === null ? top : Math.max(st.topMax, top);
          }
          if (document.querySelector("[data-lead-launch-waiting]")) st.selfWaiting += 1;
          const area = ccRoot();
          if (area && (area.innerText || "").includes("正在赶来")) st.liveWaitingSeen = true;
          if (st.baseChars !== null && st.assistantStartedAt === null && stripped() > st.baseChars + 40) {
            st.assistantStartedAt = Math.round(now - st.enterAt);
            st.stopped = true;
            clearInterval(st.timer);
          }
        };
        const ccRoot = () => document.querySelector("[data-lead-conversation]") ?? document.querySelector("[data-command-center-main]");
        const stripped = () =>
          ((ccRoot()?.innerText) || "").replace(/\s/g, "").replace(needle, "");
        st.timer = setInterval(sample, 50);
      }, `${tag}`);

      const t0 = Date.now();
      await input.press("Enter");
      await ctx.shot(`LN-1-刚按回车-${tag}`);

      let task = null;
      for (let i = 0; i < 40 && !task; i++) {
        task = (await listTasks(ctx)).find((t) => !before.has(t.id)) ?? null;
        if (!task) await app.sleep(300);
      }
      if (!task) throw new Error("回车之后任务列表里没有多出任务");
      (ctx.state.ccTasks ??= []).push(task.id);
      ctx.state.ln1TaskId = task.id;

      // 等第一句回答接上（采样器自己会停；这里兜底等它停）
      for (let i = 0; i < 240; i++) {
        const stopped = await ctx.page.evaluate(() => window.__ln1?.stopped === true);
        if (stopped) break;
        await app.sleep(1000);
      }
      await ctx.shot(`LN-1-第一句回答接上-${tag}`);
      const conv = leadConv(ctx);
      await expect(conv.locator('[data-user-message="true"]', { hasText: tag })).toHaveCount(1, { timeout: 30000 });
      const launch = await ctx.page.evaluate(() => {
        const st = window.__ln1;
        if (!st) return null;
        st.stopped = true;
        clearInterval(st.timer);
        return {
          firstAt: st.firstAt,
          maxHits: st.maxHits,
          topMin: st.topMin,
          topMax: st.topMax,
          selfWaiting: st.selfWaiting,
          liveWaitingSeen: st.liveWaitingSeen,
          assistantStartedAt: st.assistantStartedAt,
          samples: st.samples,
        };
      });
      const detail = await getTask(ctx, task.id);
      await finishTask(ctx, task.id);

      const bad = [];
      if (!launch || launch.firstAt === null) bad.push("回车之后 15 秒内这句话的用户气泡都没有出现");
      else if (launch.firstAt > 1000) bad.push(`回车之后这句话等了 ${launch.firstAt} 毫秒才出现（应在 1 秒内）`);
      if (launch?.maxHits > 1) bad.push(`同一帧里这句话最多同时出现 ${launch.maxHits} 份（应只有 1 份）`);
      if (launch?.selfWaiting > 0) bad.push(`自画的那种「正在赶来」出现了 ${launch.selfWaiting} 帧（应恒为 0）`);
      if (launch && !launch.liveWaitingSeen) bad.push("没看到普通会话那种「正在赶来」（直播里的等待气泡）");
      if (launch?.topMin !== null && launch?.topMax !== null && launch.topMax - launch.topMin > 1)
        bad.push(`从第一帧到主智能体开始回答，这句话的上沿动了 ${launch.topMax - launch.topMin} 像素（取整 1 像素以内算过）`);
      if (!launch || launch.assistantStartedAt === null) bad.push("主智能体的第一句回答没有接上（会话区的字数一直没长）");
      if (bad.length) throw new Error(bad.join("；"));
      return {
        任务: task.id.slice(0, 8),
        "回车到那句话出现（毫秒）": launch?.firstAt ?? "没量到",
        "回车到第一句回答接上（毫秒）": launch?.assistantStartedAt ?? "没量到",
        "同一帧最多几份": launch?.maxHits ?? null,
        "那句话的上沿": launch ? { 最小: launch.topMin, 最大: launch.topMax } : null,
        "自画「正在赶来」的帧数": launch?.selfWaiting ?? null,
        "采样帧数": launch?.samples ?? 0,
        任务状态: detail.task.status,
        收尾: "已取消任务（数据留着）",
      };
    },
  },
];
