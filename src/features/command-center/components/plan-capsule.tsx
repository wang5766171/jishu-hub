/**
 * 主会话输入框上方的方案胶囊（v0.10.2 需求15 批次03 F3，用户 2026-12-19 上午：「固定的整个任务卡片
 * 现在占据太大的会话区域了……增加一个会话上的悬浮胶囊，默认折叠，用户点击再居中展开」）。
 *
 * 挂在会话页「输入框上方」的悬浮位（`composerAbove`，浮在消息区上、不挤占它），只在分派者那条会话里出现
 * （`LeadConversation` 挂的；步骤会话里没有）。任务还没出方案（没有步骤）时不显示。
 *
 * - 默认折叠成一枚：一行摘要「任务名（截断）· 12/25 · 进行中 2 · 需要你处理 1」；「方案待确认」时用醒目
 *   描边，文字写「方案待确认 · 点开确认」。视觉与侧栏「会话工作区」入口按钮（`SidebarEntryButton`）同一档
 *   （批次08，用户 2026-12-20 夜：「目前胶囊太小，也太不明显……大小大约和会话工作区这种菜单按钮差不多即可」）：
 *   字号 text-sm、图标 16px、内边距 py-1.5（胶囊高度 ≈ 34px，与 32px 行档差在 4px 内）；边框比浮层默认
 *   加深一档（border-l3）、字色提亮为 text-foreground，不激活时也看得清。
 * - 点胶囊，面板在胶囊正上方展开：面板的竖中线对准胶囊的竖中线，下沿离胶囊上方那一组浮动物（小条、胶囊）
 *   8px；宽度跟着方案走——一步一列、两三步两三列、四步两列、五步以上三列，每列给够方案卡排得下那么多列的
 *   宽度，再被会话区域的宽度截住；高度以「胶囊上方到会话区域顶上」为上限，装不下就在面板里滚动。点面板外或
 *   按 Esc 收起。内容就是那张方案卡的全部（`PlanCardBody`：标题、版本行与调整记录、步骤卡网格、「追加步骤」（加号由图标承担）、
 *   待确认时的「开始执行」）。
 * - 展开和收起是一个动效（样式表里的 `.lead-plan-panel`）：面板以自己的底边中点为锚点，从缩到 32%、往下错
 *   26px 的样子放大、淡入到位，收起时倒着走一遍，走完才从页面上拿掉。收走的那一小会儿里它不接指针。
 * - 和任务有关的小条（任务停下来等你 / 上次的调整没成功，`lead-task-notices.tsx`）和胶囊挂在同一个悬浮位，
 *   在胶囊上面；面板展开时从这一组的顶上起，不压着它们。
 */
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ListChecks } from "lucide-react";
import { cn } from "@/lib/utils";
import { CommandCenterContext } from "../use-command-center";
import type { CommandCenterStep, TaskDetail } from "../types";
import { LeadTaskNotices } from "./lead-task-notices";
import { PlanCardBody, planCardStateOf, planCardTitleOf } from "./plan-card";

/** 收起那一程动效的时间上限（毫秒）：样式表里那一程是 500ms，加上余量。走完了会提前拿掉，到点没走完也拿掉。 */
export const PLAN_PANEL_EXIT_MS = 560;

/** 一个矩形（视口坐标）。 */
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** 面板的落位：四个值都按像素算好了写进行内样式。 */
export interface PlanPanelGeometry {
  left: number;
  bottom: number;
  width: number;
  maxHeight: number;
  columns: 1 | 2 | 3;
  /** 动效的锚点：胶囊的竖中线离面板左沿多远（面板按底边中点放大，中点取胶囊中线，不一定是面板自己的中线）。 */
  originX: number;
}

