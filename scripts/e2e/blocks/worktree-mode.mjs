/**
 * worktree-mode.mjs ——「任务指挥台 · Worktree 模式」的场景块。
 *
 * 四条都要模型和已构建的 jishu-cli（一次性 git 项目用真实命令登记，占一次 flash 的登记消息）：
 * - WTM-1 勾「Worktree 模式」建任务：任务上记着 worktree_mode / 集成分支，「执行设置」面板多一节、
 *   主会话输入框那一排多一枚「Worktree」徽标，点开写集成分支与每一步的树；
 * - WTM-2 开始执行后步骤备树：每一步的树落在 `<项目>/.jishu-hub/worktrees/` 下、git 里登记着、
 *   时间线 step_worktree_ready、看板步骤卡和徽标浮层都写树名；
 * - WTM-3 任务收场清树：已合并、干净的树目录被清掉（分支留着），时间线 worktrees_swept 写明清了几棵；
 * - WTM-4 开模式的任务里经界面「＋ 追加步骤」加一步：新步骤默认独占一棵自己的树，轮到它时备好。
 *
 * 方案里没标 `worktree` 的步骤默认独占一棵，标了「不用」的才不开树；后来经界面追加 / 插入的步骤同样
 * 默认独占。「share」标注、重派 / 重试复用同一棵树、脏树附注，在 Rust 单测里钉着（`tests/worktree.rs`），
 * 不在这里造。
 *
 * 核对步骤（不写成自动用例，人工在开发实例上走，见文末 worktreeModeManualChecks）。
 *
 * 纪律与 command-center.mjs 相同：只走用户能走的路；CDP 只调读命令做观测；出现审批卡一律拒绝；
 * 等待都有上限。一次性 git 项目经 git-worktree.mjs 的 disposableGitProject（真实命令登记 + git init），
 * 收尾交给 ccRestore：没结束的任务经界面取消，一次性项目默认留着（要删写 --cleanup）。
 */
import fs from "node:fs";
import { expect } from "../lib-pw.mjs";
import { ccRestore, createTask, showBoard, showChat, timeline, waitTask } from "./command-center.mjs";
import { disposableGitProject, git } from "./git-worktree.mjs";

/** hub 建的任务工作树都在项目的这个目录下（E5，同 git-worktree.mjs 的口径）。 */
const WORKTREE_MARKER = ".jishu-hub/worktrees";
const slash = (s) => String(s ?? "").split("\\").join("/").toLowerCase();

// 目标里不写「在项目根目录下执行」——那一句会把主智能体教成给每一步标 worktree:""，模式被整个空转。
// 目标也不要只是「跑一条命令」：只跑命令、不改文件的步骤，主智能体可以照规矩标「不用工作树」
// （集中测试 2026-12-20：三条只跑命令的任务，它全标了「不用」）。WTM-1 / 2 / 4 要验的是「会改文件的
// 步骤各在自己的树里」，所以目标都是改文件；WTM-3 要留下「已合并、干净」的树，最后一步是合并、标「不用」正好。
const FILE_GOAL = (p) =>
  `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。新建 a.txt，写一行 A，提交。`;
const TWO_FILE_GOAL = (p) =>
  `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。做两件互不依赖的小事，分成两步、每步一件事：第一步新建 a.txt，写一行 A，提交；第二步新建 b.txt，写一行 B，提交。`;

/** 收场清树要的是「已合并、干净」的树（E20：合并由「集成」那一步的执行者做；有没提交改动的不删、列出来，E23）。
 *  只跑一条命令的步骤用不着工作树，主智能体会给它标「不用」；写文件的步骤才有树，最后再由一步合并——
 *  合并完两棵树就干净了，任务收场才会清。 */
const MERGE_GOAL = (p) =>
  `只在项目「${p.name}」里操作（项目根目录：${p.dir}）。做三件事，分成三步、每步一件事：第一步新建 a.txt，写一行 A，提交；第二步新建 b.txt，写一行 B，提交（前两步互不依赖，各自在自己的工作树里做）；第三步在前两步都完成以后，把它们的分支都合并进主分支 master。合并完确认 master 上两个文件都在。`;

