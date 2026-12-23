import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CopyX, PanelRightClose, Pin, X } from "lucide-react";
import type { Project } from "@/types";
import { cn } from "@/lib/utils";
import { projectDisplayName } from "@/lib/project-display-name";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
import type { ProjectTabsState, TabLight } from "./use-project-tabs";
import { canCloseCurrentTab } from "./use-project-tabs";

/**
 * v0.9.6 需求4：标题栏项目标签（类浏览器 tab strip）+ 补充②③。
 *
 * - 当前项目标签：带操作按钮（关闭=回管理页）明显区分（用户裁决形态）。
 *   关闭钮只在关得了的时候画（v0.10.1 D38 甲，2026-12-13 用户裁决）：除当前标签以外一个打得开的
 *   标签都没有时不画，留一个等宽的占位。
 * - 固定标签（补充②）：切换离开的项目自动固定（回合结束不消失，手动解除
 *   前常驻）；会话状态灯——蓝=进行中 / 绿=完成 / 红=失败；点击直达该项目
 *   最近活跃会话；hover 显解除固定按钮。
 * - 顺序固定 + 拖拽（补充③，2026-11-03）：标签按 pins 顺序渲染（当前项目
 *   不强制首位——多标签场景位置不跳动；当前项目未固定时排末尾）；固定
 *   标签可按住拖拽调整位置（reorderPins 持久化）。
 * - 最小可读宽度与横向滚动（v0.10.1 需求1 B2-5，走查 UI-P2-7「标签多时只剩
 *   『jish…』」）：标签不再被挤成一个字——最窄 7.5rem（够放 4 个汉字），放不下时
 *   标签条横向滚：滚轮在标签条上横着滚、当前标签换了自己滚进视野、藏着标签的
 *   那一头渐隐；被挤出视野的标签亮着灯时，那一头点一个点（灯是「那边有事」的
 *   唯一线索，不能跟着标签一起看不见）。悬浮提示写全称 + 路径。
 * - 状态与数据由 useProjectTabs（父组件）供给；本组件纯渲染 + 拖拽交互。
 */

export interface ProjectTabsProps {
  currentProject: Project | null;
  projects: Project[] | null;
  /** 需求7 修3：标签显示名优先 custom_name（默认空间预置「默认空间」，
   * 覆盖目录名 JishuProjects 直出的观感问题）。 */
  projectMetas: Record<string, { custom_name?: string | null }> | null;
  tabs: ProjectTabsState;
  /** 切到目标项目的指定会话（agentId 对齐该会话所属智能体）。 */
  onSwitchToProject: (project: Project, sessionId: string | null, agentId: string | null) => void;
  /** 关闭当前项目标签（回管理页，复用既有切换流程）。 */
  onCloseCurrentProject: () => void;
  /** 需求11 右键菜单：关闭这个标签（当前标签走完整关闭链，非当前=取消固定）。 */
  onCloseTab?: (project: Project) => void;
  /** 需求11 右键菜单：关闭其他标签（保留被右键的这个；当前项目被关时壳层决定落点）。 */
  onCloseOthers?: (project: Project) => void;
  /** 需求11 右键菜单：关闭右侧标签（渲染序里它右边的全关）。 */
  onCloseRight?: (project: Project) => void;
  /** v0.9.8 需求15-F4：管理页占用内容区时当前项目标签降级弱化样式——
   * 白底高亮只属于「正在查看该项目」态（首跑 P2：高亮与内容不一致）。 */
  inactive?: boolean;
}

/** 灯的颜色。「等你处理」的黄读 --attention-waiting（主题契约警告色的实心底）——和会话列表行首的黄点、
 *  会话头的标记、指挥台入口的角标是同一种黄；别的灯照旧。 */
const LIGHT_CLASS: Record<TabLight, string> = {
  running: "bg-[var(--tool-running)]",
  done: "bg-(--state-ok)",
  failed: "bg-(--state-err)",
  waiting: "bg-(--attention-waiting)",
};

/** 状态灯谁更要紧：挤出视野的标签有好几个亮着时，那一头只点一个点，点最要紧的。 */
const LIGHT_RANK: Record<TabLight, number> = { done: 0, running: 1, failed: 2, waiting: 3 };

