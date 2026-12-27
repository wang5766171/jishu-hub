
import "@/i18n";
import { attachRuntimeLogBridge, devLog, hydrateDevLogForced } from "@/lib/dev-log";
import { attachHubTurnListeners } from "@/features/session-kernel/kernel/hub-turns";
import { flushSessionDrafts, migrateComposerState } from "@/lib/input-history";
import { startMarketUpdateSignal } from "@/lib/market-update-signal";
import { installHairline } from "@/lib/hairline";
import { installScrollMetrics } from "@/lib/scroll-metrics";
import { attachWindowActivityTracking } from "@/features/session-kernel/window-activity";
import { lazy, Suspense } from "react";
import { useInvoke, invokeCommand } from "@/hooks/use-invoke";
import { MigrationOverlay } from "@/components/migration-overlay";
// 需求27 批次04：启动单一连续加载页——第一帧就是最终布局（真实 TitleBar + 真实侧栏宽 + 会话页同款内容骨架），
// 读盘期骨架落在内容区，不再有整窗骨架覆盖层（半透明主题下压不住真实壳，会叠出鬼影）。
// 需求31 A2（R2/R7）：启动的终态是发起屏（启动没有「恢复上次会话」的接线），读盘期骨架换成发起屏形状
//（StartComposerSkeleton），A / B / D 三段只允许内容填充、不允许布局变化。
import { AppBootSkeleton, ChatMainSkeleton, CommandCenterContentSkeleton, ManageContentSkeleton, StartComposerSkeleton } from "@/components/app-boot-skeleton";
import { ProjectTabs } from "@/components/titlebar/project-tabs";
import { NewTabButton } from "@/components/titlebar/new-tab-button";
import { TitleBar } from "@/components/titlebar/title-bar";
// v0.10.1 需求1 E-4：页面上的第一站——「跳到主内容」，键盘不用先把标题栏和左栏一格格按过去。
import { SkipToMainLink } from "@/components/skip-to-main";
import { WindowLifecycleGuard } from "@/features/window-lifecycle/window-lifecycle-guard";
import { LanguageSync } from "@/features/window-lifecycle/language-sync";
import { CommandTaskBar } from "@/features/command-center/components/task-bar";
import { useProjectTabs, tabToLandOn, landingAmongSurvivors, LEAVE_NEW } from "@/components/titlebar/use-project-tabs";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { useState, useEffect, useCallback, useRef, type ReactNode } from "react";
import { ThemeProvider } from "@/hooks/use-theme";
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
// v0.10.1 反馈#11：外站链接不整窗跳走——全局拦截点。v0.10.3 需求29 批次03：落点改回
// 右侧栏网页面板（用户裁决「应用内侧边栏能显示外站」），面板的承载是独立 WebviewWindow
// （不再与主 webview 共 HWND / 浏览器进程；web-panel 模块文档有案）；「用默认浏览器打开」
// 按钮兑底（open-external）。
import { installExternalLinkGate } from "@/lib/external-link";
import { WebPanelLayer, openWebPanel } from "@/components/sidebar/web-panel";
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
import { onManageNav } from "@/lib/app-nav";
// v0.10.1 需求5 F1：装后引导卡的全局宿主（所有安装入口走同一个出口）。
import { InstallGuideHost, setInstallGuideActions, takePendingNavigateConfig } from "@/features/equipment/guide-card";
// v0.10.0 需求2：任务指挥台——与项目、常规会话并列的顶级区域。入口在会话侧栏（带字、带角标；
// v0.10.0 用户实测反馈轮裁决：标题栏不再设单独的入口）；会话页的侧边任务面板经同一导航事件
// 跳回指挥台（可带要聚焦的任务）。
import { type CommandCenterFocus, openCommandCenter, onCommandCenterNav, onStepSessionNav } from "@/lib/command-center-nav";
import { applyFloatingRestore, type FloatingRestoreDetail } from "@/lib/floating-restore";
import { openCommandCenterAtAttention } from "@/features/command-center/attention-jump";
import { useOpenStepSession } from "@/features/command-center/use-open-step-session";
// v0.10.0 评审 R4-bis ②：「上次打开的项目」唯一的写入点——只在人自己挑项目的地方调。
import { persistLastProjectChoice } from "@/lib/last-project";
import { needsProjectRefetch, type ProjectsChangedPayload } from "@/lib/project-events";
import { useLandingProject } from "@/hooks/use-landing-project";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ErrorNotice } from "@/components/ui/error-notice";
import type { Page, Project, ProjectMeta } from "@/types";

