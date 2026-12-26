/**
 * 积木：任务执行中调整方案与看护（用例编号 R3-PC1 ~ PC4）。真实路径（要模型，一律 flash）：
 * - PC1  执行到一半「重新分派」：在跑且内容没变的步骤不被拆掉重建（换 id 只写内容也认得出
 *        同一步）、没改的可以只写 id、新加的一步按**步骤序号**接依赖（depends_on 写 "3" 这类
 *        序号，引擎认得出、不回「依赖的步骤不存在」）；任务照常跑完，新步骤的产物落地。
 * - PC2  暂缓的步骤有放行出口：第 2 步暂缓后，第 1 步做完触发复核轮，分派者在复核结论里带
 *        release 把它放出来——第 2 步回到排队中、轮到就派，任务做完；时间线有「放了出来」。
 * - PC3  长命令在跑不误报：把「疑似卡住」阈值调到 1 分钟，步骤前台跑一条没有输出的长命令
 *        （约 2.5 分钟，整库测试 / 打包这类常规时长的替身）——期间不标「疑似卡住」、不请
 *        分派者，命令跑完任务照常完成；阈值运行前改、收尾自动调回。「真卡死照报」的另一半
 *        在 closeout 的 C4。
 * - PC4  打断后的状态是「停住」不是「失败」：步骤在跑时人点「打断」——看板状态「停住」、
 *        时间线写「被打断了」；下游步骤不被「上游失败」挡住；点「推进」补一句话，步骤回到
 *        进行中、接着做完。
 *
 * 造数：每条用一次性项目 + 界面建真实任务（跟 command-center 积木同一套办法）；测试建的
 * 任务与项目默认留着（要删写 --cleanup）。跑的时候别改仓库里的文件。
 */
import path from "node:path";
import {
  ccRestore,
  createTask,
  ENDED,
  prepareProjects,
  requireModels,
  selectTask,
  setCommandCenterSettings,
  taskDetail,
  waitTask,
} from "./command-center.mjs";
import { expect } from "../lib-pw.mjs";
import { readText } from "./common-v0100.mjs";

const nonce = () => String(Date.now()).slice(-6);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 只读观测：读任务详情（task / steps / events 一起回来）。 */
const getDetail = (ctx, id) =>
  ctx.app.invoke("command_center_get_task", { taskId: id }).catch((e) => {
    throw new Error(`读命令 command_center_get_task 不可用：${String(e?.message ?? e).slice(0, 200)}`);
  });

/** 时间线拼成一行（对账用）。 */
const timelineOf = (detail) =>
  (detail?.events || []).map((e) => `${e.kind}: ${e.text}`).join(" | ").slice(0, 2000);

/** 没有输出的长命令（Windows / 其它各一条）：在跑期间一个字都不吐 = 「还在跑但静默」的替身。 */
// v0.10.3 集中测试 P-10 造数收紧：长命令自带起止标记文件——「跑没跑、跑完没有」看标记说话，
// 不再靠「约 3 分钟、不要放后台」的文字恳求（E222：flash 两遍都没照做，「在跑窗口」没收住）。
// 各用例给不同的前缀，标记文件落在各自的一次性项目根目录里。
const SILENT_LONG_COMMAND_PREFIX = "run";
const silentLongCommand = (prefix = SILENT_LONG_COMMAND_PREFIX) =>
  process.platform === "win32"
    ? `powershell -NoProfile -Command "Set-Content -Path ${prefix}-start.txt -Value start; Start-Sleep -Seconds 150; Set-Content -Path ${prefix}-end.txt -Value end"`
    : `echo start > ${prefix}-start.txt; sleep 150; echo end > ${prefix}-end.txt`;
// 目标里对这条命令的说法（逐字执行 + 标记文件说明，两处都要带上）。
const longCommandGoalLine = (prefix = SILENT_LONG_COMMAND_PREFIX) =>
  `在项目根目录【前台】逐字执行这条命令（一个字符都不要改、不要放后台、不要拆开、不要缩短；它自己会在项目根目录落 ${prefix}-start.txt 和 ${prefix}-end.txt 两个标记文件，先落 start、跑完才落 end）：${silentLongCommand(prefix)}`;
