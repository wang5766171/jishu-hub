/**
 * 右侧栏的网页面板（v0.10.1 反馈#11：不要应用内全屏打开网站，改侧边栏打开）。
 *
 * 全局外站链接拦截（lib/external-link）把外站地址交到这里：右侧栏按住户
 * 「web-panel」画出一副公共外壳（components/sidebar/right-sidebar 的
 * 规矩——新区域 = 登记一个住户 + 用这副外壳，不另起一套）。
 *
 * v0.10.3 需求29：内容承载从沙箱 iframe 换成 Tauri 子 webview（同一窗口里的
 * 第二个 webview，WebView2 顶层文档）。iframe 要过两道「嵌入限制」——主 webview
 * 自己的 CSP frame-src 白名单只有 localhost、站点自身的 X-Frame-Options /
 * frame-ancestors——任一道不过 WebView2 就画「已阻止此内容」拦截页；子 webview
 * 是顶层文档，两层限制对它都不成立。命令层在 src-tauri/src/commands/web_panel.rs
 * （open / set_bounds / close；子 webview 不配 capability、导航只放行 http(s)）。
 * 前端这里画一个测量锚 div：挂载时 web_panel_open 带上物理像素 bounds，之后
 * ResizeObserver / 窗口缩放 / 跨屏 DPI 变化三源同步 set_bounds；面板收起 / 关闭 /
 * 换页（本层卸载）时 close 销毁，再展开重建；换链接不卸载 → open 内部走 navigate
 * 分支（同一 webview 换址，不闪白）。打开失败（命令拒绝）时锚点区画错误卡 +
 * 系统浏览器入口兜底。已知局限：子 webview 是原生层，盖在 HTML 之上（弹层 /
 * Toast 被盖住）、缩放重排有一帧滞后——登记在需求 02，不做遮挡联动。
 *
 * 侧栏收起 / 关掉后应用照旧能用（主窗口从头没被导航走）。
 */
import { useEffect, useRef, useState } from "react";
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

/** 测量锚的物理像素 bounds（CSS px × devicePixelRatio，四舍五入；宽高下限 1，
 * Rust 侧再钳一道）。负坐标保留——多显示器时主窗口可能在负坐标区。 */
function physicalBounds(el: HTMLElement): { x: number; y: number; width: number; height: number } {
  const rect = el.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  return {
    x: Math.round(rect.left * dpr),
    y: Math.round(rect.top * dpr),
    width: Math.max(1, Math.round(rect.width * dpr)),
    height: Math.max(1, Math.round(rect.height * dpr)),
  };
}

/**
 * 面板内容区：测量锚 div + 子 webview 生命周期。
 *
 * - 挂载 / 换址（url 变化）：`web_panel_open` 带当下的物理 bounds——没有子 webview
 *   就建（挂载），有就 navigate（换链接）；成功清错误态、失败置错误态。
 * - 卸载（收起 / 关闭 / 换页）：独立 cleanup 调 `web_panel_close` 销毁。
 *   换址不卸载本组件 → 不 close，open 内部走 navigate 分支。
 * - bounds 同步（挂载一次）：ResizeObserver（锚点 / 栏宽变化：拖宽、收起展开、
 *   布局）+ window resize（缩放 / 最大化）+ matchMedia 分辨率变化（跨屏 DPI）→
 *   RAF 节流调 `web_panel_set_bounds`。jsdom 缺 matchMedia 时守卫降级
 *   （ResizeObserver 的 no-op stub 由 src/test-setup.ts 提供）。
 */
function WebPanelContent({ url, onOpenExternal }: { url: string; onOpenExternal: () => void }) {
  const { t } = useTranslation();
  const anchorRef = useRef<HTMLDivElement>(null);
  // 错误带 url 标签：只显示「这一次打开尝试」的错误（换址即出旧错）；
  // 不在 effect 体内同步 setState（react(set-state-in-effect)），置位只在异步 catch。
  const [loadError, setLoadError] = useState<{ url: string; message: string } | null>(null);
  const error = loadError !== null && loadError.url === url ? loadError.message : null;

  // 打开 / 换址。cleanup 不 close（换址复用同一子 webview）；close 归卸载 effect。
  useEffect(() => {
    let alive = true;
    const anchor = anchorRef.current;
    const bounds = anchor ? physicalBounds(anchor) : { x: 0, y: 0, width: 1, height: 1 };
    invokeCommand("web_panel_open", { url, ...bounds }).catch((err: unknown) => {
      if (!alive) return;
      setLoadError({ url, message: err instanceof Error ? err.message : String(err) });
    });
    return () => {
      alive = false;
    };
  }, [url]);

  // 卸载：销毁子 webview（幂等，Rust 侧没开着就是无事发生）。
  useEffect(
    () => () => {
      invokeCommand("web_panel_close").catch(() => undefined);
    },
    [],
  );

  // bounds 三源同步。
  useEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    let raf = 0;
    const sync = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const el = anchorRef.current;
        if (!el) return;
        invokeCommand("web_panel_set_bounds", physicalBounds(el)).catch(() => undefined);
      });
    };
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(sync);
      observer.observe(anchor);
      const disconnect = () => observer.disconnect();
      // 初次对齐一次（open 已带 bounds，这里再断言一遍不变式）
      sync();
      return () => {
        cancelAnimationFrame(raf);
        disconnect();
      };
    }
    // jsdom（无 ResizeObserver）：没有观察源，只在挂载时对齐一次。
    invokeCommand("web_panel_set_bounds", physicalBounds(anchor)).catch(() => undefined);
    return () => {
      cancelAnimationFrame(raf);
    };
  }, []);

  // 窗口缩放 / 跨屏 DPI（分辨率变化会换 devicePixelRatio）。
  useEffect(() => {
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const el = anchorRef.current;
        if (!el) return;
        invokeCommand("web_panel_set_bounds", physicalBounds(el)).catch(() => undefined);
      });
    };
    window.addEventListener("resize", schedule);
    let detachMq: (() => void) | null = null;
    if (typeof window.matchMedia === "function") {
      const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      mq.addEventListener("change", schedule);
      detachMq = () => mq.removeEventListener("change", schedule);
    }
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", schedule);
      detachMq?.();
    };
  }, []);

  if (error !== null) {
    return (
      <div
        data-web-panel-error=""
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 bg-card p-6 text-center"
      >
        <p className="text-sm font-medium">{t("webPanel.loadFailedTitle", "内置打开失败")}</p>
        <p className="max-w-full truncate text-xs text-muted-foreground" title={error}>
          {error}
        </p>
        <button
          type="button"
          onClick={onOpenExternal}
          className="mt-1 inline-flex items-center gap-1.5 rounded px-2 py-1 text-xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
        >
          <ExternalLink className="h-3.5 w-3.5" />
          {t("webPanel.openInBrowser", "用默认浏览器打开")}
        </button>
      </div>
    );
  }

  // 测量锚：子 webview 由后端按这个矩形的物理坐标盖在上面。空 div，无内容。
  return <div ref={anchorRef} data-web-panel-content="" className="min-h-0 w-full flex-1 bg-card" />;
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
        // 常驻入口：面板打不开（命令失败 / 用户偏好系统浏览器）时从这里走。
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
      <WebPanelContent url={url} onOpenExternal={onOpenExternal} />
    </RightSidebar>
  );
}

/** 测试辅助：清空面板状态（模块级单例，用例之间不串）。 */
export function resetWebPanelForTest(): void {
  currentUrl = null;
  emitUrl();
}