/** 标签条两头的情况：还藏没藏着标签、藏着的里面最要紧的一盏灯。 */
export interface TabStripEdges {
  left: boolean;
  right: boolean;
  lightLeft: TabLight | null;
  lightRight: TabLight | null;
}

const NO_EDGES: TabStripEdges = { left: false, right: false, lightLeft: null, lightRight: null };

/**
 * 按标签条的滚动位置和每个标签的位置算两头的情况（纯计算）。
 * 「藏着」指整个在视野外面；露出半截的不算。
 */
export function stripEdgesOf(
  strip: { scrollLeft: number; clientWidth: number; scrollWidth: number },
  tabs: Array<{ left: number; width: number; light: TabLight | undefined }>,
): TabStripEdges {
  const viewLeft = strip.scrollLeft;
  const viewRight = strip.scrollLeft + strip.clientWidth;
  let lightLeft: TabLight | null = null;
  let lightRight: TabLight | null = null;
  for (const tab of tabs) {
    if (tab.left + tab.width <= viewLeft + 0.5) {
      if (tab.light && (!lightLeft || LIGHT_RANK[tab.light] > LIGHT_RANK[lightLeft])) lightLeft = tab.light;
    } else if (tab.left >= viewRight - 0.5) {
      if (tab.light && (!lightRight || LIGHT_RANK[tab.light] > LIGHT_RANK[lightRight])) lightRight = tab.light;
    }
  }
  return {
    left: strip.scrollLeft > 0.5,
    right: viewRight < strip.scrollWidth - 0.5,
    lightLeft,
    lightRight,
  };
}

const sameEdges = (a: TabStripEdges, b: TabStripEdges) =>
  a.left === b.left && a.right === b.right && a.lightLeft === b.lightLeft && a.lightRight === b.lightRight;

/** 两头的点：挤出视野的标签的灯（进行中的那一个照旧呼吸）。 */
function EdgeLight({ side, light }: { side: "left" | "right"; light: TabLight }) {
  return (
    <span
      data-tab-edge-light={side}
      className={cn(
        "pointer-events-none absolute top-3 h-1.5 w-1.5 rounded-full",
        side === "left" ? "left-0.5" : "right-2",
        LIGHT_CLASS[light],
        light === "running" && "animate-pulse",
      )}
    />
  );
}

