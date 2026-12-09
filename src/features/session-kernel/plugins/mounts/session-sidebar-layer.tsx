/**
 * SessionSidebarLayer —— 侧边栏面板宿主（v0.9.2 测试期：sidebar-panel
 * 挂载形态，用户裁决「支持悬浮窗，也支持侧边栏，按插件声明处理」）。
 *
 * 形态：挤压式布局——面板 fixed 于窗口右侧，主区由 app 层 ViewerPushRow 让位
 * （margin 与面板宽度共用 session-sidebar 的 effectiveWidth，保证齐边）。
 * 与 SessionPanelLayer（悬浮停靠）平行；只渲染 sidebar-panel 声明的插件。
 *
 * v0.10.0 装包后第三轮反馈：外壳换成公共右侧栏（components/sidebar/right-sidebar），
 * 和文件预览、任务指挥台的「需要你处理」是同一副；标题行的收起钮 = 收起为胶囊
 * （胶囊由 SessionPanelLayer 的能力中心旁画出，点它再展开）。
 *
 * v0.10.1 评审 P1：面板「是不是插件自己请求弹开的」（壳层记的 `requested`）由这一层当入参交给面板——
 * 面板不自己去订阅壳层的布局状态（内建插件不引用内核的布局）。
 */
import { memo, useCallback, useEffect, useRef, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { RightSidebar } from "@/components/sidebar/right-sidebar";
import {
  clampSidebarWidth,
  closeSessionSidebar,
  collapseSessionSidebar,
  getSessionSidebarState,
  registerSidebarRenderer,
  setSessionSidebarUserWidth,
  sidebarRenderable,
  useSessionSidebar,
} from "../../shell/session-sidebar";
import { listSessionPlugins, useEnabledSessionPlugins } from "../registry";
import { sidebarPanelsOf, dockPanelsOf } from "../types";
import { useAllPluginBehaviors } from "../config-plane";
import type { SessionKernelContext, SidebarPanelProps } from "../types";

export function SessionSidebarLayer({ ctx }: { ctx: SessionKernelContext }) {
  const { t } = useTranslation();
  const enabled = useEnabledSessionPlugins();
  const sidebar = useSessionSidebar();

  // 批次4：行为键「右侧栏」归所——dock-panel 插件被用户设为侧栏形态时，
  // 侧栏层以首个停靠挂载渲染（与 sidebar-panel 声明同待遇）。
  const behaviors = useAllPluginBehaviors();
  // 这一页能在右侧栏里画哪些会话插件（声明了侧栏面板的，或行为键设成侧栏形态的停靠面板）。
  const mountOf = useCallback(
    (pluginId: string) => {
      const plugin = listSessionPlugins().find((p) => p.id === pluginId);
      if (!plugin || !enabled.has(plugin.id)) return null;
      const declared = sidebarPanelsOf(plugin)[0] ?? null;
      const viaBehavior =
        !declared && behaviors[plugin.id]?.defaultSlot === "sidebar"
          ? dockPanelsOf(plugin)[0] ?? null
          : null;
      return { plugin, mount: declared ?? viaBehavior };
    },
    [enabled, behaviors],
  );
  const mount = (() => {
    // 收起为胶囊：外壳不画（胶囊在 SessionPanelLayer 的能力中心旁）。
    if (!sidebar.openId || sidebar.collapsed) return null;
    return mountOf(sidebar.openId);
  })();

  // 向壳层登记「我能画哪些住户」；离开会话页时，正开着的会话插件住户没人能画了才收掉
  // （指挥台在「会话」页签里也挂着一个会话页实例：切回看板时，看板自己能画的插件留着）。
  const mountOfRef = useRef(mountOf);
  mountOfRef.current = mountOf;
  useEffect(() => {
    const unregister = registerSidebarRenderer("session", (id) => mountOfRef.current(id) !== null);
    return () => {
      unregister();
      const openId = getSessionSidebarState().openId;
      if (openId !== null && mountOfRef.current(openId) !== null && !sidebarRenderable(openId)) closeSessionSidebar();
    };
  }, []);

  const onResize = useCallback((px: number) => {
    setSessionSidebarUserWidth(clampSidebarWidth(px, window.innerWidth));
  }, []);

  // 经行为键调成侧栏形态的停靠面板只要 ctx：多给的一个入参它不认识，也无妨。
  const Body = mount?.mount?.Component as ComponentType<SidebarPanelProps> | null;
  if (!mount?.mount || Body === null) return null;

  return (
    <RightSidebar
      title={t(mount.mount.titleKey, mount.mount.titleFallback)}
      width={sidebar.effectiveWidth ?? "50vw"}
      onResize={onResize}
      onResizeReset={() => setSessionSidebarUserWidth(null)}
      onCollapse={collapseSessionSidebar}
      data={{ "data-sidebar-plugin": mount.plugin.id }}
    >
      <SidebarPanelBody Body={Body} ctx={ctx} requested={sidebar.requested} />
    </RightSidebar>
  );
}

/**
 * 面板内容的壳：入参没变就不重画。拖右栏宽度时侧栏那一层每帧都在重渲染（外壳的宽度要实时跟手），
 * 面板内容不该跟着整棵重来——这里按入参浅比较挡住（v0.10.1 评审 P2-8）。
 */
const SidebarPanelBody = memo(function SidebarPanelBody({
  Body, ctx, requested,
}: {
  Body: ComponentType<SidebarPanelProps>;
  ctx: SessionKernelContext;
  requested: boolean;
}) {
  return <Body ctx={ctx} requested={requested} />;
});
