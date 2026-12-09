import { memo } from "react";
import { cn } from "@/lib/utils";
import type { ToolStatus } from "../view-model/tool-status";

/**
 * 工具卡和「已工作」那一行表头上的状态点（v0.10.1 需求1 B2-4，紧凑工作台）：状态色只上在这个点上，
 * 不再给表头铺底色。纯装饰（读屏不读它）——状态的文字在右边那个徽标里，汇总行里是那句读屏文字。
 *
 * 住在内核里（v0.10.1 评审 P1）：轮组视图要用它，页面目录的工具卡也要用它——放在内核，两头都是上层
 * 依赖下层。页面目录那条老路径（components/observability/tool-call-card/status-dot.tsx）留着一行再导出。
 */
const DOT_CLASS: Record<ToolStatus, string> = {
  pending: "bg-[var(--tool-pending)]",
  running: "bg-[var(--tool-running)] animate-pulse",
  success: "bg-[var(--tool-success)]",
  error: "bg-[var(--tool-error)]",
  aborted: "bg-[var(--tool-aborted)]",
};

/** 几次调用合起来算一个状态：有失败就是失败，没失败还在跑就是在跑，都停了就是完成（都中止则中止）。 */
export function overallStatus(statuses: readonly ToolStatus[]): ToolStatus {
  if (statuses.includes("error")) return "error";
  if (statuses.some((s) => s === "running" || s === "pending")) return "running";
  if (statuses.length > 0 && statuses.every((s) => s === "aborted")) return "aborted";
  return "success";
}

export const ToolStatusDot = memo(function ToolStatusDot({ status }: { status: ToolStatus }) {
  return <span data-tool-status-dot={status} aria-hidden="true" className={cn("inline-block h-1.5 w-1.5 shrink-0 rounded-full", DOT_CLASS[status])} />;
});
