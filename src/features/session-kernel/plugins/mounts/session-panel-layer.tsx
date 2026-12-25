import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { devLog } from "@/lib/dev-log";
import { getCurrentWindow as tauriGetCurrentWindow } from "@tauri-apps/api/window";
import { ChartPie, LayoutGrid, ListTodo, Minimize2, Package, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  EDGE_PANEL_WIDTH,
  FLOAT_MIN_H,
  FLOAT_MIN_W,
  clampFloatRect,
  loadLayout,
  panelLayoutOf,
  saveLayout,
  type DockSlot,
  type FloatRect,
  type SessionLayoutState,
} from "../../shell/dock-layout";
import {
  closeSessionSidebar,
  collapseSessionSidebar,
  expandSessionSidebar,
  openSessionSidebar,
  useSessionSidebar,
  type SidebarOccupant,
} from "../../shell/session-sidebar";
import { usePanelActivation, consumePanelActivation } from "../../shell/panel-activation";
import { resolvePluginIcon } from "@/components/ui/icon-picker";
import { RightSidebarCapsule } from "@/components/sidebar/right-sidebar";
import { useAllPluginBehaviors, type PluginBehaviorConfig } from "../config-plane";
import { listSessionPlugins, useEnabledSessionPlugins } from "../registry";
import { dockPanelsOf, sidebarPanelsOf } from "../types";
import type { SessionKernelContext, SessionPluginDescriptor } from "../types";
import { CapabilityHubPopover } from "./capability-hub-popover";

/**
 * 停靠面板宿主（v0.9.2 需求1）：五槽位 + 拖拽 + 浮动窗口。
 *
 * 交互规范（2026-09-10 用户裁决，二轮调整；2026-09-11 三轮调整）：
 * - **单选模式**：同一时间只展开一个面板，点另一个 = 切换（先收旧再展新）
 * - 能力中心按钮图标 = **当前展开的插件图标**（无展开时显示 LayoutGrid）
 * - 能力中心按钮点击顺序：**有面板展开 → 收起该面板（图标复位 LayoutGrid）**；
 *   无面板展开 → 弹出能力列表（再点关闭列表）。此前无论何种状态都弹列表，
 *   导致"选了面板后再点图标"无法收起面板（用户 2026-09-11 反馈）
 * - 面板卡片：图标在上、名称在下（用量看板/搜索看板）；清单本身与任务看板共用一份
 *   （`capability-hub-popover.tsx`：名字怎么显示、按 Esc 关清单都在那里）
 * - 点击面板外自动折叠当前面板 + 关闭能力列表（非最大化窗口限定面板折叠）
 * - 快捷键框架（描述符 shortcut 字段，暂无默认绑定）
 */

const PANEL_DRAG_MIME = "application/x-jishu-panel";

/**
 * 「已见调用」集合的封顶（走查修复轮 F7）：集合按设计不随会话重置（切回旧会话回放
 * 不弹靠它），但长会话连用只增不减——每个工具调用号一个串。超过上限按 Set 插入序
 * 逐最旧淘汰到上限内，集合有界（千级调用号 ≈ 几十 KB）。不走「清空 + 首拍重录」式
 * 整体重建：超长会话（历史调用数超上限）每一拍回放都会把集合重新记满、拍末又触发
 * 重建、下一拍又是首拍——新调用永远轮不到弹（活锁）；逐最旧淘汰没有这个问题。
 */
export const AUTO_OPEN_SEEN_CAP = 512;

interface PanelEntry {
  id: string;
  title: string;
  slot: DockSlot;
  hidden: boolean;
  /** 需求13 二轮：活动功能的胶囊态（仅 float 悬浮窗缩小时）。 */
  collapsed?: boolean;
  floatRect?: FloatRect;
  Component: React.ComponentType<{ ctx: SessionKernelContext }>;
  /** 需求13 三轮：胶囊信息缩略渲染（缺省 fallback 图标+标题）。 */
  CapsuleComponent?: React.ComponentType<{ ctx: SessionKernelContext }>;
}

/** 插件图标映射（按插件 id → lucide 图标组件）——内置 TS 件的声明暂驻代码
 *（无清单可载；M6 批3 内置件外置时随迁为清单声明）。 */
const PLUGIN_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  "session.todo-board": ListTodo,
  "session.usage": ChartPie,
  "session.search": Search,
  "session.artifacts": Package,
};

/** 需求14 M4（B15）：图标解析优先级 = 清单声明（[plugin].icon →
 *  icon-picker 注册表）> 内置 id 映射（PLUGIN_ICONS）> LayoutGrid——
 *  新插件从此不再一律回退同一图标。 */
function pluginIconOf(pluginId: string): React.ComponentType<{ className?: string }> {
  const declared = listSessionPlugins().find((p) => p.id === pluginId)?.icon;
  if (declared) return resolvePluginIcon(declared);
  return PLUGIN_ICONS[pluginId] ?? LayoutGrid;
}

/** 需求13 五轮：插件声明的 dock 槽位（showPanel 无记录时的 fallback 真源）。 */
function declaredSlotOf(pluginId: string): DockSlot | undefined {
  for (const plugin of listSessionPlugins()) {
    if (plugin.id !== pluginId) continue;
    for (const mount of dockPanelsOf(plugin)) return mount.defaultSlot;
    return undefined;
  }
  return undefined;
}

function isWindowMaximized(): boolean {
  return window.innerWidth * window.innerHeight >= screen.width * screen.height * 0.92;
}

/** 自动展开的判定（纯函数）：本次会话该展开哪个「每次自动展开」的面板（单选
 *  互斥取第一个命中的）；没有命中的返回 null。 */
export function resolveAutoOpen(input: {
  plugins: SessionPluginDescriptor[];
  enabled: Set<string>;
  behaviors: Record<string, PluginBehaviorConfig>;
}): string | null {
  for (const plugin of input.plugins) {
    if (!input.enabled.has(plugin.id)) continue;
    const bhv = input.behaviors[plugin.id];
    if (bhv?.autoOpen !== "every-session") continue;
    if (!dockPanelsOf(plugin).length && !sidebarPanelsOf(plugin).length) continue;
    return plugin.id;
  }
  return null;
}