// 「长命令真的在跑」的标记核查：start 在、end 不在才算在跑窗口收住了；没照做就如实跳过
// （点名造数未兑现，不冒充产品结论）。
const longCommandRunning = async (ctx, dir, prefix = SILENT_LONG_COMMAND_PREFIX) => {
  const start = readText(path.join(dir, `${prefix}-start.txt`));
  const end = readText(path.join(dir, `${prefix}-end.txt`));
  if (!start || end) {
    ctx.skip(`长命令没有照逐字执行（start 标记 ${start ? "在" : "缺"}、end 标记 ${end ? "在" : "缺"}）——「在跑窗口」没收住，造数未兑现，如实跳过`);
  }
};

/** 一次性项目（一个就够）。 */
const prepareProject = async (ctx, prefix) => (await prepareProjects(ctx, prefix))[0];

/** 步骤卡「…」菜单（打开后返回卡片，用例自己点项）。 */
async function openStepMenu(ctx, stepId) {
  const card = ctx.page.locator(`li[data-step-id="${stepId}"]`);
  await card.locator("[data-step-more]").click();
  return card;
}

/** 等步骤进入某个状态（读档案，不做界面轮询）。 */
async function waitStepStatus(ctx, taskId, stepId, statuses, budgetMs = 300000) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const step = (await getDetail(ctx, taskId)).steps.find((s) => s.id === stepId);
    if (step && statuses.includes(step.status)) return step;
    if (Date.now() > deadline) {
      throw new Error(`等步骤进入 ${JSON.stringify(statuses)} 超时（现在是 ${step?.status}）`);
    }
    await sleep(2000);
  }
}

