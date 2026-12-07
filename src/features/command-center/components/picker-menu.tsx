/**
 * 「按钮 + 弹层」选择器（v0.10.0 公司实测反馈轮第 3 条，用户：「现在的智能体选择和模型选择的样式就是
 * 一个素的下拉框，需要增加样式，增加区分」）。样子与聊天页选模型一致：触发件是一个按钮，点开是浮层
 * 列表，选中的那一项前面有勾——不是浏览器原生的下拉。
 *
 * - 触发件左边是小标题（「智能体」/「模型」），右边是选中的那一项；`mono` 时值用等宽字体（模型名）；
 * - 不能选的项照常列出、写明原因，禁用；
 * - 没有候选时触发件显示 `emptyText`、不可点。
 *
 * 测试与场景包认这几个钩子：触发件 `data-picker` / `data-value`，候选项 `role="option"` / `data-option`。
 */
import { useId, useState, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export interface PickerOption {
  value: string;
  label: string;
  disabled?: boolean;
  /** 悬停提示；缺省是值本身。 */
  title?: string;
  /** 这一项左边的小图标（智能体的头像，和会话区选智能体一样）。 */
  icon?: ReactNode;
}

export interface PickerMenuProps {
  /** 触发件上的小标题，也是无障碍名字（「智能体」「模型」）。 */
  caption: string;
  picker: string;
  value: string;
  options: PickerOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  /** 没有候选时触发件上显示的话。 */
  emptyText: string;
  mono?: boolean;
  className?: string;
}

export function PickerMenu({
  caption,
  picker,
  value,
  options,
  onChange,
  disabled = false,
  emptyText,
  mono = false,
  className,
}: PickerMenuProps) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const current = options.find((option) => option.value === value) ?? null;
  const empty = options.length === 0;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-haspopup="listbox"
          aria-label={caption}
          aria-disabled={disabled || empty || undefined}
          data-picker={picker}
          data-value={value}
          data-state={open ? "open" : "closed"}
          disabled={disabled || empty}
          className={cn(
            "flex h-9 w-full min-w-0 items-center gap-2 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 dark:bg-input/30",
            open && "border-ring ring-[3px] ring-ring/50",
            className,
          )}
        >
          <span className="shrink-0 text-xs text-muted-foreground">{caption}</span>
          {current?.icon ? <span className="flex h-4 w-4 shrink-0 items-center justify-center">{current.icon}</span> : null}
          <span className={cn("min-w-0 flex-1 truncate text-left", mono ? "font-mono text-xs" : "text-foreground")}>
            {current?.label ?? (empty ? emptyText : value)}
          </span>
          <ChevronDown
            className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")}
          />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[var(--radix-popover-trigger-width)] min-w-[12rem] p-1.5">
        <div role="listbox" id={listId} aria-label={caption} className="max-h-64 overflow-y-auto">
          {options.map((option) => {
            const selected = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={selected}
                aria-disabled={option.disabled || undefined}
                disabled={option.disabled}
                data-option={option.value}
                title={option.title ?? option.value}
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                }}
                className={cn(
                  "flex min-h-(--row-h) w-full items-center gap-2 rounded-md px-2.5 text-left text-xs transition-fast hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent",
                  mono && "font-mono",
                  selected ? "font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                <span className="flex h-3 w-3 shrink-0 items-center justify-center">
                  {selected ? <Check className="h-3 w-3" /> : <span className="h-1.5 w-1.5 rounded-full bg-transparent" />}
                </span>
                {option.icon ? <span className="flex h-4 w-4 shrink-0 items-center justify-center">{option.icon}</span> : null}
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
