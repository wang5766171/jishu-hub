/**
 * 右侧栏的网页面板（v0.10.1 反馈#11：不要应用内全屏打开网站，改侧边栏打开）。
 *
 * 全局外站链接拦截（lib/external-link）把外站地址交到这里：右侧栏按住户「web-panel」
 * 画出一副公共外壳（components/sidebar/right-sidebar 的规矩——新区域 = 登记一个住户 +
 * 用这副外壳，不另起一套）。
 *
 * v0.10.3 需求29 批次03（用户裁决「应用内侧边栏能显示外站」，按 DSH / ZCode / opencode
 * 的做法重做底层）：承载是**独立的 Tauri WebviewWindow**（src-tauri/src/commands/web_panel.rs）
 * ——自己的顶层 HWND、以主窗口为 owner、独立的 WebView2 用户数据目录（独立浏览器进程组）。
 * 不再是批次01 的「主窗口下挂第二个 controller」（同一 HWND 双 controller 合成无契约
 * → 花屏；共用浏览器进程与消息泵 → 切会话不加载；close 与建 in-flight 竞态 → 卡死），根因与
 * 复现见需求29 批次02 的 02，参考实现逐家核对见批次03 的 02。
 *
 * 前端这里画的是：
 * - 外壳（标题行 = 当前地址，常驻「用默认浏览器打开」）+ 工具行（后退 / 前进 / 刷新 + 地址栏）；
 * - 测量锚 div：浏览器窗口由后端按这个矩形的物理坐标盖在上面（独立窗口对齐面板区域）。
 *   挂载 / 换址 → `web_panel_open` 带物理 bounds；ResizeObserver / 窗口缩放 / 跨屏 DPI 变化
 *   三源 → RAF 节流 `web_panel_set_bounds`；收起 / 关闭 / 换页卸载 → `web_panel_close` 销毁
 *   （再展开重建）。主窗口移动 / 缩放的即时跟随在 Rust 侧（事件分流），不等前端这一帧。
 * - 换址被拒（非 http(s) / 解析失败 / 建窗失败）：**先 `web_panel_close` 把浏览器窗口收掉，
 *   再在锚点上画错误卡**——走查 F5 的教训：原生表面盖着，错误卡上的「用默认浏览器打开」
 *   看不见。错误卡是锚点里的覆盖层，锚点本身不卸载（观察者不断）。
 * - 浏览器窗口里的导航：后端 `on_navigation` 发 `web-panel-navigated` 回填地址栏；
 *   焦点在网页上按 Alt+F4 关掉浏览器窗口：后端发 `web-panel-closed`，这里收面板。
 *
 * 「目标地址」（用户要打开的，带尝试次数）和「页面地址」（浏览器报上来的）是两个状态：
 * 换址 effect 只看目标地址与尝试次数，页面地址只驱动显示——否则回填事件会把同一地址再
 * open 一遍，来回打转；同一地址再回车靠尝试次数重走 open（错误卡后的重试路径）。
 *
 * 侧栏收起 / 关掉后应用照旧能用（主窗口从头没被导航走）。
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { ArrowLeft, ArrowRight, ExternalLink, Globe, RotateCw } from "lucide-react";
import { invokeCommand } from "@/hooks/use-invoke";
import { devLog } from "@/lib/dev-log";
import { RightSidebar } from "@/components/sidebar/right-sidebar";
import { openExternalInBrowser } from "@/lib/open-external";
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

/** 网页面板的住户显示信息（胶囊 / 能力中心标题用；面板标题行显示当前地址）。 */
const OCCUPANT = { id: WEB_PANEL_OCCUPANT_ID, titleKey: "webPanel.title", titleFallback: "网页" } as const;

/** 后端事件名（commands/web_panel.rs 同名常量）。 */
const EVENT_NAVIGATED = "web-panel-navigated";
const EVENT_CLOSED = "web-panel-closed";

