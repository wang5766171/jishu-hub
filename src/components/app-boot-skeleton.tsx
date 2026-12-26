/**
 * 启动壳骨架（需求27 批次04：启动单一连续加载页——「应该直接进入一个页面就行」）。
 *
 * 批次03 的教训：整窗骨架是「另一副架子」，与真实壳布局不同 → 两段换壳整页跳；半透明主题
 * （colorful 带壁纸）下整窗覆盖层的 bg-background 压不住真实壳，骨架和真实标题栏叠成鬼影。
 * 这一批起骨架不再是另一副架子——第一帧就画最终布局：
 *
 * - 标题栏：直接渲染真实 `TitleBar` 组件（禁用态，与读盘期真实壳同款），几何由组件本身保证；
 * - 标题栏左区宽度：壳骨架上报 `--titlebar-left-w = var(--sidebar-width)`（窗框融合，
 *   `left-column.ts`），真实侧栏挂上后报的是同一个值——左区从第一帧就是最终宽度，零变化；
 * - 侧栏列：真实侧栏宽度令牌 `w-(--sidebar-width)`（与 `workspace-sidebar.tsx` 同一令牌；
 *   `sidebarCollapsed` 恒从展开起步不落盘，chat-page.tsx:401），内部形状照真实侧栏顶块；
 * - 内容列：直接复用批次01 的会话页骨架件（SessionHeaderSkeleton / SessionMessagesSkeleton），
 *   与 ChatPage 挂上后画的骨架是同一批组件。
 *
 * 读盘期（真实壳已挂、ChatPage 未挂）内容区画 `StartComposerSkeleton`——启动的终态就是发起屏
 *（启动没有「恢复上次会话」的接线：jumpToSession 只在标签点击 / 悬浮恢复 / 通知点击 / 返回会话区
 * 四处发，都发生在壳挂上以后），骨架就该是发起屏的形状（需求31 R2/R7：骨架与终态同构，
 * A / B / D 三段只允许「内容区填充」不允许「布局变化」——批次04 骨架画的是消息列表，B → D1 是一次布局换）。
 * 项目落定 ChatPage 挂上时同宽同位置原位替换，只有内容淡入，不再出现第二种布局。
 *
 * 启动判定时序与性能零改动：onboarded 门、IPC 发出时机、blockingLoading 判定、ChatPageGate
 * 上报都原样；骨架基元与 reduced-motion 约定沿用批次01（Skeleton 主题中性灰 + animate-pulse，
 * index.css 全站规则压停；不新引依赖）。
 */
import { TitleBar } from "@/components/titlebar/title-bar";
import { useTitlebarLeftColumn } from "@/components/titlebar/left-column";
import { SessionHeaderSkeleton, SessionMessagesSkeleton } from "@/components/sessions/session-skeleton";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/** 侧栏列：真实侧栏宽度令牌，顶块照真实侧栏（动作行 / 入口 / 搜索），列表画行骨架（读盘期 / 发起屏骨架共用）。 */
function SidebarColumnSkeleton() {
  return (
    <div data-chat-sidebar-skeleton="" aria-hidden="true" className="flex w-(--sidebar-width) shrink-0 flex-col">
      <div className="flex flex-col gap-2 p-2.5" style={{ background: "var(--color-layer-1)" }}>
        <Skeleton className="h-8 w-full rounded-md" />
        <Skeleton className="h-6 w-3/4 rounded-md" />
        <Skeleton className="h-7 w-full rounded-md" />
      </div>
      <div className="flex flex-col gap-1.5 px-2.5 pt-2">
        <Skeleton className="h-3.5 w-24 rounded-md" />
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="flex items-center justify-between gap-2 py-1 pl-3">
            <Skeleton className={cn("h-3.5 rounded-md", i % 2 === 0 ? "w-1/2" : "w-2/5")} />
            <Skeleton className="h-3 w-9 shrink-0 rounded-md" />
          </div>
        ))}
      </div>
    </div>
  );
}

