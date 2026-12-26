/**
 * step-session-reuse.mjs ——「任务指挥台 · 步骤沿用会话」的场景块。
 *
 * 三条，对应批次01 测试清单的 R10-01/02/03（核心）、R10-07、R10-10：
 * - SR-1 跨批沿用真路径（要模型）：一次性项目 → 第 1 批单步做完 → 安排第 2 批（要求里写明
 *   沿用第 1 步的会话）→ 第 2 步在原会话里接着做：档案里会话号与来源步记着、看板小字、
 *   时间线开头一句、会话页前面是第 1 步的对话、第 1 步记录不动、第 2 步有自己的复核与产出摘要。
 * - SR-2 看板可改（要模型）：沿用那一步暂缓后经编辑表单把「沿用第 1 步」改成新会话再改回来，
 *   档案跟着改（验收 7 的两个方向都生效）。
 * - SR-3 克隆（不要模型）：档案里现成的带会话任务（合用没有时如实跳过）→ 步骤卡「…」→
 *   「从这一步克隆出一步」→ 新步骤带项目 / 执行者 / 工作树 / 会话四样、标题「（续）」、指令空；
 *   收尾把克隆出来的步骤删掉（原步骤与档案不留痕）。
 *
 * 单测钉住的（不在这里造）：校验退回、等被沿用的停下、发话归属、树不清与同名重备（Rust）；
 * 沿用小字 / 编辑会话栏 / 克隆菜单的前端行为（前端单测）。
 * 主智能体对「沿用还是新开」的对准度（R10-11 的一半）是真任务走查，集中测试记，不在这条块里。
 *
 * 纪律同 worktree-mode.mjs：只走用户能走的路；CDP 只调读命令做观测；一次性项目默认留着
 *（要删写 --cleanup），没结束的任务收尾经界面取消。
 */
import { expect, readSessionUsers } from "../lib-pw.mjs";
import {
  addBatchGui,
  ccRestore,
  createTask,
  enterStepSession,
  prepareProjects,
  requireModels,
  selectTask,
  startTaskGui,
  waitTask,
} from "./command-center.mjs";

/** 只读观测：读任务详情（task / steps / events 一起回来）。 */
const getDetail = (ctx, id) =>
  ctx.app.invoke("command_center_get_task", { taskId: id }).catch((e) => {
    throw new Error(`读命令 command_center_get_task 不可用：${String(e?.message ?? e).slice(0, 200)}`);
  });

/** 会话落盘记录里这个会话的用户消息（首条 = 第 1 步收到的指令）。 */
// 修复轮F：旧调法（只传 sessionId+encoded）对不上 get_session_messages 的 IPC 契约——v0.7.0 起 agentId
// 必填、编码名参数是 encodedName，这个调法一直落空；SR-1 在集中测试没走到这一段所以没暴露。
// 改走落盘直读（readSessionUsers，按会话短号在实例会话根里找文件），读不到照样如实跳过。
const sessionUserTexts = (ctx, sessionId) => readSessionUsers(String(sessionId).slice(0, 8), 0, [])?.rawUsers ?? null;

const ENDED = ["done", "attention", "cancelled"];
const assertDone = (detail, which) => {
  if (detail.task.status !== "done") throw new Error(`${which}没做完（${detail.task.status}）：${detail.task.plan_summary ?? ""}`);
};

/** 步骤卡的「…」菜单里点一项（菜单项带 data-step-more-item=<key>）。 */
async function openStepMenu(ctx, stepId) {
  const card = ctx.page.locator(`li[data-step-id="${stepId}"]`);
  await card.locator("[data-step-more]").click();
  return card;
}

