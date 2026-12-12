/**
 * 标题栏：左边跟着页面左栏的那一块（标志、管理 / 外观），中间项目标签条或任务条（窗口拖拽区），右边窗口键。
 * v0.10.1 需求1 B2-2：从 app.tsx 搬到这里（只搬位置），和标签条、新标签按钮放在同一个目录。
 */
import { useState, useEffect, useRef } from "react";
import { invokeCommand } from "@/hooks/use-invoke";
import { useDismiss } from "@/hooks/use-dismiss";
import { useTranslation } from "react-i18next";
import { Copy, Minus, Pin, PinOff, Settings, Square, Sun, Palette, Moon, Info, X } from "lucide-react";
import logoSvg from "@/assets/logo.svg";
import logoLightSvg from "@/assets/logo-light.svg";
import { Github } from "@/components/icons/github";
import { Gitee } from "@/components/icons/gitee";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { cn } from "@/lib/utils";
import { devLog } from "@/lib/dev-log";
import { useTheme, isBuiltinTheme, type BuiltinTheme } from "@/hooks/use-theme";
import { openManagePage } from "@/lib/app-nav";
import { useTitlebarLeftStage } from "@/components/titlebar/left-column";
import type { Page } from "@/types";


const themeConfig: Record<BuiltinTheme, { icon: typeof Sun; labelKey: string }> = {
  light: { icon: Sun, labelKey: "theme.light" },
  colorful: { icon: Palette, labelKey: "theme.colorful" },
  dark: { icon: Moon, labelKey: "theme.dark" },
};
// themeOrder 已移除（Fix1：不再循环切换）
const appWindow = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window ? getCurrentWindow() : null;