/** 侧栏列 + 内容列：会话页还没挂上时（或会话打开链上）的「会话页形状」主区骨架。 */
export function ChatMainSkeleton({ className }: { className?: string }) {
  // 窗框融合：标题栏左区宽度在这里报（壳骨架与读盘期都渲染本件，两段交接在同一提交里、变量不空窗；
  // 真实侧栏挂上后报的是同一个值，零变化）。
  useTitlebarLeftColumn({ width: "var(--sidebar-width)", surface: "sidebar", stage: "expanded" });
  return (
    <div data-chat-main-skeleton="" className={cn("flex min-h-0 w-full flex-1", className)}>
      <SidebarColumnSkeleton />
      {/* 内容列：会话页同款——头部骨架（44px，批次01 同一件）+ 消息列骨架 + 输入框轮廓 */}
      <div data-chat-content-skeleton="" aria-hidden="true" className="flex min-w-0 flex-1 flex-col">
        <SessionHeaderSkeleton />
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <SessionMessagesSkeleton className="pt-4" />
        </div>
        <div className="p-4 pt-0">
          <Skeleton className="h-20 w-full rounded-xl" />
        </div>
      </div>
    </div>
  );
}

/**
 * 发起屏的内容骨架（品牌区轮廓 + 居中输入框轮廓）：与真实发起屏同一套容器类名与宽度令牌——
 * app 层读盘期（StartComposerSkeleton 的内容列）和会话页的「清单未到」等待期（chat-page 发起容器里）
 * 共用同一副，两段交接只有内容填充、没有布局变化（需求31 R2/R7）。
 * 输入框轮廓高度对齐真实输入区面板（textarea min-h-76 + 尾排控制条），居中后轮廓 y 与真输入框一致。
 */
export function StartComposerContentSkeleton() {
  return (
    <div data-start-composer-skeleton="" aria-hidden="true" className="flex w-full flex-col items-center">
      {/* 品牌区轮廓：与 StartComposerBrand 同一容器（mb-14、max-w 令牌、标记 h-10 w-10 + 标题条，标题条同真高
          两字号的标题行高约 40px）——居中布局下轮廓顶 y 与真面板一致（探针 S1 实测对齐，R2 同构误差 ≤1px） */}
      <div className="mb-14 flex w-full max-w-[var(--message-content-max-width)] flex-col items-center">
        <Skeleton className="mb-4 h-10 w-10 rounded-lg" />
        <Skeleton className="h-10 w-2/3 rounded-md" />
      </div>
      {/* 输入框轮廓：与真实输入面板同一宽度令牌与圆角（containerClassName 的 max-w + panelClassName 的 rounded-[22px]）；
          高度对齐真面板实测 151px（textarea min-h-76 + 尾排控制条，探针 S1 量得 panelH=151 / top=433）——
          同居中布局下轮廓顶 y 与真面板一致（需求31 R2 同构误差 ≤1px）。
          data-start-composer-input-outline：探针量「骨架轮廓 y 与真输入框面板 y 一致」的锚点（需求31 R2 同构误差） */}
      <div className="mx-auto w-full max-w-[var(--message-content-max-width)]">
        <Skeleton className="h-[151px] w-full rounded-[22px]" data-start-composer-input-outline="" />
      </div>
    </div>
  );
}

/**
 * 发起屏骨架（侧栏列 + 新对话条 + 居中品牌/输入轮廓）：启动链 B 段的主区骨架——启动的终态是发起屏，
 * 骨架就是发起屏的形状（需求31 R2/R7）。ChatPage 挂上后同宽同位置原位替换，只有内容填充。
 */
