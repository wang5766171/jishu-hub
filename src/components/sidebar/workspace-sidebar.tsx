/**
 * 侧栏外壳与各行（v0.10.0 用户实测反馈轮）——会话工作区与任务工作区共用。
 *
 * 左栏在两个工作区里是同一个：位置、宽度、行序、字号、悬停与选中态都只在这里定。
 * 左栏自己从动作行开始（软件名和「收起侧栏」「设置」在标题栏左区，和左栏是同一块面板）；
 * 会话模式往里放新对话 / 会话列表（列表区顶上的标题是项目名），任务模式往里放新建任务 / 任务列表
 * （列表区顶上的标题是「任务指挥台」+ 范围徽标）；
 * 放什么由调用方决定，长什么样不由调用方决定——免得再各抄一份、抄走样
 * （侧栏入口字号比「新对话」小一档，就是各抄一份抄出来的）。
 *
 * 图标的左沿：动作行、入口行、搜索行的图标都在「盒子的留白 + 10px 内边距」的地方（0.75rem 让位 + 缩进 + 0.625rem），
 * 列表区顶上的标题的图标也在这一条线上。
 *
 * 只管外观与几何，不含业务状态。这里的类名原先写在 chat-sidebar.tsx 里，逐字搬过来。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, ChevronRight, Minus, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { useTitlebarLeftColumn } from "@/components/titlebar/left-column";
import { cssTimeToMs } from "@/lib/css-time";

/**
 * 标题栏式小图标钮（动作行，和标题栏左区那一对「收起侧栏 / 展开侧栏」同一个尺寸）：28px 正方（小一档控件的高度），圆角与行一致。
 */
export const SIDEBAR_ICON_BUTTON_CLASS =
  "shrink-0 h-(--control-h-sm) w-(--control-h-sm) flex items-center justify-center rounded-md hover:bg-hover transition-fast text-muted-foreground hover:text-foreground";

/** 收起态图标栏里的图标钮：32px 正方（与列表里的行同高），圆角与行一致。 */
const SIDEBAR_RAIL_BUTTON_CLASS =
  "h-(--control-h-md) w-(--control-h-md) flex items-center justify-center rounded-md transition-fast text-muted-foreground";

const HEADER_BLOCK_STYLE: CSSProperties = { background: "var(--color-layer-1)" };

/**
 * 折叠动画走到哪一步（两阶段动效）：
 * expanded / collapsed 是停稳的两个状态；collapsing / expanding 是过渡中的两个——
 * 这两步里展开态的内容和图标栏都是透明的，只有宽度在第二阶段滑动。
 */
export type SidebarFoldStage = "expanded" | "collapsing" | "collapsed" | "expanding";

interface SidebarFold {
  stage: SidebarFoldStage;
  /** 图标栏上的「搜索」用：记住「展开以后要让搜索框拿到焦点」。 */
  wantSearchFocus: () => void;
  takeSearchFocus: () => boolean;
}

const SidebarFoldContext = createContext<SidebarFold>({ stage: "expanded", wantSearchFocus: () => {}, takeSearchFocus: () => false });
const useSidebarFold = () => useContext(SidebarFoldContext);

/**
 * 从样式表里读一个时长令牌（毫秒）；读不到（比如测试环境没加载样式）用兜底值，和过渡用同一份令牌。
 * 读法走 cssTimeToMs：正式构建会把 `100ms` 压缩成 `.1s`，拿 parseFloat 读会得到 0.1（2026-12-08 在正式包上查出来的）。
 */
function motionMs(token: string, fallback: number): number {
  if (typeof window === "undefined") return fallback;
  const ms = cssTimeToMs(getComputedStyle(document.documentElement).getPropertyValue(token));
  return ms !== null && ms > 0 ? ms : fallback;
}

/**
 * 侧栏根：展开 225px、收起 56px（都随全局字号走）；`chat-sidebar` 类带着底色、右边线、投影和宽度的过渡。
 *
 * 折叠与展开分两步走，各部分什么时候显示由这里掌握、经上下文告诉头部块 / 列表 / 图标栏：
 *   收起：内容淡出 → 宽度滑到图标栏的宽度 → 图标栏淡入；
 *   展开：图标栏淡出 → 宽度滑回 → 内容淡入。
 * 目标在过渡中途反过来，就从现在这一步接着走（宽度过渡自己会反向）。系统开着「减少动画」时不做过渡、直接到位。
 * `onCollapse` / `onExpand`：怎么把这一栏收起、展开——报给标题栏，左区那一对「收起侧栏 / 展开侧栏」按的就是它们。
 */
