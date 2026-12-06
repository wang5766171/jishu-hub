
import "@/i18n";
import { attachRuntimeLogBridge, devLog, hydrateDevLogForced } from "@/lib/dev-log";
import { startMarketUpdateSignal } from "@/lib/market-update-signal";
import { installHairline } from "@/lib/hairline";
import { attachWindowActivityTracking } from "@/features/session-kernel/window-activity";
import { lazy, Suspense } from "react";
import { useInvoke, invokeCommand } from "@/hooks/use-invoke";
import { MigrationOverlay } from "@/components/migration-overlay";
import { useTranslation } from "react-i18next";
import { Copy, Minus, Pin, PinOff, Settings, Square, Sun, Palette, Moon, Info, X } from "lucide-react";
import { ProjectTabs } from "@/components/titlebar/project-tabs";
import { NewTabButton } from "@/components/titlebar/new-tab-button";
import { WindowLifecycleGuard } from "@/features/window-lifecycle/window-lifecycle-guard";
import { LanguageSync } from "@/features/window-lifecycle/language-sync";
import { CommandTaskBar } from "@/features/command-center/components/task-bar";
import { useProjectTabs } from "@/components/titlebar/use-project-tabs";
import logoSvg from "@/assets/logo.svg";
import logoLightSvg from "@/assets/logo-light.svg";
import { Github } from "@/components/icons/github";
import { Gitee } from "@/components/icons/gitee";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { useState, useEffect, useCallback, useRef, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { useTheme, isBuiltinTheme, type BuiltinTheme, ThemeProvider } from "@/hooks/use-theme";
import { usePluginTheme } from "@/features/theme/plugin-theme";
// 需求14 M5（06-P2）：应用级浮层宿主（插件 app-overlay 挂载，跨页常驻）。
import { AppOverlayHost } from "@/features/session-kernel/plugins/mounts/app-overlay-host";
import { AgentProvider, useAgent } from "@/agents";
import { FileViewerProvider, useFileViewer } from "@/components/file-viewer";
import {
  setSessionSidebarEffectiveWidth,
  sidebarPushWidth,
  useSessionSidebar,
} from "@/features/session-kernel/shell/session-sidebar";
import { ErrorBoundary } from "@/components/error-boundary";
import { CliPluginChangeCard, HybridInstallConfirmation } from "@/components/hybrid-install-confirmation";
import { AgentRuntimeBanner } from "@/components/agent-runtime-banner";
// 5d（v0.9.5 需求1）：选中文本右键菜单（发送到插件）。
import { SelectionContextMenu } from "@/components/selection-context-menu";
// 7a/7b（v0.9.5 需求1）：pi 扩展发现卡（启动扫描一次 + 安全摘要两栏）。
import { PiExtensionImportCard } from "@/components/pi-extension-import-card";
// 5e（v0.9.5 需求1）：Ctrl+K 命令面板（搜索插件快速执行）。
import { CommandPalette } from "@/components/command-palette";
// v0.9.5 需求1（原需求26）1c：CLI plugins validate 跨进程校验桥（轮询
// 标记信箱，复用 hub 侧 TS 校验器——与 GUI 向导同一份实现）。
import { useCliValidateBridge } from "@/features/session-kernel/capabilities/cli-validate-bridge";
// 6b（v0.9.5 需求1）：agent-tool 前端执行桥（plugin-invoke 扩展 → hub_invoke → 事件 → 动作）。
import { usePluginToolInvokeBridge } from "@/features/session-kernel/capabilities/plugin-tool-invoke-bridge";
import { HybridErrorNotification } from "@/features/session-kernel/capabilities/composition/hybrid-errors";
// 批次5（v0.9.5 需求1 GUI 改造）：会话区 → 管理页导航事件。
import { onManageNav, openManagePage } from "@/lib/app-nav";
// v0.10.0 需求2：任务指挥台——与项目、常规会话并列的顶级区域。入口在会话侧栏（带字、带角标；
// v0.10.0 用户实测反馈轮裁决：标题栏不再设单独的入口）；会话页的侧边任务面板经同一导航事件
// 跳回指挥台（可带要聚焦的任务）。
import { type CommandCenterFocus, onCommandCenterNav, onStepSessionNav } from "@/lib/command-center-nav";
import { openCommandCenterAtAttention } from "@/features/command-center/attention-jump";
import { useOpenStepSession } from "@/features/command-center/use-open-step-session";
// v0.10.0 评审 R4-bis ②：「上次打开的项目」唯一的写入点——只在人自己挑项目的地方调。
import { persistLastProjectChoice } from "@/lib/last-project";
import type { Page, Project, ProjectMeta } from "@/types";

const ChatPage = lazy(() => import("@/pages/chat-page").then(m => ({ default: m.ChatPage })));
const ManagePage = lazy(() => import("@/pages/manage-page").then(m => ({ default: m.ManagePage })));
const CommandCenterPage = lazy(() => import("@/pages/command-center-page").then(m => ({ default: m.CommandCenterPage })));

const themeConfig: Record<BuiltinTheme, { icon: typeof Sun; labelKey: string }> = {
  light: { icon: Sun, labelKey: "theme.light" },
  colorful: { icon: Palette, labelKey: "theme.colorful" },
  dark: { icon: Moon, labelKey: "theme.dark" },
};
// themeOrder 已移除（Fix1：不再循环切换）
const appWindow = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window ? getCurrentWindow() : null;


function LoadingOverlay({ label }: { label?: string }) {
  const { theme } = useTheme();
  const src = theme === "light" ? logoLightSvg : logoSvg;
  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm">
      <div className="flex flex-col items-center gap-3">
        <div className="relative h-14 w-14">
          <div className="absolute inset-0 rounded-full border-2 border-muted-foreground/20" />
          <div className="absolute inset-0 rounded-full border-2 border-transparent border-t-primary animate-spin" />
          <img src={src} alt="" className="absolute inset-2 h-10 w-10 rounded-lg" />
        </div>
        {label && (
          <div className="rounded-full border border-border/60 bg-card/90 px-3 py-1.5 text-xs font-medium text-muted-foreground shadow-sm">
            {label}
          </div>
        )}
      </div>
    </div>
  );
}

