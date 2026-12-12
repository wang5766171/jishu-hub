import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Slot } from "radix-ui"

import { cn } from "@/lib/utils"

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 rounded-md text-sm font-medium whitespace-nowrap transition-all outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/90",
        destructive:
          "bg-destructive text-destructive-foreground hover:bg-destructive/90 focus-visible:ring-destructive/20 dark:bg-destructive/60 dark:focus-visible:ring-destructive/40",
        outline:
          "border border-l2 bg-background shadow-lift hover:bg-hover hover:text-foreground dark:bg-input/30",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary/80",
        ghost:
          "hover:bg-hover hover:text-foreground",
        link: "text-primary-ink underline-offset-4 hover:underline",
      },
      size: {
        // 高度走控件高度令牌（--control-h-*），密度三档对整套按钮一起生效：
        // 默认 = lg、sm = md；xs / lg 是按钮原有的 24 / 40px 两档（xs / xl），图标钮和同档文字钮一样高。
        default: "h-(--control-h-lg) px-4 py-2 has-[>svg]:px-3",
        xs: "h-(--control-h-xs) gap-1 rounded-md px-2 text-xs has-[>svg]:px-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-(--control-h-md) gap-1.5 rounded-md px-3 has-[>svg]:px-2.5",
        lg: "h-(--control-h-xl) rounded-md px-6 has-[>svg]:px-4",
        icon: "size-(--control-h-lg)",
        "icon-xs": "size-(--control-h-xs) rounded-md [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-(--control-h-md)",
        "icon-lg": "size-(--control-h-xl)",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot.Root : "button"

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