export function WorkspaceSidebarRoot({
  collapsed,
  mode,
  onCollapse,
  onExpand,
  children,
}: {
  collapsed: boolean;
  /** 当前放的是哪一类内容（给样式钩子与自动化测试认）。 */
  mode: "sessions" | "tasks";
  onCollapse: () => void;
  onExpand: () => void;
  children: ReactNode;
}) {
  const [stage, setStage] = useState<SidebarFoldStage>(collapsed ? "collapsed" : "expanded");
  /** 宽度是不是图标栏的宽度：淡出结束才变，滑动结束才算到位。 */
  const [slim, setSlim] = useState(collapsed);
  const searchFocusWanted = useRef(false);

  // 目标一变，从现在停的那一步出发进入过渡
  useEffect(() => {
    setStage((now) => {
      if (now === (collapsed ? "collapsed" : "expanded")) return now;
      return collapsed ? "collapsing" : "expanding";
    });
  }, [collapsed]);

  useEffect(() => {
    if (stage !== "collapsing" && stage !== "expanding") return;
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const fade = reduced ? 0 : motionMs("--dur-fast", 100);
    const slide = reduced ? 0 : motionMs("--dur-slow", 300);
    let settle = 0;
    const begin = window.setTimeout(() => {
      setSlim(stage === "collapsing");
      // 滑动结束后多等一帧再算到位，免得最后一下的下一次变化把这段的过渡打断
      settle = window.setTimeout(() => setStage(stage === "collapsing" ? "collapsed" : "expanded"), slide + 40);
    }, fade);
    return () => {
      window.clearTimeout(begin);
      window.clearTimeout(settle);
    };
  }, [stage]);

  const wantSearchFocus = useCallback(() => {
    searchFocusWanted.current = true;
  }, []);
  const takeSearchFocus = useCallback(() => {
    const wanted = searchFocusWanted.current;
    searchFocusWanted.current = false;
    return wanted;
  }, []);
  const fold = useMemo<SidebarFold>(() => ({ stage, wantSearchFocus, takeSearchFocus }), [stage, wantSearchFocus, takeSearchFocus]);
  // 窗框融合（v0.10.1 需求1 B2-2）：告诉标题栏「我多宽、折叠到哪一步、怎么收起和展开」，它的左区跟着同宽、同一步调
  useTitlebarLeftColumn({ width: slim ? "var(--sidebar-rail-width)" : "var(--sidebar-width)", surface: "sidebar", stage, onCollapse, onExpand });
  return (
    <SidebarFoldContext.Provider value={fold}>
      <div
        data-sidebar-mode={mode}
        data-sidebar-stage={stage}
        className={cn("chat-sidebar flex flex-col shrink-0", slim ? "w-(--sidebar-rail-width)" : "w-(--sidebar-width)")}
      >
        {children}
      </div>
    </SidebarFoldContext.Provider>
  );
}

/**
 * 展开态的头部块（动作行、入口、搜索都在里面，同一层底色）。
 * 收起时只是藏起来、不卸载；过渡中与收起后对辅助技术隐藏、不可聚焦（停稳在展开态才活）。
 */
export function SidebarHeaderBlock({ children }: { children: ReactNode }) {
  const { stage } = useSidebarFold();
  const live = stage === "expanded";
  return (
    <div data-sidebar-fold={stage} inert={!live} aria-hidden={!live || undefined} className="flex flex-col" style={HEADER_BLOCK_STYLE}>
      {children}
    </div>
  );
}

/**
 * 动作行：头部块的第一行。一个撑满的主动作（新对话 / 新建任务）加几个小图标钮；高度跟着主动作走。
 * 左右留白和下面的入口行、搜索行一样多 3px 缩进（样式在 index.css 的侧栏一节）——「新对话」和「任务指挥台」
 * 两行的图标、文字左沿才对得齐（v0.10.0 用户实测反馈轮的裁决）。上面多留一点：它紧挨着标题栏那一排。
 */
export function SidebarActionsRow({ children }: { children: ReactNode }) {
  return <div data-sidebar-actions="" className="flex items-center gap-1.5 pt-2.5 pb-1">{children}</div>;
}