function TitleBar({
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
  const aboutRef = useRef<HTMLDivElement>(null);
  const aboutTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    invokeCommand<boolean>("load_always_on_top").then(setPinned).catch(console.error);
    getVersion().then((v) => setVersion(v)).catch(() => setVersion(""));
    // 需求2（v0.9.4）：dev 下窗口标题加后缀——Alt-Tab/任务栏悬停可辨。
    // （复用 appWindow 的浏览器环境守卫，纯 vite 预览不炸。）
    if (import.meta.env.DEV) {
      appWindow?.setTitle("Jishu Hub · DEV").catch((e) => console.warn("setTitle failed:", e));
    }
    appWindow?.isMaximized().then(setMaximized).catch((e) => { if (import.meta.env.DEV) console.warn("IPC failed:", e); });
    // v0.7.2 需求 1 / M3.1：自动更新检查延后到启动高峰之后（配合后端 M3.2 的 24h
    // 冷却），避免启动瞬间 spawn 多个 PowerShell（google 探测 + gitee/github release
    // + 下载安装包）与项目扫描抢资源。更新不急，延迟 8s 不影响体验。
    const updateTimer = setTimeout(() => {
      invokeCommand<{ version: string | null; installer_path: string | null }>("download_update")
        .then((r) => {
          if (r.installer_path && r.version) setUpdateReady({ version: r.version, path: r.installer_path });
        })
        .catch((e) => { if (import.meta.env.DEV) console.warn("IPC failed:", e); });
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
    }).catch((e) => { if (import.meta.env.DEV) console.warn("IPC failed:", e); });

    return () => { unlisten?.(); if (timer) clearTimeout(timer); };
  }, []);

  useEffect(() => {
    if (!aboutOpen) return;
    const handler = (e: MouseEvent) => {
      if (aboutOpen && aboutRef.current && !aboutRef.current.contains(e.target as Node)) {
        setAboutOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [aboutOpen]);

  const handleToggle = async () => {
    try {
      const newValue = await invokeCommand<boolean>("toggle_always_on_top");
      setPinned(newValue);
    } catch (e) {
      console.error(e);
    }
  };

  const minimizeWindow = () => {
    appWindow?.minimize().catch(console.error);
  };

  const toggleMaximizeWindow = async () => {
    if (!appWindow) return;

    try {
      await appWindow.toggleMaximize();
      setMaximized(await appWindow.isMaximized());
    } catch (e) {
      console.error(e);
    }
  };

  const closeWindow = () => {
    appWindow?.close().catch(console.error);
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

  return (
    <div
      className="flex h-11 items-center border-b border-border/30 select-none"
      style={{ background: "var(--color-layer-0)", WebkitAppRegion: "drag" } as React.CSSProperties}
    >
      {updateReady && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40"
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        >
          <div className="w-80 rounded-xl border border-border bg-card p-5 shadow-xl">
            <h3 className="mb-1.5 text-sm font-semibold">{t("about.updateReadyTitle")}</h3>
            <p className="mb-4 text-xs text-muted-foreground">{t("about.updateReadyDesc", { version: updateReady.version })}</p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setUpdateReady(null)}
                className="h-8 px-3 rounded-md text-xs text-muted-foreground hover:bg-accent/50 transition-fast"
              >
                {t("about.later")}
              </button>
              <button
                onClick={() => invokeCommand("install_update", { installerPath: updateReady.path }).catch(console.error)}
                className="h-8 px-3 rounded-md text-xs bg-primary text-primary-foreground hover:opacity-90 transition-fast"
              >
                {t("about.restartNow")}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* v0.9.6 需求4 补充①：左区 240px 内含 pl-3（根去 pl）——tab 区精确始于侧栏线 240px——首个
          项目标签与侧栏分界线对齐；按钮精简为 管理/外观（字体并入外观页——
          v0.9.5 主题自定义器已含字号滑杆）。 */}
      {/* v0.10.0 用户实测反馈轮：这里不设任务指挥台的入口——任务入口只在左栏（带字、带角标）。 */}
      {/* 补充⑧修复：左区容器回归 drag（logo 与按钮后空白可拖动窗口），按钮
          由内层 no-drag 包裹（drag 区上的点击元素必须显式 no-drag）。 */}
      <div
        className="flex h-full w-[240px] shrink-0 items-center gap-1 pl-3"
        onDoubleClick={toggleMaximizeWindow}
      >
        <img src={logo} alt="" draggable={false} className="pointer-events-none ml-1 h-6 w-6 shrink-0 rounded-md shadow-sm" />
        <div className="flex items-center gap-1" style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}>
        <button
          // v0.10.0 需求2：各入口只去自己的页面（原先在会话页 / 管理页之间来回切换——
          // 指挥台页上点「管理」必须能到管理页）。
          onClick={disabled ? undefined : () => onNavigate("manage")}
          className={cn(
            "h-7 px-3 rounded-md flex items-center gap-1.5 text-xs transition-fast",
            disabled && "pointer-events-none opacity-50",
            currentPage === "manage"
              ? "bg-accent/80 text-accent-foreground font-medium shadow-sm"
              : "text-muted-foreground hover:bg-accent/30 hover:text-foreground"
          )}
        >
          <Settings className="h-3.5 w-3.5 text-[var(--icon-config)]" />
          <span>{t("nav.config")}</span>
        </button>
        <button
          onClick={cycleTheme}
          className="h-7 px-3 rounded-md flex items-center gap-1.5 text-xs transition-fast text-muted-foreground hover:bg-accent/30 hover:text-foreground"
          title={t("nav.appearanceSettings", "外观设置")}
        >
          <Palette className="h-3.5 w-3.5 text-[var(--icon-theme)]" />
          {/* 评审 P1-11 修复：直出中文改 t()（英文界面曾仍显中文）。 */}
          <span>{t("nav.appearance", "外观")}</span>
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
          className="mr-2 flex h-5 shrink-0 items-center self-center rounded bg-amber-500 px-1.5 text-[10px] font-bold tracking-widest text-black shadow-sm"
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
          title="DEV 开发模式窗口"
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
              "h-7 w-7 rounded-md flex items-center justify-center text-xs transition-fast text-muted-foreground hover:bg-accent/30 hover:text-foreground",
              aboutOpen && "bg-accent/30 text-foreground"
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
                className="flex items-center gap-2 mb-2 -mx-1 px-1 py-0.5 rounded-md cursor-pointer hover:bg-accent/40 transition-fast"
              >
                <img src={logo} alt="" className="h-6 w-6 rounded" />
                <span className="text-sm font-semibold">Jishu Hub</span>
                {version && <span className="text-[0.7em] text-muted-foreground font-mono">v{version}</span>}
              </div>
              {(updateChecking || updateResult) && (
                <div className="-mt-1 mb-1 text-[11px]">
                  {updateChecking ? (
                    <span className="text-muted-foreground">{t("about.checking")}</span>
                  ) : updateResult?.error ? (
                    <span className="text-muted-foreground">{t("about.checkFailed")}</span>
                  ) : updateResult?.has_update ? (
                    <button
                      onClick={() => invokeCommand("open_url", { url: updateResult.release_url }).catch(console.error)}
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
                  onClick={() => invokeCommand("open_url", { url: "https://github.com/wang5766171/jishu-hub" }).catch(console.error)}
                  className="flex items-center gap-2 px-2 py-1.5 rounded-md text-xs text-muted-foreground hover:bg-accent/50 hover:text-foreground transition-fast w-full"
                >
                  <Github className="h-3.5 w-3.5 text-[var(--icon-config)]" />
                  <span>GitHub</span>
                </button>
                <button
                  onClick={() => invokeCommand("open_url", { url: "https://gitee.com/wangzwa/jishu-hub" }).catch(console.error)}
                  className="flex items-center gap-2 px-2 py-1.5 rounded-md text-xs text-muted-foreground hover:bg-accent/50 hover:text-foreground transition-fast w-full"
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
            pinned ? "text-primary" : "text-muted-foreground hover:bg-accent/30 hover:text-foreground"
          )}
          title={pinned ? "取消置顶" : "置顶窗口"}
        >
          {pinned ? <PinOff className="h-3.5 w-3.5 text-[var(--icon-pin)]" /> : <Pin className="h-3.5 w-3.5 text-[var(--icon-pin)]" />}
        </button>
        <button
          type="button"
          onClick={minimizeWindow}
          className="flex w-11 items-center justify-center text-muted-foreground transition-fast hover:bg-accent/50 hover:text-foreground"
          title="Minimize"
          aria-label="Minimize"
        >
          <Minus className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={toggleMaximizeWindow}
          className="flex w-11 items-center justify-center text-muted-foreground transition-fast hover:bg-accent/50 hover:text-foreground"
          title={maximized ? "Restore" : "Maximize"}
          aria-label={maximized ? "Restore" : "Maximize"}
        >
          {maximized ? <Copy className="h-3.5 w-3.5" /> : <Square className="h-3.5 w-3.5" />}
        </button>
        <button
          type="button"
          onClick={closeWindow}
          className="flex w-11 items-center justify-center text-muted-foreground transition-fast hover:bg-red-500 hover:text-white"
          title="Close"
          aria-label="Close"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

function AppContent() {
  // v0.7.0 需求一：会话作用域状态。项目/会话/元数据随会话作用域 agent 切换重新拉取。
  const { chatAgentId, setChatAgent, setManageAgent } = useAgent();
  // 1c（v0.9.5 需求1）：CLI plugins validate 跨进程校验桥。
  useCliValidateBridge();
  // 6b：agent-tool 执行桥。
  usePluginToolInvokeBridge();
  const [currentPage, setCurrentPage] = useState<Page>("chat");
  // 批次5（v0.9.5 需求1 GUI 改造）：会话区入口（能力中心/挂件右键）→
  // 管理页导航事件（tab 消费在 manage-page 内）。
  useEffect(() => onManageNav(() => setCurrentPage("manage")), []);
  // v0.10.0 需求2：任务指挥台的导航请求（左栏入口 / 会话页任务面板的「进入任务看板」「打开指挥台」），
  // 可带要聚焦的任务、和进去之后停在的页签；key 变化 = 一次新的请求（同一个任务连点两次也重新聚焦）。
  const [commandFocus, setCommandFocus] = useState<CommandCenterFocus | null>(null);
  useEffect(() => onCommandCenterNav((detail) => {
    setCommandFocus((prev) => ({
      taskId: detail.taskId ?? null,
      view: detail.view ?? null,
      key: (prev?.key ?? 0) + 1,
    }));
    setCurrentPage("command");
  }), []);
  const [currentProject, setCurrentProject] = useState<Project | null>(null);
  const [projectSessionsLoading, setProjectSessionsLoading] = useState(false);
  // 需求9 补充2 续（2026-11-10 用户反馈「一闪而过的加载动画」）：ChatPage
  // 挂载过之后（含标签切换/进项目）不再全屏 LoadingOverlay——内容直出
  //（opencode 式）；overlay 仅限首启恢复项目的无内容窗口。
  const chatMountedOnceRef = useRef(false);
  if (currentPage === "chat") chatMountedOnceRef.current = true;
  const [initialProjectRestored, setInitialProjectRestored] = useState(false);
  const { data: projects, loading: projectsLoading, refetch: refetchProjects } = useInvoke<Project[]>("scan_projects");
  const { data: sessionNames, loading: namesLoading, refetch: refetchNames } = useInvoke<Record<string, string>>("get_session_names");
  const { data: projectMetas, refetch: refetchProjectMetas } = useInvoke<Record<string, ProjectMeta>>("load_project_metas");
  const activeRefreshReadyRef = useRef(false);

  // Only show loading overlay on initial load, not on refresh
  const loading = projectsLoading || namesLoading;
  // 需求9 补充2 续：ChatPage 挂载过之后 projectSessionsLoading 不再升格为
  // 全屏 overlay（切标签/进项目内容直出）；仅首启（从未进过 chat）保留。
  const blockingLoading =
    loading || !initialProjectRestored || (projectSessionsLoading && !chatMountedOnceRef.current);

  // Restore last project on startup
  // v0.9.4 需求12：开发日志强制开关水合（后端 settings.json 权威）。
  // v0.9.5 需求2 测试期：同时挂后端运行时日志桥（hub-dev-log → [runtime]）。
  // v0.9.5 测试期（系统通知修复）：窗口激活跟踪（turn-complete 通知门控
  // 消费——最小化/失焦时当前会话也通知）。
  useEffect(() => {
    void hydrateDevLogForced();
    // v0.9.8 需求8 D8-1：市场目录更新红点订阅（app 主链——懒加载模块的
    // 副作用订阅会错过启动预拉取事件）。
    startMarketUpdateSignal();
    const detachActivity = attachWindowActivityTracking();
    // v0.10.1 需求1 A1-2：hairline 描边宽度按屏幕缩放取整（写 --hairline-width）。
    const detachHairline = installHairline();
    let unlistenRuntime: (() => void) | null = null;
    void attachRuntimeLogBridge().then((fn) => {
      unlistenRuntime = fn;
    });
    return () => {
      detachActivity();
      detachHairline();
      unlistenRuntime?.();
    };
  }, []);

useEffect(() => {
    if (!projects || initialProjectRestored) return;
    let cancelled = false;
    invokeCommand<string | null>("load_last_project")
      .then((lastEncoded) => {
        if (cancelled) return;
        if (lastEncoded) {
          const found = projects.find(p => p.encoded_name === lastEncoded);
          if (found) {
            setProjectSessionsLoading(true);
            setCurrentProject(found);
          }
        }
      })
      .catch(console.error)
      .finally(() => {
        if (!cancelled) setInitialProjectRestored(true);
      });
    return () => { cancelled = true; };
  }, [projects, initialProjectRestored]);

  // v0.9.7 需求5 E3 + 需求4 E6：启动兜底——无 last_project 可恢复时落默认
  // 工作空间并写 last_project（Q11：引导完成落点与「进入」等权——之后重启
  // 直接回默认空间）。幂等守卫防循环。
  const defaultWorkspaceFallbackRef = useRef(false);
  useEffect(() => {
    if (!initialProjectRestored || currentProject) return;
    if (defaultWorkspaceFallbackRef.current) return;
    defaultWorkspaceFallbackRef.current = true;
    let cancelled = false;
    invokeCommand<Project>("get_default_workspace")
      .then((defaultWorkspace) => {
        if (cancelled || !defaultWorkspace) return;
        setProjectSessionsLoading(true);
        setCurrentProject(defaultWorkspace);
        void persistLastProjectChoice(defaultWorkspace.encoded_name);
      })
      .catch(console.error);
    return () => { cancelled = true; };
  }, [initialProjectRestored, currentProject]);

  // Refresh handler: directly await refetch Promises in the event handler
  const handleRefresh = useCallback(async (): Promise<number> => {
    const newProjects = await refetchProjects();
    setCurrentProject(prev => {
      if (!prev) return null;
      return newProjects.find(p => p.encoded_name === prev.encoded_name) ?? null;
    });
    await refetchNames(true);
    await refetchProjectMetas(true);
    return Date.now();
  }, [refetchProjects, refetchNames, refetchProjectMetas]);

  const handleEnterProject = useCallback(async (project: Project) => {
    setProjectSessionsLoading(true);
    refetchProjectMetas(true).catch(console.error);
    setCurrentProject(project);
    // 人自己挑了项目（管理页进入 / 手动添加后进入）：记为「上次打开的项目」。
    void persistLastProjectChoice(project.encoded_name);
    setCurrentPage("chat");
  }, [refetchProjectMetas]);

  const [manageNavKey, setManageNavKey] = useState(0);

  const handleSwitchProject = useCallback(() => {
    setProjectSessionsLoading(false);
    setManageNavKey(k => k + 1);
    setCurrentPage("manage");
  }, []);

  // v0.9.2 需求10：会话页「前往配置」——跳管理页模型设置子页，并把管理
  // 作用域智能体切到当前会话智能体（ConfigPage 读 manageAgentId 渲染）。
  const [agentModelsNavKey, setAgentModelsNavKey] = useState(0);
  const handleNavigateAgentModels = useCallback(() => {
    if (chatAgentId) setManageAgent(chatAgentId);
    setAgentModelsNavKey(k => k + 1);
    setCurrentPage("manage");
  }, [chatAgentId, setManageAgent]);

  // v0.9.7 需求3 C1：描述需求创建插件——跳会话页新会话预填创作指令
  //（key 防重复模式）；留 sessionStorage 标记，agent 产出经确认卡启用成功后
  // 回跳插件中心聚光（闭环）。启动 state 消费后即清——chat/manage 互斥渲染致
  // ChatPage 重挂、其防重 ref 归零，state 不清则重挂重预填并掀掉当前会话。
  const [pluginCreateLaunch, setPluginCreateLaunch] = useState<{ key: number; text: string } | null>(null);
  const handlePluginCreateLaunchConsumed = useCallback(() => setPluginCreateLaunch(null), []);
  const handleLaunchPluginDescribe = useCallback((text: string) => {
    setChatAgent("jishu-self");
    try {
      sessionStorage.setItem("jishu-plugin-create-return", "1");
    } catch {
      /* 存储不可用则回跳闭环降级为默认展示 */
    }
    setPluginCreateLaunch({ key: Date.now(), text });
    setCurrentPage("chat");
  }, [setChatAgent]);

  const handleProjectSessionsLoadingChange = useCallback((nextLoading: boolean) => {
    setProjectSessionsLoading((prev) => prev === nextLoading ? prev : nextLoading);
  }, []);

  useEffect(() => {
    if (!chatAgentId) return;
    // v0.7.2 需求 1：启动时 chatAgentId 从 null→value 的首次刷新与上面 useInvoke
    // 初始化的 scan_projects 重复（都会全量扫描）。首次仅置位标记、跳过；后续真正
    // 的 agent 切换才刷新。减少启动期一次全量扫描。
    if (!activeRefreshReadyRef.current) {
      activeRefreshReadyRef.current = true;
      return;
    }
    refetchProjects(false)
      .then((newProjects) => {
        setCurrentProject((prev) => {
          if (!prev) return null;
          return newProjects.find((p) => p.encoded_name === prev.encoded_name) ?? null;
        });
      })
      .catch(console.error);
    refetchNames(true).catch(console.error);
    refetchProjectMetas(true).catch(console.error);
  }, [chatAgentId, refetchProjects, refetchNames, refetchProjectMetas]);

  const currentProjectMeta = currentProject ? projectMetas?.[currentProject.encoded_name] : undefined;

  // 任务指挥台在方案里自动登记了项目（v0.10.0 需求2 装包后第七轮反馈第 3 条）：项目列表变了，重读一次——
  // 和在项目页点「添加项目」之后一样，不然新项目要等重启才出现在项目标签里。
  useEffect(() => {
    let cancelled = false;
    let unlistenFn: (() => void) | null = null;
    listen("projects-changed", () => {
      if (cancelled) return;
      refetchProjects().catch((e: unknown) => devLog("ipc", "[app] projects-changed: refetch failed", { error: String(e) }));
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenFn = fn;
    });
    return () => { cancelled = true; unlistenFn?.(); };
  }, [refetchProjects]);

  // Floating window restore: switch agent/project and navigate to session
  const [navigateToSession, setNavigateToSession] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    let unlistenFn: (() => void) | null = null;
    listen<{ sessionId: string; agentId: string; projectEncoded: string }>("floating-restore", async (event) => {
      if (cancelled) return;
      const { sessionId, agentId, projectEncoded } = event.payload;
      // v0.7.0：会话作用域切换（浮动窗口恢复属于会话场景）
      if (agentId && agentId !== chatAgentId) {
        setChatAgent(agentId);
      }
      // Switch project if needed
      if (projectEncoded) {
        const targetProject = projects?.find(p => p.encoded_name === projectEncoded);
        if (targetProject) {
          // 临时切换（去看那个会话）：不写「上次打开的项目」（评审 R4-bis ②）。
          setCurrentProject(targetProject);
        }
      }
      setCurrentPage("chat");
      // Use setTimeout to ensure project/agent switch effects run first
      setTimeout(() => setNavigateToSession(sessionId), 100);
      // Clear after navigation
      setTimeout(() => setNavigateToSession(null), 500);
      // Focus main window
      getCurrentWindow().setFocus().catch((e) => { if (import.meta.env.DEV) console.warn("IPC failed:", e); });
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenFn = fn;
    });
    return () => { cancelled = true; unlistenFn?.(); };
  }, [chatAgentId, projects, setChatAgent]);

  // 需求10（会话通知点击跨标签定位）：desktop-notify-click 现携带会话所属
  // 项目（Rust 深链处反查 sessions 目录）——所属项目非当前标签时自动切换
  //（setCurrentProject + 同步导航，floating-restore 同款链）；同项目时不动，
  // chat-page 内的原监听直接选会话。反查缺失回落原行为（仅切会话）。
  useEffect(() => {
    let cancelled = false;
    let unlistenFn: (() => void) | null = null;
    listen<{ sessionId?: string | null; projectEncoded?: string | null }>("desktop-notify-click", (event) => {
      if (cancelled) return;
      const { sessionId, projectEncoded } = event.payload ?? {};
      if (!sessionId || !projectEncoded) return;
      if (projectEncoded === currentProject?.encoded_name) return; // 同标签：chat-page 监听直选
      const targetProject = projects?.find(p => p.encoded_name === projectEncoded);
      if (!targetProject) return;
      // 临时切换（去看那个会话）：不写「上次打开的项目」（评审 R4-bis ②）。
      setCurrentProject(targetProject);
      setCurrentPage("chat");
      // 需求9 补充2：同步导航（零闪空）——与项目切换同批送达。
      setNavigateToSession(sessionId);
      setTimeout(() => setNavigateToSession(null), 500);
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenFn = fn;
    });
    return () => { cancelled = true; unlistenFn?.(); };
  }, [projects, currentProject]);

  // v0.9.6 需求4 补充②：固定标签状态（pins/lastSession/状态灯）+ 离开自动固定。
  const projectTabs = useProjectTabs();
// 需求9 补充1：离开项目上报 → useProjectTabs 记录（切回标签直达离开会话）。
  const handleProjectLeaveSession = useCallback(
    (encoded: string, sessionId: string | null) => projectTabs.noteLeaveSession(encoded, sessionId),
    [projectTabs.noteLeaveSession],
  );
  const prevProjectRef = useRef<Project | null>(null);
  useEffect(() => {
    const prev = prevProjectRef.current;
    if (prev && prev.encoded_name !== currentProject?.encoded_name) {
      // 项目切换（任意路径：tab 点击/管理页/浮动恢复）——被离开的项目自动固定
      projectTabs.noteLeave(prev);
    }
    prevProjectRef.current = currentProject ?? null;
  }, [currentProject, projectTabs]);

  // v0.9.7 需求12：预连接焦点跟随——当前标签项目变化（含启动首次恢复）即
  // 声明焦点；Rust 池幂等（同项目只补缺口，切换杀旧建新，禁用即杀全）。
  // 补充（关闭标签释放）：无焦点项目（空态）时清空池——不留孤儿进程。
  useEffect(() => {
    if (!currentProject?.path) {
      invokeCommand("plugin_preconnect_clear").catch(() => undefined);
      return;
    }
    invokeCommand("plugin_preconnect_focus", { projectPath: currentProject.path })
      .catch((e) => { if (import.meta.env.DEV) console.warn("preconnect focus failed:", e); });
  }, [currentProject?.path]);

  // v0.9.6 需求4：标题栏项目标签切换——复刻 floating-restore 模式
  //（上方 floating-restore 处理器先例）：直接 setCurrentProject + 定位
  // 会话，不经管理页中转（ChatPage 不卸载，事件管线持续存活，跨项目流式
  // 状态不断链）。
  const handleTabSwitchToProject = useCallback((project: Project, sessionId: string | null, agentId: string | null) => {
    if (agentId && agentId !== chatAgentId) {
      setChatAgent(agentId);
    }
    setCurrentProject(project);
    // 人自己挑了项目（点标签 / 关标签落到邻标签）：记为「上次打开的项目」。
    void persistLastProjectChoice(project.encoded_name);
    setCurrentPage("chat");
    // 需求9 补充1：优先回「离开该项目时正在看的会话」（内存记录），无记录
    // 才回落最近活跃会话（调用方传入）——A-1 离开切 B 再回 A 直达 A-1。
    const effective = projectTabs.leaveSession[project.encoded_name] ?? sessionId;
    if (effective) {
      // 需求9 补充2：同步导航（原 100ms 延时）——与 setCurrentProject 同一
      // 渲染批次送达 ChatPage，[projectId] 清理 effect 与 [navigateToSession]
      // 选中 effect 同批执行，中间无空白会话帧（内容直出，opencode 式）。
      setNavigateToSession(effective);
      setTimeout(() => setNavigateToSession(null), 500);
    }
    getCurrentWindow().setFocus().catch((e) => { if (import.meta.env.DEV) console.warn("IPC failed:", e); });
  }, [chatAgentId, setChatAgent, projectTabs.leaveSession]);

  // v0.10.0 需求2：任务指挥台「进入会话」——步骤的会话就是常规会话；项目按路径在清单里找，
  // 找不到按「添加项目」的同一流程加进来，然后切到该步骤的智能体、临时切到步骤所在的
  // 项目、换到会话页、打开指定的会话。这是临时切换：不写「上次打开的项目」（评审 R4-bis ②，
  // 实现与说明见 use-open-step-session）。不经 handleTabSwitchToProject：那里会优先回
  // 「离开该项目时正在看的会话」，而这里要打开的是指定的那一个。
  const handleOpenStepSession = useOpenStepSession({
    projects,
    chatAgentId,
    setCurrentProject,
    setChatAgent,
    setCurrentPage: () => setCurrentPage("chat"),
    openSession: (sessionId) => {
      setNavigateToSession(sessionId);
      setTimeout(() => setNavigateToSession(null), 500);
    },
    refetchProjects,
  });
  // v0.10.0 需求2（装包实测反馈轮）：会话页的任务面板里点某个步骤——和指挥台的「进入会话」
  // 同一条路（面板是会话插件的内容件，拿不到 App 的函数，走窗口事件；跨项目、跨任务都由这条路切）。
  useEffect(
    () =>
      onStepSessionNav((detail) => {
        void handleOpenStepSession(detail.projectPath, detail.sessionId, detail.agentId);
      }),
    [handleOpenStepSession],
  );

  // v0.9.6 需求4 补充⑦（用户裁决 2026-11-03）：关闭当前标签不再回管理页——
  // 切到前一个固定标签（pins 序左邻，无左邻取右邻）；唯一标签时关闭无效果。
  // 关闭同时解除该项目固定（suppressPinOnce 抑制切换触发的离开自动固定）。
  const handleCloseCurrentTab = useCallback(() => {
    const cur = currentProject;
    if (!cur) return;
    const idx = projectTabs.pins.indexOf(cur.encoded_name);
    const others = projectTabs.pins.filter(e => e !== cur.encoded_name);
    if (others.length === 0) return; // 唯一标签：关闭无效
    const prevEnc = idx > 0 ? projectTabs.pins[idx - 1] : projectTabs.pins[idx + 1];
    const target = projects?.find(p => p.encoded_name === prevEnc);
    if (!target) return;
    projectTabs.suppressPinOnce(cur.encoded_name);
    projectTabs.unpinProject(cur.encoded_name);
    // 需求12 补充：关闭标签显式释放被关项目的预连接（幂等——被关项目是
    // 当前焦点时本就随切换重建，此处保证「关闭=释放」语义直接成立）。
    invokeCommand("plugin_preconnect_clear").catch(() => undefined);
    const last = projectTabs.lastSession[prevEnc];
    handleTabSwitchToProject(target, last?.sessionId ?? null, last?.agentId ?? null);
  }, [currentProject, projects, projectTabs, handleTabSwitchToProject]);

  // Diagnostic: surface the REAL transport dispatch path in the F12 console so
  // the actual command route (ACP vs CLI) is inspectable at runtime — this is
  // the subprocess genuinely spawned, not the probe/declarative surface. No UI;
  // look for `[dispatch] <agent> -> <transport>` in DevTools console.
  useEffect(() => {
    let unlistenFn: (() => void) | null = null;
    let cancelled = false;
    listen<{
      agent_id: string;
      session_id: string;
      transport: string;
      program: string | null;
      pid: number;
    }>("agent-dispatch", (event) => {
      const { agent_id, session_id, transport, program, pid } = event.payload;
      console.info(
        `%c[dispatch] ${agent_id} → ${transport}${program ? ` (${program})` : ""}`,
        "color:#6366f1;font-weight:600",
        { session_id, pid, transport, program }
      );
    })
      .then((fn) => {
        // React StrictMode unmounts before `listen` resolves; without this guard
        // the first listener leaks and every emit logs twice (chat-page's
        // agent-event listener already uses this exact pattern).
        if (cancelled) fn();
        else unlistenFn = fn;
      })
      .catch(console.error);
    return () => {
      cancelled = true;
      if (unlistenFn) unlistenFn();
    };
  }, []);

  return (
    // v0.8.0 需求4 补充：provider 从根 App() 移入 AppContent——解析 read 类
    // 工具的相对路径需要当前项目根，只有这里持有 currentProject。
    <FileViewerProvider projectPath={currentProject?.path ?? null}>
      <div className="flex flex-col h-screen bg-background relative">
        <TitleBar
          currentPage={currentPage}
          onNavigate={setCurrentPage}
          disabled={blockingLoading}
          // v0.10.0 公司实测反馈轮第 8 条：任务模式下这一排换成任务条（任务名 / 状态 / 看板·会话切换），
          // 不再显示会话区的项目标签——回会话区走左栏的「会话工作区」。
          tabs={
            currentPage === "command" ? (
              <CommandTaskBar />
            ) : (
              // v0.10.0 需求5 第 7 条：标签栏右边「新标签」（选已有项目 / 打开新目录）。标签栏没有标签时
              // 整个不画，所以「+」是它的兄弟节点；外层 min-w-0：标签多到溢出时标签栏自己滚，「+」不被挤走。
              <div className="flex h-full min-w-0 max-w-full items-end">
                <ProjectTabs
                  currentProject={currentProject}
                  projects={projects}
                  projectMetas={projectMetas}
                  tabs={projectTabs}
                  onSwitchToProject={handleTabSwitchToProject}
                  onCloseCurrentProject={handleCloseCurrentTab}
                  inactive={currentPage !== "chat"}
                />
                <NewTabButton
                  projects={projects}
                  projectMetas={projectMetas}
                  agentId={chatAgentId}
                  refetchProjects={refetchProjects}
                  onSwitchToProject={handleTabSwitchToProject}
                  onEnterProject={handleEnterProject}
                />
              </div>
            )
          }
        />
        {/* v0.9.7 需求1 T5：pi 版本变更横幅（软提示、无关闭按钮、不拦截会话） */}
        <AgentRuntimeBanner />
      <ViewerPushRow>
        <Suspense fallback={<LoadingOverlay />}>
          {currentPage === "chat"
            ? <ChatPage currentProject={currentProject} currentProjectMeta={currentProjectMeta} onRefresh={handleRefresh} sessionNames={sessionNames} refetchNames={refetchNames} onSwitchProject={handleSwitchProject} onProjectSessionsLoadingChange={handleProjectSessionsLoadingChange} navigateToSession={navigateToSession} onNavigateAgentModels={handleNavigateAgentModels} pluginCreateLaunch={pluginCreateLaunch} onPluginCreateLaunchConsumed={handlePluginCreateLaunchConsumed} onProjectLeaveSession={handleProjectLeaveSession} onOpenCommandCenter={() => void openCommandCenterAtAttention()} />
            : currentPage === "command"
            // v0.10.0 需求2：任务指挥台（与项目、常规会话并列的顶级区域；不要求先选项目）。
            ? <CommandCenterPage
                onBack={() => setCurrentPage("chat")}
                onOpenSession={handleOpenStepSession}
                focusTask={commandFocus}
              />
            : <ManagePage
                onBack={() => setCurrentPage("chat")}
                onEnterProject={handleEnterProject}
                navigateToProjects={manageNavKey}
                navigateToAgentModels={agentModelsNavKey}
                onLaunchDescribe={handleLaunchPluginDescribe}
                projects={projects}
                projectMetas={projectMetas}
                refetchProjects={refetchProjects}
                refetchProjectMetas={refetchProjectMetas}
              />}
        </Suspense>
      </ViewerPushRow>
        <div className="h-6 flex items-center px-4 text-[10px] text-muted-foreground/50 border-t border-border/30">
          <span>{projects?.length ?? 0} projects</span>
        </div>
        {blockingLoading && <LoadingOverlay />}
        {/* 需求25 P2：混合插件安装确认卡（安全阀）——全局挂载，页面切换/
            项目切换不卸载；组件内部 createPortal 到 body，轮询
            plugin_confirm_pending，无待确认项时渲染 null。 */}
        <HybridInstallConfirmation />
        {/* v0.9.8 需求10-①：CLI 启停变更确认卡（跨进程信箱轮询，D3 裁决）——
            CLI 改启停落 .cli-plugin-changed 标记，本卡消费并经 plugin_reload
            同步落档；无变更渲染 null。 */}
        <CliPluginChangeCard />
      <AppOverlayHost />
        {/* 5d：选中文本右键菜单（发送到插件） */}
        <SelectionContextMenu />
        {/* 7a：pi 扩展发现卡（层一自动检测） */}
        <PiExtensionImportCard />
        {/* 5e：Ctrl+K 命令面板 */}
        <CommandPalette sessionId={null} />
        {/* 1c：CLI validate 信箱轮询（无 UI 纯逻辑钩子，与确认卡同区域挂载） */}
        <HybridErrorNotification />
      </div>
    </FileViewerProvider>
  );
}

/** v0.8.0 需求4 补充（第三批）：三栏顶开——右侧预览展开时把会话/管理区
 * 往左顶（margin = 面板实际占宽），不再遮挡内容。面板与 margin 共用
 * effectiveWidth（含默认值回退与 420px 下限），拖动调宽时两边即时同步；
 * 子树元素引用稳定，宽度变化只重渲染本行容器。
 * v0.9.2 测试期：插件侧边栏（sidebar-panel 形态）同享顶开——默认宽 =
 * 内容区（不含左侧导航）× 50%（用户裁决），用户拖拽值优先；生效宽度经
 * session-sidebar store 回填，侧栏面板与 margin 共用同一数值保证齐边；
 * 两者同时打开取较宽者。 */
function ViewerPushRow({ children }: { children: ReactNode }) {
  const viewer = useFileViewer();
  const sidebar = useSessionSidebar();
  const rowRef = useRef<HTMLDivElement>(null);
  // 基准宽（内容区不含 margin 的完整宽）：实测 rect + 当前 margin 补偿——
  // margin 会压缩本行自身宽度，直接用 rect 会形成自指反馈环（拖宽时
  // m = k(T−m) 收敛到约一半，用户实测「最大拖到一半」的根因）。
  const marginRef = useRef(0);
  const [baseWidth, setBaseWidth] = useState(() => window.innerWidth);

  // 收起为胶囊时外壳不画，主区也不让位（sidebarPushWidth：没有住户 / 收起 → 0）。
  const pushed = sidebarPushWidth(sidebar, baseWidth, window.innerWidth);
  const sidebarEffective = pushed > 0 ? pushed : null;

  // 回填生效宽度（面板渲染用）；引用稳定，值不变不触发订阅者。
  useEffect(() => {
    setSessionSidebarEffectiveWidth(sidebarEffective);
  }, [sidebarEffective]);

  const margin = viewer.open
    ? sidebarEffective
      ? Math.max(viewer.effectiveWidth, sidebarEffective)
      : viewer.effectiveWidth
    : sidebarEffective ?? 0;
  // margin 写入 ref 供 measure 补偿。渲染体直接写 ref 属副作用（React 并发
  // 纪律，v0.9.3 需求1 P2-3）——迁入 effect，且声明在下方测量 effect 之前，
  // 挂载首测即读到补偿值，时序与原先渲染期赋值等价。
  useEffect(() => {
    marginRef.current = margin;
  }, [margin]);

  useEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    const measure = (w: number) => {
      const base = w + marginRef.current;
      if (base > 0) setBaseWidth(base);
    };
    measure(el.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 0) measure(w);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={rowRef}
      className="flex-1 overflow-hidden"
      style={{ marginRight: margin ? `${margin}px` : 0 }}
    >
      {children}
    </div>
  );
}

// v0.9.7 需求4：首启三步引导（初始化门控 + 场景卡 + 场景推荐）。
import { OnboardingWizard } from "@/pages/onboarding-wizard";

function AppContentWrapper() {
  // v0.9.7 需求4：首启门控迁移 onboarded（state.json 权威，三步引导）。
  // null = 查询中；false = 走引导；true = 直接主界面。旧 localStorage 键
  // 不迁移（全局裁决：首次运行 0.9.7 统一走一遍引导），检测到即删除。
  const [onboarded, setOnboarded] = useState<boolean | null>(null);
  // 需求14 M2（S3）：主题插件装载器——App 根部消费（ThemeProvider 内），
  // 订阅组合清单版本实现主题热更；env-check 首屏阶段同样生效。
  usePluginTheme();

  useEffect(() => {
    if (localStorage.getItem("jishu-hub-env-checked")) {
      localStorage.removeItem("jishu-hub-env-checked");
    }
    invokeCommand<boolean>("get_onboarded")
      .then((done) => setOnboarded(done))
      .catch(() => setOnboarded(false));
  }, []);

  if (onboarded === null) {
    return null;
  }

  if (!onboarded) {
    return (
      <div className="flex flex-col h-screen w-screen bg-background text-foreground relative">
        <TitleBar currentPage={"chat"} onNavigate={() => {}} disabled={true} />
        <div className="flex-1 overflow-hidden bg-background">
          <OnboardingWizard
            onComplete={() => {
              invokeCommand("set_onboarded", { value: true }).catch(console.error);
              setOnboarded(true);
            }}
          />
        </div>
      </div>
    );
  }

  return (
    <>
      {/* 需求16：数据迁移用户呈现（进度条/critical 阻断卡）——全局浮层。 */}
      <MigrationOverlay />
      <AppContent />
    </>
  );
}

function App() {
  return (
    <ThemeProvider>
      <AgentProvider>
        {/* v0.10.0 需求7：关闭窗口 / 退出的确认弹窗、界面语言同步（全局挂载，引导页期间也在；
            实现在 features/window-lifecycle）。挂在错误边界外面：主界面一崩，弹窗跟着被兜底页换掉的话，
            点 × 就没人接。 */}
        <WindowLifecycleGuard />
        <LanguageSync />
        <ErrorBoundary>
          <AppContentWrapper />
        </ErrorBoundary>
      </AgentProvider>
    </ThemeProvider>
  );
}

export default App;