const ChatPage = lazy(() => import("@/pages/chat-page").then(m => ({ default: m.ChatPage })));
const ManagePage = lazy(() => import("@/pages/manage-page").then(m => ({ default: m.ManagePage })));
const CommandCenterPage = lazy(() => import("@/pages/command-center-page").then(m => ({ default: m.CommandCenterPage })));

// 需求31 B1（R9）：三个顶级页的懒块启动即预热——模块顶层发（比 AppContent 挂载还早一拍，
// onboarded 门那几百毫秒也用上）。dev 下模块图按需转换，预热越早，首次进指挥台 / 设置页
// 的 Suspense 兑底段越不可能出现；Suspense fallback 只当兑底、且按区域同构（B2）。
void import("@/pages/chat-page").catch(() => undefined);
void import("@/pages/command-center-page").catch(() => undefined);
void import("@/pages/manage-page").catch(() => undefined);


/**
 * 会话页第一次画出来以后报一声。它的副作用等整棵子树都提交完才跑，所以报的时候会话页已经在页面上了——
 * 加载层等的是这一声，不是「代码块取到了」：代码块刚取到那一下，会话页自己还要画一会儿。
 */
function ChatPageGate({ onMounted, children }: { onMounted: () => void; children: ReactNode }) {
  useEffect(() => {
    onMounted();
  }, [onMounted]);
  return <>{children}</>;
}

/**
 * 默认空间也拿不到（极少见：读的时候出错）时给人看的一块。有默认空间以后，会话页不再有「没有项目」的样子，
 * 这里是启动以后唯一会出现「没有当前项目」的地方：说清楚出了什么、能怎么办。
 */