/**
 * 动作行的主动作：侧栏唯一的重按钮——38px 高、12px 圆角、抬起的面上加一圈 hairline 描边；
 * 图标 14px + 14px 文字加粗。
 */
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
        "flex-1 flex items-center gap-2.5 h-(--sidebar-primary-h) pl-2.5 pr-2 rounded-(--sidebar-primary-radius)",
        "bg-layer-4 shadow-panel transition-fast text-sm font-medium text-foreground",
        disabled ? "opacity-40 cursor-not-allowed" : "hover:shadow-prominent",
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

/** 入口块：紧挨动作行下方。左右留白比别的行多 3px 缩进（样式在 index.css 的侧栏一节），和列表里的行左边对齐。 */
export function SidebarEntriesBlock({ children }: { children: ReactNode }) {
  return <div data-sidebar-entries="">{children}</div>;
}

/**
 * 带字的入口行：去另一个工作区（会话模式的「任务指挥台」、任务模式的「会话工作区」）。
 * 和列表里的行同一个行系统（32px、圆角 10px）；字号 14px，与上方主动作一致。右侧可带一个数字角标。
 * 角标有两种色，两种事各用一种，人一眼分得清是在等什么：
 * - attention（缺省）：红底白字——任务层面「需要你处理」；
 * - waiting：「等你处理」的黄（--attention-waiting）、黑字——有几个会话里有事等你回答，
 *   和会话列表行首的黄点、项目标签的黄灯是同一种黄（v0.10.1 需求1 C-8）。
 */
export function SidebarEntryButton({
  entry,
  icon,
  label,
  title,
  onClick,
  badgeCount,
  badgeTone = "attention",
}: {
  /** 去哪儿（自动化测试的锚点）。 */
  entry: "command-center" | "sessions";
  icon: ReactNode;
  label: string;
  title?: string;
  onClick?: () => void;
  /** 需要你处理的任务数 / 有事等你回答的会话数；0 或空 = 不显示。 */
  badgeCount?: number;
  /** 角标是哪一种事（见上）。 */
  badgeTone?: "attention" | "waiting";
}) {
  const count = badgeCount ?? 0;
  return (
    <button
      type="button"
      data-workspace-entry={entry}
      data-command-center-entry={entry === "command-center" ? "sidebar" : undefined}
      onClick={onClick}
      title={title}
      className="flex h-(--row-h) w-full items-center gap-2.5 rounded-md pl-2.5 pr-2 text-sm transition-fast text-foreground/80 hover:bg-hover hover:text-foreground"
    >
      {icon}
      <span className="min-w-0 flex-1 truncate text-left leading-none pt-[1px] pb-[2px]">{label}</span>
      {count > 0 && (
        <span
          data-attention-count={count}
          data-badge-tone={badgeTone}
          className={cn(
            "shrink-0 rounded-full px-1.5 text-2xs font-medium leading-4 tabular-nums",
            badgeTone === "waiting" ? "bg-fill text-(--state-warn-ink)" : "bg-destructive text-destructive-foreground",
          )}
        >
          {count > 99 ? "99+" : count}
        </span>
      )}
    </button>
  );
}

/**
 * 搜索行：放大镜 + 输入框 + 右侧清除钮；`children` 是叠在输入框上的附加控件。
 * 左右留白和动作行、入口行出自同一条规则（样式在 index.css 的侧栏一节），放大镜落在和它们同一个图标左沿上。
 * 图标栏上的「搜索」会把侧栏展开，展开停稳后输入框拿到焦点（见 SidebarRailSearchButton）。
 */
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
  const fold = useSidebarFold();
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (fold.stage === "expanded" && fold.takeSearchFocus()) inputRef.current?.focus();
  }, [fold]);
  return (
    <div data-sidebar-search="" className="pt-0.5 pb-2">
      <div className="relative h-(--row-h)">
        <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--icon-search)]" />
        <Input
          ref={inputRef}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          // 占位放不下时（英文比中文长）鼠标放上去看得到全称
          title={placeholder}
          className="h-full pl-9 pr-7 !text-sm !leading-none shadow-none rounded-lg border-l3 truncate"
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
 * 列表的分组标题（「今天 (3)」 / 「进行中 (2)」）：一行 11px 的说明字，不是色带、不带上下线
 *（v0.10.1 需求1 B2-1：行与行之间不再画分隔线，靠色块缩进和留白分组）。
 * 标题的左沿和上面几行的图标在同一条线上（动作行盒子的留白 0.75rem + 10px；列表容器自己已经带了那 3px 缩进）。
 * count 给 null 表示「清单还没读到」：括号里写「–」，不写 0（同 D9 丙的规矩——没读到不下「一个都没有」的结论）。
 * `id`：这一组在语义上是「以这个标题为名的一组」（aria-labelledby 指到它）时给。
 * `badge`：标题后面的一个小记号（会话列表的「已归档」用一个小圆点说「里面有东西要看」）；只给人看。
 * `check`：多选态里标题前面的勾选框（v0.10.1 需求11）——它是一个单独的按钮，不嵌进标题的按钮里；
 * 给了就把标题按钮往右挪一格，勾选框的中心落在那条图标线的图标中心上（勾选框 20px、图标 14px，各让一半）。
 */
