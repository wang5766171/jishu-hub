/**
 * 任务详情对位骨架（需求27 批次03：指挥台详情区的加载期占位，替代批次01 时的通用 4 条灰条）。
 *
 * 形状按任务详情真实布局对位（task-detail.tsx 看板模式）：表头动作行 → 要做成什么 / 验收卡 →
 * 步骤行组 → 时间线块，右栏设置卡；内容列与看板同一条宽度规则（居中、最宽
 * `--message-content-max-width`、列内左右各 16）。读取期 / 发起收尾期共用这一份——内容到位后
 * 原位替换，不跳版。骨架观感口径沿用 E119（Skeleton 基元、主题变量、reduced-motion 全站规则）。
 */
import { Skeleton } from "@/components/ui/skeleton";

/** 步骤行：标题条 + 副行（对齐任务步骤卡：左侧状态位缩进 + 标题 + 一行副文）。 */
function StepSkeletonRow() {
  return (
    <div data-skeleton-step-row="" className="flex items-start gap-3 rounded-lg border border-l2 p-3">
      <Skeleton className="mt-0.5 h-4 w-4 shrink-0 rounded-full" />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <Skeleton className="h-3.5 w-1/2 rounded-md" />
        <Skeleton className="h-3 w-1/4 rounded-md" />
      </div>
    </div>
  );
}

export function TaskDetailSkeleton() {
  return (
    <div
      data-task-detail-skeleton=""
      aria-busy="true"
      className="h-full overflow-hidden py-4 [scrollbar-gutter:stable]"
    >
      <div className="mx-auto flex w-full max-w-[var(--message-content-max-width)] flex-col gap-4 px-4" data-board-column="">
        {/* 表头动作行（真实页头是右对齐的动作钮组） */}
        <div className="flex items-center justify-end gap-2" aria-hidden="true">
          <Skeleton className="h-6 w-16 rounded-md" />
          <Skeleton className="h-6 w-16 rounded-md" />
        </div>
        <div className="grid grid-cols-1 gap-4" aria-hidden="true">
          {/* 左栏主体：要做成什么 / 验收卡 → 步骤行组 → 时间线块 */}
          <div className="flex min-w-0 flex-col gap-4">
            <div className="flex flex-col gap-3 rounded-lg border border-l2 bg-card p-4" data-skeleton-plan-card="">
              <Skeleton className="h-4 w-24 rounded-md" />
              <Skeleton className="h-3.5 w-5/6 rounded-md" />
              <Skeleton className="h-3.5 w-2/3 rounded-md" />
              <Skeleton className="mt-1 h-4 w-24 rounded-md" />
              <Skeleton className="h-3 w-3/5 rounded-md" />
            </div>
            <div className="flex flex-col gap-2" data-skeleton-steps="">
              <Skeleton className="h-4 w-16 rounded-md" />
              <StepSkeletonRow />
              <StepSkeletonRow />
              <StepSkeletonRow />
            </div>
            <div className="flex flex-col gap-2" data-skeleton-timeline="">
              <Skeleton className="h-4 w-16 rounded-md" />
              {[0, 1, 2].map((i) => (
                <div key={i} className="flex items-center gap-3 py-1 pl-1">
                  <Skeleton className="h-2.5 w-2.5 shrink-0 rounded-full" />
                  <Skeleton className={`h-3 rounded-md ${i % 2 === 0 ? "w-2/5" : "w-1/3"}`} />
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