// ── 面板状态（模块级单例；拦截点在应用任何页面都能调 openWebPanel）──
// target：用户要打开的地址（驱动 open effect）；attempt：每次 openWebPanel +1（同一地址
// 再回车也重走 open）；page：浏览器窗口报上来的当前地址（只驱动显示）。
interface WebPanelSnapshot {
  target: string | null;
  attempt: number;
  page: string | null;
}
let snapshot: WebPanelSnapshot = { target: null, attempt: 0, page: null };
const listeners = new Set<() => void>();

function setSnapshot(next: Partial<WebPanelSnapshot>): void {
  snapshot = { ...snapshot, ...next };
  for (const fn of listeners) fn();
}

/** 在右侧栏网页面板里打开这个地址（面板已在就换地址；收起着的重新展开）。 */
export function openWebPanel(url: string): void {
  setSnapshot({ target: url, attempt: snapshot.attempt + 1, page: url });
  openSessionSidebar({ ...OCCUPANT });
}

/** 关掉网页面板（住户 + 地址一起清）。 */
export function closeWebPanel(): void {
  setSnapshot({ target: null, page: null });
  closeSessionSidebar();
}

/** 浏览器窗口里发生了导航（后端事件）：只更新页面地址，不触发 open。 */
function noteNavigated(url: string): void {
  if (snapshot.target === null) return;
  if (snapshot.page === url) return;
  setSnapshot({ page: url });
}

/** 测试辅助：清空面板状态（模块级单例，用例之间不串）。 */
export function resetWebPanelForTest(): void {
  setSnapshot({ target: null, attempt: 0, page: null });
}

function useWebPanel(): WebPanelSnapshot {
  const [, bump] = useState(0);
  useEffect(() => {
    const sync = () => bump((n) => n + 1);
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
  }, []);
  return snapshot;
}

/** 地址栏输入 → 要打开的地址：没写 scheme 的按 https 补（写了 scheme 的原样交后端校验）。 */
export function normalizeAddressInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

/** 测量锚的物理像素 bounds（CSS px × devicePixelRatio，四舍五入；宽高下限 1，Rust 侧再钳一道）。
 * 负坐标保留——多显示器时主窗口可能在负坐标区。 */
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

const TOOL_BUTTON_CLASS =
  "rounded p-1 text-muted-foreground transition-fast hover:bg-hover hover:text-foreground disabled:opacity-40";

// 卸载时的 close 延后一个宏任务、可被下一次 open 取消：开发模式 StrictMode 会把挂载 → 卸载 →
// 重挂载连着跑一遍，卸载时立刻 close 会把重挂载那次 open 刚建好的浏览器窗口销毁掉（隔离实例
// 实测：面板还在、窗口没了）；重挂载的 open effect 先取消它。真卸载（收起 / 关闭 / 换页）没有
// open 来取消，下一拍照常销毁。
let pendingClose: ReturnType<typeof setTimeout> | null = null;

function scheduleClose(): void {
  if (pendingClose !== null) clearTimeout(pendingClose);
  pendingClose = setTimeout(() => {
    pendingClose = null;
    invokeCommand("web_panel_close").catch(() => undefined);
  }, 0);
}

function cancelScheduledClose(): void {
  if (pendingClose === null) return;
  clearTimeout(pendingClose);
  pendingClose = null;
}

/**
 * 面板内容区：工具行 + 测量锚 + 浏览器窗口生命周期。
 *
 * - 挂载 / 换址（target / attempt 变化）：`web_panel_open` 带当下的物理 bounds——没有浏览器
 *   窗口就建，有就 navigate；成功清错误态、失败先 close 再置错误态（F5）。
 * - 卸载（收起 / 关闭 / 换页）：cleanup 调 `web_panel_close` 销毁（延后一拍、可被重挂载取消，
 *   见 scheduleClose）。换址不卸载本组件。
 * - bounds 三源同步（挂载一次）：ResizeObserver + window resize + matchMedia 分辨率变化 →
 *   RAF 节流 `web_panel_set_bounds`。jsdom 缺 matchMedia 时守卫降级。
 */