export function SidebarGroupHeader({
  label,
  count,
  open,
  onToggle,
  dataAttr,
  id,
  badge = null,
  check,
  labelNode,
  onContextMenu,
}: {
  label: string;
  count: number | null;
  open: boolean;
  onToggle: () => void;
  dataAttr?: string;
  id?: string;
  badge?: ReactNode;
  check?: { state: "none" | "some" | "all"; label: string; onToggle: () => void };
  /**
   * 换掉标题字的那一个节点（v0.10.3 需求19：任务分组标题条的行内改名）。给了就用它当标题
   * （展开箭头 / 计数照旧）——给的人自己管输入框的提交与取消。
   */
  labelNode?: ReactNode;
  /** 右键处理器（v0.10.3 需求19：分组标题条的「重命名分组 / 删除分组」菜单，
   *  由 ContextMenuTrigger asChild 递进来；转发给内部按钮）。 */
  onContextMenu?: React.MouseEventHandler;
}) {
  const toggle = (
    <button
      type="button"
      id={id}
      data-sidebar-group={dataAttr}
      aria-expanded={open}
      onClick={onToggle}
      onContextMenu={onContextMenu}
      className={cn(
        "flex w-full items-center gap-1.5 pr-2 pt-2.5 pb-1 text-2xs font-medium text-muted-foreground transition-fast hover:text-foreground",
        check ? "min-w-0 flex-1 pl-1" : "pl-[calc(0.75rem+0.625rem)]",
      )}
    >
      {labelNode ?? <span className="truncate">{label}</span>}
      {badge}
      <span className="tabular-nums">({count ?? "–"})</span>
      <span className="ml-1 flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground/70 hover:bg-hover hover:text-foreground">
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
      </span>
    </button>
  );
  if (!check) return toggle;
  return (
    <div data-sidebar-group-wrap={dataAttr} className="flex w-full items-center pl-[calc(0.75rem+0.4375rem)]">
      <SidebarGroupCheck state={check.state} label={check.label} onToggle={check.onToggle} />
      {toggle}
    </div>
  );
}

/**
 * 行首的勾选框（多选态里占状态灯的位置，v0.10.1 需求11）。只给人看：勾没勾由行按钮的 `aria-pressed` 说。
 * 比状态灯的槽位宽 2 像素——多选态里行上的字整体右移这一点点。
 */
export function SidebarRowCheck({ checked }: { checked: boolean }) {
  return (
    <span
      data-row-check={checked ? "true" : "false"}
      aria-hidden="true"
      className={cn(
        "flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] border transition-fast",
        checked ? "border-primary bg-primary/20 text-primary-ink" : "border-l3 bg-transparent",
      )}
    >
      {checked && <Check className="size-3" strokeWidth={3} />}
    </span>
  );
}

/**
 * 分组标题前面的勾选框：`state` 是这一组 一条没勾 / 勾了一部分 / 全勾 了。它是一个单独的按钮
 * （不嵌进标题的按钮里），按下去把整组勾上 / 去掉；这一组一条都没有时按不动。
 */
export function SidebarGroupCheck({
  state,
  label,
  onToggle,
}: {
  state: "none" | "some" | "all";
  label: string;
  onToggle: () => void;
}) {
  const checked = state === "all";
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state === "some" ? "mixed" : checked}
      aria-label={label}
      data-group-check={state}
      onClick={(event) => {
        // 它排在标题按钮旁边、不在里面；别让这一次点击再冒到别的东西上
        event.stopPropagation();
        onToggle();
      }}
      className={cn(
        "flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] border transition-fast",
        checked ? "border-primary bg-primary/20 text-primary-ink" : "border-l3 bg-transparent",
      )}
    >
      {state === "all" && <Check className="size-3" strokeWidth={3} />}
      {state === "some" && <Minus className="size-3" strokeWidth={3} />}
    </button>
  );
}

