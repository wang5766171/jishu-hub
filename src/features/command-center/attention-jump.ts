/**
 * 入口跳转（v0.10.0 评审 R4 ②）：打开指挥台并落到第一个需要你处理的任务。
 *
 * 标题栏与侧栏的两个入口共用这一条：先问「哪些任务需要你处理」，有就带着
 * 第一个的 id 打开（页面会选中它），没有、或问不到，就不带任务打开——保持
 * 上次的选中，不因为一次失败的查询把人挡在门外。
 */
import { devLog } from "@/lib/dev-log";
import { openCommandCenter } from "@/lib/command-center-nav";
import { getCommandCenterAttentionTasks } from "./api";

export async function openCommandCenterAtAttention(): Promise<void> {
  let first: string | undefined;
  try {
    const ids = await getCommandCenterAttentionTasks();
    first = Array.isArray(ids) ? ids.find((id) => typeof id === "string" && id !== "") : undefined;
  } catch (e) {
    devLog("ipc", "[command-center] attention_tasks failed", { error: String(e) });
  }
  openCommandCenter(first);
}
