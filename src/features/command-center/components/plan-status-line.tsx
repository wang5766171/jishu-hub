/**
 * 会话页签里的那一行状态（v0.10.1 需求4 L3 / L4）：出方案这一轮没拿到方案时，写明是第几次、正在重试；
 * 或者放弃之后等人处理。那一轮余下的文字不再以普通回答的样子流进会话（事件门拦着），人看的是这一行。
 *
 * 内容照任务时间线写（后端那一句：等了多久 / 是不是你点的停止），不靠前端计时——状态由引擎事件驱动。
 * 浮在会话页顶上，不挤占它（和动作出错时的提示同一个位置）。
 */
import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PlanStatus } from "../executor-mode";

export function PlanStatusLine({ status }: { status: PlanStatus }) {
  const { t } = useTranslation();
  const retrying = status.kind === "retrying";
  return (
    <div
      role="status"
      data-plan-status={status.kind}
      className="pointer-events-auto flex max-w-full items-start gap-2 rounded-lg border border-l2 bg-card px-3 py-2 text-xs shadow-lift"
    >
      {retrying && <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden />}
      <span className="min-w-0 break-words text-foreground/90" data-plan-status-text="">
        {status.text || t("commandCenter.stepExecutors.planStatusFallback")}
      </span>
    </div>
  );
}
