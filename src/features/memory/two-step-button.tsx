/**
 * 两段式确认按钮——新页面零弹窗的确认形态（v0.10.0 需求1，用户裁决「不做弹窗」）。
 *
 * 第一次点击只把按钮切到确认态（变红 + 文案换成「再点一次…」），不执行任何动作；
 * 第二次点击才真正执行。约 4 秒没有第二次点击自动退回。替代 confirm 弹窗 /
 * 确认对话框：确认信息就在按钮上，焦点不离开、不被遮挡。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export const TWO_STEP_AUTO_DISARM_MS = 4000;

interface TwoStepButtonProps {
  /** 常态文案（如「删除」）。 */
  label: string;
  /** 确认态文案（如「再点一次确认删除」）。 */
  confirmLabel: string;
  onConfirm: () => void;
  variant?: "default" | "outline" | "ghost" | "secondary" | "link";
  size?: "xs" | "sm" | "default";
  icon?: ReactNode;
  disabled?: boolean;
  title?: string;
  className?: string;
  /** 值变化（如切换了选中条目）时自动退回常态。 */
  resetKey?: string | number;
  /** 自动退回的毫秒数。 */
  autoDisarmMs?: number;
}

export function TwoStepButton({
  label,
  confirmLabel,
  onConfirm,
  variant = "outline",
  size = "sm",
  icon,
  disabled = false,
  title,
  className,
  resetKey,
  autoDisarmMs = TWO_STEP_AUTO_DISARM_MS,
}: TwoStepButtonProps) {
  const [armed, setArmed] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onConfirmRef = useRef(onConfirm);
  onConfirmRef.current = onConfirm;

  const disarm = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setArmed(false);
  };

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);

  useEffect(() => {
    disarm();
  }, [resetKey, disabled]);

  const handleClick = () => {
    if (!armed) {
      setArmed(true);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setArmed(false);
      }, autoDisarmMs);
      return;
    }
    disarm();
    onConfirmRef.current();
  };

  return (
    <Button
      type="button"
      variant={armed ? "destructive" : variant}
      size={size}
      disabled={disabled}
      title={title ?? (armed ? confirmLabel : undefined)}
      data-armed={armed ? "true" : undefined}
      onClick={handleClick}
      className={cn(className)}
    >
      {icon}
      {armed ? confirmLabel : label}
    </Button>
  );
}