export function StartComposerSkeleton({ className }: { className?: string }) {
  // 窗框融合：标题栏左区宽度在这里报（与 ChatMainSkeleton 同一套，两段交接变量不空窗）。
  useTitlebarLeftColumn({ width: "var(--sidebar-width)", surface: "sidebar", stage: "expanded" });
  return (
    <div data-start-composer-skeleton="" aria-hidden="true" className={cn("flex min-h-0 w-full flex-1", className)}>
      <SidebarColumnSkeleton />
      {/* 内容列：新对话条轮廓（44px，与真实 data-session-new-bar 同高同位）+ 居中的品牌 / 输入轮廓（与发起屏同一容器类名） */}
      <div data-chat-content-skeleton="" aria-hidden="true" className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-[44px] items-center justify-end border-b border-l1 px-5" style={{ background: "var(--color-layer-1)" }}>
          <Skeleton className="h-7 w-7 rounded-md" />
        </div>
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-10">
          <StartComposerContentSkeleton />
        </div>
      </div>
    </div>
  );
}

/**
 * 启动壳骨架：onboarded 查询期的第一帧——真实标题栏 + 发起屏骨架 + 底条，就是最终布局。
 * 真实壳挂上后（读盘期）画面不变：真实 TitleBar 在（禁用态与这里一致）、主区还是同一副发起屏骨架、
 * 底条换成真条——位置零变化（需求31 R7：A / B / D 三段只允许内容填充）。
 */
export function AppBootSkeleton() {
  return (
    <div data-app-boot-skeleton="" className="flex h-screen w-full flex-col bg-background">
      <TitleBar currentPage="chat" onNavigate={() => {}} disabled={true} />
      <div className="flex min-h-0 flex-1">
        <StartComposerSkeleton />
      </div>
      {/* 底条：与真实壳同款（h-6、border-t，projects 计数的位置） */}
      <div className="flex h-6 shrink-0 items-center border-t border-l1 px-4">
        <Skeleton className="h-3 w-16 rounded-md" />
      </div>
    </div>
  );
}

/** 内容列骨架（懒加载页块的 Suspense fallback 用）：只占内容区，不整窗。 */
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
 * 指挥台的兑底骨架（B2）：左栏照指挥台侧栏顶块（新建任务动作行 + 入口 + 组头 + 任务行，同宽令牌
 * `w-(--sidebar-width)`），主区画会话骨架（与「会话」页签的真实内容同构）。R9 预热后本就不该出现，
 * 留着当兜底——出现了也不换布局。
 */
export function CommandCenterContentSkeleton() {
  return (
    <div data-command-center-skeleton="" aria-hidden="true" className="flex h-full w-full min-h-0">
      <div className="flex w-(--sidebar-width) shrink-0 flex-col">
        <div className="flex flex-col gap-2 p-2.5" style={{ background: "var(--color-layer-1)" }}>
          <Skeleton className="h-8 w-full rounded-md" />
          <Skeleton className="h-7 w-full rounded-md" />
        </div>
        <div className="flex flex-col gap-1.5 px-2.5 pt-2">
          <Skeleton className="h-3.5 w-24 rounded-md" />
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex items-center justify-between gap-2 py-1 pl-3">
              <Skeleton className={cn("h-3.5 rounded-md", i % 2 === 0 ? "w-1/2" : "w-2/5")} />
              <Skeleton className="h-3 w-9 shrink-0 rounded-md" />
            </div>
          ))}
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <SessionHeaderSkeleton />
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <SessionMessagesSkeleton className="pt-4" />
        </div>
      </div>
    </div>
  );
}

/**
 * 设置页的兑底骨架（B2）：左栏照设置页导航（w-52、右边框、分组标题 + 项行），内容列用通用内容骨架。
 * R9 预热后本就不该出现，留着当兜底。
 */
export function ManageContentSkeleton() {
  return (
    <div data-manage-content-skeleton="" aria-hidden="true" className="flex h-full w-full min-h-0">
      <div className="flex w-52 shrink-0 flex-col gap-1.5 border-r border-l1 px-3 py-4">
        <Skeleton className="h-3 w-16 rounded-md" />
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <Skeleton key={i} className="h-7 w-full rounded-md" />
        ))}
      </div>
      <div className="min-w-0 flex-1">
        <AppBootContentSkeleton />
      </div>
    </div>
  );
}