export const stepSessionReuseCases = [
  {
    id: "SR-1",
    name: "跨批沿用真路径：第 2 步在第 1 步的会话里接着做（R10-01/02/03 · 核心）",
    feature: "步骤沿用会话（跨批沿用 / 看板与记录 / 复核与前情）",
    steps: "一次性项目 → 建任务（第 1 批单步：建 a.txt）→ 跑完 → 安排第 2 批（要求里写明沿用第 1 步的会话：建 b.txt）→ 开始执行 → 跑完 → 对账档案、看板小字、时间线、会话落盘、第 1 步记录、第 2 步的产出摘要",
    expect: "第 2 步的 session_from 指向第 1 步、session_id 相同（同一条会话往下记）；看板步骤卡有「沿用第 1 步的会话」小字；时间线有「沿用第 1 步的会话」一句；会话落盘里前面是第 1 步的指令；第 1 步的记录一个字段没变；第 2 步照常复核、有自己的产出摘要",
    needs: "model",
    timeoutMs: 1800000,
    restore: ccRestore,
    // 判别线：第 2 步没写沿用（主智能体没按要求安排）/ 会话号不一致 / 看板没小字 / 时间线没那句 / 第 1 步记录被动了 / 第 2 步没有产出摘要 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const [p] = await prepareProjects(ctx, "e2e-sr1-");
      const task = await createTask(ctx, {
        goal: `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。新建 a.txt，内容只有一行 hello，提交。就这一件事，一步完成。所有步骤的执行者都用内置的 Jishu Agent（jishu-self），不要配 Claude Code、Codex 这类第三方智能体。`,
        scope: [p.name],
        start: true,
      });
      const first = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 900000 });
      assertDone(first.detail, "SR-1 第 1 批");
      const step1 = first.detail.steps[0];
      if (!step1.session_id) throw new Error(`第 1 步没有会话号：${JSON.stringify(step1.session_id)}`);
      const step1Before = JSON.stringify(step1);

      // 安排第 2 批：要求里把「沿用」的写法明说（主智能体的对准度按 R10-11 走真任务走查集中测试记）。
      const planned = await addBatchGui(
        ctx,
        task.id,
        '接着第 1 步的结果往下做：沿用第 1 步的会话（在方案里给这一步写 "session": 1），在项目里新建 b.txt，内容只有一行 world，提交。',
      );
      if (planned.task.status !== "confirming") throw new Error(`安排第 2 批后不是「待确认方案」（${planned.task.status}）`);
      const step2 = (await getDetail(ctx, task.id)).steps.find((s) => s.batch_no === 2);
      if (!step2) throw new Error("第 2 批没有步骤");
      if (step2.session_from !== step1.id) {
        ctx.skip(`主智能体没有在第 2 步写沿用（session_from=${JSON.stringify(step2.session_from)}）——对准度记真任务走查`);
      }
      if (step2.session_id !== step1.session_id) throw new Error(`落地没抄会话号：${JSON.stringify(step2.session_id)} ≠ ${JSON.stringify(step1.session_id)}`);
      await startTaskGui(ctx, task.id);
      const second = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 900000 });
      assertDone(second.detail, "SR-1 第 2 批");

      // 档案：沿用来源与会话号。
      const detail = second.detail;
      const s2 = detail.steps.find((s) => s.batch_no === 2);
      const s1 = detail.steps.find((s) => s.batch_no === 1);
      if (s2.session_from !== s1.id) throw new Error(`第 2 步的 session_from 不是第 1 步：${JSON.stringify(s2.session_from)}`);
      if (s2.session_id !== s1.session_id) throw new Error("两步的会话号不一致（不是同一条会话往下记）");
      if (s2.result_summary === null || s2.result_summary.trim() === "") throw new Error(`第 2 步没有产出摘要：${JSON.stringify(s2.result_summary)}`);

      // 第 1 步的记录不动（除跑完时本来就有的字段外，前后逐字段一致）。
      if (JSON.stringify(s1) !== step1Before) throw new Error("第 1 步的记录被动了");

      // 看板：步骤卡上的「沿用第 N 步的会话」小字。
      await selectTask(ctx, task.id);
      const link = ctx.page.locator(`li[data-step-id="${s2.id}"] [data-step-session-from]`);
      await expect(link).toHaveText(/沿用第 \d+ 步的会话/, { timeout: 15000 });

      // 时间线：这一步开头的一句。
      const line = detail.events.find((e) => e.step_id === s2.id && e.text.includes("沿用第") && e.text.includes("的会话"));
      if (!line) throw new Error(`时间线没有「沿用第 N 步的会话」：${detail.events.filter((e) => e.step_id === s2.id).map((e) => e.text).join(" | ")}`);

      // 会话页：前面是第 1 步的对话（同一条会话的落盘里先有第 1 步的指令、后有第 2 步的）。
      await enterStepSession(ctx, s2);
      const users = await sessionUserTexts(ctx, s2.session_id);
      if (!users) ctx.skip("读不到会话落盘（get_session_messages 不可用）——落盘对账跳过");
      const joined = JSON.stringify(users);
      if (!joined.includes("a.txt")) throw new Error("会话落盘里没有第 1 步的指令");
      if (!joined.includes("b.txt")) throw new Error("会话落盘里没有第 2 步的指令");
      await ctx.shot("SR1-沿用会话");
      return { 任务: task.id.slice(0, 6), "第 1 步": s1.title, "第 2 步": s2.title, 会话: String(s2.session_id).slice(0, 8) };
    },
  },
  {
    id: "SR-2",
    name: "看板可改：沿用第 1 步改成新会话再改回来，档案跟着改（R10-07）",
    feature: "步骤沿用会话（看板随时能改）",
    steps: "同 SR-1 造出沿用那一步（第 2 批落地后开始执行）→ 暂缓第 2 步 → 「…」→ 编辑 → 会话一栏改成「新会话」保存 → 读档案（session_from / session_id 清空）→ 再改成「沿用第 1 步」保存 → 读档案（来源与会话号回来）→ 取消暂缓收尾",
    expect: "改成新会话后 session_from 与 session_id 都是 null；改回沿用后 session_from 指向第 1 步、session_id 与第 1 步相同（改的两个方向都生效）",
    needs: "model",
    timeoutMs: 1800000,
    restore: ccRestore,
    // 判别线：改不生效（档案没跟着变）——会红
    run: async (ctx) => {
      await requireModels(ctx);
      const [p] = await prepareProjects(ctx, "e2e-sr2-");
      const task = await createTask(ctx, {
        goal: `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。新建 a.txt，内容只有一行 hello，提交。就这一件事，一步完成。所有步骤的执行者都用内置的 Jishu Agent（jishu-self），不要配 Claude Code、Codex 这类第三方智能体。`,
        scope: [p.name],
        start: true,
      });
      const first = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 900000 });
      assertDone(first.detail, "SR-2 第 1 批");
      const step1 = first.detail.steps[0];
      const planned = await addBatchGui(
        ctx,
        task.id,
        '接着第 1 步的结果往下做：沿用第 1 步的会话（在方案里给这一步写 "session": 1），在项目里新建 b.txt，内容只有一行 world，提交。',
      );
      if (planned.task.status !== "confirming") throw new Error(`安排第 2 批后不是「待确认方案」（${planned.task.status}）`);
      await startTaskGui(ctx, task.id);
      // 等第 2 步进入执行（任务进行中才能直接调整）。
      let step2 = await ctx.untilStepStatus(ctx, task.id, 2, ["running", "queued", "ready", "paused"]);
      if (step2.session_from !== step1.id) ctx.skip(`主智能体没有写沿用（对准度记真任务走查）`);

      // 暂缓（可编辑状态；防它跑完）。
      const card = await openStepMenu(ctx, step2.id);
      await card.locator('[data-step-more-item="hold"]').click();
      await expect.poll(async () => (await getDetail(ctx, task.id)).steps.find((s) => s.id === step2.id).status, { timeout: 20000 }).toBe("paused");

      // 编辑：会话一栏改成「新会话」。
      const menuCard = await openStepMenu(ctx, step2.id);
      await menuCard.locator('[data-step-more-item="edit"]').click();
      const editor = ctx.page.locator(`[data-step-editor="edit"][data-step-editor-step="${step2.id}"]`);
      await expect(editor).toBeVisible({ timeout: 15000 });
      await editor.locator('[data-picker="step-editor-session"]').click();
      await ctx.page.getByRole("option", { name: "新会话" }).click();
      await editor.locator("[data-step-editor-submit]").click();
      await expect(editor).toHaveCount(0, { timeout: 15000 });
      await expect.poll(async () => (await getDetail(ctx, task.id)).steps.find((s) => s.id === step2.id), { timeout: 20000 }).toMatchObject({
        session_from: null,
        session_id: null,
      });

      // 改回沿用第 1 步。
      const menuCard2 = await openStepMenu(ctx, step2.id);
      await menuCard2.locator('[data-step-more-item="edit"]').click();
      const editor2 = ctx.page.locator(`[data-step-editor="edit"][data-step-editor-step="${step2.id}"]`);
      await expect(editor2).toBeVisible({ timeout: 15000 });
      await editor2.locator('[data-picker="step-editor-session"]').click();
      await ctx.page.getByRole("option", { name: new RegExp(`沿用第 1 步`) }).click();
      await editor2.locator("[data-step-editor-submit]").click();
      await expect(editor2).toHaveCount(0, { timeout: 15000 });
      const after = await getDetail(ctx, task.id);
      step2 = after.steps.find((s) => s.id === step2.id);
      if (step2.session_from !== step1.id) throw new Error(`改回沿用后来源不对：${JSON.stringify(step2.session_from)}`);
      if (step2.session_id !== step1.session_id) throw new Error("改回沿用后会话号没抄回第 1 步的");
      await ctx.shot("SR2-看板可改");

      // 收尾：取消暂缓，让任务照常走完。
      const card3 = await openStepMenu(ctx, step2.id);
      await card3.locator('[data-step-more-item="release"]').click();
      await expect.poll(async () => (await getDetail(ctx, task.id)).steps.find((s) => s.id === step2.id).status, { timeout: 20000 }).not.toBe("paused");
      return { 任务: task.id.slice(0, 6), "改回后的会话": String(step2.session_id).slice(0, 8) };
    },
  },
  {
    id: "SR-3",
    name: "从这一步克隆出一步：四样带过来、标题「（续）」、指令空（R10-10，不要模型）",
    feature: "步骤沿用会话（克隆做成顺手操作）",
    steps: "找档案里「带真实会话号、已做完」的步骤的任务（合用没有时如实跳过）→ 步骤卡「…」→ 从这一步克隆出一步 → 读档案与看板对账 → 收尾删掉克隆出来的步骤",
    expect: "新步骤标题 = 原标题 +「（续）」、指令为空、项目与执行者相同、session_from 指向原步骤、session_id 相同；看板上有「沿用第 N 步的会话」小字",
    needs: "none",
    timeoutMs: 120000,
    restore: ccRestore,
    // 判别线：四样有一样没带过来 / 标题没加「（续）」/ 指令不为空 —— 会红
    run: async (ctx) => {
      // 逐个找合用的任务：有已做完、带真实会话号（非临时键）的步骤。
      const list = await ctx.app.invoke("command_center_list_tasks", {});
      let picked = null;
      for (const row of list) {
        if (row.archived === true) continue; // 归档的行不在列表 DOM 上，后面看板对账点不着
        const detail = await getDetail(ctx, row.id).catch(() => null);
        const step = detail?.steps?.find(
          (s) => s.status === "completed" && s.session_id && !String(s.session_id).startsWith("pending-"),
        );
        if (step && ["active", "attention", "done"].includes(detail.task.status)) {
          picked = { detail, step };
          break;
        }
      }
      if (!picked) ctx.skip("档案里没有合用的任务（带真实会话号的已完成步骤 + 任务能调整）——如实跳过");
      const { detail, step } = picked;
      const before = detail.steps.length;

      await selectTask(ctx, detail.task.id);
      const card = await openStepMenu(ctx, step.id);
      await card.locator('[data-step-more-item="clone"]').click();
      await expect
        .poll(async () => (await getDetail(ctx, detail.task.id)).steps.length, { timeout: 20000 })
        .toBe(before + 1);
      const clone = (await getDetail(ctx, detail.task.id)).steps.at(-1);
      if (clone.title !== `${step.title}（续）`) throw new Error(`标题没加「（续）」：${JSON.stringify(clone.title)}`);
      if (clone.instruction.trim() !== "") throw new Error(`克隆出来的指令不是空的：${JSON.stringify(clone.instruction.slice(0, 80))}`);
      if (clone.project_path !== step.project_path) throw new Error("项目没带过来");
      if ((clone.agent_id ?? null) !== (step.agent_id ?? null)) throw new Error("执行者没带过来");
      if (clone.session_from !== step.id) throw new Error(`会话来源没带过来：${JSON.stringify(clone.session_from)}`);
      if (clone.session_id !== step.session_id) throw new Error("会话号没带过来");
      if (step.worktree_branch !== null && clone.worktree_branch !== step.worktree_branch) throw new Error("工作树没带过来");
      // 看板：克隆那张卡上有沿用小字。
      await selectTask(ctx, detail.task.id);
      await expect(ctx.page.locator(`li[data-step-id="${clone.id}"] [data-step-session-from]`)).toHaveText(/沿用第 \d+ 步的会话/, { timeout: 15000 });
      await ctx.shot("SR3-克隆");

      // 收尾：删掉克隆出来的步骤（克隆步可调整，「…」→ 删除两步确认）。
      const delCard = await openStepMenu(ctx, clone.id);
      await delCard.locator('[data-step-more-item="remove"]').click();
      await delCard.locator('[data-step-more-item="remove"]').click();
      await expect.poll(async () => (await getDetail(ctx, detail.task.id)).steps.length, { timeout: 20000 }).toBe(before);
      return { 任务: detail.task.id.slice(0, 6), 克隆自: step.title };
    },
  },
];
