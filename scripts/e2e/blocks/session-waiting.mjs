/**
 * 场景包：v0.10.1 需求1 C-8——审批请求醒目化（有事等你回答的会话，不用翻会话流就看得到、点得到）。
 *
 * SW-1 走一条真实路径（要模型，flash）：在会话里发起任务、话里明说要主智能体来问 → 它用提问卡问人的那一下，
 * 这条会话就是「有事等你回答」：
 * - 会话头挂着「等你处理 · 1」的标记；
 * - 指挥台左栏「会话工作区」入口的角标是 1（和「需要你处理」的任务数分开数——这时任务列表里并没有要处理的任务）；
 * - 点标记：光标落到输入区那张提问卡的第一个选项上；
 * - 答完：标记和角标都没了。
 * 主智能体不问（直接出方案）时这条路没走到，如实跳过。
 *
 * 断言不只靠新加的 data-session-waiting：标记同时按文字找（「等你处理」），角标按入口这一行的文字读；
 * 标记不在、文字却在 → 红。会话列表行首的黄点、项目标签的黄灯在常规会话列表里量（主智能体的会话不在常规列表里），
 * 那两处靠单测（pages/chat-sidebar.test.tsx、titlebar/project-tabs.test.tsx）。
 *
 * 纪律同 seventh-feedback.mjs：只走用户能走的路，CDP 只调读命令做观测；测试建的项目和任务留着（--keep），任务收尾取消。
 */
import { expect } from "../lib-pw.mjs";
import { ccRestore, ensureNotAutoRun, nonce, prepareProjects, timeline } from "./command-center.mjs";
import {
  answerQuestion,
  finishTask,
  firstRealOptionIndex,
  getTask,
  leadConv,
  readQuestion,
  skipOptionIndex,
  startFromConversation,
  waitLeadReply,
} from "./seventh-feedback.mjs";

/** 会话头那一行：44px 高、左右内边距 20px（不在右侧栏里）。 */
const sessionHeader = (conv) => conv.locator('div[class*="h-[44px]"][class*="px-5"]').first();

/** 「焦点在提问卡里」：提问卡在会话页签的会话里、当前焦点元素在它里面。 */
const focusInQuestionCard = (conv) =>
  conv.evaluate((root) => {
    const card = root.querySelector("[data-interaction-composer]");
    return Boolean(card && document.activeElement && card.contains(document.activeElement));
  });

export const sessionWaitingCases = [
  {
    id: "SW-1",
    name: "有事等你回答的会话：会话头有标记、入口有角标，点标记落到提问卡上；答完都没了",
    feature: "会话 · 审批请求醒目化（需求1 C-8）",
    steps: "左栏「新建任务」→ 打一句要做的事 +「验收标准我不会写，你来问我，我选不填」→ 回车 → 等主智能体问（不问就如实跳过）→ 看会话头的标记和左栏「会话工作区」入口的角标 → 点标记、看光标落在哪 → 答提问卡 → 看标记和角标 → 取消任务",
    expect: "提问卡挂着时：会话头有「等你处理 · 1」；「会话工作区」入口的角标是 1（任务列表里没有要处理的任务时也是 1——两个数分开）；点标记后光标在提问卡里；答完标记和角标都没了",
    needs: "model",
    timeoutMs: 900000,
    restore: (ctx) =>
      ccRestore(ctx).finally(() => {
        ctx.state.sfTaskId = null;
      }),
    run: async (ctx) => {
      await ctx.app.ensureWorkspace();
      await ensureNotAutoRun(ctx);
      const [proj] = await prepareProjects(ctx, "e2e-sw1-");
      const tag = nonce();
      const goal = `给项目「${proj.name}」写一份说明文档。验收标准我不会写——你来问我，我选不填。（e2e ${tag}）`;
      const task = await startFromConversation(ctx, goal);
      const conv = leadConv(ctx);
      const pill = conv.locator("[data-session-waiting]");
      const entry = ctx.page.locator('[data-workspace-entry="sessions"]');
      const badge = entry.locator("[data-attention-count]");
      try {
        const first = await waitLeadReply(ctx, { what: "主智能体的提问", stopAtQuestion: true });
        if (!first.asked) {
          await ctx.shot(`SW-1-主智能体没问-${tag}`);
          await finishTask(ctx, task.id);
          ctx.skip(`主智能体没有用提问卡问——「有事等你回答」这条路没走到；时间线：${timeline(await getTask(ctx, task.id)).slice(0, 200)}`);
        }

        // 1. 会话头的标记：标记和文字都要在。
        await expect(pill).toBeVisible({ timeout: 10000 });
        await expect(pill).toHaveText("等你处理 · 1");
        await expect(sessionHeader(conv)).toContainText("等你处理");
        await expect(pill).toHaveAttribute("data-session-waiting", "1");

        // 2. 入口的角标：这一行里有数字 1；悬浮写「1 个会话里有事等你处理」。
        await expect(badge).toHaveText("1", { timeout: 10000 });
        await expect(entry).toContainText("1");
        await expect(entry).toHaveAttribute("title", "1 个会话里有事等你处理");

        await ctx.shot(`SW-1-提问卡挂着-${tag}`);

        // 3. 点标记：光标落到提问卡的第一个选项上。
        const beforeFocus = await focusInQuestionCard(conv);
        await pill.click();
        await expect.poll(() => focusInQuestionCard(conv), { timeout: 5000 }).toBe(true);
        await ctx.shot(`SW-1-点了标记-${tag}`);

        // 4. 答完：标记和角标都没了（主智能体紧接着又问一张是另一回事——如实记一笔，不算红）。
        const shown = await readQuestion(ctx);
        const skip = skipOptionIndex(shown.options);
        const answered = await answerQuestion(ctx, { index: skip >= 0 ? skip : Math.max(firstRealOptionIndex(shown.options), 0) });
        let askedAgain = false;
        try {
          await expect(pill).toHaveCount(0, { timeout: 8000 });
        } catch {
          askedAgain = (await conv.locator('[aria-labelledby^="interaction-"]').count()) > 0;
          if (!askedAgain) throw new Error("答完提问卡 8 秒后会话头的「等你处理」标记还在，可提问卡已经没了");
        }
        await expect(badge).toHaveCount(0, { timeout: 8000 });

        return {
          任务: task.id.slice(0, 8),
          分派模型: `${task.dispatcher_provider}/${task.dispatcher_model}`,
          你打的: goal.slice(0, 64),
          提问卡: { 问题: shown.prompt.slice(0, 60), 选项: shown.options },
          怎么答的: answered.how,
          "会话头的标记": "等你处理 · 1",
          "入口角标": "1",
          "点标记之前光标在提问卡里": beforeFocus,
          "点标记之后光标在提问卡里": true,
          "答完": askedAgain ? "标记还在：主智能体紧接着又问了一张（如实记下，不算红）" : "标记和角标都没了",
        };
      } catch (error) {
        await ctx.shot(`SW-1-有问题时-会话现场-${tag}`);
        throw error;
      } finally {
        await finishTask(ctx, task.id);
      }
    },
  },
];