/** 行首状态灯的槽位（宽 12px，恒定占位）：蓝呼吸 = 进行中；绿 / 红 = 未读；红 = 需要你处理；黄 = 这个会话里有事等你回答。
 *  「等你处理」的黄读 --attention-waiting（主题契约警告色的实心底）——和项目标签的黄灯、会话头的标记、指挥台入口的角标是同一种黄。 */
export function SidebarRowLight({
  kind,
  title,
  ...rest
}: Omit<ComponentPropsWithoutRef<"span">, "title" | "children" | "className"> & {
  kind: "running" | "unread-done" | "unread-failed" | "attention" | "waiting" | "none";
  title?: string;
}) {
  return (
    <span
      {...rest}
      data-row-light={kind !== "none" ? kind : undefined}
      className="flex h-3.5 w-3 shrink-0 items-center justify-center"
      title={title}
    >
      {kind === "running" && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--tool-running)]" />}
      {kind === "unread-done" && <span className="h-1.5 w-1.5 rounded-full bg-(--state-ok)" />}
      {kind === "unread-failed" && <span className="h-1.5 w-1.5 rounded-full bg-(--state-err)" />}
      {kind === "attention" && <span className="h-1.5 w-1.5 rounded-full bg-destructive" />}
      {kind === "waiting" && <span className="h-1.5 w-1.5 rounded-full bg-(--attention-waiting)" />}
    </span>
  );
}

/**
 * 列表行（侧栏统一的行系统）：第一行 = 行首灯槽 + 标题 + 右侧小字（时间 / 进度），整行 32px；
 * 可选第二行小字（搜索命中预览 / 任务的状态与涉及空间），这时高度随内容走、下限 32px。
 * 行不画分隔线；悬停与选中的色块圆角 10px，左右各缩进 3px（缩进在列表容器上，见 index.css 的侧栏一节）。
 * 选中态与悬停态只在这里定。
 * `secondLineLines`：1 = 单行超出隐藏；2 = 最多两行（搜索命中预览）。
 * `secondLineTitle`：第二行被截断时的悬浮全文（任务行给；会话行的搜索预览不给）。
 * 其余属性（右键菜单触发器的、data-* 锚点、aria-*）原样落到按钮上。
 */
export function SidebarListRow({
  selected,
  onClick,
  leading,
  title,
  titleNode,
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
  /** 给了就取代 title 字符串渲染在同一个位置（v0.10.3 需求20：任务列表的行内改名输入框用；
   *  不给照旧）。输入框自己负责挡住点击冒泡，不把行选中触发。 */
  titleNode?: ReactNode;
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
        // items-start 留着：界面自动化靠「flex-col items-start」这一组类名认会话行；竖直居中靠 justify-center
        "flex flex-col w-full items-start justify-center pl-2.5 pr-1.5 rounded-md text-xs transition-fast",
        secondLine != null ? "min-h-(--row-h) py-1.5" : "h-(--row-h)",
        selected
          ? "bg-active text-foreground font-medium"
          : "text-muted-foreground hover:bg-hover hover:text-foreground",
      )}
    >
      <div className="flex items-center gap-3 w-full">
        {leading}
        <span className="truncate flex-1 text-left min-w-0 leading-none pt-[1px] pb-[2px]" title={titleAttr ?? title}>
          {titleNode ?? title}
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

/**
 * 列表区顶上的标题：回答「下面这份列表属于谁」——会话模式是项目（目录）名，任务模式是「任务指挥台」+ 范围徽标。
 * 固定在列表区顶上、不跟着列表滚：列表再长，也看得出这是哪个项目的会话。
 * 图标 14px，左沿和上面几行（新对话 / 任务指挥台 / 搜索）的图标在同一条线上：留白和那三行的盒子一样多
 * （0.75rem 让位 + 缩进），再加 10px（0.625rem，和按钮里的左内边距一样多）——和它们用同一套单位，根字号变了也对得齐。
 * 上面多留一截，不贴着头部块的下沿。
 */