/** 几步用几列：一到三步一步一列；四步两列（两行两列比「三加一」齐）；五步以上三列。 */
export function planPanelColumns(stepCount: number): 1 | 2 | 3 {
  if (stepCount <= 1) return 1;
  if (stepCount === 2) return 2;
  if (stepCount === 3) return 3;
  return stepCount === 4 ? 2 : 3;
}

/** 一列多宽（rem）。方案卡的列数按卡片自己的宽度走：内容宽到 42rem 两列、56rem 三列。面板比卡片的内容宽出两层
 *  内边距和描边，内容装不下时还窄一条滚动条的宽——所以比这两个数再多一些，两种缩放下都留够余量。 */
const PANEL_WIDTH_REM: Record<1 | 2 | 3, number> = { 1: 30, 2: 51, 3: 61 };
/** 面板下沿离胶囊上方那一组浮动物顶上的距离。 */
const PANEL_GAP = 8;
/** 面板离会话区域两边的余量、离顶上的余量。 */
const PANEL_EDGE = 12;
const PANEL_TOP = 8;
/** 会话区域再矮，也给面板留这么高。 */
const PANEL_MIN_HEIGHT = 120;

/**
 * 面板落在哪、多大（纯计算，单测直接测它）。中线尽量对准胶囊；按列数想要的宽度被会话区域截住时取能放下的宽度，
 * 这时候宁可贴着边缘也不伸出去。高度的上限是从面板下沿到会话区域顶上。
 */
export function planPanelGeometry(input: {
  capsule: Box;
  group: Box;
  column: Box;
  viewportHeight: number;
  remPx: number;
  stepCount: number;
}): PlanPanelGeometry {
  const columns = planPanelColumns(input.stepCount);
  const room = Math.max(0, input.group.right - input.group.left - PANEL_EDGE * 2);
  const width = Math.min(PANEL_WIDTH_REM[columns] * input.remPx, room);
  const center = (input.capsule.left + input.capsule.right) / 2;
  const minLeft = input.group.left + PANEL_EDGE;
  const maxLeft = Math.max(minLeft, input.group.right - PANEL_EDGE - width);
  const left = Math.min(Math.max(center - width / 2, minLeft), maxLeft);
  const bottom = input.viewportHeight - input.group.top + PANEL_GAP;
  const maxHeight = Math.max(PANEL_MIN_HEIGHT, input.group.top - PANEL_GAP - input.column.top - PANEL_TOP);
  return { left, bottom, width, maxHeight, columns, originX: center - left };
}

const nextFrame = (callback: () => void): (() => void) => {
  if (typeof window.requestAnimationFrame === "function") {
    const id = window.requestAnimationFrame(callback);
    return () => window.cancelAnimationFrame(id);
  }
  const id = window.setTimeout(callback, 16);
  return () => window.clearTimeout(id);
};

/**
 * 面板在页面上的去留。`open` 变真：先按收起的样子挂上，隔两帧再换成展开的样子（挂上那一帧被画过以后才有
 * 「从收起到展开」的过渡）；变假：先换回收起的样子（动效倒着走），走完（`finishExit`）或计时到了才拿掉。
 */
function usePanelPresence(open: boolean) {
  const [view, setView] = useState<{ mounted: boolean; shown: boolean }>({ mounted: open, shown: false });
  const mountedRef = useRef(open);
  mountedRef.current = view.mounted;
  const exitTimer = useRef<number | null>(null);
  const clearExit = useCallback(() => {
    if (exitTimer.current !== null) {
      window.clearTimeout(exitTimer.current);
      exitTimer.current = null;
    }
  }, []);
  const finishExit = useCallback(() => {
    clearExit();
    setView((value) => (value.mounted ? { mounted: false, shown: false } : value));
  }, [clearExit]);

  useLayoutEffect(() => {
    if (open) {
      setView((value) => (value.mounted && !value.shown ? value : { mounted: true, shown: false }));
      let cancelInner: (() => void) | null = null;
      const cancelOuter = nextFrame(() => {
        cancelInner = nextFrame(() => setView((value) => (value.mounted ? { mounted: true, shown: true } : value)));
      });
      return () => {
        cancelOuter();
        cancelInner?.();
      };
    }
    if (!mountedRef.current) return undefined;
    setView((value) => (value.shown ? { mounted: true, shown: false } : value));
    exitTimer.current = window.setTimeout(finishExit, PLAN_PANEL_EXIT_MS);
    return clearExit;
  }, [open, finishExit, clearExit]);

  return { ...view, finishExit };
}