export function TitleBar({
  currentPage,
  onNavigate,
  disabled,
  tabs,
}: {
  currentPage: Page;
  onNavigate: (page: Page) => void;
  disabled?: boolean;
  /** v0.9.6 需求4：标题栏项目标签（中间区渲染；由 AppContent 组装数据）。 */
  tabs?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [pinned, setPinned] = useState(false);
  const [version, setVersion] = useState("");
  const [aboutOpen, setAboutOpen] = useState(false);
  const [aboutHovered, setAboutHovered] = useState(false);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateResult, setUpdateResult] = useState<{ latest_version: string | null; has_update: boolean; release_url: string; error: string | null } | null>(null);
  const [updateReady, setUpdateReady] = useState<{ version: string; path: string } | null>(null);
  const [maximized, setMaximized] = useState(false);
  const { theme } = useTheme();
  const logo = theme === "light" ? logoLightSvg : logoSvg;
  // 左区里的内容（标志 + 管理 / 外观）只在停稳的展开态活着。侧栏收起、过渡中样式表把它淡出去、让鼠标点不到，
  // 但拿不掉「能被 Tab 停到、被读屏读到」——所以照侧栏本体同一个做法整块 inert（v0.10.1 评审 ⑧：
  // 以前键盘按 Tab 会在两个看不见的按钮上停两站）。收起态那枚小钮由样式表 display: none 管，本来就停不到。
  const leftContentLive = useTitlebarLeftStage() === "expanded";
  const aboutRef = useRef<HTMLDivElement>(null);
  const aboutTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    invokeCommand<boolean>("load_always_on_top").then(setPinned).catch((e) => devLog("ipc", "load_always_on_top failed:", e));
    getVersion().then((v) => setVersion(v)).catch(() => setVersion(""));
    // 需求2（v0.9.4）：dev 下窗口标题加后缀——Alt-Tab/任务栏悬停可辨。
    // （复用 appWindow 的浏览器环境守卫，纯 vite 预览不炸。）
    if (import.meta.env.DEV) {
      appWindow?.setTitle("Jishu Hub · DEV").catch((e) => devLog("ipc", "setTitle failed:", e));
    }
    appWindow?.isMaximized().then(setMaximized).catch((e) => { devLog("ipc", "IPC failed:", e); });
    // v0.7.2 需求 1 / M3.1：自动更新检查延后到启动高峰之后（配合后端 M3.2 的 24h
    // 冷却），避免启动瞬间 spawn 多个 PowerShell（google 探测 + gitee/github release
    // + 下载安装包）与项目扫描抢资源。更新不急，延迟 8s 不影响体验。
    const updateTimer = setTimeout(() => {
      invokeCommand<{ version: string | null; installer_path: string | null }>("download_update")
        .then((r) => {
          if (r.installer_path && r.version) setUpdateReady({ version: r.version, path: r.installer_path });
        })
        .catch((e) => { devLog("ipc", "IPC failed:", e); });
    }, 8000);
    return () => clearTimeout(updateTimer);
  }, []);

  useEffect(() => {
    if (!appWindow) return;

    let unlisten: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;

    appWindow.onResized(() => {
      if (timer != null) return;
      timer = setTimeout(async () => {
        timer = null;
        const m = await appWindow!.isMaximized();
        setMaximized(prev => prev === m ? prev : m);
      }, 200);
    }).then((fn) => {
      unlisten = fn;
    }).catch((e) => { devLog("ipc", "IPC failed:", e); });

    return () => { unlisten?.(); if (timer) clearTimeout(timer); };
  }, []);

  // 「关于」弹层：点外面关、按 Esc 关（v0.10.1 需求1 A2-2）
  useDismiss(aboutRef, aboutOpen, () => setAboutOpen(false));

  const handleToggle = async () => {
    try {
      const newValue = await invokeCommand<boolean>("toggle_always_on_top");
      setPinned(newValue);
    } catch (e) {
      devLog("ipc", "Failed to toggle always on top:", e);
    }
  };

  const minimizeWindow = () => {
    appWindow?.minimize().catch((e) => devLog("ipc", "minimize failed:", e));
  };

  const toggleMaximizeWindow = async () => {
    if (!appWindow) return;

    try {
      await appWindow.toggleMaximize();
      setMaximized(await appWindow.isMaximized());
    } catch (e) {
      devLog("ipc", "Failed to toggle maximize:", e);
    }
  };

  const closeWindow = () => {
    appWindow?.close().catch((e) => devLog("ipc", "close failed:", e));
  };

  const cycleTheme = () => {
    // Fix1: 点击直接跳转外观页（替代原循环切换）。
    onNavigate("manage");
    setTimeout(() => openManagePage("appearance"), 500);
  };

  const scheduleAboutClose = () => {
    aboutTimerRef.current = setTimeout(() => {
      if (!aboutHovered) setAboutOpen(false);
    }, 150);
  };
  const cancelAboutClose = () => {
    if (aboutTimerRef.current) clearTimeout(aboutTimerRef.current);
    setAboutHovered(true);
  };

  const handleCheckUpdate = async () => {
    if (updateChecking) return;
    setUpdateChecking(true);
    setUpdateResult(null);
    try {
      setUpdateResult(
        await invokeCommand<{ latest_version: string | null; has_update: boolean; release_url: string; error: string | null }>("check_for_update")
      );
    } catch {
      setUpdateResult({ latest_version: null, has_update: false, release_url: "", error: "failed" });
    } finally {
      setUpdateChecking(false);
    }
  };

  // 需求14 测试期修复（P3/B5 连带）：Theme 值域已含插件主题 id——标题栏
  // 主题按钮查表对非内置值兜底（原 Record<Theme> 索引 undefined 解构崩溃：
  // 切到主题插件即整页报错「Cannot destructure property 'icon'」）。
  // Fix1: 外观按钮不再显示当前主题名——统一入口跳转外观页。
  const themeMeta: { icon: typeof Sun; labelKey: string; fallback?: string } =
    isBuiltinTheme(theme)
      ? themeConfig[theme]
      : { icon: Palette, labelKey: "theme.pluginTheme", fallback: "主题插件" };
  void themeMeta; // 保留类型引用供未来恢复显示

  // 窗框融合：不再是独立的一条深色横条——一排 40px、没有底线、底色是内容的底；
  // 左边那一块跟着页面左栏同宽同底（宽度是左栏报上来的，见 left-column.ts），标签条落在内容的底色上。
  return (
    <div
      data-titlebar=""
      className="flex h-(--titlebar-h) items-center bg-background select-none"
      style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
    >
      {updateReady && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-(--scrim-standard)"
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        >
          <div className="w-80 rounded-xl border border-border bg-card p-5 shadow-xl">
            <h3 className="mb-1.5 text-sm font-semibold">{t("about.updateReadyTitle")}</h3>
            <p className="mb-4 text-xs text-muted-foreground">{t("about.updateReadyDesc", { version: updateReady.version })}</p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setUpdateReady(null)}
                className="h-8 px-3 rounded-md text-xs text-muted-foreground hover:bg-hover transition-fast"
              >
                {t("about.later")}
              </button>
              <button
                onClick={() => invokeCommand("install_update", { installerPath: updateReady.path }).catch((e) => devLog("ipc", "install_update failed:", e))}
                className="h-8 px-3 rounded-md text-xs bg-primary text-primary-foreground hover:opacity-90 transition-fast"
              >
                {t("about.restartNow")}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* v0.9.6 需求4 补充①：按钮精简为 管理/外观（字体并入外观页——v0.9.5 主题自定义器已含字号滑杆）；
          首个项目标签要与侧栏分界线对齐——标签区紧跟左区，左区多宽标签区就从哪开始。 */}
      {/* v0.10.0 用户实测反馈轮：这里不设任务指挥台的入口——任务入口只在左栏（带字、带角标）。 */}
      {/* 补充⑧修复：左区容器回归 drag（logo 与按钮后空白可拖动窗口），按钮
          由内层 no-drag 包裹（drag 区上的点击元素必须显式 no-drag）。 */}
      {/* v0.10.1 需求1 B2-2（窗框融合）：左区和页面左栏是同一块面板——宽度读左栏报上来的值
          （--titlebar-left-w，见 left-column.ts；没有左栏的页面按内容宽），底色、右缘线和折叠的步调在样式表里
          （认根元素上的 data-left-col-*）。收起后这里只剩「外观」一枚小钮：管理在图标栏里，外观原来只有这一个入口。 */}
      <div
        data-titlebar-left=""
        className="relative flex h-full shrink-0 items-center overflow-hidden border-r border-l1"
        style={{ width: "var(--titlebar-left-w, max-content)", WebkitAppRegion: "drag" } as React.CSSProperties}
        onDoubleClick={toggleMaximizeWindow}
      >
        <div
          data-titlebar-left-full=""
          inert={!leftContentLive}
          aria-hidden={!leftContentLive || undefined}
          className="flex min-w-0 items-center gap-1 pl-3"
        >
        <img src={logo} alt="" draggable={false} className="pointer-events-none ml-1 h-6 w-6 shrink-0 rounded-md shadow-sm" />
        {/* 左区和左栏同宽之后，英文的「Appearance」比中文长、放不下（v0.10.0 时左区 240px 刚好放得下）：
            「管理」不缩，「外观」的字在自己那一格里省略——图标和悬浮提示还在，不在容器边上硬裁 */}
        <div className="flex min-w-0 items-center gap-1" style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}>
        <button
          // v0.10.0 需求2：各入口只去自己的页面（原先在会话页 / 管理页之间来回切换——
          // 指挥台页上点「管理」必须能到管理页）。
          onClick={disabled ? undefined : () => onNavigate("manage")}
          className={cn(
            "h-7 px-3 rounded-md flex shrink-0 items-center gap-1.5 text-xs transition-fast",
            disabled && "pointer-events-none opacity-50",
            currentPage === "manage"
              ? "bg-active text-foreground font-medium shadow-sm"
              : "text-muted-foreground hover:bg-hover hover:text-foreground"
          )}
        >
          <Settings className="h-3.5 w-3.5 text-[var(--icon-config)]" />
          <span>{t("nav.config")}</span>
        </button>
        <button
          onClick={cycleTheme}
          className="h-7 px-3 rounded-md flex min-w-0 items-center gap-1.5 text-xs transition-fast text-muted-foreground hover:bg-hover hover:text-foreground"
          title={t("nav.appearanceSettings", "外观设置")}
        >
          <Palette className="h-3.5 w-3.5 shrink-0 text-[var(--icon-theme)]" />
          {/* 评审 P1-11 修复：直出中文改 t()（英文界面曾仍显中文）。 */}
          <span className="truncate">{t("nav.appearance", "外观")}</span>
        </button>
        </div>
        </div>
        {/* 收起态的内容：样式表只在停稳的收起态显示它（过渡中和展开态都不显示）。
            只有按钮自己不让拖——这一层铺满左区，它要是声明了不让拖，小钮两边各十几像素的空白就拖不动窗口了 */}
        <div data-titlebar-left-compact="" className="absolute inset-0 flex items-center justify-center">
          <button
            type="button"
            onClick={cycleTheme}
            className="flex h-(--control-h-sm) w-(--control-h-sm) items-center justify-center rounded-md text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
            style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
            title={t("nav.appearanceSettings", "外观设置")}
            aria-label={t("nav.appearanceSettings", "外观设置")}
          >
            <Palette className="h-3.5 w-3.5 text-[var(--icon-theme)]" />
          </button>
        </div>
      </div>
      {/* 补充⑧修复：中间容器显式 drag——tab 区（no-drag）按内容收缩后，
         此处剩余空白是主要拖拽区（此前 tab 区 flex-1 占满致窗口无法拖动）。 */}
      <div
        className="flex min-w-8 flex-1 self-stretch items-stretch"
        style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
        onDoubleClick={toggleMaximizeWindow}
      >
        {/* v0.9.6 需求4：项目标签条（类浏览器 tab）——组件内部交互区已设
            no-drag，其余空白保留窗口拖拽 + 双击最大化。 */}
        {tabs}
      </div>
      {/* 需求2（v0.9.4）：dev 窗口显著标识——开发实例与安装版同图标同标题，
          易误操作；dev 下右上角常驻徽标 + 窗口标题后缀，生产构建零变化。 */}
      {import.meta.env.DEV && (
        <span
          className="mr-2 flex h-5 shrink-0 items-center self-center rounded border border-l2 bg-fill px-1.5 text-2xs font-bold tracking-widest text-(--state-warn-ink) shadow-sm"
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
          title={t("titlebar.devWindow")}
        >
          DEV
        </span>
      )}
      <div className="ml-2 flex h-full items-stretch" style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}>
        {/* v0.9.6 需求4 补充①：关于/置顶移到窗口控制旁（左区精简让位 tab）。 */}
        <div className="relative flex items-center pr-1" ref={aboutRef}>
          <button
            onClick={() => setAboutOpen(!aboutOpen)}
            onMouseLeave={aboutOpen ? scheduleAboutClose : undefined}
            className={cn(
              "h-7 w-7 rounded-md flex items-center justify-center text-xs transition-fast text-muted-foreground hover:bg-hover hover:text-foreground",
              aboutOpen && "bg-active text-foreground"
            )}
            title={t("about.title")}
          >
            <Info className="h-3.5 w-3.5 text-[var(--icon-about)]" />
          </button>
          {aboutOpen && (
            <div
              className="absolute right-0 top-full mt-1 w-56 rounded-lg border border-border bg-card shadow-lg z-50 p-4"
              onMouseEnter={cancelAboutClose}
              onMouseLeave={() => { setAboutHovered(false); setAboutOpen(false); }}
            >
              <div
                onClick={handleCheckUpdate}
                title={t("about.checkUpdate")}
                className="flex items-center gap-2 mb-2 -mx-1 px-1 py-0.5 rounded-md cursor-pointer hover:bg-hover transition-fast"
              >
                <img src={logo} alt="" className="h-6 w-6 rounded" />
                <span className="text-sm font-semibold">Jishu Hub</span>
                {version && <span className="text-2xs text-muted-foreground font-mono">v{version}</span>}
              </div>
              {(updateChecking || updateResult) && (
                <div className="-mt-1 mb-1 text-2xs">
                  {updateChecking ? (
                    <span className="text-muted-foreground">{t("about.checking")}</span>
                  ) : updateResult?.error ? (
                    <span className="text-muted-foreground">{t("about.checkFailed")}</span>
                  ) : updateResult?.has_update ? (
                    <button
                      onClick={() => invokeCommand("open_url", { url: updateResult.release_url }).catch((e) => devLog("ipc", "open_url failed:", e))}
                      className="text-left text-[var(--icon-about)] hover:underline"
                    >
                      {t("about.newVersion", { version: updateResult.latest_version })}
                    </button>
                  ) : (
                    <span className="text-[var(--icon-success)]">{t("about.latest")}</span>
                  )}
                </div>
              )}
              <div className="flex flex-col gap-1.5 mt-3">
                <button
                  onClick={() => invokeCommand("open_url", { url: "https://github.com/wang5766171/jishu-hub" }).catch((e) => devLog("ipc", "open_url failed:", e))}
                  className="flex items-center gap-2 px-2 py-1.5 rounded-md text-xs text-muted-foreground hover:bg-hover hover:text-foreground transition-fast w-full"
                >
                  <Github className="h-3.5 w-3.5 text-[var(--icon-config)]" />
                  <span>GitHub</span>
                </button>
                <button
                  onClick={() => invokeCommand("open_url", { url: "https://gitee.com/wangzwa/jishu-hub" }).catch((e) => devLog("ipc", "open_url failed:", e))}
                  className="flex items-center gap-2 px-2 py-1.5 rounded-md text-xs text-muted-foreground hover:bg-hover hover:text-foreground transition-fast w-full"
                >
                  <Gitee className="h-3.5 w-3.5 text-[var(--icon-about)]" />
                  <span>Gitee</span>
                </button>
              </div>
            </div>
          )}
        </div>
        <button
          onClick={handleToggle}
          className={cn(
            "h-7 w-7 self-center rounded-md flex items-center justify-center text-xs transition-fast",
            pinned ? "text-primary-ink" : "text-muted-foreground hover:bg-hover hover:text-foreground"
          )}
          title={t(pinned ? "titlebar.unpinWindow" : "titlebar.pinWindow")}
        >
          {pinned ? <PinOff className="h-3.5 w-3.5 text-[var(--icon-pin)]" /> : <Pin className="h-3.5 w-3.5 text-[var(--icon-pin)]" />}
        </button>
        <button
          type="button"
          onClick={minimizeWindow}
          className="flex w-11 items-center justify-center text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
          title={t("titlebar.minimize")}
          aria-label={t("titlebar.minimize")}
        >
          <Minus className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={toggleMaximizeWindow}
          className="flex w-11 items-center justify-center text-muted-foreground transition-fast hover:bg-hover hover:text-foreground"
          title={t(maximized ? "titlebar.restore" : "titlebar.maximize")}
          aria-label={t(maximized ? "titlebar.restore" : "titlebar.maximize")}
        >
          {maximized ? <Copy className="h-3.5 w-3.5" /> : <Square className="h-3.5 w-3.5" />}
        </button>
        <button
          type="button"
          onClick={closeWindow}
          className="flex w-11 items-center justify-center text-muted-foreground transition-fast hover:bg-destructive hover:text-destructive-foreground"
          title={t("common.close")}
          aria-label={t("common.close")}
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
