import { HelpCircle } from "lucide-react";
import { Popover as PopoverPrimitive } from "radix-ui";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";

/**
 * 轻量问号提示（v0.8.0 需求10）：适配高 z 序弹出的卡片（水位环弹层 z-[90]）里的帮助说明——内容经 Portal
 * 挂载并置于 z-[200]，不会被宿主卡片遮挡。
 *
 * 住在能力基座里（v0.10.1 评审 P1）：用它的有两处——内建插件的用量面板和页面目录里的水位环。内建插件不引用
 * 页面目录（DEVELOP_READ §8.1），而页面目录可以引用内核，所以放在这一头。只依赖 React 和第三方库（Radix），
 * 不经页面目录的基础件（`components/ui/popover`）：面这一串类名和那一处是同一个写法，改其中一处时另一处要跟着改。
 */
export function HelpHint({ content, className }: { content: string; className?: string }) {
  const { t } = useTranslation();
  return (
    <PopoverPrimitive.Root>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          aria-label={t("common.help")}
          onClick={(e) => e.stopPropagation()}
          className={cn(
            "ml-0.5 inline-flex items-center text-muted-foreground/60 transition-colors hover:text-foreground",
            className,
          )}
        >
          <HelpCircle className="h-3 w-3" />
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          side="top"
          align="start"
          sideOffset={4}
          className="z-[200] w-72 origin-(--radix-popover-content-transform-origin) rounded-md border bg-popover p-2.5 text-2xs leading-relaxed text-popover-foreground shadow-md outline-hidden data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95"
        >
          {content}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
