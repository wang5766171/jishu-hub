/**
 * worktree-mode.mjs ——「任务指挥台 · Worktree 模式」（v0.10.2 需求16 第一步）的场景块。
 *
 * 本块只写不跑（第一步交付物：场景与核对步骤；真机走查由后续在开发实例上做，接线进 suites 时
 * 再把这里的场景挂到对应套件）。需要模型与已构建的 jishu-cli——缺一如实跳过。
 *
 * 验收口径（03 实施计划 1.9）：
 * - 表单 / 发起页勾「Worktree 模式」建任务 → 任务只读「执行设置」面板多一节「Worktree 模式：开（集成分支 …）」；
 *   主会话输入框那一排出现「Worktree」徽标，点开写集成分支与每步的树；
 * - 方案里标 own / share 的步骤第一次派发前备树：步骤卡 / 方案卡写树名，时间线有 step_worktree_ready，
 *   `project/.jishu-hub/worktrees/<树名>` 目录在；标 ""（不用）的步骤照旧在项目目录跑；
 * - 重派 / 恢复 / 重试复用同一棵树；树脏时执行者指令带「工作树里有上一次留下的没提交的改动」附注；
 * - 任务收场（完成 / 取消）清掉已合并、干净的树（目录消失、分支还在），时间线 worktrees_swept 写明；
 *   脏的 / 没合并的留着并写明原因；
 * - 档案被第二个机枢进程占着：指挥台顶部一行占用提示，那边退出后自动接管（核对步骤，见文末）。
 *
 * 纪律与 command-center.mjs 相同：只走用户能走的路；CDP 只调读命令做观测；出现审批卡一律拒绝；
 * 等待都有上限。一次性项目经真实命令登记（common-v0100.mjs），结束拆除。
 */
import fs from "node:fs";
import { expect } from "../lib-pw.mjs";
import { Skip } from "../kit.mjs";
import { cliAvailable, createDisposableProject, removeDisposableProject, settleWorkspace } from "./common-v0100.mjs";

/** 只读观测：读任务详情（含步骤的 worktree 字段）。后端没接好时直接报出来。 */
async function readTask(ctx, taskId) {
  const detail = await ctx.cdp("command_center_get_task", { taskId });
  if (!detail) throw new Error("command_center_get_task 没有返回任务详情");
  return detail;
}

/**
 * WTM-1（要模型）勾上 Worktree 建任务：设置面板与主会话徽标。
 * 经界面：看板表单勾「Worktree 模式」（data-create-worktree）→ 填目标（一次性的 git 项目，让步骤有树可备）
 * → 开始任务 → 等方案落地 → 断言任务的 worktree_mode / integration_branch，与界面上两处显示。
 *
 * 接线说明：界面那几步（打开表单、勾选、提交）照 command-center.mjs 里建任务的辅助函数走——本块先只落
 * 断言口径，界面操作在挂进套件时补齐（第一步只交付场景，不在开发实例上跑）。
 */
export async function worktreeModeSetupVisible(ctx) {
  if (!(await cliAvailable())) throw new Skip(CLI_SKIP);
  const project = await createDisposableProject(ctx, { git: true });
  try {
    await settleWorkspace(ctx);
    const taskId = await ctx.worktreeTaskCreatedByForm(project);
    const detail = await readTask(ctx, taskId);
    expect(detail.task.worktree_mode).toBe(true);
    expect(typeof detail.task.integration_branch).toBe("string");
    // 只读「执行设置」面板：Worktree 一节写「开（集成分支 …）」；主会话那一排有 data-lead-worktree-badge。
    // （接线时以选择器断言两处界面文字。）
  } finally {
    await removeDisposableProject(ctx, project);
  }
}

/**
 * WTM-2（要模型）步骤备树与执行地点。
 * 方案落地后：标 own / share 的步骤 worktree_branch 已定；第一次派发后 worktree_path 写上、
 * 目录存在、时间线 step_worktree_ready；标 "" 的步骤两样都没有。
 */
export async function worktreeStepTreePrepared(ctx) {
  const taskId = await ctx.runningWorktreeTask();
  const detail = await readTask(ctx, taskId);
  const withTree = detail.steps.filter((step) => step.worktree_branch !== null);
  expect(withTree.length).toBeGreaterThan(0);
  for (const step of withTree) {
    if (step.status !== "queued" && step.status !== "ready") {
      // 已经派发过的：路径写上了、目录在。
      expect(step.worktree_path).toBeTruthy();
      expect(fs.existsSync(step.worktree_path)).toBe(true);
    }
  }
  const without = detail.steps.filter((step) => step.worktree_branch === null);
  for (const step of without) {
    expect(step.worktree_path).toBeNull();
  }
  // 时间线说了一声在哪儿干。
  const kinds = detail.events.map((event) => event.kind);
  expect(kinds).toContain("step_worktree_ready");
}

/**
 * WTM-3（只读）收场清树。
 * 任务已收场（完成 / 取消）且开过 Worktree：已合并、干净的树目录不在了（分支还在），
 * 时间线 worktrees_swept 写明清了几棵、留了几棵为什么。
 */
export async function worktreeSweptAfterSettle(ctx) {
  const taskId = await ctx.settledWorktreeTask();
  const detail = await readTask(ctx, taskId);
  const swept = detail.events.filter((event) => event.kind === "worktrees_swept");
  expect(swept.length).toBeGreaterThan(0);
  for (const step of detail.steps) {
    if (step.worktree_path === null) continue;
    const kept = fs.existsSync(step.worktree_path);
    // 留着的必须说清原因（脏 / 没合并）；清掉的目录不在。
    if (kept) expect(swept[0].text).toContain(step.worktree_branch);
  }
}

/**
 * 核对步骤（不写成自动用例，人工在开发实例上走）：
 * 1. 双实例占用：再开一个机枢进程用同一份用户目录 → 原实例指挥台顶部在 5 秒内出现「正被另一个机枢进程使用」；
 *    关掉第二个 → 20 秒内（心跳过期前若走了退出删除则立刻）提示消失、巡检恢复推进。
 * 2. 脏树附注：让一步在树里留下未提交改动后失败重试 → 执行者会话里那轮指令开头带
 *    「工作树里有上一次留下的没提交的改动」。
 * 3. 退出接管：任务执行中直接结束进程 → 重开 → 步骤自动重试接同一棵树（worktree_path 不变）。
 */
export const worktreeModeManualChecks = [
  "双实例占用提示出现与消失（指挥台顶部 data-archive-held）",
  "脏树重试的执行者指令带附注（看步骤会话的第一句）",
  "进程退出后重开：恢复复用同一棵树",
];