/** 只读观测：读任务详情（task / steps / events 一起回来）。后端没接好时直接报出来，不悄悄当空。 */
const getDetail = (ctx, id) =>
  ctx.app.invoke("command_center_get_task", { taskId: id }).catch((e) => {
    throw new Error(`读命令 command_center_get_task 不可用：${String(e?.message ?? e).slice(0, 200)}`);
  });

/** 主会话输入框那一排的「Worktree」徽标（任务开了模式才有）。 */
const wtBadge = (ctx) => ctx.page.locator("[data-lead-worktree-badge]");
const wtPopover = (ctx) => ctx.page.locator("[data-lead-worktree-popover]");
/** 只读「执行设置」面板（同一排的设置胶囊）。 */
const settingsChip = (ctx) => ctx.page.locator("[data-task-settings-chip]");
const settingsPopover = (ctx) => ctx.page.locator("[data-task-settings-popover]");

export const worktreeModeCases = [
  {
    id: "WTM-1",
    name: "勾「Worktree 模式」建任务：任务记着模式与集成分支，改文件的那一步分到树，执行设置面板多一节、主会话多一枚 Worktree 徽标",
    feature: "新建任务表单 · 执行设置面板 · 主会话徽标",
    steps:
      "登记一次性 git 项目 → 经表单建一个改文件的任务（勾「Worktree 模式」，不勾「直接开始执行」）→ 等方案落地 → 读档案 → 切到「会话」页签点徽标、点「执行设置」",
    expect:
      "任务上 worktree_mode 是开、集成分支就是这个仓库的主分支；徽标浮层写集成分支和每一步的树（还没派发的写「树还没备好」）；「执行设置」面板多一节「Worktree 模式：开（集成分支 …）」",
    needs: "model",
    timeoutMs: 600000,
    // 判别线：建完读回 worktree_mode 不是开 / 集成分支不对 / 徽标或面板那一节没有 —— 会红
    run: async (ctx) => {
      const proj = await disposableGitProject(ctx, { prefix: "e2e-wtm1-" });
      const task = await createTask(ctx, {
        goal: FILE_GOAL(proj),
        acceptance: "项目里有 a.txt，一行 A，已提交",
        scope: [proj.name],
        tier: "全托管",
        worktree: true,
        autoRun: false,
      });
      // 建任务那一刻就把两样记在任务上（集成分支 = 项目范围第一个项目当时所在的分支）。
      const created = await getDetail(ctx, task.id);
      if (created.task.worktree_mode !== true) throw new Error("建完读回的 worktree_mode 不是开");
      if (created.task.integration_branch !== proj.mainBranch) {
        throw new Error(`集成分支记的是「${created.task.integration_branch}」，应是这个仓库的主分支「${proj.mainBranch}」`);
      }
      // 等方案落地（步骤定下来、树名分好），停在「待确认方案」。
      const planned = await waitTask(ctx, task.id, (d) => d.steps.length > 0 && d.task.status !== "dispatching", { budgetMs: 300000 });
      if (planned.timedOut || planned.detail.steps.length === 0) throw new Error(`方案没有落地：${timeline(planned.detail)}`);
      const branches = planned.detail.steps.map((s) => s.worktree_branch).filter((b) => b !== null);
      if (!branches.length) {
        // 改文件的步骤被标成「不用」才是产品的问题；把方案落地那一笔带出来，好分清是哪一种。
        const marks = planned.detail.events.filter((e) => e.kind === "plan_adopted").map((e) => String(e.data ?? "").slice(0, 600));
        throw new Error(`方案落地了，但改文件的那一步没有分到树（模式开着，没标的默认独占一棵）：${marks.join(" | ") || "时间线上没有 plan_adopted"}`);
      }

      // 主会话输入框那一排的徽标：点开写集成分支与每一步的树。
      await showChat(ctx);
      await expect(wtBadge(ctx)).toBeVisible({ timeout: 15000 });
      await wtBadge(ctx).click();
      await expect(wtPopover(ctx)).toBeVisible({ timeout: 8000 });
      await expect(wtPopover(ctx)).toContainText(proj.mainBranch);
      const stepRows = wtPopover(ctx).locator("[data-lead-worktree-steps] li");
      await expect(stepRows).toHaveCount(branches.length, { timeout: 8000 });
      for (const b of branches) await expect(stepRows.filter({ hasText: b }).first()).toBeVisible();
      await expect(wtPopover(ctx)).toContainText("树还没备好"); // 还没派发，路径还没写上
      await ctx.shot("WTM1-徽标浮层");
      await ctx.page.keyboard.press("Escape").catch(() => {});

      // 只读「执行设置」面板：多一节 Worktree 模式，写「开（集成分支 …）」。
      await expect(settingsChip(ctx)).toBeVisible({ timeout: 15000 });
      await settingsChip(ctx).click();
      await expect(settingsPopover(ctx)).toBeVisible({ timeout: 8000 });
      await expect(settingsPopover(ctx)).toContainText("Worktree 模式");
      await expect(settingsPopover(ctx)).toContainText(`开（集成分支 ${proj.mainBranch}）`);
      await ctx.shot("WTM1-执行设置面板");
      await ctx.page.keyboard.press("Escape").catch(() => {});
      return { 任务: task.id, 集成分支: proj.mainBranch, 树名: branches, 项目: proj.name };
    },
    restore: ccRestore,
  },
  {
    id: "WTM-2",
    name: "开始执行后步骤备树：目录在 .jishu-hub/worktrees 下、git 登记着、时间线说了一声、看板与徽标写树名",
    feature: "步骤备树 · step_worktree_ready",
    steps:
      "登记一次性 git 项目 → 勾「Worktree 模式」建任务并开始执行 → 等第一步派发 → 读档案、查磁盘与 git → 看板步骤卡、徽标浮层",
    expect:
      "派发过的步骤 worktree_path 写上了，目录在 `<项目>/.jishu-hub/worktrees/<树名>`、`git worktree list` 列着、仓库里有同名分支；时间线有 step_worktree_ready（写树名与分支）；看板步骤卡和徽标浮层都写着树名",
    needs: "model",
    timeoutMs: 900000,
    // 判别线：改文件的两步有一没分到树 / 路径没写上 / 目录不在约定的目录下 / git 里查不到 / 时间线没说 / 界面两处不写树名 —— 会红
    run: async (ctx) => {
      const proj = await disposableGitProject(ctx, { prefix: "e2e-wtm2-" });
      const task = await createTask(ctx, {
        goal: TWO_FILE_GOAL(proj),
        acceptance: "项目里有 a.txt 和 b.txt，各一行，已提交",
        scope: [proj.name],
        tier: "全托管",
        worktree: true,
        autoRun: false,
        start: true,
      });
      // 第一次派发前备树：等到有一步写上了路径（开始执行后树就备，不必等步骤做完）。
      const dispatched = await waitTask(ctx, task.id, (d) => d.steps.some((s) => s.worktree_path != null), { budgetMs: 300000 });
      if (dispatched.timedOut) throw new Error(`开始执行后没有一步备到树：${timeline(dispatched.detail)}`);
      const withPath = dispatched.detail.steps.filter((s) => s.worktree_path != null);
      if (!withPath.length) throw new Error("没有步骤写上 worktree_path");
      const listed = git(proj.dir, ["worktree", "list", "--porcelain"])
        .split(/\r?\n/)
        .filter((line) => line.startsWith("worktree "))
        .map((line) => slash(line.slice("worktree ".length).replace(/^"|"$/g, "")));
      for (const step of withPath) {
        if (!slash(step.worktree_path).startsWith(`${slash(proj.dir)}/${WORKTREE_MARKER}/`)) {
          throw new Error(`步骤的树不在 ${WORKTREE_MARKER} 下：${step.worktree_path}`);
        }
        if (!fs.existsSync(step.worktree_path)) throw new Error(`树的目录不在：${step.worktree_path}`);
        if (!listed.includes(slash(step.worktree_path))) throw new Error(`git worktree list 里没有它：${step.worktree_path}`);
        if (!git(proj.dir, ["branch", "--list", step.worktree_branch])) {
          throw new Error(`仓库里没有树的分支「${step.worktree_branch}」`);
        }
      }
      // 时间线说了一声这一步在哪儿干（带树名和分支）。
      const ready = dispatched.detail.events.filter((e) => e.kind === "step_worktree_ready");
      if (!ready.length) throw new Error(`时间线上没有 step_worktree_ready：${timeline(dispatched.detail)}`);
      for (const step of withPath) {
        if (!ready.some((e) => e.text.includes(step.worktree_branch))) {
          throw new Error(`step_worktree_ready 没提到树「${step.worktree_branch}」：${ready.map((e) => e.text).join(" | ")}`);
        }
      }
      // 界面两处写树名：看板步骤卡上的小标、主会话徽标的浮层。
      await showBoard(ctx);
      for (const step of withPath) {
        await expect(ctx.page.locator(`[data-step-worktree="${step.id}"]`)).toBeVisible({ timeout: 15000 });
        await expect(ctx.page.locator(`[data-step-worktree="${step.id}"]`)).toContainText(step.worktree_branch);
      }
      await ctx.shot("WTM2-步骤卡的树名");
      await showChat(ctx);
      await expect(wtBadge(ctx)).toBeVisible({ timeout: 15000 });
      await wtBadge(ctx).click();
      await expect(wtPopover(ctx)).toBeVisible({ timeout: 8000 });
      for (const step of withPath) await expect(wtPopover(ctx)).toContainText(step.worktree_branch);
      await ctx.page.keyboard.press("Escape").catch(() => {});
      return {
        任务: task.id,
        集成分支: dispatched.detail.task.integration_branch,
        树: withPath.map((s) => ({ 步骤: s.title, 树名: s.worktree_branch, 路径: s.worktree_path })),
        项目: proj.name,
      };
    },
    restore: ccRestore,
  },
  {
    id: "WTM-3",
    name: "任务收场清树：已合并、干净的树目录被清掉（分支留着），时间线 worktrees_swept 写明",
    feature: "收场清树 · worktrees_swept",
    steps:
      "登记一次性 git 项目 → 勾「Worktree 模式」建任务并开始执行（两步各在自己的树里建一个文件并提交，最后一步合并进 master）→ 等任务做完 → 查磁盘、git 与时间线",
    expect:
      "任务完成后已合并的树目录不在了、`git worktree list` 不再列它、同名分支还在；时间线 worktrees_swept 写明清了哪几棵",
    needs: "model",
    timeoutMs: 900000,
    // 判别线：任务做完了目录还在 / 分支没了 / 时间线没写或没提树名 —— 会红。执行者往树里写了没提交的东西时
    // 树该留着并写明原因（「树里有没提交的改动」）——那不是这条的红，是脏树保留腿，由 Rust 单测钉着。
    run: async (ctx) => {
      const proj = await disposableGitProject(ctx, { prefix: "e2e-wtm3-" });
      const task = await createTask(ctx, {
        goal: MERGE_GOAL(proj),
        acceptance: "master 上有 a.txt 和 b.txt，各一行",
        scope: [proj.name],
        tier: "全托管",
        worktree: true,
        autoRun: false,
        start: true,
      });
      // 等这一步备到树（收走它之前得先有它），再等任务做完。
      const prepared = await waitTask(ctx, task.id, (d) => d.steps.some((s) => s.worktree_path != null), { budgetMs: 300000 });
      if (prepared.timedOut) throw new Error(`开始执行后没有一步备到树：${timeline(prepared.detail)}`);
      const trees = prepared.detail.steps.filter((s) => s.worktree_path != null);
      const done = await waitTask(ctx, task.id, (d) => d.task.status === "done", { budgetMs: 600000 });
      if (done.timedOut || done.detail.task.status !== "done") throw new Error(`任务没有完成（状态 ${done.detail.task.status}）：${timeline(done.detail)}`);
      // 收场之后巡检下一轮才清树（waitTask 见到「已完成」就返回，等不到那一拍）：等的是时间线上那一笔——
      // 清了 / 留着都会写，报错时把写的原文带出来。
      let settled = null;
      await expect
        .poll(async () => {
          settled = await getDetail(ctx, task.id);
          return settled.events.some((e) => e.kind === "worktrees_swept");
        }, { timeout: 120000 })
        .toBe(true);
      const swept = settled.events.filter((e) => e.kind === "worktrees_swept");
      for (const step of trees) {
        if (fs.existsSync(step.worktree_path)) throw new Error(`任务收场后树的目录还在：${step.worktree_path}（${swept.map((e) => e.text).join(" | ") || "时间线上没有 worktrees_swept"}）`);
        if (!git(proj.dir, ["branch", "--list", step.worktree_branch])) throw new Error(`清树之后分支「${step.worktree_branch}」没了——只删目录，分支该留着`);
        if (!swept.some((e) => e.text.includes(step.worktree_branch))) {
          throw new Error(`worktrees_swept 没提到树「${step.worktree_branch}」：${swept.map((e) => e.text).join(" | ")}`);
        }
      }
      const listed = git(proj.dir, ["worktree", "list", "--porcelain"])
        .split(/\r?\n/)
        .filter((line) => line.startsWith("worktree "))
        .map((line) => slash(line.slice("worktree ".length).replace(/^"|"$/g, "")));
      for (const step of trees) if (listed.includes(slash(step.worktree_path))) throw new Error(`清树之后 git worktree list 里还有它：${step.worktree_path}`);
      return { 任务: task.id, 清掉的树: trees.map((s) => s.worktree_branch), 时间线: swept.map((e) => e.text), 项目: proj.name };
    },
    restore: ccRestore,
  },
  {
    id: "WTM-4",
    name: "开模式的任务里经界面追加一步：新步骤也带自己的树名，轮到它时备到树",
    feature: "追加步骤 · 默认独占一棵",
    steps:
      "登记一次性 git 项目 → 勾「Worktree 模式」建一个一步的任务（不勾「直接开始执行」）→ 等方案落地、点「开始执行」→ 经界面「＋ 追加步骤」加一步 → 读回两步的树名 → 等新加的那一步轮上、查磁盘与 git",
    expect:
      "追加的步骤带着与方案同一套规则起的树名（不并组、路径还没写）；前面的步骤做完轮到它时，树备在 <项目>/.jishu-hub/worktrees/ 下、git worktree list 列着、时间线 step_worktree_ready",
    needs: "model",
    timeoutMs: 900000,
    // 判别线：追加的步骤没有树名 / 轮到它时路径没写上、目录不在、git 里查不到 —— 会红
    run: async (ctx) => {
      const proj = await disposableGitProject(ctx, { prefix: "e2e-wtm4-" });
      const task = await createTask(ctx, {
        goal: FILE_GOAL(proj),
        acceptance: "项目里有 a.txt，一行 A，已提交",
        scope: [proj.name],
        tier: "全托管",
        worktree: true,
        autoRun: false,
      });
      // 等方案落地（停在「待确认方案」）→ 看板上点「开始执行」：直接调整（追加步骤）要任务开跑了才让动。
      const planned = await waitTask(ctx, task.id, (d) => d.steps.length > 0 && d.task.status === "confirming", { budgetMs: 300000 });
      if (planned.timedOut) throw new Error(`方案没有停在待确认：${timeline(planned.detail)}`);
      const before = planned.detail.steps.length;
      await showBoard(ctx);
      const start = ctx.page.locator(`section[data-plan-confirm="${task.id}"]`).getByRole("button", { name: /^(开始执行|Start)$/ });
      await expect(start).toBeVisible({ timeout: 20000 });
      await start.click();
      await expect.poll(async () => (await getDetail(ctx, task.id)).task.status, { timeout: 20000 }).not.toBe("confirming");
      // 经界面追加一步（看板步骤区底部那一枚）。
      await showBoard(ctx);
      const append = ctx.page.locator('[data-task-view="board"] [data-step-append]').first();
      await expect(append).toBeEnabled({ timeout: 15000 });
      await append.click();
      const editor = ctx.page.locator('[data-step-editor="append"]');
      await expect(editor).toBeVisible({ timeout: 8000 });
      await editor.locator('[data-step-editor-title]').fill("补的一步");
      await editor.locator('[data-step-editor-instruction]').fill("新建 c.txt，写一行 C，提交。");
      await editor.locator("[data-step-editor-submit]").click();
      await expect(editor).toHaveCount(0, { timeout: 15000 });
      // 读回：多了一步，追加的那步带着树名（方案里标了「不用」的步骤本来就没有树名，不要求它们有）、不并组、路径还没写。
      const added = await waitTask(ctx, task.id, (d) => d.steps.length === before + 1, { budgetMs: 30000 });
      if (added.timedOut) throw new Error(`追加以后步骤数没有从 ${before} 变成 ${before + 1}：${timeline(added.detail)}`);
      const appended = added.detail.steps.find((s) => s.title === "补的一步");
      if (!appended) throw new Error(`没有找到追加的步骤：${added.detail.steps.map((s) => s.title).join("、")}`);
      if (appended.worktree_branch === null) throw new Error(`追加的步骤没有树名：${JSON.stringify(appended)}`);
      if (appended.worktree_group !== null) throw new Error(`追加的步骤并了组「${appended.worktree_group}」——默认独占一棵，不该并组`);
      if (appended.worktree_path !== null) throw new Error("追加的步骤路径不该在派发前写上");
      await ctx.shot("WTM4-追加后的树名");
      // 前面的步骤做完、轮到追加的那一步：树备好、git 里登记着、时间线说了一声。
      const ready = await waitTask(ctx, task.id, (d) => d.steps.find((s) => s.title === "补的一步")?.worktree_path != null, { budgetMs: 600000 });
      if (ready.timedOut) throw new Error(`追加的那一步没有备到树：${timeline(ready.detail)}`);
      const withTree = ready.detail.steps.find((s) => s.title === "补的一步");
      if (!slash(withTree.worktree_path).startsWith(`${slash(proj.dir)}/${WORKTREE_MARKER}/`)) {
        throw new Error(`追加步骤的树不在 ${WORKTREE_MARKER} 下：${withTree.worktree_path}`);
      }
      if (!fs.existsSync(withTree.worktree_path)) throw new Error(`树的目录不在：${withTree.worktree_path}`);
      const listed = git(proj.dir, ["worktree", "list", "--porcelain"])
        .split(/\r?\n/)
        .filter((line) => line.startsWith("worktree "))
        .map((line) => slash(line.slice("worktree ".length).replace(/^"|"$/g, "")));
      if (!listed.includes(slash(withTree.worktree_path))) throw new Error(`git worktree list 里没有它：${withTree.worktree_path}`);
      if (!ready.detail.events.some((e) => e.kind === "step_worktree_ready" && e.text.includes(withTree.worktree_branch))) {
        throw new Error(`step_worktree_ready 没提到追加步骤的树「${withTree.worktree_branch}」：${timeline(ready.detail)}`);
      }
      return { 任务: task.id, 追加的树: withTree.worktree_branch, 步骤: added.detail.steps.map((s) => ({ 步骤: s.title, 树名: s.worktree_branch })), 项目: proj.name };
    },
    restore: ccRestore,
  },
];

/**
 * 核对步骤（不写成自动用例，人工在开发实例上走）：
 * 1. 双实例占用：再开一个机枢进程用同一份用户目录 → 原实例指挥台顶部在 5 秒内出现「正被另一个机枢进程使用」；
 *    关掉第二个 → 20 秒内（心跳过期前若走了退出删除则立刻）提示消失、巡检恢复推进。要第二个实例，先不跑。
 * 2. 脏树附注：让一步在树里留下未提交改动后失败重试 → 执行者会话里那轮指令开头带
 *    「工作树里有上一次留下的没提交的改动」。合并后看能不能写成断言。
 * 3. 退出接管：任务执行中直接结束进程 → 重开 → 步骤自动重试接同一棵树（worktree_path 不变）。合并后看能不能写成断言。
 */
export const worktreeModeManualChecks = [
  "双实例占用提示出现与消失（指挥台顶部 data-archive-held；要第二个实例，先不跑）",
  "脏树重试的执行者指令带附注（看步骤会话的第一句）",
  "进程退出后重开：恢复复用同一棵树",
];