function WebPanelContent({ target, attempt }: { target: string; attempt: number }) {
  const { t } = useTranslation();
  const anchorRef = useRef<HTMLDivElement>(null);
  // 错误带 url 标签：只显示「这一次打开尝试」的错误（换址即出旧错）；
  // 不在 effect 体内同步 setState（react(set-state-in-effect)），置位只在异步 then / catch。
  const [loadError, setLoadError] = useState<{ url: string; message: string } | null>(null);
  const error = loadError !== null && loadError.url === target ? loadError.message : null;

  // 打开 / 换址。cleanup 不 close（换址复用同一浏览器窗口）；close 归卸载 effect。
  useEffect(() => {
    let alive = true;
    cancelScheduledClose();
    const anchor = anchorRef.current;
    const bounds = anchor ? physicalBounds(anchor) : { x: 0, y: 0, width: 1, height: 1 };
    invokeCommand("web_panel_open", { url: target, ...bounds })
      .then(() => {
        if (alive) setLoadError(null);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        const message = err instanceof Error ? err.message : String(err);
        devLog("panel", `[web-panel] open rejected: ${message}`, { url: target });
        // 先把浏览器窗口收掉（它盖在锚点上，不收错误卡看不见），再画错误卡。
        invokeCommand("web_panel_close")
          .catch(() => undefined)
          .finally(() => {
            if (alive) setLoadError({ url: target, message });
          });
      });
    return () => {
      alive = false;
    };
  }, [target, attempt]);

  // 卸载：销毁浏览器窗口（幂等，Rust 侧没开着就是无事发生）。延后一拍、可被重挂载的 open 取消
  //（StrictMode 双调用 / 快速开合，见 scheduleClose）。
  useEffect(
    () => () => {
      scheduleClose();
    },
    [],
  );

  // bounds 三源同步（挂载一次）：ResizeObserver（锚点 / 栏宽变化：拖宽、布局）+ window resize
  // （缩放 / 最大化）+ matchMedia 分辨率变化（跨屏 DPI）→ RAF 节流 set_bounds。
  useEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const el = anchorRef.current;
        if (!el) return;
        invokeCommand("web_panel_set_bounds", physicalBounds(el)).catch(() => undefined);
      });
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(anchor);
    window.addEventListener("resize", schedule);
    let mq: MediaQueryList | null = null;
    if (typeof window.matchMedia === "function") {
      mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      mq.addEventListener("change", schedule);
    }
    // 初次对齐一次（open 已带 bounds，这里再断言一遍不变式；jsdom 的 ResizeObserver 是 no-op
    // stub，靠这一次）。
    schedule();
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      mq?.removeEventListener("change", schedule);
    };
  }, []);

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col">
      <Toolbar target={target} />
      {/* 测量锚：浏览器窗口由后端按这个矩形的屏幕坐标盖在上面。错误卡是它的覆盖层。 */}
      <div ref={anchorRef} data-web-panel-content="" className="relative min-h-0 w-full flex-1 bg-card">
        {error !== null && (
          <div
            data-web-panel-error=""
            className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-card p-6 text-center"
          >
            <p className="text-sm font-medium">{t("webPanel.loadFailedTitle", "内置打开失败")}</p>
            <p className="max-w-full truncate text-xs text-muted-foreground" title={error}>
              {error}
            </p>
            <button
              type="button"
              data-web-panel-open-external=""
              onClick={() => openExternalInBrowser(target)}
              className="mt-1 inline-flex items-center gap-1.5 rounded px-2 py-1 text-xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {t("webPanel.openInBrowser", "用默认浏览器打开")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** 工具行：后退 / 前进 / 刷新 + 地址栏（回车换址；浏览器窗口里的导航回填）。 */
function Toolbar({ target }: { target: string }) {
  const { t } = useTranslation();
  const page = useWebPanel().page ?? target;
  // 正在编辑时显示草稿；失焦回到页面地址。
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? page;

  const nav = (command: "web_panel_back" | "web_panel_forward" | "web_panel_reload") => {
    invokeCommand(command).catch(() => undefined);
  };

  const submit = () => {
    const next = normalizeAddressInput(value);
    setDraft(null);
    if (next) openWebPanel(next);
  };

  return (
    <div className="flex shrink-0 items-center gap-1 border-b border-l1 px-2 py-1.5" data-web-panel-toolbar="">
      <button
        type="button"
        title={t("webPanel.back", "后退")}
        aria-label={t("webPanel.back", "后退")}
        data-web-panel-back=""
        onClick={() => nav("web_panel_back")}
        className={TOOL_BUTTON_CLASS}
      >
        <ArrowLeft className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        title={t("webPanel.forward", "前进")}
        aria-label={t("webPanel.forward", "前进")}
        data-web-panel-forward=""
        onClick={() => nav("web_panel_forward")}
        className={TOOL_BUTTON_CLASS}
      >
        <ArrowRight className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        title={t("webPanel.reload", "刷新")}
        aria-label={t("webPanel.reload", "刷新")}
        data-web-panel-reload=""
        onClick={() => nav("web_panel_reload")}
        className={TOOL_BUTTON_CLASS}
      >
        <RotateCw className="h-3.5 w-3.5" />
      </button>
      <input
        type="text"
        data-web-panel-address=""
        aria-label={t("webPanel.addressPlaceholder", "地址")}
        placeholder={t("webPanel.addressPlaceholder", "地址")}
        value={value}
        spellCheck={false}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => setDraft(null)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            submit();
          }
        }}
        className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-2 py-1 text-xs text-foreground focus:border-primary focus:outline-none"
      />
    </div>
  );
}