export function SidebarListHeader({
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
  /** 还没有内容可显示时（如还没选项目）：名称用弱化色。 */
  muted?: boolean;
  badge?: string | null;
  badgeTitle?: string;
}) {
  return (
    <div
      data-sidebar-list-header=""
      className="flex shrink-0 items-center gap-2 pt-2.5 pb-0.5 pr-3 pl-[calc(1.375rem+var(--sidebar-paint-inset))]"
    >
      {icon}
      <span
        className={cn(
          "truncate text-xs font-semibold flex-1 min-w-0 leading-none pt-[1px] pb-[2px]",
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

/**
 * 列表区（v0.10.1 需求1 B2-1）：顶上的标题（`header`，给了才有）+ 滚动的容器 + 底部渐隐。
 * 标题不滚，滚的是下面的容器。还能往下滚时，列表最下面 24px 渐隐到侧栏底色，滚到底就收起。
 * 量的是三个滚动位置读数（scrollTop / clientHeight / scrollHeight），结果没变就不重画；
 * 滚动事件本来就一帧最多一次，尺寸变化由 ResizeObserver 补一次，内容增减在每次重画后量。
 * 安静滚动条与行色块的左右缩进在 index.css 的侧栏一节。
 */
export function SidebarListPanel({ header, children }: { header?: ReactNode; children: ReactNode }) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const { stage } = useSidebarFold();
  const live = stage === "expanded";
  const [fade, setFade] = useState(false);
  /** 还能往下滚 1 像素以上才画渐隐（贴着底时没有被盖住的内容）；收起后不画。 */
  const measure = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    setFade(live && scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 1);
  }, [live]);
  // 每次重画后量一遍：行数变了、分组收起了，滚动高度跟着变，滚动事件和尺寸监听都不会响
  useLayoutEffect(measure);
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    scroller.addEventListener("scroll", measure, { passive: true });
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", measure);
      observer.disconnect();
    };
  }, [measure]);
  return (
    <div data-sidebar-fold={stage} inert={!live} aria-hidden={!live || undefined} className="relative flex flex-1 min-h-0 flex-col">
      {header}
      <div ref={scrollerRef} data-sidebar-list="" className="min-h-0 flex-1 overflow-y-auto">
        {children}
      </div>
      {fade && (
        <div
          data-sidebar-list-fade=""
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-6"
        />
      )}
    </div>
  );
}

/**
 * 收起态的图标栏（56px；v0.10.1 需求1 B2-1）：一列调用方给的图标钮，从上到下是 设置、主动作（新对话 / 新建任务）、
 * 去另一个工作区、搜索。「展开侧栏」不在这里——它和展开态的「收起侧栏」在同一个位置：标题栏左区那一格
 * （这一栏把「怎么展开」报给标题栏，见 WorkspaceSidebarRoot）。
 * 与展开态的头部块互斥显示、都不卸载；只在停稳在收起态时才对辅助技术可见、可点。
 */
export function SidebarCollapsedRail({ children }: { children: ReactNode }) {
  const { stage } = useSidebarFold();
  const fold = stage === "expanded" ? "hidden" : stage === "collapsed" ? "shown" : "faded";
  const live = stage === "collapsed";
  return (
    <div
      data-sidebar-rail=""
      data-fold={fold}
      inert={!live}
      aria-hidden={!live || undefined}
      className="flex flex-col items-center gap-1.5 py-2"
      style={HEADER_BLOCK_STYLE}
    >
      {children}
    </div>
  );
}

/** 图标栏里的一个图标钮：32px 正方；每个都必须带名字（title 兼作读屏名字）。 */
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
        SIDEBAR_RAIL_BUTTON_CLASS,
        disabled ? "opacity-40 cursor-not-allowed" : "hover:bg-hover hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

/**
 * 图标栏上的「搜索」：点了把侧栏展开，展开停稳后搜索框拿到焦点（由 SidebarSearchBox 落实）。
 */
export function SidebarRailSearchButton({ onExpand }: { onExpand: () => void }) {
  const { t } = useTranslation();
  const { wantSearchFocus } = useSidebarFold();
  return (
    <SidebarRailActionButton
      title={t("nav.railSearch")}
      onClick={() => {
        wantSearchFocus();
        onExpand();
      }}
    >
      <Search className="h-4 w-4" />
    </SidebarRailActionButton>
  );
}