function DefaultWorkspaceError({
  reason,
  onRetry,
  onOpenManage,
}: {
  reason: string;
  onRetry: () => void;
  onOpenManage: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-1 items-center justify-center p-6" data-landing-error="">
      <ErrorNotice
        className="max-w-md"
        what={t("sessions.defaultWorkspaceFailedWhat")}
        why={reason}
        how={t("sessions.defaultWorkspaceFailedHow")}
        action={
          <>
            <Button size="sm" onClick={onRetry}>
              {t("common.retry")}
            </Button>
            <Button size="sm" variant="outline" onClick={onOpenManage}>
              {t("sessions.defaultWorkspaceOpenManage")}
            </Button>
          </>
        }
      />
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
  // 设置页「返回」回哪去（v0.10.1 需求1，用户 2026-12-15 晚：「在哪来回哪去」）：记着进设置页之前停在哪个顶级区域
  // （会话工作区 / 任务指挥台）。所有进设置页的入口（标题栏那枚齿轮、左栏图标栏、能力中心、装后引导卡…）都走页面状态，
  // 所以在这里记一处就够；以前写死回会话工作区。
  const pageBeforeManage = useRef<Exclude<Page, "manage">>("chat");
  useEffect(() => {
    if (currentPage !== "manage") pageBeforeManage.current = currentPage;
  }, [currentPage]);
  // 批次5（v0.9.5 需求1 GUI 改造）：会话区入口（能力中心/挂件右键）→
  // 管理页导航事件（tab 消费在 manage-page 内）。
  useEffect(() => onManageNav(() => setCurrentPage("manage")), []);
  // v0.10.0 需求2：任务指挥台的导航请求（左栏入口 / 会话页任务面板的「进入任务看板」「打开指挥台」），
  // 可带要聚焦的任务、进去之后停在的页签，或者「落在新建任务页」；key 变化 = 一次新的请求（同一个任务连点两次也重新聚焦）。
  const [commandFocus, setCommandFocus] = useState<CommandCenterFocus | null>(null);
  useEffect(() => onCommandCenterNav((detail) => {
    setCommandFocus((prev) => ({
      taskId: detail.taskId ?? null,
      view: detail.view ?? null,
      newTask: detail.newTask === true,
      key: (prev?.key ?? 0) + 1,
    }));
    setCurrentPage("command");
  }), []);
  const [projectSessionsLoading, setProjectSessionsLoading] = useState(false);
  // 需求9 补充2 续（2026-11-10 用户反馈「一闪而过的加载动画」）：ChatPage
  // 挂载过之后（含标签切换/进项目）不再全屏加载层——内容直出（加载框需求27 批次03 退役）
  //（opencode 式）；overlay 仅限首启恢复项目的无内容窗口。
  // 「挂载过」由会话页自己报上来（ChatPageGate：它整棵子树第一次提交完才报），不在这里提前算。
  const [chatPageMounted, setChatPageMounted] = useState(false);
  const markChatPageMounted = useCallback(() => setChatPageMounted(true), []);
  // 会话页的代码块一启动就取（它是有当前项目才画，等落在项目上再取会多等一拍）。取不到就不管：照旧交给懒加载去报错。
  // 需求31 B1（R9）：三个顶级页的懒块都在启动预热——首次进指挥台 / 设置页不再过一次 Suspense
  //（通用灰条段就是这里来的）；Suspense fallback 只当兑底、且按区域同构（B2）。
  useEffect(() => {
    void import("@/pages/chat-page").catch(() => undefined);
    void import("@/pages/command-center-page").catch(() => undefined);
    void import("@/pages/manage-page").catch(() => undefined);
  }, []);
  const { data: projects, loading: projectsLoading, refetch: refetchProjects } = useInvoke<Project[]>("scan_projects");
  const { data: sessionNames, loading: namesLoading, refetch: refetchNames } = useInvoke<Record<string, string>>("get_session_names");
  const { data: projectMetas, refetch: refetchProjectMetas } = useInvoke<Record<string, ProjectMeta>>("load_project_metas");
  // 需求31 A3（R3 同一份数据只等一次）：会话名清单的读取由 app 层这一处发起；ChatPage 挂上时不再补发
  // 同一读（namesDelegated = 在途或已读成都算「这份有人管」），启动期 invoke 表里 get_session_names 只出现一次。
  const namesDelegated = namesLoading || sessionNames !== null;
  const activeRefreshReadyRef = useRef(false);
  // 落在哪个项目上（上次打开的 → 默认空间）、没有当前项目时怎么办，都在这个钩子里
  const markProjectLanded = useCallback(() => setProjectSessionsLoading(true), []);
  const { currentProject, setCurrentProject, initialProjectRestored, landingError, retryLanding } = useLandingProject(projects, markProjectLanded);

  // Only show loading overlay on initial load, not on refresh
  const loading = projectsLoading || namesLoading;
  // 会话页画出来过没有（ChatPageGate 报上来的）。有当前项目、并且会话页已经画出来，启动才算落定
  //（TitleBar 的禁用态跟着 blockingLoading，落定后启用）。
  // 以前落在哪个项目定下来之前先按「没有项目」画会话页（「请选择项目 / 切换」）；现在没有当前项目不画会话页，
  // 内容区画主区骨架（需求27 批次04）。代码块还没取到、或者刚取到还没画完，标题栏还在禁用态，所以一起等。
  // 停在管理页、指挥台时不盖（那两页不看当前项目），回到会话页以前项目已经落定。
  const chatPageSettled = currentProject !== null && chatPageMounted;
  const landingOnProject =
    !initialProjectRestored || (currentPage === "chat" && landingError === null && !chatPageSettled);
  // 需求9 补充2 续：ChatPage 挂载过之后 projectSessionsLoading 不再升格为启动落定
  //（切标签/进项目内容直出）；仅首启（从未进过 chat）保留。
  const blockingLoading = loading || landingOnProject || (projectSessionsLoading && !chatPageMounted);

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
    // v0.10.1 需求1 B2-3 补：经典滚动条在这个环境里占多宽（写 --classic-scrollbar-w，消息区和输入区靠它同宽）。
    installScrollMetrics();
    // v0.10.1 反馈#11：应用最外层的单一拦截点——任何地方渲染出来的外站链接
    // 一律不再让主窗口整窗跳走，改右侧栏网页面板打开（应用内部路由照旧走）。
    // v0.10.3 需求29 批次03：面板承载按参考实现重做成独立 WebviewWindow（批次01 的子 webview
    // 在真机上把主窗口拖死，批次02 一度改成系统浏览器；用户裁决恢复应用内显示外站）。
    const detachLinkGate = installExternalLinkGate(openWebPanel);
    // 监听是异步挂的（动态 import），清理是同步的：StrictMode 下第一次的清理会跑在
    // then 之前、unlisten 还是 null——等 then 回来监听挂上了却再没人卸，事件收两遍。
    // 取消标志 + then 里补卸（评审 L-33-2，两处同款一起改；同款先例：attachRuntimeLogBridge）。
    let unlistenRuntime: (() => void) | null = null;
    let runtimeBridgeCancelled = false;
    void attachRuntimeLogBridge().then((fn) => {
      if (runtimeBridgeCancelled) fn();
      else unlistenRuntime = fn;
    });
    // v0.10.3 需求2 批次07：机枢代送的回合（完成汇报 / 停下转告 / 排队话）开始 / 结束两条事件的应用级监听——
    // 不认页面、不认智能体（和日志中心的运行时桥同一个挂法：主链挂一次，懒加载模块的副作用订阅会错过）。
    let unlistenHubTurns: (() => void) | null = null;
    let hubTurnsCancelled = false;
    void attachHubTurnListeners().then((fn) => {
      if (hubTurnsCancelled) fn();
      else unlistenHubTurns = fn;
    });
    // 输入历史/草稿的一次性搬迁（旧版 localStorage 键 → hub 数据目录，逐键
    // 幂等，中途失败留给下次启动）；页面隐藏时把防抖中还没写出去的草稿立刻落库。
    void migrateComposerState().catch((e) => devLog("ipc", "Composer state migration failed:", e));
    const flushDraftsOnHidden = () => {
      if (document.visibilityState === "hidden") flushSessionDrafts();
    };
    document.addEventListener("visibilitychange", flushDraftsOnHidden);
    return () => {
      detachActivity();
      detachHairline();
      detachLinkGate();
      runtimeBridgeCancelled = true;
      unlistenRuntime?.();
      hubTurnsCancelled = true;
      unlistenHubTurns?.();
      document.removeEventListener("visibilitychange", flushDraftsOnHidden);
    };
  }, []);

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
    refetchProjectMetas(true).catch((e) => devLog("ipc", "Failed to refetch project metas:", e));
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

  // v0.10.1 需求5 F1：装后引导卡的宿主挂在应用层（一处，所有安装入口共用）；
  // 卡上「到配置位」「GUI 适配」两个跳转由这里登记。引导页期间点的「去配置」
  // 记成一次待办，主界面挂上后补跳。
  useEffect(() => {
    setInstallGuideActions({ navigateConfig: handleNavigateAgentModels, guiAdapt: handleLaunchPluginDescribe });
    if (takePendingNavigateConfig()) handleNavigateAgentModels();
    return () => setInstallGuideActions(null);
  }, [handleNavigateAgentModels, handleLaunchPluginDescribe]);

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
      .catch((e) => devLog("ipc", "Failed to refetch projects:", e));
    // 需求31 A3：这里不再 refetchNames——会话页自己的 [activeId, projectId] 效果会同拍发同一条读，
    // 两边都发就是同一份参数读两遍；names 归会话页管，projects / metas 归这里。
    refetchProjectMetas(true).catch((e) => devLog("ipc", "Failed to refetch project metas:", e));
  }, [chatAgentId, refetchProjects, refetchNames, refetchProjectMetas]);

  const currentProjectMeta = currentProject ? projectMetas?.[currentProject.encoded_name] : undefined;

  // 任务指挥台在方案里自动登记了项目（v0.10.0 需求2 装包后第七轮反馈第 3 条）：项目列表变了，重读一次——
  // 和在项目页点「添加项目」之后一样，不然新项目要等重启才出现在项目标签里。
  // v0.10.2 需求9 批次02：命令行在一个项目里跑完回合也发这个事件，载荷带 path（「这个路径的项目可能新登记了」）。
  // 监听只挂一次、闭包里拿不到最新的清单：最新的一份放在 ref 里给它读。
  const projectsRef = useRef<Project[] | null>(null);
  useEffect(() => {
    projectsRef.current = projects ?? null;
  }, [projects]);
  useEffect(() => {
    let cancelled = false;
    let unlistenFn: (() => void) | null = null;
    listen<ProjectsChangedPayload>("projects-changed", (event) => {
      if (cancelled) return;
      // 命令行往已经在清单里的项目发话也发这个事件：清单里已经有同路径的项目就不重读
      if (!needsProjectRefetch(event.payload, projectsRef.current)) return;
      refetchProjects().catch((e: unknown) => devLog("ipc", "[app] projects-changed: refetch failed", { error: String(e) }));
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenFn = fn;
    });
    return () => { cancelled = true; unlistenFn?.(); };
  }, [refetchProjects]);

  // Floating window restore: switch agent/project and navigate to session
  const [navigateToSession, setNavigateToSession] = useState<string | null>(null);
  /** 这次跳转去的会话是不是「项目标签记着的上一个会话」——是的话会话页要核一次它还在不在
   *  （不在就进新对话，见 use-remembered-navigation）。 */
  const [navigateToSessionRemembered, setNavigateToSessionRemembered] = useState(false);
  /** 让会话页跳到某个会话；过一会儿把指令撤掉（下一次跳同一个会话时指令才算「变了」）。 */
  const jumpToSession = useCallback((sessionId: string, remembered: boolean) => {
    setNavigateToSessionRemembered(remembered);
    setNavigateToSession(sessionId);
    setTimeout(() => setNavigateToSession(null), 500);
  }, []);
  useEffect(() => {
    let cancelled = false;
    let unlistenFn: (() => void) | null = null;
    listen<FloatingRestoreDetail>("floating-restore", (event) => {
      if (cancelled) return;
      // v0.7.0：普通会话的悬浮窗恢复——切智能体、切项目（清单里才有）、跳到那条会话。
      // v0.10.3 需求18：任务列表开出的主会话悬浮窗带任务号——恢复改回指挥台这个任务、「会话」页
      //（主会话不在常规会话列表里，走老路回不到它）。
      const landed = applyFloatingRestore(event.payload, {
        goToCommandCenterTask: (taskId) => openCommandCenter(taskId, "chat"),
        goToSession: ({ sessionId, agentId, projectEncoded }) => {
          // 会话作用域切换（浮动窗口恢复属于会话场景）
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
          setTimeout(() => jumpToSession(sessionId, false), 100);
        },
      });
      devLog(
        "session",
        landed === "command"
          ? `[floating-restore] 主会话悬浮窗恢复 → 指挥台「会话」页（任务 ${event.payload.taskId}）`
          : "[floating-restore] 悬浮窗恢复 → 常规会话页",
        { sessionId: event.payload.sessionId, taskId: event.payload.taskId ?? null },
      );
      // Focus main window
      getCurrentWindow().setFocus().catch((e) => { devLog("ipc", "IPC failed:", e); });
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenFn = fn;
    });
    return () => { cancelled = true; unlistenFn?.(); };
  }, [chatAgentId, projects, setChatAgent, jumpToSession]);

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
      jumpToSession(sessionId, false);
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenFn = fn;
    });
    return () => { cancelled = true; unlistenFn?.(); };
  }, [projects, currentProject, jumpToSession]);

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
      .catch((e) => { devLog("plugin", "preconnect focus failed:", e); });
  }, [currentProject?.path]);

  // 插件推荐的按项目预取：每天第一次启动后，后台按项目的标签去市场问一遍，结果进货架。
  // 项目清单一加载完就把整份清单交给后端（清单本来就是按最近活跃排的；这里不另扫一遍会话目录）；
  // 做不做、问几个由后端定（推荐关着不做、今天做过不做；只卡时间不卡条目）。每次运行只叫一次，叫了不等它。
  const equipPrefetchAskedRef = useRef(false);
  useEffect(() => {
    if (!projects || projects.length === 0 || equipPrefetchAskedRef.current) return;
    equipPrefetchAskedRef.current = true;
    invokeCommand<boolean>("equip_prefetch_recent", { paths: projects.map((p) => p.path) }).catch(() => undefined);
  }, [projects]);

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
    // 需求11（甲）：离开时停在新对话页也记下来了（LEAVE_NEW 哨兵）——切回停在
    // 新对话页，不漂到 lastSession 旧会话（以前记 null 被删，才会漂）。
    const left = projectTabs.leaveSession[project.encoded_name];
    if (left === LEAVE_NEW) {
      setCurrentPage("chat");
      getCurrentWindow().setFocus().catch((e) => { devLog("ipc", "IPC failed:", e); });
      return;
    }
    const effective = left ?? sessionId;
    if (effective) {
      // 需求9 补充2：同步导航（原 100ms 延时）——与 setCurrentProject 同一
      // 渲染批次送达 ChatPage，[projectId] 清理 effect 与 [navigateToSession]
      // 选中 effect 同批执行，中间无空白会话帧（内容直出，opencode 式）。
      // 离开时记下的那一条这次运行里刚看过，是确定的；回落到标签条记的「最近会话」才是凭记忆挑的——
      // 它可能早就被删了，会话页要核一次（不在就进新对话）。
      jumpToSession(effective, left === undefined);
    }
    getCurrentWindow().setFocus().catch((e) => { devLog("ipc", "IPC failed:", e); });
  }, [chatAgentId, setChatAgent, projectTabs.leaveSession, jumpToSession]);

  // 需求11（甲：回到离开时正看的会话）：从管理页/指挥台返回会话工作区时，回到离开
  // 时正看的会话。ChatPage 重挂后选中态一律归零、落新对话页——这里经现成的
  // navigateToSession 通道把离开时记下的会话送回去；真实会话号走凭记忆核验链
  //（离开期间被删的进新对话并清记录，复用 use-remembered-navigation）；
  // LEAVE_NEW（离开时停在新对话页）与无记录都不送——自然落新对话页。
  const returnToChat = useCallback((page: "chat" | "command") => {
    if (page === "chat") {
      const enc = currentProject?.encoded_name;
      const left = enc ? projectTabs.leaveSession[enc] : undefined;
      if (left && left !== LEAVE_NEW) jumpToSession(left, true);
    }
    setCurrentPage(page);
  }, [currentProject, projectTabs.leaveSession, jumpToSession]);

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
    openSession: (sessionId) => jumpToSession(sessionId, false),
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
  // 切到前一个固定标签（左邻，无左邻取右邻）；唯一标签时关闭无效果。
  // 关闭同时解除该项目固定（suppressPinOnce 抑制切换触发的离开自动固定）。
  // 接盘的标签只在打得开的里面找（tabToLandOn）：固定名单里会留着项目已经不在清单里的条目，
  // 取到它就找不到能切过去的项目，点关闭什么都不发生。
  const handleCloseCurrentTab = useCallback(() => {
    const cur = currentProject;
    if (!cur) return;
    // 需求11：落点按置顶感知的渲染序找（置顶的在前，普通固定跟随，位置和标签条上看到的一致）
    const order = projectTabs.tabOrder;
    const landEnc = tabToLandOn(order, cur.encoded_name, (encoded) => projects?.some(p => p.encoded_name === encoded) ?? false);
    const target = landEnc ? projects?.find(p => p.encoded_name === landEnc) : undefined;
    if (!target) return; // 除当前标签以外没有打得开的标签：关闭无效
    projectTabs.suppressPinOnce(cur.encoded_name);
    projectTabs.unpinProject(cur.encoded_name);
    // 需求12 补充：关闭标签显式释放被关项目的预连接（幂等——被关项目是
    // 当前焦点时本就随切换重建，此处保证「关闭=释放」语义直接成立）。
    invokeCommand("plugin_preconnect_clear").catch(() => undefined);
    const last = landEnc ? projectTabs.lastSession[landEnc] : undefined;
    handleTabSwitchToProject(target, last?.sessionId ?? null, last?.agentId ?? null);
  }, [currentProject, projects, projectTabs, handleTabSwitchToProject]);

  // 需求11（2026-12-17 用户原话）右键菜单三项。关闭=当前标签走完整关闭链、
  // 非当前等价 hover-X（取消固定，不切项目）；关闭其他保留被右键的那个；
  // 关闭右侧关掉渲染序里它右边的全部。当前标签被关掉时落到「左边那个标签」
  //（确认36）：在幸存标签里找左邻，无左邻取右邻，再没有取幸存的唯一一个。
  // 关闭引发切换时：suppressPinOnce（被关项目不能被离开自动固定回来）、
  // 预连接 clear+focus 随切换重建、写「上次打开的项目」（人自己挑了项目，守卫口径同关当前标签）。
  const openableOrder = useCallback(() => {
    const isOpen = (encoded: string) => projects?.some(p => p.encoded_name === encoded) ?? false;
    return projectTabs.tabOrder.filter(isOpen);
  }, [projects, projectTabs.tabOrder]);

  const landAfterBatchClose = useCallback((curEnc: string, survivors: string[]) => {
    const order = openableOrder();
    const landEnc = landingAmongSurvivors(order, curEnc, survivors.filter(enc => order.includes(enc)));
    const target = landEnc ? projects?.find(p => p.encoded_name === landEnc) : undefined;
    if (!target) return;
    projectTabs.suppressPinOnce(curEnc);
    invokeCommand("plugin_preconnect_clear").catch(() => undefined);
    const last = projectTabs.lastSession[landEnc!];
    handleTabSwitchToProject(target, last?.sessionId ?? null, last?.agentId ?? null);
  }, [openableOrder, projects, projectTabs, handleTabSwitchToProject]);

  const handleCloseTabFromMenu = useCallback((project: Project) => {
    const cur = currentProject;
    if (!cur) return;
    if (project.encoded_name === cur.encoded_name) {
      handleCloseCurrentTab();
      return;
    }
    projectTabs.unpinProject(project.encoded_name);
  }, [currentProject, projectTabs, handleCloseCurrentTab]);

  const handleCloseOthers = useCallback((project: Project) => {
    const cur = currentProject;
    if (!cur) return;
    const keep = project.encoded_name;
    const order = openableOrder();
    for (const enc of order) {
      if (enc !== keep) projectTabs.unpinProject(enc);
    }
    // 当前标签在被关的一批里：切到确认36 定的落点；保留的就是当前标签则不切
    if (cur.encoded_name !== keep) landAfterBatchClose(cur.encoded_name, [keep]);
  }, [currentProject, openableOrder, projectTabs, landAfterBatchClose]);

  const handleCloseRight = useCallback((project: Project) => {
    const cur = currentProject;
    if (!cur) return;
    const enc = project.encoded_name;
    const order = openableOrder();
    const at = order.indexOf(enc);
    if (at < 0) return;
    const closed = order.slice(at + 1);
    for (const target of closed) projectTabs.unpinProject(target);
    if (closed.includes(cur.encoded_name)) {
      const survivors = order.slice(0, at + 1);
      landAfterBatchClose(cur.encoded_name, survivors);
    }
  }, [currentProject, openableOrder, projectTabs, landAfterBatchClose]);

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
      devLog(
        "ipc",
        `[dispatch] ${agent_id} → ${transport}${program ? ` (${program})` : ""}`,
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
      .catch((e) => devLog("ipc", "Failed to listen agent-dispatch:", e));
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
        {/* 「跳到主内容」要排在页面所有能停的地方之前：放在标题栏前面（它平时不占位置，键盘走到才显出来） */}
        <SkipToMainLink />
        <TitleBar
          currentPage={currentPage}
          onNavigate={setCurrentPage}
          disabled={blockingLoading}
          // v0.10.0 公司实测反馈轮第 8 条：任务模式下这一排换成任务条（任务名 / 状态 / 看板·会话切换），
          // 不再显示会话区的项目标签——回会话区走左栏的「会话工作区」。
          tabs={
            currentPage === "command" ? (
              <CommandTaskBar />
            ) : currentPage === "manage" ? (
              // 设置页不画项目标签和「+」（v0.10.1 需求1，用户 2026-12-15 晚）：这一排留空，照样能拖窗口；
              // 回项目走左上角的「返回」。
              null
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
                  onCloseTab={handleCloseTabFromMenu}
                  onCloseOthers={handleCloseOthers}
                  onCloseRight={handleCloseRight}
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
        {/* 懒块加载的 fallback 按当前区域给：会话页用主区骨架（需求27 批次04——ChatPage 的代码块
            加载期间侧栏列与标题栏左区宽度不消失，布局与读盘期/挂载后同一副），其余区域内容区骨架
            （批次03）。 */}
        <Suspense fallback={currentPage === "chat"
          // 需求31 A1：外面包一层 flex 容器——ViewerPushRow 不是 flex，骨架件自己的 flex-1 不生效，塌高就是这里来的。
          // 需求31 A2/R7：兑底形状按「启动终态」给——没有在途跳转（启动链 / 新对话落点）时终态是发起屏，
          // 兑底也是发起屏形状（骨架期只允许内容填充）；有在途跳转（通知点击那种早到指令）终态是会话，给会话骨架。
          ? <div className="flex h-full min-h-0 w-full">{navigateToSession ? <ChatMainSkeleton /> : <StartComposerSkeleton />}</div>
          // 需求31 B2（R2）：兑底 fallback 按区域同构——指挥台 = 指挥台左栏骨架（同宽令牌）+ 主区会话骨架；
          // 设置页 = 设置页左栏（w-52）+ 内容骨架。B1 预热后这段本就不该出现，留着当兑底。
          : currentPage === "command" ? <CommandCenterContentSkeleton /> : <ManageContentSkeleton />}>
          {currentPage === "chat"
            ? currentProject
              ? <ChatPageGate onMounted={markChatPageMounted}>
                  <ChatPage currentProject={currentProject} currentProjectMeta={currentProjectMeta} onRefresh={handleRefresh} sessionNames={sessionNames} refetchNames={refetchNames} namesDelegated={namesDelegated} onSwitchProject={handleSwitchProject} onProjectSessionsLoadingChange={handleProjectSessionsLoadingChange} navigateToSession={navigateToSession} onNavigateAgentModels={handleNavigateAgentModels} pluginCreateLaunch={pluginCreateLaunch} onPluginCreateLaunchConsumed={handlePluginCreateLaunchConsumed} onProjectLeaveSession={handleProjectLeaveSession} navigateToSessionRemembered={navigateToSessionRemembered} onRememberedSessionGone={projectTabs.forgetLastSession} onOpenCommandCenter={() => void openCommandCenterAtAttention()} />
                </ChatPageGate>
              : landingError !== null
                ? <DefaultWorkspaceError reason={landingError} onRetry={retryLanding} onOpenManage={handleSwitchProject} />
                : // 需求27 批次04：还没落在哪个项目上——内容区画骨架（与启动壳骨架同一副），项目落定后 ChatPage 挂上同宽同位置原位替换。
                  // 需求31 A2：骨架换发起屏形状（启动终态就是发起屏，R2/R7）；A1：外面同样包 flex 容器防塌高。
                  <div className="flex h-full min-h-0 w-full"><StartComposerSkeleton /></div>
            : currentPage === "command"
            // v0.10.0 需求2：任务指挥台（与项目、常规会话并列的顶级区域；不要求先选项目）。
            ? <CommandCenterPage
                onBack={() => returnToChat("chat")}
                onOpenSession={handleOpenStepSession}
                focusTask={commandFocus}
              />
            : <ManagePage
                onBack={() => returnToChat(pageBeforeManage.current)}
                backTo={pageBeforeManage.current}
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
        <div className="h-6 flex items-center px-4 text-2xs text-muted-foreground/50 border-t border-l1">
          <span>{projects?.length ?? 0} projects</span>
        </div>
        {/* 需求27 批次04：整窗骨架覆盖层退役——读盘期的骨架落在内容区（上面的 ChatMainSkeleton），
            标题栏 / 底条真实件从挂上起就活着；不再出现第二种布局。 */}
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
        {/* v0.10.1 反馈#11：右侧栏的网页面板（外站链接的落点；住户在壳层登记，主区让位共用 ViewerPushRow） */}
        <WebPanelLayer />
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
    // 需求27 批次04：查询期第一帧就是最终布局——真实 TitleBar + 真实侧栏宽 + 会话页同款内容骨架；
    // 真实壳挂上后画面连续（标题栏 / 主区 / 底条位置零变化），不再两段换壳。
    return <AppBootSkeleton />;
  }

  if (!onboarded) {
    return (
      <div className="flex flex-col h-screen w-screen bg-background text-foreground relative">
        <TitleBar currentPage={"chat"} onNavigate={() => {}} disabled={true} />
        <div className="flex-1 overflow-hidden bg-background">
          <OnboardingWizard
            onComplete={() => {
              invokeCommand("set_onboarded", { value: true }).catch((e) => devLog("ipc", "set_onboarded failed:", e));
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
          {/* v0.10.1 需求5 F1：装后引导卡的宿主——全局一处（引导页期间也在）。
              挂在错误边界里面（评审修复 R1-11）：卡片渲染出错由边界兜住，不带倒整个应用。 */}
          <InstallGuideHost />
        </ErrorBoundary>
      </AgentProvider>
    </ThemeProvider>
  );
}

export default App;
