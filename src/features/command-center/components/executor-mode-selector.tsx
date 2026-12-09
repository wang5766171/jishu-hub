/**
 * 「执行者方式」二选一（v0.10.1 需求4「按步骤指定执行智能体」，决策清单 D2）：统一执行者（默认，和以前
 * 一样）/ 分步指定执行者。样子照审批档的竖排单选卡（`tier-selector.tsx`）：每档一行，圆点 + 名字 + 一句说明。
 *
 * 建任务时定下、建好后不改（E25）：要换方式就新建任务。
 */
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import type { ExecutorMode } from "../types";

export const EXECUTOR_MODE_ORDER: readonly ExecutorMode[] = ["unified", "per_step"];

const NAME_KEY: Record<ExecutorMode, string> = {
  unified: "commandCenter.stepExecutors.modeUnified",
  per_step: "commandCenter.stepExecutors.modePerStep",
};

const DESC_KEY: Record<ExecutorMode, string> = {
  unified: "commandCenter.stepExecutors.modeUnifiedHint",
  per_step: "commandCenter.stepExecutors.modePerStepHint",
};

export function ExecutorModeSelector({
  value,
  onChange,
  label,
  disabled = false,
}: {
  value: ExecutorMode;
  onChange: (mode: ExecutorMode) => void;
  /** 这一组控件的名字（无障碍）。 */
  label: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation();

  const moveTo = (from: ExecutorMode, delta: number) => {
    const index = EXECUTOR_MODE_ORDER.indexOf(from);
    const next = EXECUTOR_MODE_ORDER[(index + delta + EXECUTOR_MODE_ORDER.length) % EXECUTOR_MODE_ORDER.length];
    if (!next || next === from) return;
    onChange(next);
    // 焦点跟着选中的那一项走（未选中的不在 Tab 序列里）。
    const group = document.activeElement?.parentElement;
    group?.querySelector<HTMLElement>(`[data-executor-mode="${next}"]`)?.focus();
  };

  return (
    <div role="radiogroup" aria-label={label} data-create-executor-mode={value} className="grid grid-cols-1 gap-2">
      {EXECUTOR_MODE_ORDER.map((mode) => {
        const checked = mode === value;
        const name = t(NAME_KEY[mode]);
        const desc = t(DESC_KEY[mode]);
        return (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={name}
            title={desc}
            data-executor-mode={mode}
            tabIndex={checked ? 0 : -1}
            disabled={disabled}
            onClick={() => onChange(mode)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "ArrowUp") {
                e.preventDefault();
                moveTo(mode, e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1);
              }
            }}
            className={cn(
              "flex min-w-0 items-start gap-2.5 rounded-lg border px-3 py-2 text-left transition-fast",
              checked ? "border-l4 bg-active" : "border-l2 hover:bg-hover",
              disabled && "opacity-60",
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border",
                checked ? "border-primary" : "border-muted-foreground/40",
              )}
            >
              {checked && <span className="h-1.5 w-1.5 rounded-full bg-primary" />}
            </span>
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className={cn("text-sm font-medium", checked ? "text-foreground" : "text-muted-foreground")}>
                {name}
              </span>
              <span className="text-xs leading-snug text-muted-foreground">{desc}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