/** 输入框上方那一组浮动的东西：小条（有才画）在上、方案胶囊在下。`LeadConversation` 把它交给会话页。 */
export function LeadPlanFloating({ taskId }: { taskId: string }) {
  return (
    <>
      <div className="pointer-events-auto flex w-full max-w-2xl justify-center">
        <LeadTaskNotices taskId={taskId} />
      </div>
      <LeadPlanCapsule taskId={taskId} />
    </>
  );
}

/** 胶囊那行摘要：任务名（截断）· 完成数/总数 · 进行中 n · 需要你处理 n（后两段是 0 就不写）。 */
export function capsuleSummaryOf(
  t: (key: string, options?: Record<string, string>) => string,
  detail: TaskDetail,
): string {
  const state = planCardStateOf(detail.task.status);
  if (state === "awaiting") return t("commandCenter.planCard.capsule.awaiting");
  const steps = detail.steps as readonly CommandCenterStep[];
  const done = steps.filter((step) => step.status === "completed").length;
  const running = steps.filter((step) => step.status === "running").length;
  const attention = steps.filter((step) => step.attention !== "none").length;
  return [
    detail.task.title,
    t("commandCenter.planCard.capsule.progress", { done: String(done), total: String(steps.length) }),
    ...(running > 0 ? [t("commandCenter.planCard.capsule.running", { n: String(running) })] : []),
    ...(attention > 0 ? [t("commandCenter.planCard.capsule.attention", { n: String(attention) })] : []),
  ].join(" · ");
}

