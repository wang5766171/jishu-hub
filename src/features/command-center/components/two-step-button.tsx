/**
 * 两段式按钮（v0.10.0 需求2）：不可逆 / 破坏性的动作用它代替确认弹窗。
 *
 * 第一次点击只进入待确认态（按钮变成危险样式，文字换成「再点一次确认」），
 * 第二次点击才真正执行；约 4 秒没有第二次点击自动退回原样。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** 待确认态多久自动解除（毫秒）。 */
export const TWO_STEP_ARMED_MS = 4000;

export interface TwoStepButtonProps {
  /** 正常态显示的文字（动作名）。 */
  label: string;
  /** 第二次点击时执行。 */
  onConfirm: () => void;
  /** 待确认态显示的文字；缺省为「再点一次确认」。 */
  armedLabel?: string;
  disabled?: boolean;
  size?: "xs" | "sm";
  /** 正常态的外观；待确认态一律是危险样式。 */
  variant?: "outline" | "ghost" | "secondary";
  icon?: ReactNode;
  title?: string;
  className?: string;
}

export function TwoStepButton({
  label,
  onConfirm,
  armedLabel,
  disabled = false,
  size = "sm",
  variant = "outline",
  icon,
  title,
  className,
}: TwoStepButtonProps) {
  const { t } = useTranslation();
  const [armed, setArmed] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const disarm = () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
    setArmed(false);
  };

  // 卸载时清掉定时器。
  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);

  // 按钮变成不可用时待确认态没有意义：退回原样。
  useEffect(() => {
    if (disabled) disarm();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled]);

  const handleClick = () => {
    if (armed) {
      disarm();
      onConfirm();
      return;
    }
    setArmed(true);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setArmed(false);
    }, TWO_STEP_ARMED_MS);
  };

  return (
    <Button
      type="button"
      variant={armed ? "destructive" : variant}
      size={size}
      className={cn(className)}
      disabled={disabled}
      title={title}
      aria-live="polite"
      onClick={handleClick}
    >
      {icon}
      {armed ? (armedLabel ?? t("commandCenter.confirmAgain")) : label}
    </Button>
  );
}
