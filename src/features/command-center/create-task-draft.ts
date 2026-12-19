/**
 * 新建任务表单的草稿（v0.10.0 需求2 装包后第八轮反馈第 4 条，用户：「填写表单新建的按钮不需要在会话下面保留，
 * 我切换上方tab的时候，如果是在新会话界面切换到，那么自然就进入看板的新任务界面」）。
 *
 * 没选任务时切页签，看板上的表单会被卸载（「会话」页签画的是新会话页）——打到一半的内容放在组件外面才不丢。
 * 放在模块级、只在这次运行里：表单每次改动写进来、再挂上时带出来；建成功（表单或发起页）/ 点「取消」就清，
 * 关软件就没。切页签、点任务行、离开指挥台再回来都还在。
 *
 * 只记人动过的：分派者 / 执行者 / 两个模型按规则带出来的默认值不记（记了的话，下次打开表单一看「已经有选的了」
 * 就不再跟「上次选的」——只是进过一次看板，表单就被定住了）。
 */
import type { ExecutorMode, Tier } from "./types";

export interface CreateTaskDraft {
  goal: string;
  acceptance: string;
  scope: string[];
  scopeExpanded: boolean;
  /** 人动过的审批档；null = 还没动（跟着设置走）。 */
  tier: Tier | null;
  /** 人亲手选的分派者 / 执行者；null = 没选过，下次打开按默认规则重新带。 */
  dispatcherAgentId: string | null;
  executorAgentId: string | null;
  /** 人动过的「自动执行」；null = 还没动。 */
  autoRun: boolean | null;
  /** 人动过的「Worktree 模式」（v0.10.2 需求16）；null = 还没动（不勾）。 */
  worktree: boolean | null;
  /** 人动过的执行者方式（v0.10.1 需求4）；null = 还没动（统一执行者）。 */
  executorMode: ExecutorMode | null;
  /** 人亲手选的模型（「服务商/模型名」）；空串 = 没选过（按规则带）。 */
  dispatcherModelValue: string;
  executorModelValue: string;
}

let draft: CreateTaskDraft | null = null;

/** 现在的草稿；清掉了 / 从没写过 → null。 */
export function readCreateTaskDraft(): CreateTaskDraft | null {
  return draft;
}

export function writeCreateTaskDraft(next: CreateTaskDraft): void {
  draft = next;
}

/** 建成功了、或者人点了取消：草稿不要了。 */
export function clearCreateTaskDraft(): void {
  draft = null;
}
