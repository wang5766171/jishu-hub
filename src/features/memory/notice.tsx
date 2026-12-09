/**
 * 页面内提示条——新页面零弹窗的「提示 / 警告」形态。
 *
 * 四种语气都用主题变量配色（不在组件里写死色板）。警告色是本功能自带的随主题
 * 切换的语义变量（见 ./memory.css），通过两个类引用；其余三种走现成的主题工具类。
 * role：提示 / 成功用 status（读屏器轻播报），警告 / 错误用 alert。
 */
import type { ReactNode } from "react";
import { CheckCircle2, CircleAlert, Info, TriangleAlert, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import "./memory.css";

export type NoticeTone = "info" | "success" | "warning" | "error";

interface InlineNoticeProps {
  tone: NoticeTone;
  /** 主文案。 */
  children: ReactNode;
  /** 次要说明（换行显示）。 */
  detail?: ReactNode;
  /** 给了就可以关掉。 */
  onDismiss?: () => void;
  /** 右侧的动作（「重试」这一类），排在关闭钮前面。 */
  action?: ReactNode;
  className?: string;
  "data-testid"?: string;
}

const TONE_CLASS: Record<NoticeTone, { box: string; icon: string }> = {
  info: { box: "border-l2 bg-fill", icon: "text-muted-foreground" },
  success: { box: "border-l2 bg-fill", icon: "text-[var(--icon-success)]" },
  warning: { box: "memory-notice-warning", icon: "memory-notice-warning-icon" },
  error: { box: "border-destructive/30 bg-destructive/10", icon: "text-(--state-err-ink)" },
};

const TONE_ICON: Record<NoticeTone, typeof Info> = {
  info: Info,
  success: CheckCircle2,
  warning: TriangleAlert,
  error: CircleAlert,
};

export function InlineNotice({
  tone, children, detail, onDismiss, action, className, "data-testid": testId,
}: InlineNoticeProps) {
  const { t } = useTranslation();
  const Icon = TONE_ICON[tone];
  return (
    <div
      role={tone === "error" || tone === "warning" ? "alert" : "status"}
      data-notice={tone}
      data-testid={testId}
      className={cn("flex items-start gap-2 rounded-md border px-3 py-2 text-xs", TONE_CLASS[tone].box, className)}
    >
      <Icon className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", TONE_CLASS[tone].icon)} />
      <div className="min-w-0 flex-1 break-words">
        <div>{children}</div>
        {detail ? <div className="mt-0.5 text-muted-foreground">{detail}</div> : null}
      </div>
      {action ? <div className="flex shrink-0 items-center self-center">{action}</div> : null}
      {onDismiss ? (
        <button
          type="button"
          onClick={onDismiss}
          aria-label={t("common.close")}
          className="shrink-0 rounded p-0.5 text-muted-foreground transition-fast hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      ) : null}
    </div>
  );
}

interface WarningBarProps {
  children: ReactNode;
  detail?: ReactNode;
  onDismiss?: () => void;
  className?: string;
  "data-testid"?: string;
}

/** 黄色警告条：不阻断操作，只提醒。 */
export function WarningBar({ children, detail, onDismiss, className, "data-testid": testId }: WarningBarProps) {
  return (
    <InlineNotice tone="warning" detail={detail} onDismiss={onDismiss} className={className} data-testid={testId}>
      {children}
    </InlineNotice>
  );
}
