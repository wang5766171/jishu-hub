/**
 * 通用骨架基元（需求27 批次03 · 加载场景全面换骨架）。
 *
 * 批次01 的三件（session-skeleton.tsx）是会话消息区专用；这里补一组页面 / 区域级加载共用的
 * 基元：灰条 / 行 / 卡片 / 胶囊，全部复用现有 `Skeleton` 基元（主题中性灰 + `animate-pulse` 呼吸
 * 微光，颜色全走主题变量，深浅主题都看得清）；系统开了「减少动效」时由 index.css 的全站
 * prefers-reduced-motion 规则压停（同批次01 的约定，这里不另写关闭规则）。不新引依赖。
 *
 * 口径（决策清单 E(需求27)-2 / E(需求27)-6）：形状占位替代加载框、转圈图标与「加载中」文案；
 * 调用方自己分清「加载中」和「空」——基元只在读取中渲染，空态分支不经过这里。
 */
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/** 竖排灰条（文本块 / 段落占位）：条数与宽窄可配，宽度支持任意 Tailwind 宽度类。 */
export function SkeletonLines({
  lines = 3,
  widths = ["w-3/4", "w-full", "w-2/3"],
  className,
  barClassName,
  gapClass = "gap-2",
}: {
  lines?: number;
  widths?: string[];
  className?: string;
  barClassName?: string;
  gapClass?: string;
}) {
  return (
    <div data-skeleton-lines="" aria-hidden="true" className={cn("flex flex-col", gapClass, className)}>
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton key={i} className={cn("h-4 rounded-md", widths[i % widths.length], barClassName)} />
      ))}
    </div>
  );
}

/** 行组（列表 / 清单占位）：每行名称条 + 右侧短条，行数可配。 */
export function SkeletonRows({ rows = 4, className }: { rows?: number; className?: string }) {
  return (
    <div data-skeleton-rows="" aria-hidden="true" className={cn("flex flex-col gap-(--space-2)", className)}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} data-skeleton-row="" className="flex items-center justify-between gap-3 py-1">
          <Skeleton className="h-3.5 w-2/5 rounded-md" />
          <Skeleton className="h-3 w-14 rounded-md" />
        </div>
      ))}
    </div>
  );
}

/** 卡片网格（市场卡 / 已装卡占位）：每卡标题条 + 两行文 + 底部小条；网格类由调用方给（对齐真实网格）。 */
export function SkeletonCards({
  cards = 6,
  className,
  cardClassName,
  gridClass = "grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(240px,1fr))]",
}: {
  cards?: number;
  className?: string;
  cardClassName?: string;
  gridClass?: string;
}) {
  return (
    <div data-skeleton-cards="" aria-hidden="true" className={cn(gridClass, className)}>
      {Array.from({ length: cards }, (_, i) => (
        <div key={i} data-skeleton-card="" className={cn("flex flex-col gap-1.5 rounded-lg border border-l2 bg-background p-3", cardClassName)}>
          <Skeleton className="h-4 w-3/5 rounded-md" />
          <Skeleton className="h-3 w-full rounded-md" />
          <Skeleton className="h-3 w-4/5 rounded-md" />
          <Skeleton className="mt-1 h-5 w-16 rounded-md" />
        </div>
      ))}
    </div>
  );
}

/** 一排胶囊（模型候选 / 标签占位）：数量与宽窄可配。 */
export function SkeletonChips({ chips = 4, className }: { chips?: number; className?: string }) {
  return (
    <div data-skeleton-chips="" aria-hidden="true" className={cn("flex flex-wrap gap-1.5 py-1", className)}>
      {Array.from({ length: chips }, (_, i) => (
        <Skeleton key={i} className={cn("h-6 rounded-full", i % 2 === 0 ? "w-24" : "w-16")} />
      ))}
    </div>
  );
}
