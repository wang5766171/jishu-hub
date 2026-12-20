/**
 * 进入指挥台的落点（v0.10.0 评审 R4 ②；v0.10.0 公司实测反馈轮第 11 条修订，用户裁决「甲」）。
 *
 * 左栏入口与会话页任务面板空态里的「打开指挥台」共用这一条：
 * 1. 有需要你处理的任务 → 带着第一个的 id 打开（页面会选中它）；
 * 2. 没有 → 上次在指挥台里停的地方（这次运行内记得）：看过某个任务就落回它；停在新建任务页
 *    离开的，落回新建任务页；
 * 3. 这次运行还哪儿都没停过 → 不带任务打开，页面在任务清单到了之后自己落在最近有动静的那个任务上
 *    （`pickMostRecentTask`）。
 * 问不到（命令失败）按「没有需要你处理的」处理，不因为一次失败的查询把人挡在门外。
 */
import { devLog } from "@/lib/dev-log";
import { lastViewedTask, leftOnNewTask, openCommandCenter } from "@/lib/command-center-nav";
import { getCommandCenterAttentionTasks } from "./api";

export async function openCommandCenterAtAttention(): Promise<void> {
  let first: string | undefined;
  try {
    const ids = await getCommandCenterAttentionTasks();
    first = Array.isArray(ids) ? ids.find((id) => typeof id === "string" && id !== "") : undefined;
  } catch (e) {
    devLog("ipc", "[command-center] attention_tasks failed", { error: String(e) });
  }
  const viewed = lastViewedTask();
  openCommandCenter(first ?? viewed ?? undefined, undefined, first === undefined && viewed === null && leftOnNewTask());
}