export function ProjectTabs({
  currentProject,
  projects,
  projectMetas,
  tabs,
  onSwitchToProject,
  onCloseCurrentProject,
  onCloseTab,
  onCloseOthers,
  onCloseRight,
  inactive = false,
}: ProjectTabsProps) {
  const { t } = useTranslation();
  const dragEnc = useRef<string | null>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const currentRef = useRef<HTMLDivElement | null>(null);
  const [edges, setEdges] = useState<TabStripEdges>(NO_EDGES);

  // ── 显示序（补充③）：置顶的在前（需求11，后置顶的更靠前），其余按 pins 原序
  //（当前项目在其中按其固定位置渲染，未固定过的当前项目排末尾）——切换项目时标签位置不跳动。 ──
  const orderedEntries: {
    enc: string;
    project: Project | null;
    isCurrent: boolean;
    light?: TabLight;
    last?: { sessionId: string; agentId: string };
  }[] = tabs.tabOrder.map(enc => {
    const isCurrent = enc === currentProject?.encoded_name;
    return {
      enc,
      project: projects?.find(p => p.encoded_name === enc) ?? (isCurrent ? currentProject : null),
      isCurrent,
      light: tabs.lights[enc],
      last: tabs.lastSession[enc],
    };
  });
  const displayName = (proj: Project | null | undefined): string => {
    if (!proj) return "";
    return projectDisplayName(proj, projectMetas?.[proj.encoded_name], t);
  };

  if (currentProject && !tabs.tabOrder.includes(currentProject.encoded_name)) {
    orderedEntries.push({ enc: currentProject.encoded_name, project: currentProject, isCurrent: true });
  }
  const visible = orderedEntries.filter(e => e.project);
  // v0.10.1 D38 甲（2026-12-13 用户裁决）：除当前标签以外一个打得开的标签都没有时，不画关闭钮——
  // 关了也没有别的标签可去。固定名单里可能留着项目已经不在清单里的条目，它们不算（和关闭时找接盘标签同一条判断）。
  const canCloseCurrent =
    !!currentProject &&
    canCloseCurrentTab(tabs.pins, currentProject.encoded_name, (encoded) => projects?.some(p => p.encoded_name === encoded) ?? false);

  // ── 横向滚动（B2-5）：标签条放不下时自己滚 ──
  /** 量两头：还藏没藏着标签、藏着的里面有没有亮着的灯。 */
  const syncEdges = useCallback(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const slots = [...strip.querySelectorAll<HTMLElement>("[data-project-tab]")].map(el => ({
      left: el.offsetLeft,
      width: el.offsetWidth,
      light: el.dataset.light as TabLight | undefined,
    }));
    const next = stripEdgesOf(strip, slots);
    setEdges(prev => (sameEdges(prev, next) ? prev : next));
  }, []);
  /** 把当前标签滚进视野。 */
  const revealCurrent = useCallback(() => {
    const strip = stripRef.current;
    const tab = currentRef.current;
    if (!strip || !tab) return;
    const left = tab.offsetLeft;
    const right = left + tab.offsetWidth;
    if (left < strip.scrollLeft) strip.scrollLeft = left;
    else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth;
  }, []);

  // 滚动、窗口变宽变窄、标签多了少了、灯亮了灭了，两头都要重量
  const lightsKey = visible.map(e => e.light ?? "-").join(",");
  const tabCountRef = useRef(0);
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    // 标签变多了要把当前标签再滚进视野一次：经「+」打开项目时，上一个项目是晚一步才固定成标签的，
    // 它插进来会把排在末尾的当前标签顶出视野。变少了不滚——人正滚到左边关标签，跳回去会打断。
    if (visible.length > tabCountRef.current) revealCurrent();
    tabCountRef.current = visible.length;
    syncEdges();
    strip.addEventListener("scroll", syncEdges, { passive: true });
    const observers: ResizeObserver[] = [];
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(syncEdges);
      observer.observe(strip);
      for (const tab of strip.querySelectorAll("[data-project-tab]")) observer.observe(tab);
      observers.push(observer);
    }
    return () => {
      strip.removeEventListener("scroll", syncEdges);
      for (const observer of observers) observer.disconnect();
    };
  }, [syncEdges, visible.length, lightsKey, revealCurrent]);
  // 当前标签换了：滚到看得见它（经「+」打开的项目排在最末尾，不滚的话看不到自己刚打开的那个）
  useLayoutEffect(() => {
    revealCurrent();
    syncEdges();
  }, [currentProject?.encoded_name, revealCurrent, syncEdges]);

  if (visible.length === 0) return null;

  /** 需求11：单个标签的右键菜单（关闭/关闭其他/关闭右侧/置顶标签）。
   * 置灰：关了以后一个标签都不剩（当前标签同 canCloseCurrent 口径）；
   * 只剩自己一个（关闭其他）；右边没有别的标签（关闭右侧）。 */
  const renderTabMenu = (enc: string, project: Project, isCurrent: boolean, at: number) => {
    const canCloseThis = isCurrent ? canCloseCurrent : true;
    const canCloseOthers = visible.length > 1;
    const canCloseRight = at < visible.length - 1;
    const toppedHere = tabs.topped.includes(enc);
    const topIt = () => {
      // 当前标签可能还未固定（不在 pins）：置顶先补固定（置顶 ⊆ pins 的不变式）
      if (!tabs.pins.includes(enc)) tabs.pinProject(enc);
      tabs.topProject(enc);
    };
    return (
      <ContextMenuContent>
        <ContextMenuItem
          data-tab-menu-close
          disabled={!canCloseThis}
          onClick={() => (isCurrent ? onCloseCurrentProject() : onCloseTab?.(project))}
        >
          <X className="h-3.5 w-3.5 mr-2" />
          {t("titlebar.closeTab", "关闭标签")}
        </ContextMenuItem>
        <ContextMenuItem
          data-tab-menu-close-others
          disabled={!canCloseOthers}
          onClick={() => onCloseOthers?.(project)}
        >
          {/* 需求16：每一项都带图标——两张叠着的方片、后面那张带叉：留着最前面自己，划掉其他（图标规矩见需求16 批次01 的 02） */}
          <CopyX className="h-3.5 w-3.5 mr-2" />
          {t("titlebar.closeOthers", "关闭其他标签")}
        </ContextMenuItem>
        <ContextMenuItem
          data-tab-menu-close-right
          disabled={!canCloseRight}
          onClick={() => onCloseRight?.(project)}
        >
          {/* 需求16：右边收起——面板右半带叉（右侧栏收起钮同款，图标规矩见需求16 批次01 的 02） */}
          <PanelRightClose className="h-3.5 w-3.5 mr-2" />
          {t("titlebar.closeRight", "关闭右侧标签")}
        </ContextMenuItem>
        <ContextMenuItem
          data-tab-menu-top
          onClick={toppedHere ? () => tabs.untopProject(enc) : topIt}
        >
          <Pin className={cn("h-3.5 w-3.5 mr-2", toppedHere && "fill-current")} />
          {toppedHere ? t("titlebar.untopTab", "取消置顶") : t("titlebar.topTab", "置顶标签")}
        </ContextMenuItem>
      </ContextMenuContent>
    );
  };

  const overflowKind =
    edges.left && edges.right ? "both" : edges.left ? "left" : edges.right ? "right" : undefined;

  const onWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    const strip = stripRef.current;
    if (!strip || strip.scrollWidth <= strip.clientWidth) return;
    // 竖着滚的滚轮在标签条上当作横向滚（触控板自带的横向滚动本来就走得通）
    const delta = Math.abs(event.deltaY) > Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
    strip.scrollLeft += delta;
  };

  // 补充⑧修复（2026-11-04）：根不再 flex-1 占满——按内容宽度收缩，右侧
  // 剩余区域留给外层 drag 拖拽区（占满导致窗口无法拖动，用户实测 BUG）。
  // B2-5 起外面多一层只负责定位两头的点；滚动的是里面那一层。
  return (
    <div
      className="relative flex h-full w-fit min-w-0 max-w-full items-end"
      style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
    >
      <div
        ref={stripRef}
        data-tab-strip=""
        data-tab-overflow={overflowKind}
        onWheel={onWheel}
        className="relative flex h-full min-w-0 items-end gap-0.5 overflow-x-auto pr-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {visible.map(({ enc, project, isCurrent, light, last }, at) =>
          isCurrent ? (
            // ── 当前项目标签（带关闭操作；不可拖拽——不在 pins 序中） ──
            <ContextMenu key={enc}>
              <ContextMenuTrigger asChild>
            <div
              ref={currentRef}
              data-project-tab=""
              data-light={light}
              className={cn(
                // 间隙比固定标签紧一档（gap-1）：反馈#1 把灯位加到和关闭钮等宽之后，最小宽度（min-w-30）下
                // 名字只剩约 3.9 个字，不够「截断后至少留 4 个字」；两侧各让出半格就够（真机 UL-16 量的）。
                "group relative flex h-9 max-w-56 min-w-30 shrink items-center gap-1 rounded-t-md border border-b-0 px-3",
                inactive
                  ? // 需求15-F4：管理页占用时去白底（高亮≠正在查看）
                    "border-transparent text-muted-foreground"
                  : // v0.10.1 需求1 B2-2（窗框融合）：标签条落在和内容同一个底色的那一排上，当前标签是抬起的卡
                    "bg-card text-foreground",
              )}
              title={`${displayName(project)}\n${project!.path}`}
            >
              {/* 补充⑨：当前标签灯——蓝(呼吸)=本会话进行中；绿/红不会出现
                  （正在查看不产生未读）；空闲无点占位保留（宽度不变）。
                  反馈#1：灯位与右侧关闭钮等宽（两侧对称），文字居中才按整个标签算。 */}
              <span className="flex h-2 w-4.5 shrink-0 items-center justify-center">
                {light && (
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      LIGHT_CLASS[light],
                      light === "running" && "animate-pulse",
                    )}
                  />
                )}
              </span>
              {/* 反馈#1：文字吃满两侧之间的剩余区域并居中——短名（如 OA）在
                  min-w-30 撑出的余量里也居中；长名照旧 truncate。 */}
              <span className="flex-1 truncate text-center text-xs font-medium">{displayName(project)}</span>
              {canCloseCurrent ? (
                <button
                  type="button"
                  onClick={onCloseCurrentProject}
                  className="flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-sm text-muted-foreground opacity-60 transition-fast hover:bg-hover hover:opacity-100"
                  title={t("titlebar.closeProject", "关闭当前项目")}
                  aria-label={t("titlebar.closeProject", "关闭当前项目")}
                >
                  <X className="h-3 w-3" />
                </button>
              ) : (
                // 关不了的时候不画关闭钮，等宽的占位留着：文字居中是按整个标签算的，宽度不能跟着变。
                <span data-tab-close-placeholder="" className="h-4.5 w-4.5 shrink-0" />
              )}
            </div>
              </ContextMenuTrigger>
              {renderTabMenu(enc, project!, true, at)}
            </ContextMenu>
          ) : (
            // ── 固定标签（可拖拽重排；状态灯；hover 解除固定） ──
            <ContextMenu key={enc}>
              <ContextMenuTrigger asChild>
            <div
              draggable={!tabs.topped.includes(enc)}
              data-project-tab=""
              data-light={light}
              onDragStart={e => {
                dragEnc.current = enc;
                // jsdom（vitest）的合成 DragEvent 无 dataTransfer——可选链防
                // unhandled error（真浏览器恒有，此处仅测试环境卫生）。
                if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
              }}
              onDragOver={e => e.preventDefault()}
              onDrop={e => {
                e.preventDefault();
                if (dragEnc.current && dragEnc.current !== enc && !tabs.topped.includes(enc)) {
                  tabs.reorderPins(dragEnc.current, enc);
                }
                dragEnc.current = null;
              }}
              className={cn(
                "group relative flex h-8 max-w-44 min-w-30 shrink cursor-pointer items-center gap-1.5 self-end rounded-t-md px-3 text-xs transition-fast",
                // v0.10.1 反馈#2：回合在跑的固定标签不再铺高亮底——蓝点已经说明
                // 「有输出」，铺底会盖过当前标签那张唯一的「抬起的卡」。底色一律
                // 同空闲固定标签，悬停态照旧。
                "text-muted-foreground hover:bg-hover hover:text-foreground",
              )}
              title={`${displayName(project)}\n${project!.path}`}
              onClick={() => {
                // 补充⑨：查看=已读——清该项目绿/红未读（running 蓝保留）。
                tabs.clearLight(enc);
                onSwitchToProject(project!, last?.sessionId ?? null, last?.agentId ?? null);
              }}
            >
              {/* 状态灯（补充⑨）：蓝(呼吸)=进行中 / 绿=完成未读 / 红=失败未读
                  ——未读在查看（点击切换）后消失；空闲无点但占位保留（标签宽度
                  不随有无点变化）。反馈#1：灯位与右侧关闭钮等宽（两侧对称）。 */}
              <span className="flex h-2 w-4 shrink-0 items-center justify-center">
                {light && (
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      LIGHT_CLASS[light],
                      light === "running" && "animate-pulse",
                    )}
                  />
                )}
              </span>
              {/* 反馈#1：文字吃满两侧之间的剩余区域并居中——短名在 min-w-30
                  撑出的余量里也居中；长名照旧 truncate。 */}
              <span className="flex-1 truncate text-center">{displayName(project)}</span>
              {/* 关闭标签=取消固定（用户裁决 2026-11-03：出现即默认固定，无需独立
                  固定/解除按钮——关闭即取消；hover 显示，点击不冒泡到切换）。 */}
              <button
                type="button"
                onClick={e => {
                  e.stopPropagation();
                  tabs.unpinProject(enc);
                }}
                className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground/70 hover:bg-hover hover:text-foreground"
                title={t("titlebar.closeTab", "关闭标签")}
                aria-label={t("titlebar.closeTab", "关闭标签")}
              >
                <X className="h-3 w-3" />
              </button>
            </div>
              </ContextMenuTrigger>
              {renderTabMenu(enc, project!, false, at)}
            </ContextMenu>
          ),
        )}
        {/* 无当前项目（管理页）但存在固定标签时的视觉锚 */}
        {visible.some(e => !e.isCurrent) && !currentProject && (
          <div
            className="flex items-center gap-1 self-center pl-1 text-muted-foreground/60"
            title={t("titlebar.pinnedHint", "已固定的项目")}
          >
            <Pin className="h-3 w-3" />
          </div>
        )}
      </div>
      {edges.lightLeft && <EdgeLight side="left" light={edges.lightLeft} />}
      {edges.lightRight && <EdgeLight side="right" light={edges.lightRight} />}
    </div>
  );
}
