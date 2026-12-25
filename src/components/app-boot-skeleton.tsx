/**
 * 启动首屏骨架（需求27 批次03 · 加载场景全面换骨架，用户原话「包括启动时的loading」）。
 *
 * 应用从窗口开出、React 挂上，到首屏数据读回来这段时间（onboarded 查询、scan_projects /
 * get_session_names 在读、懒块加载），不再出独立的 loading 画面（转圈 + logo 的启动加载框已删）、也不再空白——首屏就按主布局画骨架：标题栏条 + 侧栏几条 + 内容区占位 + 底部状态条，
 * 真实界面挂上后覆盖层淡出、内容显现（交叉溶解、不跳版）。
 *
 * 链路与性能零改动：启动判定时序（blockingLoading / onboarded / Suspense）原样，只换等待期
 * 画的画面。颜色全走主题变量（Skeleton 基元，主题中性灰呼吸微光），系统开了「减少动效」
 * 由 index.css 全站 prefers-reduced-motion 规则压停。不新引依赖。
 *
 * 形状与淡出窗口的口径沿用批次01 E119 / 覆盖层窗口模式（淡出途中数据又没就绪时翻回不卸载）。
 */
import { useEffect, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/** 淡出窗口（毫秒）：与覆盖层 transition-opacity 时长一致（200ms），过了才卸载。 */
const FADE_OUT_MS = 240;

/** 主布局骨架（整窗）：标题栏条 + 侧栏几条 + 内容区占位 + 底部状态条，形状对位真实主界面。 */
export function AppBootSkeleton({ className }: { className?: string }) {
  return (
    <div data-app-boot-skeleton="" aria-hidden="true" className={cn("flex h-full w-full flex-col bg-background", className)}>
      {/* 标题栏条：左标志位 + 中间标签条 + 右侧窗口钮位 */}
      <div className="flex h-10 shrink-0 items-center gap-3 border-b border-l1 px-3">
        <Skeleton className="h-4 w-20 rounded-md" />
        <Skeleton className="h-4 w-40 rounded-md" />
        <div className="flex-1" />
        <Skeleton className="h-4 w-10 rounded-md" />
      </div>
      <div className="flex min-h-0 flex-1">
        {/* 左侧栏：新对话钮位 + 搜索位 + 几条会话行 */}
        <div className="flex w-60 shrink-0 flex-col gap-2 border-r border-l1 p-3">
          <Skeleton className="h-8 w-full rounded-md" />
          <Skeleton className="h-6 w-full rounded-md" />
          <div className="mt-2 flex flex-col gap-2">
            {[0, 1, 2, 3, 4].map((i) => (
              <div key={i} className="flex items-center justify-between gap-2 px-1">
                <Skeleton className={cn("h-3.5 rounded-md", i % 2 === 0 ? "w-3/5" : "w-2/5")} />
                <Skeleton className="h-3 w-8 rounded-md" />
              </div>
            ))}
          </div>
        </div>
        {/* 内容区：头部条 + 两个块 */}
        <div className="flex min-w-0 flex-1 flex-col gap-4 p-5">
          <Skeleton className="h-5 w-1/3 rounded-md" />
          <Skeleton className="h-28 w-full rounded-lg" />
          <Skeleton className="h-40 w-full rounded-lg" />
        </div>
      </div>
      {/* 底部状态条（真实界面 h-6「N projects」的位置） */}
      <div className="flex h-6 shrink-0 items-center border-t border-l1 px-4">
        <Skeleton className="h-3 w-16 rounded-md" />
      </div>
    </div>
  );
}

/** 内容区骨架（懒加载页块的 Suspense fallback 用）：只占内容列，不画整窗。 */
export function AppBootContentSkeleton({ className }: { className?: string }) {
  return (
    <div data-app-content-skeleton="" aria-hidden="true" className={cn("flex h-full w-full flex-col gap-4 p-5", className)}>
      <Skeleton className="h-5 w-1/3 rounded-md" />
      <Skeleton className="h-6 w-2/3 rounded-md" />
      <Skeleton className="h-32 w-full rounded-lg" />
      <Skeleton className="h-32 w-full rounded-lg" />
    </div>
  );
}

/**
 * 启动覆盖层：`active` 期间盖住整窗（不透明底 + 主布局骨架）；翻 false 后保持挂载、透明度淡到
 * 0（真实界面在下层已就位，淡出即交叉溶解），淡出窗口过了才卸载。淡出途中翻回 true（标签切换
 * 等再次阻塞）则取消卸载恢复不透明。绝对定位 inset-0、z-50（与原启动加载框同层，盖在
 * 全部内容上）。
 */
export function AppBootSkeletonOverlay({ active }: { active: boolean }) {
  const [mounted, setMounted] = useState(active);
  // active 翻变时在渲染期同步调整状态（React 官方「props 变化时调整 state」模式）——不用 effect 里
  // 同步 setState（React Compiler 体检规则 react(set-state-in-effect) 会记一笔，批次01 同款先例已收过一次）。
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
      data-app-boot-overlay=""
      aria-hidden="true"
      className={cn("absolute inset-0 z-50 bg-background transition-opacity duration-200", active ? "opacity-100" : "pointer-events-none opacity-0")}
    >
      <AppBootSkeleton />
    </div>
  );
}