export const planCaretakeCases = [
  {
    id: "PC1",
    name: "执行到一半调方案：在跑不拆、只写改动、加一步按序号接依赖（R3-10 的 1/3/9 面 · 核心）",
    feature: "调整方案只动内容变了的步骤",
    steps: "一次性项目 → 建三步顺序任务（建文件 → 前台跑约 3 分钟的无输出长命令 → 再建文件）→ 开始执行 → 等第 1 步完成、第 2 步在跑 → 记下第 2 步的 id / 会话号 → 「重新分派」：要求写明第 2 步不变（没改的只写 id）、最后加一步建 pc-extra.txt 且依赖第 3 步（depends_on 写序号 3）→ 等新方案落地 → 对账：没有「不再包含/跳过」、第 2 步 id 与会话号不变还在跑、新增步骤的依赖指向第 3 步的真实 id → 确认后开始执行 → 等任务完成、pc-extra.txt 落地",
    expect: "在跑的第 2 步没有被标跳过、没有被拆掉重建（id / 会话号不变）；新步骤落地成功且依赖写的是序号也被认出（不再回「依赖的步骤不存在」）；任务做完、三个文件都在",
    needs: "model",
    timeoutMs: 1800000,
    restore: ccRestore,
    // 判别线：在跑的第 2 步被标跳过或换了 id / 新步骤没加上或依赖落成空 / 任务没做完 / pc-extra.txt 没出现 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const p = await prepareProject(ctx, "e2e-pc1-");
      const marker = `E2E附加${nonce()}`;
      const goal = `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。必须按 1→2→3 的顺序做（后一步等前一步完成，depends_on）：\n1）创建 pc-1.txt，内容一行 one。\n2）${longCommandGoalLine("pc1-run")}。\n3）创建 pc-3.txt，内容一行 three。所有步骤的执行者都用内置的 Jishu Agent（jishu-self），不要配 Claude Code、Codex 这类第三方智能体。`;
      const task = await createTask(ctx, { goal, scope: [p.name], start: true });
      const mid = await waitTask(
        ctx,
        task.id,
        (d) => d.steps.some((s) => s.status === "completed") && d.steps.some((s) => s.status === "running"),
        { budgetMs: 720000, stepMs: 3000 },
      );
      // 等在跑的第 2 步把会话建起来再抓快照（status=running 先到、session_id 后到；不然重排后「没变」会误报成「变了」）。
      const step2Ready = await waitTask(
        ctx,
        task.id,
        (d) => d.steps.some((s) => s.status === "running" && s.session_id),
        { budgetMs: 120000, stepMs: 2000 },
      ).catch(() => null);
      const step2Before = step2Ready?.detail.steps.find((s) => s.status === "running" && s.session_id);
      if (!step2Before) ctx.skip(`没赶上「第 2 步在跑且会话已建」的窗口（步骤：${JSON.stringify(mid.detail.steps.map((s) => [s.title, s.status]))}）——重新分派没有测到`);
      // P-10 造数收紧：第 2 步真的在跑用标记文件说话（start 在、end 不在），不靠文字恳求。
      await longCommandRunning(ctx, p.dir, "pc1-run");

      await selectTask(ctx, task.id);
      const box = taskDetail(ctx, task.id);
      await box.getByRole("button", { name: "重新分派", exact: true }).click();
      await box
        .getByLabel("调整要求", { exact: true })
        .fill(
          "第 2 步保持不变（没改的步骤只写 id 就行）。在最后加一步：创建 pc-extra.txt，内容一行 "
            + marker
            + "；它依赖第 3 步完成（depends_on 写第 3 步的序号 3）。",
        );
      await box.getByRole("button", { name: "按这句话重新分派" }).click();
      const applied = await waitTask(ctx, task.id, (d) => d.events.some((e) => e.kind === "replan_applied"), {
        budgetMs: 300000,
        stepMs: 2000,
      });
      const detail = applied.detail;
      if (detail.events.some((e) => e.kind === "steps_skipped_by_replan")) {
        throw new Error(`在跑的步骤被标了跳过：${timelineOf(detail)}`);
      }
      const step2After = detail.steps.find((s) => s.id === step2Before.id);
      if (!step2After) throw new Error(`在跑的第 2 步被拆掉重建了（旧 id 不在）：${JSON.stringify(detail.steps.map((s) => [s.position, s.title, s.status]))}`);
      if (step2After.session_id !== step2Before.session_id) {
        throw new Error(`在跑的第 2 步会话号变了：${JSON.stringify(step2After.session_id)} ≠ ${JSON.stringify(step2Before.session_id)}`);
      }
      if (step2After.status !== "running") {
        throw new Error(`在跑的第 2 步现在是 ${step2After.status}，没有继续跑`);
      }
      const extra = detail.steps.find((s) => (s.instruction || "").includes("pc-extra.txt"));
      if (!extra) throw new Error(`新加的一步没有落地：${JSON.stringify(detail.steps.map((s) => [s.position, s.title]))}`);
      if (!extra.depends_on?.length) throw new Error(`新步骤的依赖是空的（序号 3 没被认出来）：${JSON.stringify(extra)}`);
      const pc3 = detail.steps.find((s) => (s.instruction || "").includes("pc-3.txt"));
      if (pc3 && !extra.depends_on.includes(pc3.id)) {
        throw new Error(`新步骤的依赖没有指向第 3 步的真实 id：${JSON.stringify(extra.depends_on)}（第 3 步 = ${pc3.id}）`);
      }
      if (detail.events.some((e) => e.kind === "plan_issue" && e.text.includes("不存在"))) {
        throw new Error(`按序号写依赖被退回了：${timelineOf(detail)}`);
      }
      // 确认门（人工审核之外重分派默认继续跑；全托管直接继续）→ 等做完。
      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 1200000 });
      if (end.detail.task.status !== "done") throw new Error(`任务没有做完（${end.detail.task.status}）：${timelineOf(end.detail)}`);
      const extraFile = readText(path.join(p.dir, "pc-extra.txt"))?.trim();
      if (!extraFile?.includes(marker)) throw new Error(`新步骤的产物没落地（pc-extra.txt = ${JSON.stringify(extraFile)}）`);
      return {
        在跑的第2步: `${step2After.position}. ${step2After.title}（${step2After.status}，id 与会话号没变）`,
        新步骤: `${extra.position}. ${extra.title}（依赖 ${extra.depends_on.length} 步）`,
        产物: { "pc-1.txt": "在", "pc-3.txt": readText(path.join(p.dir, "pc-3.txt")) ? "在" : "缺", "pc-extra.txt": extraFile },
      };
    },
  },
  {
    id: "PC2",
    name: "暂缓的步骤在复核轮被放出来（R3-10 的 5' 面 · 核心）",
    feature: "暂缓有放行出口（复核轮 release）",
    steps: "一次性项目 → 建两步任务（目标里写明：第 1 步做完复核时，顺带把暂缓中的第 2 步放出来——复核结论里写 release: [2]）→ 开始执行 → 立刻把第 2 步暂缓 → 等第 1 步复核完 → 读第 2 步状态与时间线 → 等任务完成",
    expect: "第 2 步从「已暂缓」回到「排队中」并被派出去（时间线有「放了出来」一句）；任务做完、两个文件都在",
    needs: "model",
    timeoutMs: 1800000,
    restore: ccRestore,
    // 判别线：第 2 步一直挂着「已暂缓」（分派者复核时没带 release——复核考卷已写明写法，不带就是没兑现）/ 任务停在人等 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const p = await prepareProject(ctx, "e2e-pc2-");
      const goal = `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。两步：\n1）创建 pc2-1.txt，内容一行 one。\n2）创建 pc2-2.txt，内容一行 two。\n【安排】出方案时第 2 步照常排；我会把第 2 步暂缓。你复核第 1 步的时候，顺带把暂缓中的第 2 步放出来（在复核结论里写 "release": [2]），它就接着做。所有步骤的执行者都用内置的 Jishu Agent（jishu-self），不要配 Claude Code、Codex 这类第三方智能体。`;
      const task = await createTask(ctx, { goal, scope: [p.name], start: true });
      const planned = await waitTask(ctx, task.id, (d) => d.steps.length >= 2, { budgetMs: 300000, stepMs: 2000 });
      const step2 = planned.detail.steps.find((s) => (s.instruction || "").includes("pc2-2.txt"));
      if (!step2) throw new Error(`方案里没有第 2 步：${JSON.stringify(planned.detail.steps.map((s) => s.title))}`);
      // 立刻暂缓第 2 步（还没开跑）。造数竞速守卫（PC1/PC4 同款口径）：flash 太快，可暂缓窗口（排队中 /
      // 就绪）秒级关死——菜单开了却没有暂缓项就是造数未兑现，收菜单如实跳过，不硬红。
      await openStepMenu(ctx, step2.id);
      // 菜单项经 Portal 挂在 body 下（不在 li 里）：page 级定位（command-center-polish 同款）。
      const holdItem = ctx.page.locator('[data-step-more-item="hold"]');
      if (!(await holdItem.isVisible({ timeout: 3000 }).catch(() => false))) {
        await ctx.page.keyboard.press("Escape");
        ctx.skip("要暂缓时菜单里没有暂缓项（第 2 步已不在可暂缓窗口）——造数未兑现，如实跳过");
      }
      await holdItem.click();
      await expect
        .poll(async () => (await getDetail(ctx, task.id)).steps.find((s) => s.id === step2.id).status, { timeout: 20000 })
        .toBe("paused");
      // 第 1 步做完 → 复核 → 放行。
      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 1200000 });
      const detail = end.detail;
      const released = detail.events.some((e) => e.kind === "step_released_by_review")
        || detail.events.some((e) => e.kind === "step_released");
      const finalStep2 = detail.steps.find((s) => s.id === step2.id);
      if (!released) throw new Error(`复核轮没有把暂缓的第 2 步放出来（时间线没有放行记录）：${timelineOf(detail)}`);
      if (!["completed", "running", "queued", "ready"].includes(finalStep2.status)) {
        throw new Error(`第 2 步最后是 ${finalStep2.status}，没有被放出来接着做：${timelineOf(detail)}`);
      }
      if (detail.task.status !== "done") throw new Error(`任务没有做完（${detail.task.status}）：${timelineOf(detail)}`);
      const two = readText(path.join(p.dir, "pc2-2.txt"))?.trim();
      if (two !== "two") throw new Error(`放出来的步骤没做完（pc2-2.txt = ${JSON.stringify(two)}）`);
      return { 第2步: `${finalStep2.position}. ${finalStep2.title}（${finalStep2.status}）`, 放行: "复核结论里的 release 兑现了", 产物: { "pc2-1.txt": "在", "pc2-2.txt": two } };
    },
  },
  {
    id: "PC3",
    name: "长而正常的命令在跑时不报「疑似卡住」（R3-06 / R3-07 真机面 · 核心）",
    feature: "看护分清「还在跑」与「卡死」",
    steps: "把「疑似卡住」阈值调到 1 分钟（收尾自动调回）→ 一次性项目建单步任务：前台跑一条约 2.5 分钟、期间没有任何输出的命令，结束后建一个文件 → 开始执行 → 命令在跑的窗口里反复读档案与时间线 → 等任务完成",
    expect: "整段窗口里没有 step_stuck（疑似卡住）、没有请分派者处置（stuck 句柄）；任务做完、文件落地。「真卡死照报」的另一半在 closeout 的 C4",
    needs: "model",
    timeoutMs: 1800000,
    restore: ccRestore,
    // 判别线：命令在跑期间被标「疑似卡住」或请了分派者（阈值 1 分钟都过了 = 分不清跑与卡）——会红
    run: async (ctx) => {
      await requireModels(ctx);
      await setCommandCenterSettings(ctx, { stuck: 1 });
      const p = await prepareProject(ctx, "e2e-pc3-");
      const goal = `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。一步做完两件事：先${longCommandGoalLine("pc3-run")}；命令结束后再创建 pc3.txt，内容一行 ok（这一步期间没有任何输出，属正常）。所有步骤的执行者都用内置的 Jishu Agent（jishu-self），不要配 Claude Code、Codex 这类第三方智能体。`;
      const task = await createTask(ctx, { goal, scope: [p.name], start: true });
      // P-10 造数收紧：命令真的在跑用标记文件说话，不靠文字恳求。
      await longCommandRunning(ctx, p.dir, "pc3-run");
      // 命令在跑的窗口（阈值 1 分钟早就过了）：盯档案与时间线。
      const deadline = Date.now() + 300000;
      let flagged = null;
      while (Date.now() < deadline) {
        const detail = await getDetail(ctx, task.id);
        flagged = detail.events.find((e) => e.kind === "step_stuck" || /疑似卡住/.test(e.text || ""));
        if (flagged) break;
        if (ENDED.includes(detail.task.status)) break;
        await sleep(5000);
      }
      if (flagged) throw new Error(`长而正常的命令在跑时被标了「疑似卡住」：${flagged.text}`);
      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 1200000 });
      if (end.detail.task.status !== "done") throw new Error(`任务没有做完（${end.detail.task.status}）：${timelineOf(end.detail)}`);
      if (end.detail.events.some((e) => e.kind === "step_stuck")) throw new Error(`事后时间线里有疑似卡住：${timelineOf(end.detail)}`);
      const ok = readText(path.join(p.dir, "pc3.txt"))?.trim();
      if (ok !== "ok") throw new Error(`产物没落地（pc3.txt = ${JSON.stringify(ok)}）`);
      return { 阈值: "1 分钟（收尾调回）", 期间: "没有 step_stuck、没有请分派者", 产物: { "pc3.txt": ok } };
    },
  },
  {
    id: "PC4",
    name: "打断后的状态是「停住」不是「失败」，推进后接着做完（R3-10 的 8 面 · 核心）",
    feature: "打断后是「停住」",
    steps: "一次性项目建两步任务：第 1 步前台跑约 2.5 分钟的无输出长命令后再建文件，第 2 步依赖第 1 步建另一个文件 → 开始执行 → 第 1 步在跑时人点「打断」（两段确认）→ 读看板状态与时间线 → 对第 1 步点「推进」补一句「接着把这一步做完」→ 等任务完成",
    expect: "打断后第 1 步是「停住」（interrupted）、时间线写「被打断了」，不是「失败」也没有「未知原因」；第 2 步不被「上游失败」挡住（还在排队等）；推进后第 1 步回到进行中并做完，任务完成、两个文件都在",
    needs: "model",
    timeoutMs: 1800000,
    restore: ccRestore,
    // 判别线：打断后状态是 failed / 时间线是「执行中途出错」/ 推进没有生效 / 任务没做完 —— 会红
    run: async (ctx) => {
      await requireModels(ctx);
      const p = await prepareProject(ctx, "e2e-pc4-");
      const goal = `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。必须按 1→2 的顺序做（第 2 步等第 1 步完成）：\n1）${longCommandGoalLine("pc4-run")}；命令跑完之后创建 pc4-1.txt，内容一行 one。\n2）创建 pc4-2.txt，内容一行 two。所有步骤的执行者都用内置的 Jishu Agent（jishu-self），不要配 Claude Code、Codex 这类第三方智能体。`;
      const task = await createTask(ctx, { goal, scope: [p.name], start: true });
      const running = await waitTask(ctx, task.id, (d) => d.steps.some((s) => s.status === "running"), { budgetMs: 600000, stepMs: 3000 });
      const step1 = running.detail.steps.find((s) => s.status === "running");
      if (!step1) ctx.skip("没赶上「第 1 步在跑」的窗口——打断没有测到");
      // P-10 造数收紧：命令真的在跑用标记文件说话，不靠文字恳求。
      await longCommandRunning(ctx, p.dir, "pc4-run");
      // 人点「打断」（两段式确认）。
      await selectTask(ctx, task.id);
      const card = ctx.page.locator(`li[data-step-id="${step1.id}"]`);
      await card.getByRole("button", { name: "打断", exact: true }).click();
      await card.getByRole("button", { name: /确认打断/ }).click();
      const stopped = await waitStepStatus(ctx, task.id, step1.id, ["interrupted"]);
      const detail = await getDetail(ctx, task.id);
      if (!detail.events.some((e) => e.kind === "step_interrupted" && /被打断了/.test(e.text || ""))) {
        throw new Error(`时间线没有「被打断了」：${timelineOf(detail)}`);
      }
      if (detail.events.some((e) => /执行中途出错|未知原因/.test(e.text || ""))) {
        throw new Error(`被打断的步骤被记成了出错：${timelineOf(detail)}`);
      }
      // 下游没有被「上游失败」挡住：第 2 步还在排队等（不是 failed / blocked-失败）。
      const step2 = detail.steps.find((s) => s.id !== step1.id);
      if (step2 && step2.status === "failed") throw new Error(`下游被按「失败」挡住：${JSON.stringify(step2)}`);
      // 推进补一句话，接着做完。
      const cardAfter = ctx.page.locator(`li[data-step-id="${step1.id}"]`);
      await cardAfter.getByRole("button", { name: "推进", exact: true }).click();
      const composer = ctx.page.locator('[data-step-advance], [role="dialog"]').getByRole("textbox").first();
      await composer.fill("接着把这一步做完：命令跑完就建 pc4-1.txt。");
      await ctx.page.getByRole("button", { name: /发送|推进/ }).last().click();
      await waitStepStatus(ctx, task.id, step1.id, ["running"], 60000);
      const end = await waitTask(ctx, task.id, (d) => ENDED.includes(d.task.status), { budgetMs: 1200000 });
      if (end.detail.task.status !== "done") throw new Error(`任务没有做完（${end.detail.task.status}）：${timelineOf(end.detail)}`);
      const files = {
        "pc4-1.txt": readText(path.join(p.dir, "pc4-1.txt"))?.trim() ?? null,
        "pc4-2.txt": readText(path.join(p.dir, "pc4-2.txt"))?.trim() ?? null,
      };
      if (files["pc4-1.txt"] !== "one" || files["pc4-2.txt"] !== "two") throw new Error(`产物不对：${JSON.stringify(files)}`);
      return { 打断后: `第 1 步「${stopped.status}」，时间线写被打断了`, 推进后: "回到进行中并做完", 产物: files };
    },
  },
];
