/**
 * 右侧栏的网页面板（v0.10.1 反馈#11：不要应用内全屏打开网站，改侧边栏打开）。
 *
 * 全局外站链接拦截（lib/external-link）把外站地址交到这里：右侧栏按住户
 * 「web-panel」画出一副公共外壳（components/sidebar/right-sidebar，§8.2 的
 * 规矩——新区域 = 登记一个住户 + 用这副外壳，不另起一套），里面一个沙箱
 * iframe（同产物中心 URL 预览的做法）。很多网站不允许被别的页面嵌入
 * （X-Frame-Options / CSP frame-ancestors），这类站点在面板里是空的一片——
 * 面板头上常驻「用默认浏览器打开」（走已有的 open_url 命令），这是产品事实，
 * 不是兜底。侧栏收起 / 关掉后应用照旧能用（主窗口从头没被导航走）。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, Globe } from "lucide-react";
import { invokeCommand } from "@/hooks/use-invoke";
import { RightSidebar } from "@/components/sidebar/right-sidebar";
import {
  clampSidebarWidth,
  closeSessionSidebar,
  collapseSessionSidebar,
  getSessionSidebarState,
  openSessionSidebar,
  registerSidebarRenderer,
  setSessionSidebarUserWidth,
  sidebarRenderable,
  useSessionSidebar,
} from "@/features/session-kernel/shell/session-sidebar";

export const WEB_PANEL_OCCUPANT_ID = "web-panel";

/** 网页面板的住户显示信息（胶囊 / 能力中心标题用；面板标题行显示网址本身）。 */
const OCCUPANT = { id: WEB_PANEL_OCCUPANT_ID, titleKey: "webPanel.title", titleFallback: "网页" } as const;

// ── 面板的网址状态（模块级单例；拦截点在应用任何页面都能调 openWebPanel）──
let currentUrl: string | null = null;
const urlListeners = new Set<() => void>();

function emitUrl(): void {
  for (const fn of urlListeners) fn();
}

/** 在右侧栏网页面板里打开这个地址（面板已在就换地址；收起着的重新展开）。 */
export function openWebPanel(url: string): void {
  currentUrl = url;
  emitUrl();
  openSessionSidebar({ ...OCCUPANT });
}

/** 关掉网页面板（住户 + 网址一起清）。 */
export function closeWebPanel(): void {
  currentUrl = null;
  emitUrl();
  closeSessionSidebar();
}

function useWebPanelUrl(): string | null {
  const [url, setUrl] = useState<string | null>(currentUrl);
  useEffect(() => {
    // 监听器是「通知有变」——读的是模块里的 currentUrl（同 session-sidebar 的模式）。
    const sync = () => setUrl(currentUrl);
    urlListeners.add(sync);
    sync();
    return () => {
      urlListeners.delete(sync);
    };
  }, []);
  return url;
}

/** 挂在 app 根上的网页面板层：登记住户 + 画外壳。会话页、管理页、指挥台都在。 */
export function WebPanelLayer() {
  const { t } = useTranslation();
  const sidebar = useSessionSidebar();
  const url = useWebPanelUrl();

  // 登记住户；这一层卸载时正开着且没人能画 → 收掉（同 SessionSidebarLayer 的规矩）。
  useEffect(() => {
    const unregister = registerSidebarRenderer("web-panel", (id) => id === WEB_PANEL_OCCUPANT_ID);
    return () => {
      unregister();
      const openId = getSessionSidebarState().openId;
      if (openId === WEB_PANEL_OCCUPANT_ID && !sidebarRenderable(openId)) closeSessionSidebar();
    };
  }, []);

  if (!sidebar.openId || sidebar.collapsed || sidebar.openId !== WEB_PANEL_OCCUPANT_ID) return null;
  if (url === null) return null;

  const onOpenExternal = () => {
    invokeCommand("open_url", { url }).catch(() => undefined);
  };

  return (
    <RightSidebar
      title={url}
      fullTitle={url}
      icon={<Globe className="h-4 w-4" />}
      onCollapse={collapseSessionSidebar}
      width={sidebar.effectiveWidth ?? "50vw"}
      onResize={(px) => setSessionSidebarUserWidth(clampSidebarWidth(px, window.innerWidth))}
      onResizeReset={() => setSessionSidebarUserWidth(null)}
      data={{ "data-web-panel": "" }}
      actions={
        // 常驻入口：很多网站拒绝被嵌入，面板里显示不出来时从这里走默认浏览器。
        <button
          type="button"
          onClick={onOpenExternal}
          title={t("webPanel.openInBrowser", "用默认浏览器打开")}
          aria-label={t("webPanel.openInBrowser", "用默认浏览器打开")}
          data-web-panel-open-external=""
          className="-mr-1 rounded p-1.5 text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
        >
          <ExternalLink className="h-4 w-4" />
        </button>
      }
    >
      {/* 沙箱同产物中心 URL 预览：allow-same-origin 让 SPA 拿到自己 localhost 源的
          存储（与 app 源不同，沙箱内触不到 tauri IPC）；key 带网址，换链接即重载。 */}
      <iframe
        key={url}
        title={url}
        src={url}
        sandbox="allow-scripts allow-forms allow-popups allow-same-origin allow-modals allow-downloads"
        className="min-h-0 w-full flex-1 border-0 bg-white"
      />
    </RightSidebar>
  );
}

/** 测试辅助：清空面板状态（模块级单例，用例之间不串）。 */
export function resetWebPanelForTest(): void {
  currentUrl = null;
  emitUrl();
}