export function SessionPanelLayer({ ctx }: { ctx: SessionKernelContext }) {
  const { t } = useTranslation();
  const enabled = useEnabledSessionPlugins();
  // 批次4：使用行为键（管理面设置 tab 驱动，保存热生效）：默认归所/
  // 自动展开策略。
  const behaviors = useAllPluginBehaviors();
  const [layout, setLayout] = useState<SessionLayoutState>(() => loadLayout());
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [hubOpen, setHubOpen] = useState(false);
  const closeHub = useCallback(() => setHubOpen(false), []);
  const layerRef = useRef<HTMLDivElement>(null);
  const hubRef = useRef<HTMLDivElement>(null);
  // v0.9.5 需求12（2026-10-10 改版）：最近展开的面板 id——进入全屏时自动
  // 展开（用户裁决「全屏的时候自动展开」）；仅记忆本会话内使用过的面板，
  // 无记忆不动（不硬编码任何插件）。
  const lastOpenedRef = useRef<string | null>(null);
  // showPanel 稳定转发（全屏 effect 先于 showPanel 定义引用）。
  const showPanelStableRef = useRef<(id: string, source?: string) => void>(() => {});

  useEffect(() => {
    saveLayout(layout);
  }, [layout]);

  // 需求12：全屏自动展开——Tauri 窗口进入全屏（onResized→isFullscreen）
  // 展开最近使用的面板；退出全屏不强制收起（用户自己控制）。浏览器环境
  // 守卫同 app.tsx 惯例。
  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    let disposed = false;
    let lastFullscreen = false;
    const win = tauriGetCurrentWindow();
    const sync = async () => {
      try {
        const fs = await win.isFullscreen();
        if (disposed || fs === lastFullscreen) return;
        lastFullscreen = fs;
        if (fs && lastOpenedRef.current) {
          devLog("panel", "进入全屏：自动展开最近面板", { id: lastOpenedRef.current, action: "fullscreen-auto-open" });
          showPanelStableRef.current(lastOpenedRef.current);
        }
      } catch {
        /* IPC 失败静默 */
      }
    };
    void sync();
    const unlisten = win.onResized(() => void sync());
    return () => {
      disposed = true;
      void unlisten.then((fn) => fn());
    };
  }, []);

  // ── 单选切换：展开一个时收起其他（需求12 四轮：展开幂等化）──
  const showPanel = useCallback((id: string, source = "hub") => {
    // 需求12 四轮：目标已是唯一可见面板 → 幂等跳过（不切换关闭）。此前
    // wasSoleVisible 翻转语义在「胶囊点击+自动打开」等并发信号下把刚展开
    // 的面板又翻回关闭（实测日志 3ms 连续两次展开即「一闪就关」根因）；
    // 显式收起走 hidePanel（能力中心按钮路径）。
    const target = layout.panels[id];
    const visibleCount = Object.values(layout.panels).filter((p) => !p.hidden).length;
    if (target && !target.hidden && visibleCount === 1) {
      devLog("panel", `面板已展开（幂等跳过）：${id}`, { id, source });
      lastOpenedRef.current = id;
      return;
    }
    devLog("panel", `面板展开：${id}`, { id, source });
    lastOpenedRef.current = id;
    setLayout((prev) => {
      const next = { ...prev, panels: { ...prev.panels } };
      // 先收起所有（需求13 二轮：清除胶囊态——切换活动功能时旧的连同胶囊隐藏）
      for (const [pid, panel] of Object.entries(next.panels)) {
        if (!panel.hidden || panel.collapsed) {
          next.panels[pid] = { ...panel, hidden: true, collapsed: false };
        }
      }
      // 展开目标（幂等语义——不再有切换关闭分支）。需求13 五轮：无布局
      // 记录时的 fallback 槽位用插件声明（declaredSlotOf；弹窗类为 float）。
      const declaredSlot = declaredSlotOf(id) ?? ("right" as DockSlot);
      const current = next.panels[id] ?? { slot: declaredSlot, hidden: true };
      next.panels[id] = { ...current, hidden: false, collapsed: false };
      return next;
    });
  }, [layout]);

  /** 需求12 四轮：显式收起（能力中心按钮「有展开点它=收起」的专用路径，
   * 与 showPanel 幂等化解耦）。 */
  const hidePanel = useCallback((id: string) => {
    devLog("panel", `面板收起：${id}`, { id, action: "hide" });
    setLayout((prev) => {
      const target = prev.panels[id];
      if (!target) return prev;
      return {
        ...prev,
        panels: { ...prev.panels, [id]: { ...target, hidden: true, collapsed: false } },
      };
    });
  }, []);

  // 需求12：每渲染刷新稳定转发（全屏自动展开经此调用最新 showPanel）。
  showPanelStableRef.current = showPanel;

  // 需求12 二轮：插件侧「自动打开面板」跨层信号（如待办新增自动展开）——
  // DOM 事件桥（插件组件无法直接触达 showPanel）。
  useEffect(() => {
    const onOpen = (e: Event) => {
      const id = (e as CustomEvent<{ id?: string }>).detail?.id;
      if (id) showPanelStableRef.current(id);
    };
    window.addEventListener("jishu:open-panel", onOpen);
    return () => window.removeEventListener("jishu:open-panel", onOpen);
  }, []);

  // ── 需求12 四轮：自动打开通用底座监测 ──
  // 收集全部启用插件的 dock-panel autoOpenOn 声明，订阅消息流：新出现的
  // tool_use 块（call id 增量）匹配声明（tool 名 + inputContains 字段）→
  // showPanel（幂等）。首轮消息（历史回放）只记 seen 不触发；程序化通道
  // （CustomEvent）保留供插件运行时逻辑使用。
  // v0.10.3 需求13（修「不自动弹开」）：「已见调用」与「首拍
  // 只记不弹」原先记在 effect 局部变量——effect 依赖 [enabled, ctx]，而
  // ctx 随每条消息更新重建（chat-page 的 useMemo 依赖 ctxMessages），重建
  // 即重头再来：刚到的 create 在重订阅的首次回放里被当成历史记掉，之后的
  // 发布再见不到新 id，于是一次也不弹。修法不改判定规则，只把两样记忆挂到
  // 组件级 ref 跨重挂保留：重挂回放里「没见过的新调用」照常触发；历史仍
  // 不弹。ref 不按会话重置是有意的——切回旧会话时回放全在 seen 里，旧会话
  // 的待办不会把面板重新弹开。
  // 走查修复轮 F7：集合封顶（AUTO_OPEN_SEEN_CAP，见下方常量）。
  const autoOpenSeenRef = useRef<{ seen: Set<string>; started: boolean }>({
    seen: new Set(),
    started: false,
  });
  useEffect(() => {
    const declares: Array<{ pluginId: string; tool: string; inputContains?: Record<string, string> }> = [];
    for (const plugin of listSessionPlugins()) {
      if (!enabled.has(plugin.id)) continue;
      for (const mount of dockPanelsOf(plugin)) {
        if (mount.autoOpenOn) {
          declares.push({ pluginId: plugin.id, ...mount.autoOpenOn });
        }
      }
    }
    if (declares.length === 0) return;
    const seen = autoOpenSeenRef.current.seen;
    return ctx.subscribe.messages((msgs) => {
      const first = !autoOpenSeenRef.current.started;
      let replayed = 0;
      for (const msg of msgs) {
        for (const block of msg.blocks) {
          if (block.type !== "tool_use" || !block.id) continue;
          if (seen.has(block.id)) continue;
          seen.add(block.id);
          if (first) continue;
          replayed++;
          for (const d of declares) {
            if (block.text !== d.tool) continue;
            if (d.inputContains) {
              const input = (block.input ?? {}) as Record<string, unknown>;
              const match = Object.entries(d.inputContains).every(
                ([k, v]) => String(input[k]) === v,
              );
              if (!match) continue;
            }
            devLog("panel", `自动打开（工具触发）：${d.pluginId}`, {
              id: d.pluginId,
              tool: d.tool,
              callId: block.id,
              action: "auto-open",
            });
            showPanelStableRef.current(d.pluginId, "auto");
            break;
          }
        }
      }
      if (first) {
        autoOpenSeenRef.current.started = true;
        devLog("panel", "自动打开监测启动：首拍回放只记不弹", {
          plugins: declares.map((d) => d.pluginId),
          历史调用数: seen.size,
          action: "auto-open-start",
        });
      } else if (replayed > 0) {
        // 重挂回放里混进了没见过的新调用——旧代码正是在这一拍把它们吞掉
        // （缺陷现场），修后照常触发；这里留下分支决策的凭据。
        devLog("panel", "自动打开监测重挂：回放补记新调用并照常判定", {
          新见调用数: replayed,
          已见总数: seen.size,
          action: "auto-open-replay",
        });
      }
      // 走查修复轮 F7：封顶淘汰（集合按设计不随会话重置，长会话连用只增不减）。
      // 按 Set 插入序逐最旧淘汰到上限内——不用「清空 + 首拍重录」的整体重建：
      // 超长会话每拍回放都重新记满、拍末又重建，新调用永远轮不到弹（活锁，
      // 见 AUTO_OPEN_SEEN_CAP 注释）。被淘汰的最早那批调用号若在消息列表里重见，
      // 会被当新调用弹一次面板（showPanel 幂等，之后重新入集合不再弹）。
      if (seen.size > AUTO_OPEN_SEEN_CAP) {
        const before = seen.size;
        let evict = before - AUTO_OPEN_SEEN_CAP;
        for (const id of seen) {
          if (evict <= 0) break;
          seen.delete(id);
          evict -= 1;
        }
        devLog("panel", "自动打开已见集合封顶，逐最旧淘汰", {
          上限: AUTO_OPEN_SEEN_CAP,
          淘汰前: before,
          淘汰后: seen.size,
          action: "auto-open-evict",
        });
      }
    });
  }, [enabled, ctx]);

  /** 需求13 二轮：缩小为胶囊——活动功能保留胶囊态（hidden+collapsed）；
   * 仅 float 悬浮窗缩小为胶囊，停靠槽收起维持原 hidden 语义（无胶囊）。 */
  const collapsePanel = useCallback((id: string) => {
    devLog("panel", `面板缩小为胶囊：${id}`, { id, action: "collapse" });
    setLayout((prev) => {
      const target = prev.panels[id];
      if (!target) return prev;
      // 需求13 六轮：不判槽位——任何面板缩小=胶囊（日志实证 slot 判断链
      // 在脏记录下失效；统一形态也符合「所有弹窗类插件」口径）。
      return {
        ...prev,
        panels: { ...prev.panels, [id]: { ...target, hidden: true, collapsed: true } },
      };
    });
  }, []);

  // ── 点击面板外部：关闭能力列表（任意窗口形态）；非最大化窗口同时折叠当前面板 ──
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement;
      if (hubRef.current?.contains(target)) return;
      setHubOpen(false);
      if (isWindowMaximized()) return;
      if (layerRef.current?.contains(target)) return;
      // v0.10.3 需求13 批次05：右侧侧栏（产物中心文件预览 / 待办的子代理过程，公共 RightSidebar）
      // 是面板面、不是「外面」——在它里面点（如过程侧栏的「回到待办」）不把悬浮卡片缩成胶囊；
      // 批次04 定的「回到待办 = 关侧栏、卡片是落点」才落得下来（此前那一击同时把卡片缩成了胶囊，
      // 落点变成一枚小牌）。侧栏外真正的「外面」照旧缩。
      if (target.closest("[data-right-sidebar]")) return;
      setLayout((prev) => {
        // 需求13 五轮（用户裁决）：非最大化点击外部 = 缩小——float 悬浮窗
        // 缩为胶囊（hidden+collapsed，与手动缩小同形态）。
        // v0.10.3 需求13：停靠槽豁免——侧边栏是「停住的」，点外面不缩成
        // 胶囊也不收起；只有 float 悬浮窗照旧缩小（悬浮形态不变）。
        const hasVisible = Object.values(prev.panels).some((p) => !p.hidden);
        if (!hasVisible) return prev;
        const next = { ...prev, panels: { ...prev.panels } };
        const shrunk: string[] = [];
        const dockedKept: string[] = [];
        for (const [id, panel] of Object.entries(next.panels)) {
          if (panel.hidden) continue;
          if (panel.slot !== "float") {
            dockedKept.push(id);
            continue;
          }
          next.panels[id] = { ...panel, hidden: true, collapsed: true };
          shrunk.push(id);
        }
        if (shrunk.length === 0) return prev;
        devLog("panel", "点击外部：悬浮面板缩小为胶囊（停靠面板不受影响）", {
          shrunk,
          停靠保留: dockedKept,
          action: "outside-collapse",
        });
        return next;
      });
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, []);

  // ── 快捷键框架（差异性完善：行为键 ui.shortcut 优先于描述符声明）──
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const shortcuts: Array<{ id: string; combo: string }> = [];
      for (const plugin of listSessionPlugins()) {
        if (!enabled.has(plugin.id)) continue;
        const desc = plugin as { shortcut?: string };
        const combo = behaviors[plugin.id]?.shortcut ?? desc.shortcut;
        if (combo) {
          shortcuts.push({ id: plugin.id, combo });
        }
      }
      if (shortcuts.length === 0) return;
      const parts: string[] = [];
      if (e.ctrlKey || e.metaKey) parts.push("ctrl");
      if (e.shiftKey) parts.push("shift");
      if (e.altKey) parts.push("alt");
      parts.push(e.key.toLowerCase());
      const combo = parts.join("+");
      const match = shortcuts.find((s) => s.combo.toLowerCase() === combo);
      if (match) {
        e.preventDefault();
        showPanel(match.id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled, showPanel]);

  const panels = useMemo<PanelEntry[]>(() => {
    const entries: PanelEntry[] = [];
    for (const plugin of listSessionPlugins()) {
      if (!enabled.has(plugin.id)) continue;
      const bhv = behaviors[plugin.id];
      for (const mount of dockPanelsOf(plugin)) {
        // 批次4：行为键归所——sidebar 归所的面板交侧栏层渲染（不进悬浮列表）；
        // left/right 覆盖声明槽位（仅无布局记忆时生效——panelLayoutOf 内
        // state.panels 命中分支记忆优先）。
        // v0.10.3 需求13 批次04：floatOnly（用户裁决「停靠不保留」）——悬浮
        // 专属面板不参与行为键归所：声明槽位恒 float，管理面 ui.slot 的
        // left/right/sidebar 都覆写不了它（待办卡片与工具统计 / 会话大纲
        // 同类，打开不挤会话区）。
        if (bhv?.defaultSlot === "sidebar" && !mount.floatOnly) continue;
        const declared = mount.floatOnly
          ? ("float" as const)
          : bhv?.defaultSlot === "left" || bhv?.defaultSlot === "right"
            ? bhv.defaultSlot
            : mount.defaultSlot;
        const resolved = panelLayoutOf(layout, plugin.id, declared);
        entries.push({
          id: plugin.id,
          title: t(mount.titleKey, mount.titleFallback),
          slot: resolved.slot,
          hidden: resolved.hidden,
          collapsed: (layout.panels[plugin.id] as { collapsed?: boolean } | undefined)?.collapsed,
          floatRect: resolved.floatRect,
          Component: mount.Component,
          CapsuleComponent: mount.CapsuleComponent,
        });
      }
    }
    return entries;
  }, [enabled, layout, t, behaviors]);

  // v0.9.8 需求15-F3：dock 面板避让——左/右缘停靠面板是覆盖式（absolute
  // 贴边全高），长消息行会钻到面板底下。
  // 把当前 dock 占用宽度写到 CSS 变量，消费侧据此让位（chat-page 消息列
  // 收 padding）；收起/卸载归零恢复。
  // v0.10.3 需求13 批次02（用户反馈「停靠时会话区错位」）：变量的落点从
  // 面板层直接父级改为带 data-session-dock-scope 标记的最近祖先——会话页
  // 给会话列（消息 + 输入框的共同祖先）声明这个标记，输入框外壳和消息
  // 滚动容器读同一份让位宽度，两列的居中盒底数一致才同宽对齐。此前只写
  // 父级，输入框外壳在作用域外也没消费，停靠右缘时消息列让了、输入列没
  // 让，两列错位。未带标记的嵌入方回落父级（原行为）。
  const dockRightOpen = panels.some((p) => !p.hidden && p.slot === "right");
  const dockLeftOpen = panels.some((p) => !p.hidden && p.slot === "left");
  useEffect(() => {
    const layer = layerRef.current;
    if (!layer) return;
    const host = layer.closest<HTMLElement>("[data-session-dock-scope]") ?? layer.parentElement;
    if (!host) return;
    host.style.setProperty(
      "--jishu-panel-dock-right",
      dockRightOpen ? `${EDGE_PANEL_WIDTH}px` : "0px",
    );
    host.style.setProperty(
      "--jishu-panel-dock-left",
      dockLeftOpen ? `${EDGE_PANEL_WIDTH}px` : "0px",
    );
    // 面板停靠状态变化（日志四处规矩「状态变化」）：从什么变成什么。effect
    // 只在开/关翻转时跑，不逐帧刷屏。
    devLog("panel", `停靠让位更新：右缘 ${dockRightOpen ? EDGE_PANEL_WIDTH : 0}px、左缘 ${dockLeftOpen ? EDGE_PANEL_WIDTH : 0}px`, {
      右缘让位: dockRightOpen,
      左缘让位: dockLeftOpen,
      action: "dock-avoid",
    });
    return () => {
      host.style.setProperty("--jishu-panel-dock-right", "0px");
      host.style.setProperty("--jishu-panel-dock-left", "0px");
    };
  }, [dockRightOpen, dockLeftOpen]);

  // ── 侧边栏形态插件（v0.9.2 测试期：能力中心统一调度悬浮/侧栏两形态）──
  const sidebarEntries = useMemo(() => {
    const entries: Array<{ id: string; title: string; occupant: SidebarOccupant }> = [];
    for (const plugin of listSessionPlugins()) {
      if (!enabled.has(plugin.id)) continue;
      // v0.10.3 需求13 批次04：双挂载插件（待办：悬浮卡片 + 子代理过程侧栏）
      // 的 sidebar 挂载不在能力中心单列——它是卡片点开的副视图，不是独立
      // 入口（清单里「待办」一条，点开的是悬浮卡片；开侧栏走 ctx.openPanel
      // 的 target="sidebar"，代定 E(需求13)-10）。
      if (dockPanelsOf(plugin).length > 0) continue;
      for (const mount of sidebarPanelsOf(plugin)) {
        entries.push({
          id: plugin.id,
          title: t(mount.titleKey, mount.titleFallback),
          occupant: { id: plugin.id, titleKey: mount.titleKey, titleFallback: mount.titleFallback, icon: plugin.icon },
        });
      }
    }
    return entries;
  }, [enabled, t]);
  const sidebar = useSessionSidebar();
  const sidebarOpenId = sidebar.openId;
  /** 侧边栏住户的显示信息：声明为侧栏的取登记项；行为键归所的 dock 插件现查它的停靠挂载。
   * v0.10.3 需求13 批次04：双挂载插件（不在登记项里）优先取它声明的
   * sidebar 挂载（待办的过程视图标题），没有才回落停靠挂载。 */
  const sidebarOccupantOf = useCallback(
    (id: string): SidebarOccupant => {
      const hit = sidebarEntries.find((entry) => entry.id === id);
      if (hit) return hit.occupant;
      const plugin = listSessionPlugins().find((p) => p.id === id);
      const mount = plugin ? (sidebarPanelsOf(plugin)[0] ?? dockPanelsOf(plugin)[0]) : undefined;
      return {
        id,
        titleKey: mount?.titleKey ?? plugin?.displayNameKey ?? "sessionPanels.hub.title",
        titleFallback: mount?.titleFallback ?? plugin?.displayNameFallback ?? id,
        icon: plugin?.icon,
      };
    },
    [sidebarEntries],
  );
  // 批次4：行为键「右侧栏」归所的面板按侧栏形态调度（能力中心/激活路由）。
  // v0.10.3 需求13 批次04：激活落点改成 sidebarRouted——双挂载插件（待办）
  // 默认激活 dock 挂载（悬浮卡片是主面），显式 target="sidebar" 才开侧栏
  // 挂载（照产物中心开文件预览的路）；floatOnly 悬浮专属面板不参与行为键
  // 归所（管理面 ui.slot=sidebar 也不把待办卡片调进侧栏）。
  const sidebarRouted = useCallback(
    (id: string, target?: "sidebar"): boolean => {
      if (target === "sidebar") return true;
      const plugin = listSessionPlugins().find((p) => p.id === id);
      if (!plugin) return false;
      const docks = dockPanelsOf(plugin);
      if (behaviors[id]?.defaultSlot === "sidebar" && !docks.some((m) => m.floatOnly)) return true;
      // 只声明 sidebar-panel 的插件（产物中心）默认走侧栏；双挂载插件（待办）默认走 dock。
      return sidebarPanelsOf(plugin).length > 0 && docks.length === 0;
    },
    [behaviors],
  );

  const hideAllDockPanels = useCallback((keepId?: string) => {
    setLayout((prev) => {
      // v0.10.2 需求4：整栏类功能展开时把浮窗的账整个清一遍——不只收展开着的，
      // 已经缩成胶囊的小牌也一并清掉（浮窗的小牌记在本地、不会自己消失）。此前
      // 一看没有展开着的就直接返回、只收展开着的不动小牌：对话记忆缩小成小牌后
      // 再从清单打开产物中心，小牌还挂着；产物中心一收起，右上角同时挂两块小牌
      // （浮窗的 + 整栏的）。与打开浮窗时清整栏的账（closeSessionSidebar 整本清）对称。
      // v0.10.3 需求13 批次04：keepId——开自己插件的过程侧栏时保留该插件的悬浮
      // 卡片（代定 E(需求13)-9：卡片是「回到待办」的落点与入口）；跨插件单选
      // 互斥照旧（别的悬浮面板与小牌照清）。
      const next = { ...prev, panels: { ...prev.panels } };
      const cleared: string[] = [];
      for (const [pid, panel] of Object.entries(next.panels)) {
        if (pid === keepId) continue;
        if (!panel.hidden || panel.collapsed) {
          next.panels[pid] = { ...panel, hidden: true, collapsed: false };
          cleared.push(pid);
        }
      }
      if (cleared.length === 0) return prev;
      devLog("panel", `清空悬浮面板（含已缩小的小牌）：${cleared.join("、")}`, { cleared, action: "hide-all", 保留: keepId ?? null });
      return next;
    });
  }, []);

  // 统一激活（单选互斥）：侧栏插件 → 收起悬浮 + 展开侧栏；悬浮插件 →
  // 收侧栏 + showPanel（其内部含单选与再点关闭语义）。
  const activatePanel = useCallback(
    (id: string, source = "hub") => {
      if (sidebarRouted(id)) {
        hideAllDockPanels();
        // 同一个住户已开着（收起为胶囊）= 展开；开别的 = 换住户。
        openSessionSidebar(sidebarOccupantOf(id));
      } else {
        closeSessionSidebar();
        showPanel(id, source);
      }
    },
    [sidebarRouted, sidebarOccupantOf, hideAllDockPanels, showPanel],
  );

  // ctx.openPanel/closePanel 落点：插件请求展开/收起面板 → 按形态生效。
  const activation = usePanelActivation();
  useEffect(() => {
    if (!activation) return;
    try {
      if (activation.pluginId === "__close__") {
        closeSessionSidebar();
        // v0.10.3 需求13 批次04：target="sidebar" 只收右侧栏、不动悬浮面板
        //（待办过程侧栏的「回到待办」：卡片是落点）；不带 target 照旧全收。
        if (activation.target !== "sidebar") hideAllDockPanels();
        return;
      }
      if (sidebarRouted(activation.pluginId, activation.target)) {
        // 开自己插件的过程侧栏（待办卡片点子代理）时保留它的悬浮卡片。
        hideAllDockPanels(activation.target === "sidebar" ? activation.pluginId : undefined);
        // 插件自己请求弹开的（preview_html 的自动预览之类）：记下来，面板换归属时才知道该不该自己收
        openSessionSidebar(sidebarOccupantOf(activation.pluginId), { requested: true });
      } else {
        closeSessionSidebar();
        showPanel(activation.pluginId);
      }
    } finally {
      // 需求7 修复（侧栏粘滞 BUG）：一次性消费——防宿主层卸载-重挂时
      // 用陈旧请求重放（重开用户已收起的面板）。重复请求靠新的 seq。
      consumePanelActivation();
    }
    // seq 驱动：同一插件重复请求（连续预览刷新）也重新激活。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activation?.seq]);

  // 批次4：autoOpen=every-session——进入新会话（含首次挂载）自动展开首个
  // 命中面板（单选互斥取一）；never/install-once（默认）不在此动作——
  // install-once 由 5a 确认卡链路承担。仅会话切换驱动（行为保存不重开）。
  const runAutoOpenRef = useRef<() => void>(() => {});
  runAutoOpenRef.current = () => {
    const pluginId = resolveAutoOpen({ plugins: listSessionPlugins(), enabled, behaviors });
    if (pluginId) {
      if (sidebarRouted(pluginId)) {
        hideAllDockPanels();
        openSessionSidebar(sidebarOccupantOf(pluginId), { requested: true });
      } else {
        closeSessionSidebar();
        showPanel(pluginId);
      }
    }
  };
  // 没有会话（新对话）时不判。
  const autoOpenSession = ctx.sessionId;
  useEffect(() => {
    if (!autoOpenSession) return;
    runAutoOpenRef.current();
    // 依赖仅会话 id：切换会话触发；behaviors/enabled 快照取当次值。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoOpenSession]);

  const hasAnyMount = panels.length > 0 || sidebarEntries.length > 0;
  if (!hasAnyMount) return null;

  const visiblePanels = panels.filter((panel) => !panel.hidden);
  // 需求13 二轮：胶囊仅限「点开后缩小」的活动功能（collapsed 标记）——
  // 未点开的不悬浮在外（能力中心是唯一入口）；切换活动功能时胶囊随单选清除。
  const collapsedPanels = panels.filter((panel) => panel.hidden && panel.collapsed);
  const activePanel = visiblePanels[0] ?? null;
  // 活动插件 = 悬浮面板、胶囊（需求13 五轮：胶囊态也是「当前插件」，能力
  // 中心按钮显示其图标）或侧栏面板。
  const capsulePanel = collapsedPanels[0] ?? null;
  const activePluginId = activePanel?.id ?? capsulePanel?.id ?? sidebarOpenId;
  // v0.10.0 装包后第三轮反馈：右侧栏收起为胶囊——住户可能是会话插件，也可能是别的
  // 区域登记进来的（任务指挥台的「需要你处理」）；标题 / 角标取登记的显示信息。
  const sidebarOccupantOpen = sidebarOpenId !== null && sidebar.occupant !== null;
  const sidebarTitle = sidebar.occupant ? t(sidebar.occupant.titleKey, sidebar.occupant.titleFallback) : null;
  const sidebarIcon = (() => {
    if (!sidebar.occupant) return null;
    // 会话插件按 id 走内置图标映射（产物中心没有声明 icon 也有自己的图标）。
    if (listSessionPlugins().some((p) => p.id === sidebar.occupant?.id)) return null;
    const Icon = sidebar.occupant.icon ? resolvePluginIcon(sidebar.occupant.icon) : null;
    return Icon ? <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /> : null;
  })();
  const activeTitle =
    activePanel?.title ?? capsulePanel?.title ?? (sidebarOccupantOpen ? sidebarTitle : null) ?? null;
  const ActiveIcon = activePluginId ? pluginIconOf(activePluginId) : LayoutGrid;

  return (
    <div ref={layerRef} className="pointer-events-none absolute inset-0 z-20">
      {visiblePanels.map((panel) => (
        <PanelFrame
          key={panel.id}
          panel={panel}
          ctx={ctx}
          onHide={() => collapsePanel(panel.id)}
          onDockDragStart={() => setDraggingId(panel.id)}
          onDockDragEnd={() => setDraggingId(null)}
          onMoveFloat={(rect) => {
            setLayout((prev) => ({
              ...prev,
              panels: {
                ...prev.panels,
                [panel.id]: { ...(prev.panels[panel.id] ?? { slot: "float", hidden: false }), slot: "float", floatRect: rect },
              },
            }));
          }}
        />
      ))}

      {/* v0.10.0 装包后第三轮反馈：日志中心不再是这里写死的悬浮窗——它是插件
          `session.dev-log`（侧边栏面板），和别的面板一样从能力中心打开。 */}

      {/* ── 能力中心按钮（图标 = 当前展开插件）+ 左侧并排胶囊（需求13 三轮：
          胶囊在左/按钮在右/中间间隔 gap-2；胶囊 = 活动功能的信息缩略）── */}
      <div ref={hubRef} className="pointer-events-auto absolute right-2 top-2 flex items-center gap-2" data-session-hub="">
        {/* 右侧栏收起为胶囊：住户不管是哪一处登记的，胶囊都画在这里（看板没有自己的能力中心时也靠这里）。 */}
        {sidebarOpenId && sidebar.collapsed && sidebarOccupantOpen && (
          <RightSidebarCapsule
            title={sidebarTitle ?? sidebarOpenId}
            icon={sidebarIcon ?? (activePluginId ? <ActiveIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /> : undefined)}
            badge={sidebar.occupant?.badge}
            onClick={expandSessionSidebar}
          />
        )}
        {collapsedPanels.map((panel) => {
          const Capsule = panel.CapsuleComponent;
          const FallbackIcon = pluginIconOf(panel.id);
          return (
            <button
              key={panel.id}
              type="button"
              title={`${t("sessionPanels.expandAction", "展开")}${panel.title}`}
              className="flex h-(--control-h-sm) max-w-44 items-center gap-1.5 rounded-full border border-l2 bg-[var(--color-layer-2)] px-3 shadow-prominent backdrop-menu transition-colors hover:border-primary/50"
              // v0.10.2 需求4：点小牌恢复走「切换功能」同一个入口（activatePanel：
              // 先清整栏的账再展开）——此前自己直接展开（showPanel），整栏开着时
              // 点小牌会两个同时展开——同一时间只展开一个的规矩被绕开了。
              onClick={() => activatePanel(panel.id, "capsule")}
            >
              {Capsule ? <Capsule ctx={ctx} /> : (
                <>
                  <FallbackIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate text-2xs font-medium text-foreground/90">{panel.title}</span>
                </>
              )}
            </button>
          );
        })}
        <button
          type="button"
          title={activeTitle ?? t("sessionPanels.hub.title", "能力中心")}
          aria-label={t("sessionPanels.hub.title", "能力中心")}
          data-session-hub-button=""
          onClick={() => {
            // 2026-09-11 三轮调整：有面板展开时点击 = 收起面板（图标复位能力
            // 中心）；无面板展开时才弹出/关闭能力列表。2026-09-12：统一覆盖
            // 悬浮/侧栏两形态。
            if (activePanel) {
              // 可见面板态：显式收起（需求12 四轮：与幂等展开解耦）。
              hidePanel(activePanel.id);
              setHubOpen(false);
            } else if (sidebarOccupantOpen && !sidebar.collapsed) {
              // 右侧栏展开着：收起为胶囊（与悬浮面板「有展开点它 = 收起」同一口径）。
              devLog("panel", "能力中心按钮：右侧栏收起为胶囊", { id: sidebarOpenId, action: "collapse-sidebar" });
              collapseSessionSidebar();
              setHubOpen(false);
            } else {
              // 需求13 五轮：胶囊态或无活动 → 弹能力清单（切换不同插件；
              // 胶囊态时按钮已显示胶囊对应插件图标）。
              devLog("panel", "能力中心按钮：弹出清单", { action: "hub-open", capsuleActive: capsulePanel?.id ?? null });
              setHubOpen((v) => !v);
            }
          }}
          className={cn(
            "flex h-8 w-8 items-center justify-center rounded-lg border border-l2 bg-background/90 shadow-lift backdrop-menu transition-colors",
            activePluginId
              ? "border-primary/40 bg-primary/10 text-primary-ink"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <ActiveIcon className="h-4 w-4" />
        </button>

        {/* v0.10.1 需求1 A2-1：清单与任务看板的能力中心是同一份（capability-hub-popover）。 */}
        {hubOpen && (
          <CapabilityHubPopover
            anchor="session-hub"
            entries={[...panels, ...sidebarEntries].map((entry) => {
              const Icon = pluginIconOf(entry.id);
              return {
                id: entry.id,
                title: entry.title,
                icon: <Icon className="h-3.5 w-3.5" />,
                active: "hidden" in entry ? !entry.hidden : sidebarOpenId === entry.id,
              };
            })}
            onPick={activatePanel}
            onClose={closeHub}
          />
        )}
      </div>

      {draggingId && (
        <DropZoneOverlay
          onDrop={(slot, clientX, clientY) => {
            const rect: FloatRect | undefined =
              slot === "float" ? floatRectFromPoint(clientX, clientY) : undefined;
            setLayout((prev) => ({
              ...prev,
              panels: {
                ...prev.panels,
                [draggingId]: {
                  ...(prev.panels[draggingId] ?? { slot, hidden: false }),
                  slot,
                  hidden: false,
                  floatRect: rect,
                },
              },
            }));
            setDraggingId(null);
          }}
        />
      )}
    </div>
  );
}

function floatRectFromPoint(x: number, y: number): FloatRect {
  return clampFloatRect(
    { x: x - EDGE_PANEL_WIDTH / 2, y: y - 60, w: EDGE_PANEL_WIDTH, h: 420 },
    { w: window.innerWidth, h: window.innerHeight },
  );
}

function DropZoneOverlay({
  onDrop,
}: {
  onDrop: (slot: DockSlot, clientX: number, clientY: number) => void;
}) {
  const zones: Array<{ slot: DockSlot; className: string }> = [
    { slot: "left", className: "left-2 top-1/4 h-1/2 w-10 -translate-y-1/2" },
    { slot: "right", className: "right-2 top-1/4 h-1/2 w-10 -translate-y-1/2" },
    { slot: "top", className: "top-2 left-1/4 w-1/2 h-8" },
    { slot: "bottom", className: "bottom-2 left-1/4 w-1/2 h-8" },
    { slot: "float", className: "top-1/2 left-1/2 h-24 w-40 -translate-x-1/2 -translate-y-1/2" },
  ];
  return (
    <div className="pointer-events-auto absolute inset-0">
      {zones.map((zone) => (
        <div
          key={zone.slot}
          className={cn(
            "absolute rounded-lg border-2 border-dashed border-primary/50 bg-primary/5",
            zone.className,
          )}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            onDrop(zone.slot, e.clientX, e.clientY);
          }}
        />
      ))}
    </div>
  );
}

function PanelFrame({
  panel,
  ctx,
  onHide,
  onDockDragStart,
  onDockDragEnd,
  onMoveFloat,
}: {
  panel: PanelEntry;
  ctx: SessionKernelContext;
  onHide: () => void;
  onDockDragStart: () => void;
  onDockDragEnd: () => void;
  onMoveFloat: (rect: FloatRect) => void;
}) {
  const { t } = useTranslation();
  const resizeState = useRef<{ startX: number; startY: number; startW: number; startH: number } | null>(null);
  const moveState = useRef<{ startX: number; startY: number; origin: FloatRect } | null>(null);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (resizeState.current) {
        const s = resizeState.current;
        onMoveFloat({
          x: panel.floatRect?.x ?? 0,
          y: panel.floatRect?.y ?? 0,
          w: Math.max(FLOAT_MIN_W, s.startW + (e.clientX - s.startX)),
          h: Math.max(FLOAT_MIN_H, s.startH + (e.clientY - s.startY)),
        });
      } else if (moveState.current) {
        const s = moveState.current;
        onMoveFloat(
          clampFloatRect(
            {
              x: s.origin.x + (e.clientX - s.startX),
              y: s.origin.y + (e.clientY - s.startY),
              w: s.origin.w,
              h: s.origin.h,
            },
            { w: window.innerWidth, h: window.innerHeight },
          ),
        );
      }
    };
    const onUp = () => {
      resizeState.current = null;
      moveState.current = null;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [onMoveFloat, panel.floatRect?.x, panel.floatRect?.y]);

  const Body = panel.Component;
  const frameClass =
    panel.slot === "float"
      ? "pointer-events-auto absolute flex flex-col rounded-xl border border-l3 bg-[var(--color-layer-2)] shadow-soft backdrop-menu" /* 需求13 三轮要的是「边缘分得清」：原来是实边框 + 写死的一圈 ring + 默认的大投影，v0.10.1 换成光效令牌的「柔光」那一档（自带 hairline 描边） */
      : panel.slot === "left"
        ? "pointer-events-auto absolute bottom-0 left-0 top-0 flex flex-col border-r border-l2 bg-[var(--color-layer-2)]/95 backdrop-menu"
        : panel.slot === "right"
          ? "pointer-events-auto absolute bottom-0 right-0 top-0 flex flex-col border-l border-l2 bg-[var(--color-layer-2)]/95 backdrop-menu"
          : panel.slot === "top"
            ? "pointer-events-auto absolute left-0 right-0 top-0 flex max-h-56 flex-col border-b border-l2 bg-[var(--color-layer-2)]/95 backdrop-menu"
            : "pointer-events-auto absolute bottom-0 left-0 right-0 flex max-h-56 flex-col border-t border-l2 bg-[var(--color-layer-2)]/95 backdrop-menu";
  const frameStyle: React.CSSProperties =
    panel.slot === "float"
      ? panel.floatRect
        ? {
            // 用户拖动/调整过（floatRect 相对面板层容器）——像素定位。
            left: panel.floatRect.x,
            top: panel.floatRect.y,
            width: panel.floatRect.w,
            height: panel.floatRect.h,
            zIndex: 30,
          }
        : {
            // 需求13 七轮：默认位置改 CSS 相对（right/top）——此前 left 按
            // window.innerWidth 计算，但面板定位上下文是会话区容器（左侧有
            // 会话列表侧栏），侧栏宽度即溢出量（图 3 右侧溢出根因）。相对
            // 容器右缘 24px / 顶部 12%，任何侧栏宽度下都贴准不溢出；宽度
            // 默认 340；高度内容自适应（上限 70% 容器高，超出内部滚动）。
            right: 24,
            // 需求13 九轮：顶部与胶囊/能力中心按钮同一水平线（right-2
            // top-2 → top 8px，窗顶=按钮顶，向左展开）。
            top: 8,
            width: EDGE_PANEL_WIDTH,
            maxHeight: "70%",
            zIndex: 30,
          }
      : panel.slot === "left" || panel.slot === "right"
        ? { width: EDGE_PANEL_WIDTH, zIndex: 20 }
        : {};

  return (
    <div className={frameClass} style={frameStyle} data-panel-id={panel.id} data-panel-slot={panel.slot}>
      <div
        className="flex min-h-(--control-h-lg) shrink-0 cursor-grab items-center gap-2 rounded-t-xl border-b border-l1 px-2.5" /* 需求13：标题栏和内容分得开——只留 hairline 分隔线（原来另有一道写死的阴影） */
        draggable={panel.slot !== "float"}
        onDragStart={(e) => {
          e.dataTransfer.setData(PANEL_DRAG_MIME, panel.id);
          e.dataTransfer.effectAllowed = "move";
          onDockDragStart();
        }}
        onDragEnd={onDockDragEnd}
        onMouseDown={(e) => {
          if (panel.slot === "float" && panel.floatRect) {
            moveState.current = {
              startX: e.clientX,
              startY: e.clientY,
              origin: panel.floatRect,
            };
          }
        }}
      >
        <span className="truncate text-xs font-medium text-foreground">{panel.title}</span>
        <div className="ml-auto flex items-center gap-0.5">
          <button
            type="button"
            title={t("sessionPanels.collapse", "收起为胶囊")}
            className="rounded p-1 text-muted-foreground hover:bg-hover hover:text-foreground"
            onClick={onHide}
          >
            <Minimize2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-2">
        <Body ctx={ctx} />
      </div>
      {panel.slot === "float" && (
        <div
          className="absolute bottom-0 right-0 h-4 w-4 cursor-nwse-resize"
          onMouseDown={(e) => {
            e.stopPropagation();
            resizeState.current = {
              startX: e.clientX,
              startY: e.clientY,
              startW: panel.floatRect?.w ?? EDGE_PANEL_WIDTH,
              startH: panel.floatRect?.h ?? 420,
            };
          }}
        />
      )}
    </div>
  );
}
