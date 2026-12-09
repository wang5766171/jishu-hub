/**
 * 输入框右下角的模型菜单（触发件 + 下拉）。常规会话页和指挥台的发起页共用；从 `chat-page.tsx` 原样搬出来
 * （v0.10.0：那个文件越过 2500 行，DEVELOP_READ「代码组织与文件规模约束」），行为没变。
 *
 * 「当前值」「选了之后做什么」都由外面给：常规会话页写回智能体的全局设置，发起页只当这一次发起的参数。
 * 这个下拉是自绘的浮层（不是弹层组件）：开没开的状态在外面，点外面关、按 Esc 关也由持有状态的那一层接
 * `useDismiss`（会话页在 chat-page.tsx 里接了），这里只管长什么样。
 */
import { ChevronDown, Cpu } from "lucide-react";
import { cn } from "@/lib/utils";
import { COMPOSER_CHIP_HEIGHT_CLASS, COMPOSER_CHIP_ICON_ONLY_CLASS } from "./composer-chip";

export function ModelPickerMenu({
  options,
  value,
  label,
  ariaLabel,
  open,
  onOpenChange,
  onSelect,
}: {
  options: ReadonlyArray<{ value: string; label: string }>;
  /** 当前选中的值（「服务商/模型名」）；没有选就是空。 */
  value: string | null | undefined;
  /** 触发件上显示的文字（当前模型的显示名）。 */
  label: string;
  ariaLabel: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 人选了一项：下拉先收起，再交给外面。 */
  onSelect: (value: string) => void;
}) {
  return (
    <>
      <button
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        title={label}
        data-model-trigger=""
        onClick={() => onOpenChange(!open)}
        className={cn(
          "inline-flex max-w-[11rem] items-center gap-1.5 rounded-md text-xs font-mono text-muted-foreground transition-fast hover:bg-hover hover:text-foreground",
          COMPOSER_CHIP_HEIGHT_CLASS,
          COMPOSER_CHIP_ICON_ONLY_CLASS,
          open && "bg-active text-foreground",
        )}
      >
        <Cpu className="hidden h-3.5 w-3.5 @max-[559px]:inline-flex" />
        <span className="min-w-0 truncate @max-[559px]:hidden">{label}</span>
        {/* 窄容器下只剩图标：箭头也收掉，胶囊才是正方 */}
        <ChevronDown
          className={cn(
            "h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform @max-[559px]:hidden",
            open && "rotate-180",
          )}
        />
      </button>
      {open && (
        // 飘着的弹层用「突出」那一档（E121）：描边 l3、突出投影、浮层材质
        <div
          className="absolute bottom-full right-0 mb-1 z-50 max-h-64 w-[230px] overflow-y-auto rounded-lg border border-l3 bg-popover/95 p-2 shadow-prominent backdrop-menu"
          data-model-menu=""
        >
          {options.map((option) => {
            const selected = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                title={option.value}
                onClick={() => {
                  onOpenChange(false);
                  onSelect(option.value);
                }}
                className={cn(
                  "flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs font-mono transition-fast hover:bg-hover",
                  selected ? "font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", selected ? "bg-primary" : "bg-transparent")} />
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}