function LeadPlanCapsule({ taskId }: { taskId: string }) {
  const { t } = useTranslation();
  const cc = useContext(CommandCenterContext);
  const [open, setOpen] = useState(false);
  const capsuleRef = useRef<HTMLButtonElement | null>(null);
  const [geometry, setGeometry] = useState<PlanPanelGeometry | null>(null);
  const presence = usePanelPresence(open);
  const detail = cc !== null && cc.detail !== null && cc.detail.task.id === taskId ? cc.detail : null;
  const steps = detail?.steps ?? null;
  // 任务还没出方案（没有步骤）：不显示胶囊。
  const active = detail !== null && steps !== null && steps.length > 0;
  const state = active ? planCardStateOf(detail.task.status) : null;
  const summary = active ? capsuleSummaryOf(t, detail) : null;
  const latestBatchNo = active ? Math.max(...(steps ?? []).map((step) => step.batch_no), 0) : 1;
  // 收起：Esc（面板里开着下拉时不收——那一按先归下拉自己）。点面板外收起在面板那一层的 onPointerDown 上。
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector('[data-slot="popover-content"][data-state="open"]')) return;
      setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // 落位按量出来的像素走：胶囊、它所在的那一组浮动物（输入框上方那一条）、会话区域（消息和输入框那一列）。
  // 依赖只挂 stepCount（批次08 第 3 件）：几何只吃「几步用几列」和量出来的盒子——步骤内容变了（详情
  // 重查、steps 引用必新）但列数没变时，measure 不重建、观察不重连、几何不重算重写。方案调整落地时
  // 详情连环重查，每一次都重来一遍就是展开面板概率性卡顿的量化根因之一。
  const stepCount = steps?.length ?? 0;
  const measure = useCallback(() => {
    const capsule = capsuleRef.current;
    if (capsule === null) return;
    const box = (element: Element | null): Box => {
      const rect = (element ?? capsule).getBoundingClientRect();
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    };
    setGeometry((current) => {
      const next = planPanelGeometry({
        capsule: box(capsule),
        group: box(capsule.closest("[data-composer-above]")),
        column: box(capsule.closest("[data-chat-column]")),
        viewportHeight: window.innerHeight,
        remPx: parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 16,
        stepCount,
      });
      // 全等就沿用旧对象：同一份几何不驱动第二次提交（setGeometry 新对象必重渲染面板）。
      return current !== null &&
        current.left === next.left &&
        current.bottom === next.bottom &&
        current.width === next.width &&
        current.maxHeight === next.maxHeight &&
        current.columns === next.columns &&
        current.originX === next.originX
        ? current
        : next;
    });
  }, [stepCount]);
  useLayoutEffect(() => {
    if (!presence.mounted) return undefined;
    measure();
    const capsule = capsuleRef.current;
    const group = capsule?.closest("[data-composer-above]") ?? null;
    // 窗口变了、输入框变高矮了（胶囊跟着上下走），面板跟着重新落位。
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    if (observer !== null) {
      if (capsule) observer.observe(capsule);
      if (group) observer.observe(group);
    }
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [presence.mounted, measure]);

  if (!active || summary === null) return null;
  const awaiting = state === "awaiting";
  const title = planCardTitleOf(t, { adjusted: detail.task.plan_revision > 1, batchNo: latestBatchNo });
  return (
    <>
      <button
        ref={capsuleRef}
        type="button"
        data-lead-plan-capsule=""
        data-plan-state={state ?? "none"}
        aria-expanded={open}
        title={t("commandCenter.planCard.capsule.open")}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "pointer-events-auto flex min-w-0 max-w-full items-center gap-2 rounded-full border px-3.5 py-1.5 text-sm shadow-lift backdrop-menu transition-fast",
          awaiting
            ? "border-primary/70 bg-card/90 text-primary-ink hover:bg-hover"
            : "border-l3 bg-card/85 text-foreground hover:border-l4 hover:bg-hover",
        )}
      >
        <ListChecks className="h-4 w-4 shrink-0" aria-hidden />
        <span className="min-w-0 truncate">{summary}</span>
        <ChevronDown
          className={cn(
            "h-3.5 w-3.5 shrink-0 transition-transform duration-[380ms] ease-[cubic-bezier(.2,0,0,1)]",
            open && "rotate-180",
          )}
          aria-hidden
        />
      </button>
      {presence.mounted && geometry !== null && (
        // 点面板外收起：整个窗口这一层接住指针；面板自己那一层拦住（不再往下传）。没有遮罩——面板浮在内容上。
        // 收走的那一小会儿这一层不接指针：面板在淡出，底下的东西照常能点。
        <div
          className={cn("fixed inset-0 z-50", presence.shown ? "pointer-events-auto" : "pointer-events-none")}
          data-lead-plan-overlay=""
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) setOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="false"
            aria-label={title}
            data-lead-plan-panel=""
            data-open={presence.shown ? "true" : "false"}
            data-plan-panel-columns={geometry.columns}
            className="lead-plan-panel absolute flex flex-col overflow-y-auto rounded-xl border border-l3 bg-card p-2 shadow-panel"
            style={
              {
                left: geometry.left,
                bottom: geometry.bottom,
                width: geometry.width,
                maxHeight: geometry.maxHeight,
                "--plan-panel-origin-x": `${geometry.originX}px`,
              } as CSSProperties
            }
            onTransitionEnd={(event) => {
              // 只认位移那一程的结束：透明度那一程先到（280ms），那时面板还在往回缩，不能就此拿掉。
              if (!presence.shown && event.target === event.currentTarget && event.propertyName === "transform") {
                presence.finishExit();
              }
            }}
          >
            <PlanCardBody title={title} />
          </div>
        </div>
      )}
    </>
  );
}
