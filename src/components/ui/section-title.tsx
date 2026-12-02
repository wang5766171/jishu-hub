import { cn } from "@/lib/utils";

/**
 * 设置页里一组设置的二级标题（用户 2026-12-03：「…属于二级标题，应该比正文文字大」）。
 * 16 像素加粗——比正文（14 像素）大一档，比页面标题（18 像素）小一档。外观页的「系统配色」「我的配色」「窗口」都用它。
 */
export function SectionTitle({ className, ...props }: React.ComponentProps<"h3">) {
  return <h3 className={cn("mb-3 text-base font-semibold text-foreground", className)} {...props} />;
}
