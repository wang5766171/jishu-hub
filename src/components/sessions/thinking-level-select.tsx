// v0.7.4 需求1 A7：thinking 档位选择器（模型选择器/水位圆环同一控制区）。
// 选项来自 adapter 声明（AgentStatus.thinking_levels）。显示值由 v0.10.0 需求6-A 起
// 按会话记（use-session-thinking-level）：会话内事件回传的生效值 → 后端读回的
// （没生效的选择 / 会话记录里最后一次变更）→ 「默认」。切换作用于当前会话；
// v0.10.3 需求23 起新对话页的「默认」换成了继承的最近一次选择（后端给），
// 「默认」只在从没选过档位时出现（= 模型自己的缺省档）。

import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDismiss } from "@/hooks/use-dismiss";
import { Brain, Check, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { COMPOSER_CHIP_HEIGHT_CLASS, COMPOSER_CHIP_ICON_ONLY_CLASS } from "./composer-chip";

const LEVEL_LABEL_KEYS: Record<string, string> = {
  off: "sessions.thinkingLevel.off",
  minimal: "sessions.thinkingLevel.minimal",
  low: "sessions.thinkingLevel.low",
  medium: "sessions.thinkingLevel.medium",
  high: "sessions.thinkingLevel.high",
  xhigh: "sessions.thinkingLevel.xhigh",
  max: "sessions.thinkingLevel.max",
};

export function thinkingLevelLabel(t: (k: string) => string, level: string): string {
  const key = LEVEL_LABEL_KEYS[level];
  return key ? t(key) : level;
}

export function ThinkingLevelSelect({
  levels,
  value,
  onChange,
}: {
  levels: string[];
  /** 当前会话的档位（事件回传 / 用户刚选的 / 后端读回的）；null = 「默认」 */
  value: string | null;
  onChange: (level: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // 点外面关、按 Esc 关（v0.10.1 需求1 A2-2）
  useDismiss(rootRef, open, () => setOpen(false));

  if (levels.length === 0) return null;
  // 值可能来自会话记录（上一个模型的档位）而不在当前模型支持列表——
  // 如实显示该值；Pi 会在下一轮就近收敛并经事件回传更新。
  const current = value ?? null;

  return (
    <div ref={rootRef} className="relative inline-flex shrink-0">
      <button
        type="button"
        aria-label={t("sessions.thinkingLevel.title")}
        aria-haspopup="menu"
        aria-expanded={open}
        title={t("sessions.thinkingLevel.hint")}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "inline-flex items-center gap-1 rounded-md text-xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground",
          COMPOSER_CHIP_HEIGHT_CLASS,
          COMPOSER_CHIP_ICON_ONLY_CLASS,
          open && "bg-active text-foreground",
          current === null && "opacity-70",
        )}
      >
        <Brain className="h-3.5 w-3.5" />
        {/* v0.8.0 需求4 补充：窄容器（输入行 <560px）下隐藏文字标签，仅留
            脑图标；@container 由 ChatInput 底部行声明。 */}
        <span className="@max-[559px]:hidden">{current ? thinkingLevelLabel(t, current) : t("sessions.thinkingLevel.unset")}</span>
        <ChevronDown className={cn("h-3 w-3 shrink-0 transition-transform @max-[559px]:hidden", open && "rotate-180")} />
      </button>
      {open && (
        // 飘着的弹层用「突出」那一档（E121）：描边 l3、突出投影、浮层材质——和模型菜单、别的弹层同一个写法
        <div className="absolute bottom-full right-0 mb-1 z-50 w-40 rounded-lg border border-l3 bg-popover/95 p-1 shadow-prominent backdrop-menu">
          {levels.map((level) => (
            <button
              key={level}
              type="button"
              className={cn(
                "flex w-full items-center justify-between rounded px-2 py-1.5 text-left text-xs",
                level === current ? "bg-primary/10 text-primary-ink" : "hover:bg-hover",
              )}
              onClick={() => {
                onChange(level);
                setOpen(false);
              }}
            >
              {thinkingLevelLabel(t, level)}
              {level === current && <Check className="h-3 w-3" />}
            </button>
          ))}
          <p className="px-2 py-1 text-2xs leading-snug text-muted-foreground/70">
            {t("sessions.thinkingLevel.clampHint")}
          </p>
        </div>
      )}
    </div>
  );
}
