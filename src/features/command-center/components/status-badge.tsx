/**
 * 状态徽标（v0.10.0 需求2）：任务 / 步骤状态的显示名与外观。
 * 文案走 i18n（键见 labels.ts）；配色只用主题变量。
 */
import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { ATTENTION_LABEL_KEY, STEP_STATUS_LABEL_KEY, TASK_STATUS_LABEL_KEY } from "../labels";
import type { Attention, StepStatus, TaskStatus } from "../types";
import { StepRunningPulse } from "./step-running-pulse";

type BadgeVariant = "default" | "secondary" | "destructive" | "outline";

const TASK_STATUS_VARIANT: Record<TaskStatus, BadgeVariant> = {
  pending: "outline",
  dispatching: "secondary",
  // 方案待确认：等人点「开始执行」，用主色突出。
  confirming: "default",
  active: "secondary",
  attention: "destructive",
  done: "outline",
  cancelled: "outline",
};

const TASK_STATUS_CLASS: Record<TaskStatus, string> = {
  pending: "text-muted-foreground",
  dispatching: "",
  confirming: "",
  active: "text-primary-ink",
  attention: "",
  done: "text-[var(--icon-success)]",
  cancelled: "text-muted-foreground",
};

export function TaskStatusBadge({ status, className }: { status: TaskStatus; className?: string }) {
  const { t } = useTranslation();
  return (
    <Badge variant={TASK_STATUS_VARIANT[status]} className={cn("shrink-0", TASK_STATUS_CLASS[status], className)}>
      {status === "dispatching" && <Loader2 className="animate-spin" aria-hidden />}
      {t(TASK_STATUS_LABEL_KEY[status] ?? "commandCenter.unknown.status")}
    </Badge>
  );
}

const STEP_STATUS_VARIANT: Record<StepStatus, BadgeVariant> = {
  queued: "outline",
  ready: "secondary",
  running: "default",
  completed: "outline",
  failed: "destructive",
  interrupted: "secondary",
  blocked: "outline",
  skipped: "outline",
  cancelled: "outline",
  // 已暂缓：安静的等待态（v0.10.2 需求15），配色同排队中。
  paused: "outline",
};

const STEP_STATUS_CLASS: Record<StepStatus, string> = {
  queued: "text-muted-foreground",
  ready: "",
  running: "",
  completed: "text-[var(--icon-success)]",
  failed: "",
  interrupted: "",
  blocked: "border-destructive/40 text-(--state-err-ink)",
  skipped: "text-muted-foreground",
  cancelled: "text-muted-foreground",
  paused: "text-muted-foreground",
};

export function StepStatusBadge({ status, className }: { status: StepStatus; className?: string }) {
  const { t } = useTranslation();
  return (
    <Badge variant={STEP_STATUS_VARIANT[status]} className={cn("shrink-0", STEP_STATUS_CLASS[status], className)}>
      {/* 进行中：呼吸点（需求25，三处同一套）+ 既有的旋转图标照旧；其它状态不加动效。 */}
      {status === "running" && (
        <>
          <StepRunningPulse className="bg-primary-foreground" />
          <Loader2 className="animate-spin" aria-hidden />
        </>
      )}
      {t(STEP_STATUS_LABEL_KEY[status] ?? "commandCenter.unknown.status")}
    </Badge>
  );
}

/** 注意标记（疑似卡住 / 受阻 / 失败 / 需你答复）；`none` 不渲染。 */
export function AttentionBadge({ attention, className }: { attention: Attention; className?: string }) {
  const { t } = useTranslation();
  if (attention === "none") return null;
  return (
    <Badge variant="outline" className={cn("shrink-0 border-destructive/40 text-(--state-err-ink)", className)}>
      {t(ATTENTION_LABEL_KEY[attention])}
    </Badge>
  );
}
