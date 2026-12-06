/**
 * 侧栏外壳与各行（v0.10.0 用户实测反馈轮）——会话工作区与任务工作区共用。
 *
 * 左栏在两个工作区里是同一个：位置、宽度、行序、字号、悬停与选中态都只在这里定。
 * 会话模式往里放空间名 / 新对话 / 会话列表，任务模式往里放任务指挥台 / 新建任务 /
 * 任务列表；放什么由调用方决定，长什么样不由调用方决定——免得再各抄一份、抄走样
 * （侧栏入口字号比「新对话」小一档，就是各抄一份抄出来的）。
 *
 * 只管外观与几何，不含业务状态。这里的类名原先写在 chat-sidebar.tsx 里，逐字搬过来。
 */
import type { ComponentPropsWithoutRef, CSSProperties, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, PanelLeftOpen, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";

/** 标题栏式小图标钮（动作行、收起态的展开钮）。 */
export const SIDEBAR_ICON_BUTTON_CLASS =
  "shrink-0 h-7 w-7 flex items-center justify-center rounded-lg hover:bg-hover transition-fast text-muted-foreground hover:text-foreground";

const HEADER_BLOCK_STYLE: CSSProperties = { background: "var(--color-layer-1)" };

/** 侧栏根：展开 240px、收起 56px；`chat-sidebar` 类带着底色、右边线与投影。 */
export function WorkspaceSidebarRoot({
  collapsed,
  mode,
  children,
}: {
  collapsed: boolean;
  /** 当前放的是哪一类内容（给样式钩子与自动化测试认）。 */
  mode: "sessions" | "tasks";
  children: ReactNode;
}) {
  return (
    <div
      data-sidebar-mode={mode}
      className={cn("chat-sidebar flex flex-col shrink-0", collapsed ? "w-14" : "w-60")}
    >
      {children}
    </div>
  );
}

/**
 * 展开态的头部块（名称行、动作行、入口、搜索都在里面，同一层底色）。
 * 收起时只是藏起来、不卸载——同时对辅助技术隐藏（样式生效前它也不该被读到）。
 */
export function SidebarHeaderBlock({ hidden, children }: { hidden: boolean; children: ReactNode }) {
  return (
    <div className={cn("flex flex-col", hidden && "hidden")} style={HEADER_BLOCK_STYLE} aria-hidden={hidden || undefined}>
      {children}
    </div>
  );
}

/**
 * 名称行：回答「下面这份列表属于谁」。会话模式是空间名，任务模式是「任务指挥台」。
 * 图标 20px；名称 14px 加粗；徽标占右侧那个小槽（会话模式的「默认」、任务模式的「全部空间」）。
 */
export function SidebarTitleRow({
  icon,
  label,
  labelTitle,
  muted = false,
  badge,
  badgeTitle,
}: {
  icon: ReactNode;
  label: string;
  labelTitle?: string;
  /** 没有内容可显示时（如还没选空间）：名称用弱化色。 */
  muted?: boolean;
  badge?: string | null;
  badgeTitle?: string;
}) {
  return (
    <div data-sidebar-title-row className="flex items-center gap-2 px-3 h-10 border-b border-l1">
      {icon}
      <span
        className={cn(
          "truncate text-sm font-semibold flex-1 min-w-0 leading-none pt-[1px] pb-[4px]",
          muted ? "text-muted-foreground" : "text-foreground",
        )}
        title={labelTitle}
      >
        {label}
      </span>
      {badge && (
        <span
          className="shrink-0 rounded bg-accent px-1.5 py-0.5 text-2xs leading-none text-muted-foreground"
          title={badgeTitle}
        >
          {badge}
        </span>
      )}
    </div>
  );
}

/** 动作行：一个撑满的主动作（新对话 / 新建任务）加几个小图标钮。 */
export function SidebarActionsRow({ children }: { children: ReactNode }) {
  return <div className="flex items-center gap-1.5 px-3 h-11 pt-2 pb-1">{children}</div>;
}

/** 动作行的主动作：图标 14px + 14px 文字，与同栏的入口行同一套几何。 */
export function SidebarPrimaryAction({
  icon,
  label,
  title,
  onClick,
  disabled = false,
  dataAttr,
}: {
  icon: ReactNode;
  label: string;
  title?: string;
  onClick?: () => void;
  disabled?: boolean;
  dataAttr?: string;
}) {
  return (
    <button
      data-sidebar-action={dataAttr}
      onClick={disabled ? undefined : onClick}
      title={title}
      className={cn(
        "flex-1 flex items-center gap-2.5 h-8 pl-2 pr-2 rounded-lg transition-fast text-sm text-foreground",
        disabled ? "opacity-40 cursor-not-allowed" : "hover:bg-hover",
      )}
    >
      {icon}
      <span className="truncate leading-none pt-[1px] pb-[2px]">{label}</span>
    </button>
  );
}

/** 动作行里的小图标钮（刷新 / 设置 / 收起）。 */
export function SidebarIconButton({
  title,
  onClick,
  dataAttr,
  children,
}: {
  title?: string;
  onClick?: () => void;
  dataAttr?: string;
  children: ReactNode;
}) {
  return (
    <button data-sidebar-action={dataAttr} onClick={onClick} title={title} className={SIDEBAR_ICON_BUTTON_CLASS}>
      {children}
    </button>
  );
}

/** 入口块：紧挨动作行下方。 */
export function SidebarEntriesBlock({ children }: { children: ReactNode }) {
  return <div className="px-3">{children}</div>;
}

/**
 * 带字的入口行：去另一个工作区（会话模式的「任务指挥台」、任务模式的「会话工作区」）。
 * 字号 14px，与上方主动作一致。右侧可带一个数字角标。
 */
export function SidebarEntryButton({
  entry,
  icon,
  label,
  title,
  onClick,
  badgeCount,
}: {
  /** 去哪儿（自动化测试的锚点）。 */
  entry: "command-center" | "sessions";
  icon: ReactNode;
  label: string;
  title?: string;
  onClick?: () => void;
  /** 需要你处理的任务数；0 或空 = 不显示。 */
  badgeCount?: number;
}) {
  const count = badgeCount ?? 0;
  return (
    <button
      type="button"
      data-workspace-entry={entry}
      data-command-center-entry={entry === "command-center" ? "sidebar" : undefined}
      onClick={onClick}
      title={title}
      className="flex h-8 w-full items-center gap-2.5 rounded-lg pl-2 pr-2 text-sm transition-fast text-foreground/80 hover:bg-hover hover:text-foreground"
    >
      {icon}
      <span className="min-w-0 flex-1 truncate text-left leading-none pt-[1px] pb-[2px]">{label}</span>
      {count > 0 && (
        <span
          data-attention-count={count}
          className="shrink-0 rounded-full bg-destructive px-1.5 text-2xs font-medium leading-4 text-white tabular-nums"
        >
          {count > 99 ? "99+" : count}
        </span>
      )}
    </button>
  );
}

/** 搜索行：放大镜 + 输入框 + 右侧清除钮；`children` 是叠在输入框上的附加控件。 */
export function SidebarSearchBox({
  value,
  onChange,
  placeholder,
  children,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div className="px-3 h-10 pb-2">
      <div className="relative h-8">
        <Search className="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--icon-search)]" />
        <Input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          className="h-full pl-8 pr-7 !text-sm !leading-none shadow-none rounded-lg border-l1 truncate"
        />
        {value && (
          <button
            type="button"
            title={t("nav.clearSearch")}
            aria-label={t("nav.clearSearch")}
            onClick={() => {
              onChange("");
            }}
            className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-fast"
          >
            <X className="h-3 w-3" />
          </button>
        )}
        {children}
      </div>
    </div>
  );
}

/**
 * 列表的分组标题条（「常规会话 (3)」 / 「进行中 (2)」）：整宽、上下细线、11px。
 * 多个分组上下相邻时，中间那条线只留一条（`topLine` 为假 = 不画上边线）。
 */
export function SidebarGroupHeader({
  label,
  count,
  open,
  onToggle,
  topLine = true,
  dataAttr,
}: {
  label: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  topLine?: boolean;
  dataAttr?: string;
}) {
  return (
    <button
      type="button"
      data-sidebar-group={dataAttr}
      aria-expanded={open}
      onClick={onToggle}
      className={cn(
        "flex h-8 w-full items-center gap-2 bg-[var(--color-layer-1)] px-3 text-2xs font-medium text-muted-foreground",
        topLine ? "border-y border-l1" : "border-b border-l1",
      )}
    >
      <span className="pl-2">{label}</span>
      <span className="tabular-nums">({count})</span>
      <span className="ml-2 flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground/70 hover:bg-hover hover:text-foreground">
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
      </span>
    </button>
  );
}

/** 行首状态灯的槽位（宽 12px，恒定占位）：蓝呼吸 = 进行中；绿 / 红 = 未读；红 = 需要你处理。 */
export function SidebarRowLight({
  kind,
  title,
  ...rest
}: Omit<ComponentPropsWithoutRef<"span">, "title" | "children" | "className"> & {
  kind: "running" | "unread-done" | "unread-failed" | "attention" | "none";
  title?: string;
}) {
  return (
    <span
      {...rest}
      data-row-light={kind !== "none" ? kind : undefined}
      className="flex h-3.5 w-3 shrink-0 items-center justify-center"
      title={title}
    >
      {kind === "running" && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-blue-500" />}
      {kind === "unread-done" && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />}
      {kind === "unread-failed" && <span className="h-1.5 w-1.5 rounded-full bg-red-500" />}
      {kind === "attention" && <span className="h-1.5 w-1.5 rounded-full bg-destructive" />}
    </span>
  );
}

/**
 * 列表行：第一行 = 行首灯槽 + 标题 + 右侧小字（时间 / 进度）；可选第二行小字
 * （搜索命中预览 / 任务的状态与涉及空间）。选中态与悬停态只在这里定。
 * `secondLineLines`：1 = 单行超出隐藏；2 = 最多两行（搜索命中预览）。
 * `secondLineTitle`：第二行被截断时的悬浮全文（任务行给；会话行的搜索预览不给）。
 * 其余属性（右键菜单触发器的、data-* 锚点、aria-*）原样落到按钮上。
 */
export function SidebarListRow({
  selected,
  onClick,
  leading,
  title,
  titleAttr,
  trailing,
  secondLine,
  secondLineLines = 1,
  secondLineTitle,
  ...rest
}: Omit<ComponentPropsWithoutRef<"button">, "title" | "onClick" | "className" | "children"> & {
  selected: boolean;
  onClick: () => void;
  leading: ReactNode;
  title: string;
  titleAttr?: string;
  trailing?: ReactNode;
  secondLine?: ReactNode;
  secondLineLines?: 1 | 2;
  secondLineTitle?: string;
}) {
  return (
    <button
      {...rest}
      onClick={onClick}
      className={cn(
        "flex flex-col w-full items-start pl-5 pr-2 py-2 text-xs transition-fast border-b border-l1",
        selected
          ? "bg-primary/10 text-foreground font-medium"
          : "text-muted-foreground hover:bg-hover hover:text-foreground",
      )}
    >
      <div className="flex items-center gap-3 w-full">
        {leading}
        <span className="truncate flex-1 text-left min-w-0 leading-none pt-[1px] pb-[2px]" title={titleAttr ?? title}>
          {title}
        </span>
        {trailing}
      </div>
      {secondLine != null && (
        <div className="mt-1.5 pl-6 w-full text-left">
          <p
            title={secondLineTitle}
            className={cn(
              "text-2xs text-muted-foreground/70 leading-tight break-all",
              secondLineLines === 2 ? "line-clamp-2" : "truncate",
            )}
          >
            {secondLine}
          </p>
        </div>
      )}
    </button>
  );
}

/** 收起态（56px 窄条）：图标行、展开钮、主动作的图标钮。与展开态的头部块互斥显示、都不卸载。 */
export function SidebarCollapsedRail({
  hidden,
  icon,
  iconTitle,
  onExpand,
  action,
}: {
  hidden: boolean;
  icon: ReactNode;
  iconTitle?: string;
  onExpand: () => void;
  action: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div
      className={cn("flex flex-col", hidden && "hidden")}
      style={HEADER_BLOCK_STYLE}
      aria-hidden={hidden || undefined}
    >
      <div className="flex items-center justify-center h-10 border-b border-l1" title={iconTitle}>
        {icon}
      </div>
      <div className="flex items-center justify-center h-11 pt-2 pb-1">
        <button type="button" title={t("nav.expandSidebar")} aria-label={t("nav.expandSidebar")} onClick={onExpand} className={SIDEBAR_ICON_BUTTON_CLASS}>
          <PanelLeftOpen className="h-4 w-4" />
        </button>
      </div>
      <div className="flex items-center justify-center h-10 pb-2">{action}</div>
    </div>
  );
}

/** 收起态里主动作的图标钮（新对话 / 新建任务）。 */
export function SidebarRailActionButton({
  title,
  onClick,
  disabled = false,
  dataAttr,
  children,
}: {
  title?: string;
  onClick?: () => void;
  disabled?: boolean;
  dataAttr?: string;
  children: ReactNode;
}) {
  return (
    <button
      data-sidebar-action={dataAttr}
      onClick={disabled ? undefined : onClick}
      title={title}
      className={cn(
        "h-8 w-8 flex items-center justify-center rounded-lg transition-fast",
        disabled ? "opacity-40 cursor-not-allowed" : "hover:bg-hover",
      )}
    >
      {children}
    </button>
  );
}