/** 挂在 app 根上的网页面板层：登记住户 + 收后端事件 + 画外壳。会话页、管理页、指挥台都在。 */
export function WebPanelLayer() {
  const { t } = useTranslation();
  const sidebar = useSessionSidebar();
  const panel = useWebPanel();

  // 登记住户；这一层卸载时正开着且没人能画 → 收掉（同 SessionSidebarLayer 的规矩）。
  useEffect(() => {
    const unregister = registerSidebarRenderer("web-panel", (id) => id === WEB_PANEL_OCCUPANT_ID);
    return () => {
      unregister();
      const openId = getSessionSidebarState().openId;
      if (openId === WEB_PANEL_OCCUPANT_ID && !sidebarRenderable(openId)) closeSessionSidebar();
    };
  }, []);

  // 后端事件：浏览器窗口里导航了 → 回填地址栏；浏览器窗口被系统侧关掉 → 收面板。
  useEffect(() => {
    let unlistenNav: (() => void) | null = null;
    let unlistenClosed: (() => void) | null = null;
    let cancelled = false;
    const keep = (slot: "nav" | "closed") => (fn: () => void) => {
      if (cancelled) fn();
      else if (slot === "nav") unlistenNav = fn;
      else unlistenClosed = fn;
    };
    void listen<string>(EVENT_NAVIGATED, (event) => {
      if (!cancelled) noteNavigated(event.payload);
    })
      .then(keep("nav"))
      .catch(() => undefined);
    void listen<null>(EVENT_CLOSED, () => {
      if (cancelled) return;
      devLog("panel", "[web-panel] browser window closed from system side → close panel");
      closeWebPanel();
    })
      .then(keep("closed"))
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unlistenNav?.();
      unlistenClosed?.();
    };
  }, []);

  if (!sidebar.openId || sidebar.collapsed || sidebar.openId !== WEB_PANEL_OCCUPANT_ID) return null;
  if (panel.target === null) return null;

  const address = panel.page ?? panel.target;
  return (
    <RightSidebar
      title={address}
      fullTitle={address}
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
          onClick={() => openExternalInBrowser(address)}
          title={t("webPanel.openInBrowser", "用默认浏览器打开")}
          aria-label={t("webPanel.openInBrowser", "用默认浏览器打开")}
          data-web-panel-open-external=""
          className="-mr-1 rounded p-1.5 text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
        >
          <ExternalLink className="h-4 w-4" />
        </button>
      }
    >
      <WebPanelContent target={panel.target} attempt={panel.attempt} />
    </RightSidebar>
  );
}
