/**
 * 会话骨架占位件（需求27 · 页面分步渲染骨架占位）。
 *
 * 「加载中」和「空」要分清：会话打开、消息还没读回来这段时间不再显示空发起屏 / 空消息区，
 * 按真实布局画骨架（位置和真实内容大致对得上），内容就绪后覆盖层淡出、内容在下层原位显现
 * （交叉溶解、不跳版）——参考 WorkBuddy「先有组件的大概位置，再平滑渲染出内容」。
 *
 * 形状与动效的口径见决策清单 E(需求27)-2：复用现有 Skeleton 基元（主题中性灰 + animate-pulse
 * 呼吸微光、颜色全走主题变量，深浅主题都看得清）；系统开了「减少动效」时由 index.css 的全站
 * prefers-reduced-motion 规则压停（pulse 末帧全不透明、静止可见）——沿用需求25 的既有规则，
 * 这里不另写关闭规则。不新引依赖。
 *
 * 覆盖层只盖消息区、不进滚动容器：调用方把它放在消息区 relative 包裹层里、滚动容器外——
 * 不改 scrollHeight，需求8 的量高定位 / 贴底跟随 / 复核补滚零接触；不带 z-index，
 * 停靠面板 / 侧边栏层（z-20）在其上不受影响。
 */
import { useEffect, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/** 淡出窗口（毫秒）：与覆盖层的 transition-opacity 时长一致（200ms），过了才卸载。 */
const FADE_OUT_MS = 240;

/** 头部骨架：44px 一条（会话头同高）+ 标题灰条。 */
export function SessionHeaderSkeleton() {
  return (
    <div
      data-session-header-skeleton=""
      aria-hidden="true"
      className="flex h-[44px] items-center justify-between border-b border-l1 px-5"
      style={{ background: "var(--color-layer-1)" }}
    >
      <Skeleton className="h-4 w-40 rounded-md" />
      <Skeleton className="h-4 w-16 rounded-md" />
    </div>
  );
}

/** 消息区骨架行：助手条在左（真实助手气泡左对齐）、用户条在右（真实用户气泡 justify-end +
 *  max-w-[70%]，user-bubble.ts），宽窄交错大致对位；内层留白对齐真实消息列（px-4 py-3）。 */
export function SessionMessagesSkeleton({ className }: { className?: string }) {
  return (
    <div
      data-session-messages-skeleton=""
      aria-hidden="true"
      className={cn("mx-auto flex w-full max-w-[var(--message-content-max-width)] flex-col gap-(--space-3) px-4 py-3", className)}
    >
      {/* 助手 × 2：左对齐，一宽一窄 */}
      <div data-skeleton-row-assistant="" className="flex w-full flex-col items-start gap-2">
        <Skeleton className="h-4 w-3/5 rounded-md" />
        <Skeleton className="h-4 w-2/5 rounded-md" />
      </div>
      <div data-skeleton-row-assistant="" className="flex w-full flex-col items-start gap-2">
        <Skeleton className="h-4 w-1/2 rounded-md" />
      </div>
      {/* 用户 × 2：右对齐、不超过 70% 宽（真实用户气泡的落位） */}
      <div data-skeleton-row-user="" className="flex w-full justify-end">
        <Skeleton className="h-9 w-[46%] rounded-xl" />
      </div>
      <div data-skeleton-row-user="" className="flex w-full justify-end">
        <Skeleton className="h-9 w-[62%] rounded-xl" />
      </div>
      {/* 助手收尾：宽条 */}
      <div data-skeleton-row-assistant="" className="flex w-full flex-col items-start gap-2">
        <Skeleton className="h-4 w-[68%] rounded-md" />
        <Skeleton className="h-4 w-1/3 rounded-md" />
      </div>
    </div>
  );
}

/**
 * 消息区骨架覆盖层：`active` 期间盖住消息区（不透明底 + 骨架行）；翻 false 后保持挂载、
 * 透明度淡到 0（内容下层已就位，淡出即交叉溶解），淡出窗口过了才卸载。淡出途中翻回 true
 * 则取消卸载恢复不透明——跳转在途 → 选中在读两段骨架的衔接不断档。
 */
export function SessionSkeletonOverlay({ active }: { active: boolean }) {
  const [mounted, setMounted] = useState(active);
  // active 翻变时在渲染期同步调整状态（React 官方「props 变化时调整 state」模式）——不用 effect 里
  // 同步 setState（React Compiler 体检规则 react(set-state-in-effect)，需求27 批次03 顺带修掉批次01 的这一条告警）。
  const [prevActive, setPrevActive] = useState(active);
  if (active !== prevActive) {
    setPrevActive(active);
    if (active) setMounted(true);
  }
  useEffect(() => {
    // 只管淡出：active 期间不安排定时器（翻回 true 由上面的渲染期调整恢复不透明）；
    // 定时器里的 setState 是异步回调，不在同步 effect 里。
    if (active || !mounted) return;
    const timer = window.setTimeout(() => setMounted(false), FADE_OUT_MS);
    return () => window.clearTimeout(timer);
  }, [active, mounted]);
  if (!mounted) return null;
  return (
    <div
      data-session-skeleton-overlay=""
      aria-hidden="true"
      className={cn(
        "absolute inset-0 bg-background transition-opacity duration-200",
        active ? "opacity-100" : "pointer-events-none opacity-0",
      )}
    >
      <SessionMessagesSkeleton />
    </div>
  );
}
