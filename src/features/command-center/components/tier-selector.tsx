/**
 * 审批档选择器（v0.10.0 需求2）：全托管 / 智能审核 / 人工审核，三选一。
 * 任务详情与新建任务表单共用；每档带一句说明（取自三档审批的定义）。
 * 键盘：左右 / 上下方向键在档位间移动（单选组的惯例）。
 *
 * 排法（v0.10.0 用户实测反馈轮）：默认三档横排；放在窄栏里时用 `stacked` 竖排——
 * 每档一行（圆点 + 名字 + 说明），说明不被挤成一条窄带。
 */
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { TIER_DESC_KEY, TIER_LABEL_KEY, TIER_ORDER } from "../labels";
import type { Tier } from "../types";

export interface TierSelectorProps {
  value: Tier;
  onChange: (tier: Tier) => void;
  /** 这一组控件的名字（无障碍）。 */
  label: string;
  disabled?: boolean;
  /** 竖排（放在窄栏里时）；缺省横排。 */
  stacked?: boolean;
}

export function TierSelector({ value, onChange, label, disabled = false, stacked = false }: TierSelectorProps) {
  const { t } = useTranslation();

  const moveTo = (from: Tier, delta: number) => {
    const index = TIER_ORDER.indexOf(from);
    const next = TIER_ORDER[(index + delta + TIER_ORDER.length) % TIER_ORDER.length];
    if (!next || next === from) return;
    onChange(next);
    // 焦点跟着选中的档位走（未选中的档位不在 Tab 序列里）。
    const group = document.activeElement?.parentElement;
    const target = group?.querySelector<HTMLElement>(`[data-tier="${next}"]`);
    target?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label={label}
      data-tier-layout={stacked ? "stacked" : "row"}
      className={cn("grid gap-2", stacked ? "grid-cols-1" : "grid-cols-3")}
    >
      {TIER_ORDER.map((tier) => {
        const checked = tier === value;
        const name = t(TIER_LABEL_KEY[tier]);
        const desc = t(TIER_DESC_KEY[tier]);
        const title = (
          <span className={cn("text-sm font-medium", checked ? "text-foreground" : "text-muted-foreground")}>
            {name}
          </span>
        );
        const hint = <span className="text-xs leading-snug text-muted-foreground">{desc}</span>;
        return (
          <button
            key={tier}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={name}
            title={desc}
            data-tier={tier}
            tabIndex={checked ? 0 : -1}
            disabled={disabled}
            onClick={() => onChange(tier)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                e.preventDefault();
                moveTo(tier, 1);
              } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                e.preventDefault();
                moveTo(tier, -1);
              }
            }}
            className={cn(
              "flex min-w-0 rounded-lg border px-3 py-2 text-left transition-fast",
              stacked ? "items-start gap-2.5" : "flex-col gap-0.5",
              checked ? "border-primary bg-accent" : "border-border hover:bg-accent/50",
              disabled && "opacity-60",
            )}
          >
            {stacked && (
              <span
                aria-hidden="true"
                className={cn(
                  "mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border",
                  checked ? "border-primary" : "border-muted-foreground/40",
                )}
              >
                {checked && <span className="h-1.5 w-1.5 rounded-full bg-primary" />}
              </span>
            )}
            {stacked ? (
              <span className="flex min-w-0 flex-col gap-0.5">
                {title}
                {hint}
              </span>
            ) : (
              <>
                {title}
                {hint}
              </>
            )}
          </button>
        );
      })}
    </div>
  );
}
