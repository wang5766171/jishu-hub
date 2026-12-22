import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * 区块标题行（v0.10.3 需求17）：左边区块标题，这一组的主操作**紧跟在标题右边**——
 * 不再两端对齐，行尾不再放东西。窗口再宽，操作也挨着标题，一眼看得出它管这一组。
 *
 * 规矩（确认74）：主操作（新增、添加、导入这一类）紧跟标题；页级操作（保存 / 测试 / 返回，
 * v0.8.0 需求9 定的）不从这里走——它们留在页头行右边，只受内容区限宽约束。
 * 再手写「标题 + 两端对齐 + 操作」的行会被守卫报红（scripts/guard/checks/section-row-alignment.mjs）。
 *
 * 样式：行自带 mb-3（和原来 SectionTitle 的默认间距同档）；标题块 min-w-0 防溢出；
 * 多个操作之间 gap-2（和现有页头按钮组同档）。多行标题块（页头描述）用 align="start"，
 * 按钮和标题首行对齐；单行标题用默认的垂直居中。
 */
export function SectionHeaderRow({
  heading,
  actions,
  align = "center",
  className,
  ...props
}: {
  /** 区块标题（一般放 SectionTitle；页头行放 h2 + 描述块）。
   *  不叫 title：那是 HTML 的悬浮提示属性，会把这一块当成提示文字。 */
  heading: ReactNode;
  /** 这一组的主操作（新增、添加、导入这一类；可多个，紧跟标题）。 */
  actions?: ReactNode;
  /** 操作和标题的垂直对齐：默认 center（单行标题）；多行标题块传 start。 */
  align?: "start" | "center";
} & Omit<React.ComponentProps<"div">, "title">) {
  return (
    <div
      data-section-header-row=""
      className={cn("mb-3 flex items-center gap-3", align === "start" && "items-start", className)}
      {...props}
    >
      <div className="min-w-0">{heading}</div>
      {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
    </div>
  );
}
