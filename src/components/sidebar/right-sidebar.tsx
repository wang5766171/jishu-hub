/**
 * 公共右侧栏（v0.10.0 装包后第三轮反馈，用户：「把侧边栏抽象成一个公共组件，产物可以使用、
 * 任务的提醒也可以使用」「上方标题栏样式是和会话标题对齐一致的，侧边栏可以收起来」）。
 *
 * 右栏在几个地方是同一个：会话页的侧边栏面板（产物中心）、文件预览、任务指挥台的
 * 「需要你处理」与看板插件。位置、宽度、标题行、收起钮、拖拽条、收起后的胶囊都只在这里定；
 * 放什么由调用方决定，长什么样不由调用方决定——左栏外壳（workspace-sidebar）的右版。
 *
 * 几何：贴窗口右缘，从标题栏下沿到底部状态栏上沿（`top-11` / `bottom-6`，与文件预览、
 * 原侧边栏面板逐字相同）；主区让位由 app 层 ViewerPushRow 负责（margin 与这里的宽度共用
 * 一个数）。标题行 44px、左内边距 20、同一层底色——和会话页的会话头（chat-page）逐项一致。
 *
 * 只管外观与几何，不含业务状态：谁开着、收没收起由调用方的状态决定，这里只回调。
 */
import { useCallback, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { LayoutGrid, PanelRightClose } from "lucide-react";

function capturePointer(el: HTMLElement, pointerId: number) {
  try {
    el.setPointerCapture(pointerId);
  } catch {
    // 不支持 / 指针已不在：按「按下即开始」处理
  }
}

function releasePointer(el: HTMLElement, pointerId: number) {
  try {
    if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId);
  } catch {
    // 同上
  }
}

/** 标题行的高与左右内边距——与会话页会话头一致（chat-page 的 `h-[44px] px-5`）。 */
export const RIGHT_SIDEBAR_HEADER_CLASS = "flex h-[44px] shrink-0 items-center gap-2 border-b border-border/30 px-5";

export interface RightSidebarProps {
  /** 标题（已翻译）；同时作为无障碍名称。 */
  title: string;
  /** 悬停标题时显示的完整文字（标题太长被截断时用，如文件预览的完整路径）。 */
  fullTitle?: string;
  /** 标题左侧的图标（通常是插件的）。 */
  icon?: ReactNode;
  /** 标题右侧的数字角标（如「需要你处理」的条数）；不传不显示。 */
  badge?: number;
  /** 标题行右端、收起钮左边的额外动作（文件预览的「定位 / 用关联应用打开」）。 */
  actions?: ReactNode;
  /** 收起钮的提示文字；缺省「收起面板」。 */
  collapseLabel?: string;
  /** 点收起钮。收起成什么（胶囊 / 关闭）由调用方决定。 */
  onCollapse: () => void;
  width: number | string;
  /** 提供了就画左缘拖拽条：拖动时回调「窗口右缘到光标的宽度」（调用方自己钳制与保存）。 */
  onResize?: (px: number) => void;
  /** 一次拖动结束时。 */
  onResizeEnd?: () => void;
  /** 双击拖拽条（会话侧栏 = 恢复默认比例；文件预览 = 按内容自适应）。 */
  onResizeReset?: () => void;
  children: ReactNode;
  /** 挂到根上的数据属性（宿主自用，如 `data-sidebar-plugin`）。 */
  data?: Record<`data-${string}`, string>;
}

export function RightSidebar({
  title,
  fullTitle,
  icon,
  badge,
  actions,
  collapseLabel,
  onCollapse,
  width,
  onResize,
  onResizeEnd,
  onResizeReset,
  children,
  data,
}: RightSidebarProps) {
  const { t } = useTranslation();
  const dragging = useRef(false);
  const [, setDraggingState] = useState(false);

  // 拖拽调宽：宽度 = 窗口右缘到光标（与文件预览同语义）；pointer capture 全程接管，
  // 拖动中禁用文本选择，防止拖过主区时误选内容。capture 是增强：环境不支持、或指针已经
  // 松开（浏览器抛 NotFoundError）时不影响「按下即开始、松手即结束」。
  const onPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    capturePointer(e.currentTarget, e.pointerId);
    dragging.current = true;
    document.body.style.userSelect = "none";
    setDraggingState(true);
  }, []);
  const onPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!dragging.current) return;
      onResize?.(window.innerWidth - e.clientX);
    },
    [onResize],
  );
  const onPointerEnd = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    dragging.current = false;
    releasePointer(e.currentTarget, e.pointerId);
    document.body.style.userSelect = "";
    setDraggingState(false);
    onResizeEnd?.();
  }, [onResizeEnd]);

  return (
    <aside
      aria-label={title}
      data-right-sidebar=""
      {...data}
      className="fixed bottom-6 right-0 top-11 z-40 flex flex-col border-l border-border bg-[var(--color-card)] shadow-lg"
      style={{ width }}
    >
      {onResize && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("fileViewer.resizeHandle", "调整预览宽度")}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          onDoubleClick={() => onResizeReset?.()}
          className="absolute bottom-0 left-0 top-0 z-10 w-1.5 cursor-ew-resize hover:bg-primary/40 active:bg-primary/60"
        />
      )}
      <div className={RIGHT_SIDEBAR_HEADER_CLASS} style={{ background: "var(--color-layer-1)" }}>
        {icon != null && <span className="shrink-0 text-muted-foreground">{icon}</span>}
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground" title={fullTitle} data-right-sidebar-title="">
          {title}
        </span>
        {badge != null && (
          <span
            className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground"
            data-right-sidebar-badge={badge}
          >
            {badge}
          </span>
        )}
        {actions}
        <button
          type="button"
          title={collapseLabel ?? t("sessionPanels.hide", "收起面板")}
          aria-label={collapseLabel ?? t("sessionPanels.hide", "收起面板")}
          onClick={onCollapse}
          data-right-sidebar-collapse=""
          className="-mr-2 rounded p-1.5 text-muted-foreground transition-fast hover:bg-accent hover:text-foreground"
        >
          <PanelRightClose className="h-4 w-4" />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
    </aside>
  );
}

/**
 * 右侧栏收起后的胶囊：画在能力中心按钮左边（与会话页悬浮面板收起后的胶囊同款）。
 * 点它把住户重新展开。`icon` 由调用方给（会话插件走自己的图标映射，其它住户按
 * 登记的图标键解析）；不给就回落通用图标。
 */
export function RightSidebarCapsule({
  title,
  icon,
  badge,
  onClick,
}: {
  title: string;
  icon?: ReactNode;
  badge?: number;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      title={`${t("sessionPanels.expandAction", "展开")}${title}`}
      data-right-sidebar-capsule={title}
      onClick={onClick}
      className="flex h-8 max-w-44 items-center gap-1.5 rounded-full border border-border/70 bg-[var(--color-layer-2)] px-3 shadow-md backdrop-blur transition-colors hover:border-primary/50"
    >
      {icon ?? <LayoutGrid className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
      <span className="truncate text-[11px] font-medium text-foreground/90">{title}</span>
      {badge != null && (
        <span
          className="shrink-0 rounded-full bg-primary/15 px-1.5 text-[10px] font-semibold tabular-nums text-primary"
          data-right-sidebar-capsule-badge={badge}
        >
          {badge}
        </span>
      )}
    </button>
  );
}
