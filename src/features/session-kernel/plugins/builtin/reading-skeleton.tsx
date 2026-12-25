/**
 * 内建插件自己的读取骨架内容件（需求27 批次03 · 加载场景全面换骨架）。
 *
 * 依赖方向守卫（layer-direction）要求内建插件不引用页面件目录（components / pages / 别的特性
 * 目录）——产物中心、产物预览、用量面板的读取期骨架按守卫的指引落在本插件目录里。形状与全站
 * Skeleton 基元一致（主题中性灰 + animate-pulse 呼吸微光，颜色走主题变量，深浅主题都看得清；
 * reduced-motion 由 index.css 全站规则压停），不是第二套骨架体系，只是同一形状在本目录的落点。
 */
import { cn } from "@/lib/utils";

/** 骨架条：与 components/ui/skeleton 的基元同形状（中性填充底色，登记见 ui-tokens 的骨架屏底色）。 */
function Bar({ className }: { className?: string }) {
  return <div data-slot="skeleton" className={cn("animate-pulse rounded-md bg-accent", className)} />;
}

/** 竖排灰条（文本块占位）：条数与宽窄可配。 */
export function SkeletonLines({
  lines = 3,
  widths = ["w-3/4", "w-full", "w-2/3"],
  className,
  gapClass = "gap-2",
}: {
  lines?: number;
  widths?: string[];
  className?: string;
  gapClass?: string;
}) {
  return (
    <div data-skeleton-lines="" aria-hidden="true" className={cn("flex flex-col", gapClass, className)}>
      {Array.from({ length: lines }, (_, i) => (
        <Bar key={i} className={cn("h-4 rounded-md", widths[i % widths.length])} />
      ))}
    </div>
  );
}

/** 行组（清单占位）：每行名称条 + 右侧短条，行数可配。 */
export function SkeletonRows({ rows = 3, className }: { rows?: number; className?: string }) {
  return (
    <div data-skeleton-rows="" aria-hidden="true" className={cn("flex flex-col gap-(--space-2)", className)}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} data-skeleton-row="" className="flex items-center justify-between gap-3 py-1">
          <Bar className="h-3.5 w-2/5 rounded-md" />
          <Bar className="h-3 w-14 rounded-md" />
        </div>
      ))}
    </div>
  );
}

/** 单条小骨架（行内小占位）。 */
export function SkeletonBar({ className }: { className?: string }) {
  return <Bar className={className} />;
}
