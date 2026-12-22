import * as React from "react"
import { ContextMenu as ContextMenuPrimitive } from "radix-ui"
import { ChevronRight, HelpCircle } from "lucide-react"
import { useTranslation } from "react-i18next"
import { cn } from "@/lib/utils"

function ContextMenu({ ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Root>) {
  return <ContextMenuPrimitive.Root {...props} />
}

function ContextMenuTrigger({ ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Trigger>) {
  return <ContextMenuPrimitive.Trigger {...props} />
}

function ContextMenuContent({ className, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Content>) {
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.Content
        className={cn(
          "z-50 min-w-[8rem] overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md animate-in fade-in-80 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
          className
        )}
        {...props}
      />
    </ContextMenuPrimitive.Portal>
  )
}

function ContextMenuItem({ className, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Item>) {
  return (
    <ContextMenuPrimitive.Item
      className={cn(
        "relative flex cursor-default select-none items-center rounded-sm px-2 py-1.5 text-sm outline-none transition-colors focus:bg-active focus:text-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
        className
      )}
      {...props}
    />
  )
}

function ContextMenuSeparator({ className, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Separator>) {
  return (
    <ContextMenuPrimitive.Separator
      className={cn("-mx-1 my-1 h-px bg-border", className)}
      {...props}
    />
  )
}

/**
 * 子菜单（v0.10.3 需求19：右键「加入分组」▸ 列已有的分组 + 新建分组）。同一套共用件的写法：
 * 触发项、内容与项的样式与一层的菜单完全一致，长得不出戏。子内容要跟主菜单同层弹层
 * （Portal + sideOffset 4，避免被弹层根裁剪）；碰撞检测跟随主菜单的弹层容器。
 */
function ContextMenuSub({ ...props }: React.ComponentProps<typeof ContextMenuPrimitive.Sub>) {
  return <ContextMenuPrimitive.Sub {...props} />
}

function ContextMenuSubTrigger({ className, children, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.SubTrigger>) {
  return (
    <ContextMenuPrimitive.SubTrigger
      className={cn(
        "relative flex cursor-default select-none items-center rounded-sm px-2 py-1.5 text-sm outline-none transition-colors focus:bg-active focus:text-foreground data-[state=open]:bg-active",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRight className="ml-auto h-3.5 w-3.5" />
    </ContextMenuPrimitive.SubTrigger>
  )
}

function ContextMenuSubContent({ className, ...props }: React.ComponentProps<typeof ContextMenuPrimitive.SubContent>) {
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.SubContent
        className={cn(
          "z-50 min-w-[8rem] overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md animate-in fade-in-80 data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
          className,
        )}
        {...props}
      />
    </ContextMenuPrimitive.Portal>
  )
}

/**
 * 菜单项的说明（「这一项为什么不能点」「点了会怎样」）：标签后面一个小问号，点一下在菜单里展开说明，再点收起。
 * 说明不直接写在项上——一长串字挤在标签后面难看；也不靠悬浮——灰掉的项收不到悬浮，触屏也没有悬浮。
 * 它自己是一个按钮：点它不会选中这一项，也不会把菜单关掉。
 *
 * 放它的那一项不能用 `disabled`（禁用的项整项收不到点击，问号也点不到）：用 `aria-disabled` 表示不能点、
 * 自己补上灰掉的样子，在 `onSelect` 里把选中挡回去。放它的项要能换行（`flex-wrap`），说明才落到标签下面一行。
 */
function ContextMenuHelp({ text, className }: { text: string; className?: string }) {
  const { t } = useTranslation()
  const [open, setOpen] = React.useState(false)
  return (
    <>
      <button
        type="button"
        title={t("common.help")}
        aria-label={t("common.help")}
        aria-expanded={open}
        onClick={(event) => {
          event.stopPropagation()
          setOpen((value) => !value)
        }}
        className={cn("inline-flex shrink-0 items-center text-muted-foreground transition-colors hover:text-foreground", className)}
      >
        <HelpCircle className="h-3.5 w-3.5" />
      </button>
      {open && (
        <span className="basis-full text-2xs font-normal leading-relaxed text-muted-foreground">
          {text}
        </span>
      )}
    </>
  )
}

export { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuHelp, ContextMenuSub, ContextMenuSubTrigger, ContextMenuSubContent }
