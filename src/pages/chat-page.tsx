// 处置说明（清除现有任务实现——任务工作台、节点会话、任务侧栏与输入区
// 工作模式随任务实现一并移除，会话页回到「只有一种会话」）
// ─────────────────────────────────────────────────────────────────────
// 现状：2414 行（v0.10.0 清除前 3398）。拆分预案已执行（零逻辑变更纯移动，
// tsc/vitest/cargo 全绿）：
//   簇A 滚动系统 → use-chat-scroll.ts（scrollAction 指令消费/贴底跟随/
//     clamp 扩窗/滚动 rAF 节流/活动轮次/横杠跳转）
// 历史拆分（更早）：kernel/event-pipeline、kernel/data-hub、kernel/
// session-cache、chat-approvals、use-access-mode、use-session-selection、
// chat-sidebar。
// 剩余为「核心视图 JSX + 会话编排薄壳」——按架构裁决（会话内核+插件宿主+
// 薄壳）不再强拆；后续触碰本文件的新需求仍应先评估能否在钩子层承接。
import { useState, useEffect, useRef, useCallback, useMemo, useSyncExternalStore } from "react";
import { useInvoke, invokeCommand } from "@/hooks/use-invoke";
import { useDismiss } from "@/hooks/use-dismiss";
import { buildHubCapabilities } from "@/features/session-kernel/plugins/hub-capabilities";
import {
  streamStore,
  useSessionStream,
  useStreamingSessionIds,
} from "@/hooks/use-stream-store";
import { steerCoordinator } from "@/features/session-kernel/kernel/steer-coordinator";
import {
  sanitizeSteerSplits,
  steerPlaceholderItems,
} from "@/features/session-kernel/kernel/steer-projection";
import { closeSteerQueueOnLocalDrop } from "@/features/session-kernel/kernel/steer-resend";
import { reconcileStreamingSessions } from "@/features/session-kernel/kernel/stream-reconcile";
import { onRequestSessionReload, reconcileBeforeHubTurn } from "@/features/session-kernel/kernel/hub-turns";
import { devLog } from "@/lib/dev-log";
import type { ReactNode } from "react";
import { MessageView } from "@/components/sessions/message-view";
import { ScrollToBottomButton, MESSAGE_AREA_BOTTOM_RESERVE_PX } from "@/components/sessions/scroll-to-bottom-button";
import { SessionArtifactContext } from "@/components/sessions/artifact-link";
import { StartComposerBrand } from "@/components/sessions/start-composer-brand";
// 需求31 A2（R2/R7）：清单未到的等待期画发起屏骨架（与 app 层读盘期同一副、同容器类名，输入框轮廓不换位置）。
import { StartComposerContentSkeleton } from "@/components/app-boot-skeleton";
// 需求27（页面分步渲染骨架占位）：加载期骨架件——头部条 / 淡出覆盖层（消息行骨架由覆盖层内置；
// lead-conversation 读取期单独用 SessionMessagesSkeleton）。
import { SessionHeaderSkeleton, SessionSkeletonOverlay } from "@/components/sessions/session-skeleton";
import { Skeleton } from "@/components/ui/skeleton";
import { SessionPanelLayer } from "@/features/session-kernel/plugins/mounts/session-panel-layer";
import { MenuPageHost } from "@/features/session-kernel/plugins/mounts/menu-page-host";
import { SessionSidebarLayer } from "@/features/session-kernel/plugins/mounts/session-sidebar-layer";
import { requestPanelActivation, requestPanelClose } from "@/features/session-kernel/shell/panel-activation";
import { closeSessionSidebar, getSessionSidebarState } from "@/features/session-kernel/shell/session-sidebar";
import { BlockRenderersProvider } from "@/features/session-kernel/plugins/mounts/use-block-renderers";
import { PluginSignalBridge } from "@/features/session-kernel/plugins/mounts/plugin-signal-bridge";
// v0.10.0 需求1：会话头的记忆 / 钉住徽标、钉住页面（盖在消息区上的整页视图）；
// 钉住页面的开合与右键钉入要用的会话上下文都在 useSessionPinnedEntry 里。
import { useDialogMemoryWrites } from "@/features/memory/use-dialog-memory-writes";
import { SessionPinnedPage } from "@/features/memory/session-pinned-page";
import { useSessionPinnedEntry } from "@/features/memory/use-session-pinned-entry";
// 5c（v0.9.5 需求1）已回退（2026-09-30 测试期用户裁决）：头部插件快捷区
// 与「能力中心统一调度」冲突——面板类插件默认收在能力中心，不在头部平铺。
// 入口形态后来按 GUI 统一重设计落定：面板类插件收在能力中心。
// 5e/5f（v0.9.5 需求1）：插件快捷执行共享（命令面板 / /plugin 命令）。
import { runPluginQuickAction } from "@/lib/plugin-quick-run";
import { listSessionPlugins, useEnabledSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { emitSessionSignal, subscribeSessionSignals } from "@/features/session-kernel/signals";
import { SessionDataHub } from "@/features/session-kernel/kernel/data-hub";
import { SessionRailSlot } from "@/features/session-kernel/plugins/mounts/session-rail-slot";
import type {
  SessionKernelContext,
  PluginMessage,
  PluginSearchMatch,
} from "@/features/session-kernel/plugins/types";
// v0.10.1 评审·域外发现 3：ctxMessages 的块投影抽成纯函数（view-model 层好单测）——
// 四类提示（notice）不进插件上下文，说明在那里。
import { buildPluginMessages } from "@/features/session-kernel/view-model";
import { RenameSessionDialog } from "@/components/sessions/rename-session-dialog";
import {
  ChatInput,
  extractToolTokens,
  type ChatInputHandle,
  type StagedCompactionRunner,
  type StagedGuideApi,
} from "@/components/sessions/chat-input";
import {
  LOCAL_SLASH_COMMANDS,
  dispatchLocalSlashCommand,
  isLocalSlashCommandName,
  type LocalSlashCommandName,
  type SlashCommandSource,
} from "@/components/sessions/slash-command";
import { StreamingMessage } from "@/components/sessions/streaming-message";
import { clearImageCache, InlineImages, stripImagePrompt } from "@/components/sessions/inline-image";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FolderOpen, ArrowLeftRight, Cpu,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { useFileViewer } from "@/components/file-viewer";
import { projectDisplayName as resolveProjectDisplayName } from "@/lib/project-display-name";
import { openFloatingSession } from "@/lib/floating-window";
import {
  buildInteractionInsertions,
  commitAssistantWithInteractions,
  type InteractionInsertion,
} from "@/lib/deferred-user-message";
import { AgentSwitcher, CapabilitySet, useAgent } from "@/agents";
import { useAccessMode } from "./use-access-mode";
import { ChatSidebar } from "./chat-sidebar";
import { sessionListArgs } from "./session-list-args";
import { useSessionSelection, getMessagesLoading, clearMessagesLoading, subscribeToMessagesLoading, subscribeToSessionRecovery, getSessionRecovery, type ReloadSessionMessages } from "./use-session-selection";
import { useRememberedNavigation } from "./use-remembered-navigation";
import { useDeferredSessionOpen } from "./use-deferred-session-open";
import { LEAVE_NEW } from "@/components/titlebar/use-project-tabs";
import { useChatScroll } from "./use-chat-scroll";
// v0.10.1 需求6：跨智能体会话共享——在原会话上切换智能体；别家智能体做过的那几段折叠成组、
// 切换说明卡、标题一个都在这一层里算（见 features/session-handoff）。没有切换过的会话不受影响。
import { useSessionHandoff } from "@/features/session-handoff/use-session-handoff";
import { HandoffSwitcher } from "@/features/session-handoff/components/handoff-switcher";
import { commitEnterSession, useSearchLens, type SearchLensInput } from "./use-search-lens";
import { clearUnread, useUnreadClearedOnView } from "@/features/session-kernel/session-unread";
import { usePublishSessionWaiting, waitingFromQueues } from "@/features/session-kernel/session-waiting";
import { SessionWaitingPill, locateWaitingPanel } from "@/components/sessions/session-waiting-pill";
// 给用户看的报错：去掉机器前缀与括号里的英文原文（原话仍进控制台与日志）
import { userFacingError } from "@/lib/user-facing-error";
import { retryDotState } from "@/lib/retry-reason";
import { NEW_SESSION_PLACEHOLDER } from "@/features/session-kernel/session-placeholder";
import { carrySessionAttachments, carrySessionDraft, useSessionDraft } from "@/lib/input-history";
import {
  getSessionUsage,
  sessionUsageFromRow,
  setSessionUsage,
  type SessionUsageRowFromHub,
} from "@/lib/session-usage";
import { SessionComposerTrailing } from "@/features/session-kernel/plugins/mounts/session-composer-trailing";
// v0.10.3 需求6：头部动作收进「…」菜单第二组——数据源 hook（挂载点契约不动）。
import { useSessionPluginMenuItems } from "@/features/session-kernel/plugins/mounts/session-plugin-actions";
// v0.10.3 需求6：会话头新件——右上角三个钮、「…」菜单、文件夹入口、短号重复自动加长。
import { SessionFolderButton, SessionHeaderBar } from "./session-header";
import { UserTextWithPills, useSessionToolNames } from "@/components/sessions/embedded-tools";
import {
  modelControlStateOf,
  modelSendNeedsPick,
  useModelPicker,
} from "@/features/chat-core/use-model-picker";
import { startComposerThinkingLevels, useSessionThinkingLevel } from "@/features/chat-core/use-thinking-level";
import { useCompaction } from "@/features/chat-core/use-compaction";
import { useTaskSessionContext } from "@/features/chat-core/use-task-session-context";
import { useCompactionRequest } from "@/features/chat-core/use-compaction-request";
import type { StartComposerAdapter } from "@/features/chat-core/start-composer-adapter";
import { ComposerContextFooter, ComposerFooterItem, COMPOSER_FOOTER_TRIGGER_CLASS } from "@/components/sessions/composer-context-footer";
import { USER_BUBBLE_CLASS, USER_BUBBLE_WRAP_CLASS } from "@/components/sessions/user-bubble";
// v0.10.1 反馈#9：待发送引导最多 3 行，看全开「完整消息」浮层（只改呈现，不动队列数据）。
import { FoldableUserContent } from "@/components/sessions/user-bubble-fold";
import { ActiveModelLabel } from "@/components/sessions/active-model-label";
import { replyModelLabel, useReplyModel } from "@/features/chat-core/use-reply-model";
import { ModelPickerMenu } from "@/components/sessions/model-picker-menu";
import { commitSessionMessages, useUnsentMessageDismiss } from "@/features/chat-core/session-view-sync";
import { replaceSessionMessages } from "@/features/chat-core/session-list-sync";
import { useMessageSearch } from "@/features/chat-core/use-message-search";
import { AmbientLightLayer } from "@/features/ambient-light/ambient-light";
import { ThinkingLevelSelect } from "@/components/sessions/thinking-level-select";
import {
  applyEditResendRollback,
  buildAssistantContentFromStreamState,
  filterInvisibleUserMessages,
  isLeadEngineTurnRejection,
  LEAD_ENGINE_TURN_ERROR_PREFIX,
  uniqueSessionsById,
} from "./chat-page-utils";
import type {
  Message,
  Project,
  ProjectMeta,
  Session,
  SessionSearchResult,
} from "@/types";


/**
 * 会话位置记忆与「本次运行打开过没有」。放在模块级：会话页重挂载（切到管理页再回来）
 * 不清空，离开再回来仍停在离开的位置；只存在于本次运行，关闭软件即清除。
 */
const visitedSessionsStore: { current: Set<string> } = { current: new Set() };
const scrollMemoryStore: { current: Map<string, number | "bottom"> } = { current: new Map() };

export function ChatPage({
  currentProject,
  currentProjectMeta,
  onRefresh,
  sessionNames,
  refetchNames,
  onSwitchProject,
  onProjectSessionsLoadingChange,
  navigateToSession,
  navigateToSessionRemembered,
  onRememberedSessionGone,
  onNavigateAgentModels,
  pluginCreateLaunch,
  onPluginCreateLaunchConsumed,
  onProjectLeaveSession,
  onOpenCommandCenter,
  hideSidebar = false,
  startAdapter,
  includeLeadSessions = false,
  onRegisterReload,
  listLeading,
  composerAfterChip,
  composerAbove,
  queueBehindPlanTurn,
  launchPending,
  namesDelegated = true,
}: {
  /** 一定有当前项目才画这一页（应用层保证：落在某个项目上之前画的是加载层，拿不到默认空间时画的是错误态）。
   *  以前没有项目时这里画「请选择项目 / 切换」，那一页已经没有了。 */
  currentProject: Project;
  currentProjectMeta?: ProjectMeta;
  onRefresh: () => Promise<number>;
  sessionNames: Record<string, string> | null;
  refetchNames: (silent?: boolean) => Promise<Record<string, string>>;
  /** 需求31 A3（R3）：app 层的会话名清单读取在途或已读成（这份有人管）。挂上后的第一次清单效果
   *  就不再补发同一条 get_session_names——启动期同命令同入参只读一次。指挥台里挂的那份会话页给
   *  的是 NO_NAMES，用默认 true（不发）。 */
  namesDelegated?: boolean;
  onSwitchProject: () => void;
  onProjectSessionsLoadingChange?: (loading: boolean) => void;
  navigateToSession?: string | null;
  /** 这次跳转去的会话是不是「凭记忆挑的」（项目标签记着的上一个会话）——是的话清单读回来以后要核一次它还在不在。 */
  navigateToSessionRemembered?: boolean;
  /** 凭记忆挑的那个会话已经不在了（页面进新对话；应用层把标签条里那条记录清掉）。 */
  onRememberedSessionGone?: (sessionId: string) => void;
  /** v0.9.2 需求10：未配置模型时「前往配置」——跳管理页模型设置并
   * 定位到当前会话智能体（agent 切换由 App 层注入）。 */
  onNavigateAgentModels?: () => void;
  /** v0.9.7 需求3 C1：描述需求创建插件（App 层已切 jishu agent 与会话页）；
   * key 变化时开新会话并预填创作指令（草稿态可改）。 */
  pluginCreateLaunch?: { key: number; text: string } | null;
  /** 需求9 #8：pluginCreateLaunch 消费完成回调（App 层清 state，防重挂重预填）。 */
  onPluginCreateLaunchConsumed?: () => void;
  /** 需求9 补充1：离开项目时上报「正在看的会话」（App 转发 useProjectTabs
   * noteLeaveSession——切回标签直达离开会话而非最近活跃会话）。 */
  onProjectLeaveSession?: (encoded: string, sessionId: string | null) => void;
  /** v0.10.0 需求2（评审 S1）：侧栏「任务指挥台」入口的点击——打开指挥台
   *  （App 层经 openCommandCenter(firstAttentionId) 换页）。缺省不显示入口。 */
  onOpenCommandCenter?: () => void;
  /** v0.10.0 公司实测反馈轮装包后第二轮：嵌在指挥台右栏「会话」页签里时不画左栏（指挥台自己有
   * 左栏）；对话区原样——和会话区没有任何区别，插件都在。 */
  hideSidebar?: boolean;
  /** 常规新会话页的「发起」适配（v0.10.0 需求2 装包后第八轮反馈第 3 条：指挥台的发起页就是这一屏，用户：
   *  「直接用如图3所示的新会话页面……相当于图3页面进行适配」）。给了它，新会话那一屏的标题、发送去向、「+」右边
   *  的胶囊、底行、模型选择都按它来；其余（输入框、「+」、推荐条）照常规。 */
  startAdapter?: StartComposerAdapter;
  /** 这一页连打了标的主智能体会话一起要（v0.10.0 需求2 装包后反馈：主智能体的会话按会话号在档案库里
   *  打着标，常规会话区不列；只有任务指挥台里看主智能体会话的那一页点名要）。只影响会话清单这一处数据。 */
  includeLeadSessions?: boolean;
  /** 把「就地重读这条会话的消息」的办法交给外面的壳（v0.10.0 需求2：主智能体交动作改走工具——它交了动作、
   *  这一轮结束之后，读出来那次调用才画成「主智能体的决定」，直播时是一张工具卡，所以要重读一次）。不重挂、
   *  不闪：先清缓存，再读磁盘上的最新一份替换。壳给的回调必须是稳定的引用（同上面几个回调）。 */
  onRegisterReload?: (reload: (sessionId: string | null) => void) => void;
  /** 画在这条会话消息列表最前面的东西（v0.10.1 需求4 反馈 #4：主智能体的会话页在页面从磁盘读到
   *  「发起任务的第一句话」之前，先把这句话画在第一行消息的位置上；不给 = 什么都不画）。 */
  listLeading?: ReactNode;
  /** 「+」胶囊后面、输入框那一排里再挂的一颗（v0.10.2 需求15 第 9 条：主会话里只读的「执行设置」）。
   *  发起适配给了就是它的（发起页的「执行设置」）；都不给 = 那个位置什么都不画。 */
  composerAfterChip?: ReactNode;
  /** 悬浮在输入框正上方、居中的一排东西（v0.10.2 需求15 批次03 F3：主会话的方案胶囊，浮在内容上、
   *  不挤占消息区）。不给 = 那个位置什么都不画。 */
  composerAbove?: ReactNode;
  /** v0.10.2 需求15 批次02（E48，17.4）：主会话视图给——引擎正让主智能体出方案 / 调整方案的那一轮，
   *  人在主会话里发的话不直达后端：进待发送区（输入框上方一句提示、条目标一句、引导收起），
   *  那一轮结束由 Route 2 送出。普通会话不给。原样交给输入框（chat-input.tsx）。 */
  queueBehindPlanTurn?: { hint?: ReactNode; note?: string } | null;
  /** 发起任务以后、主智能体的会话还没建出来的那一小会儿（v0.10.1 需求4 公司体验反馈第 6 条，用户：
   *  「就应该和普通会话一样，一发送直接就进入第三张图的效果」）：这一页按会话页的样子画——标题栏
   *  写 `title`、空消息列（那句话由外面的 `listLeading` 画在第一行）、输入框在底下——不先停在发起页、
   *  也不另给一句「还没有会话」。会话还没有，所以不发任何带会话号的请求，输入框不能发。 */
  launchPending?: { title: string };
}) {
  const { t } = useTranslation();
  // v0.7.0 需求一：会话作用域状态（chatAgentId 替代全局 activeId）。
  const { chatAgentId, chatAgent, chatCapabilities: capabilities, setChatAgent, agents } = useAgent();
  // 兼容别名：active / activeId 在本文件大量使用，统一指向会话作用域。
  const activeId = chatAgentId;
  const active = chatAgent;
  const projectId = currentProject?.encoded_name ?? null;
  const projectPathForSettings = currentProject?.path ?? null;
  const supportsModelPicker = active?.config_surface.kind === "model_store"
    ? (active.config_surface.supports_picker ?? false)
    : false;
  // P-3（需求2）：统一权限入口 —— 由 adapter capability（permission_modes）驱动，
  // 提供方决定读写路径：project_settings=agent 项目设置 / hub_tool_mode=Hub 工具模式 /
  // agent_config=agent 自己的配置文件。禁止按 agentId 分支。
  const permissionModes = active?.permission_modes ?? [];
  const permissionModeProvider = active?.permission_mode_provider ?? null;
  // 应用内确认/提示弹窗（替代系统原生 confirm/message，样式与应用统一）。
  // 注意：解构必须先于所有把 confirmDialog/alertDialog 写进 useCallback
  // 依赖数组的 handler——依赖数组在渲染期求值，靠后的 const 会触发 TDZ
  // （测试期修复：Cannot access 'alertDialog' before initialization）。
  const { confirm: confirmDialog, alert: alertDialog, dialogNode: confirmDialogNode } = useConfirmDialog();
  // v0.10.0 需求6-A：思考档位按会话记——见下方 selectedSessionRef 之后的 useSessionThinkingLevel
  // （候选档位由 useModelPicker 按当前模型派生，v0.8.0 需求3 聚合 IPC）。

  // 需求1 A3：上下文压缩（capability CONTEXT_COMPACT 门控）。v0.8.0
  // 需求3：压缩控制域拆分至 use-compaction（IPC 与状态内聚）。
  const supportsCompact = capabilities?.has("CONTEXT_COMPACT") ?? false;
  const compaction = useCompaction(activeId, supportsCompact);
  const { autoCompaction: autoCompactionPref } = compaction;
  // v0.9.8 评审修复轮 R2：两个压缩入口（水位圆环里的「立即压缩」、输入框发送
  // `/compact [补充要求]`）共用的 handleCompactSession 定义在会话与待发送区的
  // ref 之后（它的去向判断要用到它们）。
  const handleAutoCompactionChange = useCallback(async (enabled: boolean) => {
    if (!activeId) return;
    try {
      await compaction.setAuto(enabled);
    } catch (err) {
      devLog("ipc", "Set auto compaction failed:", err);
      void alertDialog({ title: t("sessions.autoCompactSetFailed", "设置自动压缩失败"), description: userFacingError(err) });
    }
  }, [activeId, alertDialog, t]);

  // Mid-turn steer (inject guidance without stopping output) is possible for
  // transports with a native steer channel: Pi-RPC (`steer` command, real
  // mid-turn injection + `steer_injected` event) and Codex app-server
  // (`turn/steer`). ACP (claude-code / acp_preferred) has NO mid-turn steer —
  // its `steer_chat` just queues a follow-up prompt for the next turn and
  // never emits `steer_injected`, so the steer UI path (optimistic bubble +
  // turn_complete commit) never fires and the guide is lost. For ACP, guide
  // must fall back to stop+send (handled by chat-input.tsx's default path),
  // which matches ACP's actual "steer = new prompt" semantics.
  const supportsSteer = active?.transport === "pi_rpc" || active?.transport === "codex_app_server";
  // Fresh mirror for the mount-only agent-event listener (whose useEffect deps
  // are [], so it closes over a stale `supportsSteer`). Updated every render.
  const supportsSteerRef = useRef(supportsSteer);
  supportsSteerRef.current = supportsSteer;

  // 事件管线（mount-only）用的「这家智能体能不能生成会话标题」：按能力位
  //（SESSION_TITLE_GENERATION）查，不按智能体身份。智能体列表每渲染刷新进
  // ref（同 supportsSteerRef 的写法），回调本身稳定——effect 只挂一次。
  const capabilitiesByIdRef = useRef(
    new Map(agents.map((a) => [a.id, new CapabilitySet(a.capabilities)])),
  );
  capabilitiesByIdRef.current = new Map(
    agents.map((a) => [a.id, new CapabilitySet(a.capabilities)]),
  );
  const canGenerateSessionTitle = useCallback(
    (agentId: string) =>
      capabilitiesByIdRef.current.get(agentId)?.has("SESSION_TITLE_GENERATION") ?? false,
    [],
  );

  // selectedSession: null or real backend UUID — never fake IDs
  const [selectedSession, setSelectedSession] = useState<string | null>(null);
  // 这条会话是不是任务会话（v0.10.2 需求15 批次04，D19）：主会话 / 步骤会话问后台
  // （command_center_task_context），没问回来之前按任务模式对待（宁可少给一个选项）。
  const taskSessionContext = useTaskSessionContext(
    startAdapter ? null : currentProject?.path ?? null,
    selectedSession,
  );
  // ── M3：访问/权限模式域迁 use-access-mode（三提供方加载/派生/变更保存/
  // 刷新键；置于 modelPicker 之前——其刷新回调引用 refreshAccessMode）。 ──
  const {
    canSwitch: supportsAccessModeSwitch,
    options: accessModeOptions,
    value: accessModeValue,
    status: accessModeStatus,
    label: accessModeLabel,
    approvalAlwaysHidden,
    handleChange: handleAccessModeChange,
    refresh: refreshAccessMode,
  } = useAccessMode({
    activeId,
    permissionModes,
    permissionModeProvider,
    projectPath: projectPathForSettings,
    // 任务模式（v0.10.2 需求15 批次04，D19「任务模式下不提供只读模式」）：发起页按页面状态算
    // （有发起适配就是）；主会话 / 步骤会话问后台，没问回来之前按任务模式对待（宁可少给一个选项）。
    taskMode: Boolean(startAdapter) || taskSessionContext,
  });
  // v0.9.8 需求24：正在查看的会话 = 已读。挂在选中态上而不是各条「打开会话」的路径上——
  // 判定点只有这一个。
  useUnreadClearedOnView(selectedSession);
  // 输入历史/草稿作用域（A6）：草稿按 项目+会话 维度，历史按项目维度。
  const draftSessionKey = projectId ? `${projectId}:${selectedSession ?? "new"}` : null;
  // 草稿现在是「内存缓存 + 后端权威」：这里挂上订阅（读到后端草稿会经缓存
  // 推给输入框的恢复逻辑），写入先改缓存再防抖落库。
  const { draft: sessionDraftValue, setDraft: setSessionDraftValue } = useSessionDraft(draftSessionKey);
  // 上一次渲染时的草稿键：会话号换掉的那一渲染里，它就是换之前那一把（「新会话」）。
  const draftKeyRef = useRef<string | null>(null);
  const draftKeyBefore = draftKeyRef.current;
  draftKeyRef.current = draftSessionKey;
  // 新对话的第一句发出去以后会话号才出来：输入框发现在途里接着打的字要留着（见 chat-input 的 onDraftCarried），
  // 这份草稿跟着会话号挪过去——不然输入框一按新会话号的草稿重画，刚打的字就没了。
  const handleDraftCarried = useCallback(
    (text: string) => {
      if (draftSessionKey) carrySessionDraft(draftSessionKey, draftKeyBefore, text);
    },
    [draftSessionKey, draftKeyBefore],
  );
  // 需求28：同一事件点的附件随迁——新会话号出来那一下，旧键名下的附件跟着到新会话名下
  //（取走式、幂等，由 store 侧保证；在途里补挂的附件没有文字条件也要跟）。
  const handleAttachmentsCarried = useCallback(() => {
    if (draftSessionKey) carrySessionAttachments(draftSessionKey, draftKeyBefore);
  }, [draftSessionKey, draftKeyBefore]);
  const [sessionMessages, setSessionMessages] = useState<Message[]>([]);
  const [renameOpen, setRenameOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [loadingSessionId, setLoadingSessionId] = useState<string | null>(null);

  // v0.8.0 需求3：模型选择域拆分至 use-model-picker——候选/档位来自聚合
  // IPC（get_model_picker_options，Pi 语义解析唯一化在后端），前端解析块
  // 与三份双源（model-types 解析 / PI_THINKING_LEVELS 常量）一并消除。
  // v0.9.7 需求14：传入当前会话——已有会话切模型只锁定本会话（不动全局），
  // 新会话（null/"new"）仍写全局默认。
  const modelPicker = useModelPicker(activeId, supportsModelPicker, () => {
    refreshAccessMode();
  }, selectedSession);
  const { options: modelOptions, activeValue: activeModelValue } = modelPicker;
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const modelMenuRef = useRef<HTMLSpanElement>(null);

  // 模型选择菜单：点外面关、按 Esc 关（v0.10.1 需求1 A2-2——原来只挂了「点外面」的监听）
  useDismiss(modelMenuRef, modelMenuOpen, () => setModelMenuOpen(false));

  const messageAreaRef = useRef<HTMLDivElement>(null);
  // v0.9.1 需求5：当前阅读位置所在轮次（scroll-spy），驱动左缘横杠导航轨
  // 高亮，替代原 isUserMessageAbove 上箭头显隐。
  const activeIdRef = useRef<string | null>(activeId);
  // 输入框的命令句柄（聚焦 / 回填文本 / 替换草稿）。
  const chatInputRef = useRef<ChatInputHandle>(null);
  // Fresh project path for the agent-event listener (whose useEffect deps are
  // [], so it closes over a stale `currentProject`). Updated every render.
  const projectPathRef = useRef<string | null>(currentProject?.path ?? null);
  projectPathRef.current = currentProject?.path ?? null;
  const projectIdRef = useRef<string | null>(currentProject?.encoded_name ?? null);
  projectIdRef.current = currentProject?.encoded_name ?? null;
  // Imperative handle into ChatInput's staging area — used by Route 2 to
  // auto-send staged guides at turn_complete.
  const stagedApiRef = useRef<StagedGuideApi | null>(null);
  // 管线里「领一条待发送区的话发出去」的入口：输入框发现这个会话翻回空闲了、待发送区里还有话时调
  //（见 chat-input 的 onStagedStranded）——回合在别的页面上跑完的时候，没有回合结束事件来领。
  const deliverStagedRef = useRef<((sessionKey: string) => void) | null>(null);
  const handleStagedStranded = useCallback((sessionKey: string) => {
    deliverStagedRef.current?.(sessionKey);
  }, []);
  const selectedSessionRef = useRef<string | null>(null);
  // v0.9.2 需求6：最近一次流式解析出的真实 session id（新会话从 "new" 起步时，
  // selectedSession 要等 session_resolved 才回填）。
  const lastRealSessionIdRef = useRef<string | null>(null);
  // v0.10.0 需求6-A：思考档位按会话记（实现在 features/chat-core/use-thinking-level）。
  // 显示值：会话内事件回传 / 用户刚选的 → 后端读回的（没生效的选择 / 会话记录里最后一次变更）→ 默认。
  // v0.10.3 需求23：新对话页显示继承的「最近一次选择」（后端给）；发起页（startAdapter）
  // 选的不落这份默认——那一屏的模型也只属于这一次发起。
  // 切换会话或智能体时重置；不再读智能体状态里的 thinking_level（档位不属于智能体）。
  const {
    value: thinkingLevelValue,
    setLiveLevel: setLiveThinkingLevel,
    handleChange: handleThinkingLevelChange,
    resetToDefault: resetThinkingLevelToDefault,
  } = useSessionThinkingLevel({
    agentId: activeId,
    selectedSession,
    getSelectedSession: () => selectedSessionRef.current,
    scopeKey: currentProject?.path ?? null,
    persistLastSelected: !startAdapter,
  });
  const visitedSessions = visitedSessionsStore;
  const scrollMemory = scrollMemoryStore;
  const sessionMessagesRef = useRef(sessionMessages);
  sessionMessagesRef.current = sessionMessages;
  // v0.10.0 需求1：钉住页面的开合 + 右键钉入的会话上下文（成组状态在钩子里）。
  const pinnedEntry = useSessionPinnedEntry(selectedSession, selectedSession === NEW_SESSION_PLACEHOLDER, sessionMessagesRef);
  // v0.10.0 公司实测反馈轮第 3 条：这个会话里记忆被写入 → 「对话记忆」悬浮窗自动弹开。
  useDialogMemoryWrites(pinnedEntry.activeSessionId, sessionMessagesRef, sessionMessages.length);
  const newSessionStreamIdsRef = useRef<Set<string>>(new Set());
  // Records when a follow-up streaming state was (re)created for a session at
  // turn_complete — keyed by session id → start timestamp (ms). Covers two cases
  // that both start an empty "thinking" state for a PENDING reply after a turn
  // ends: (1) a manually-guided steer committed as a follow-up (followUpExpected),
  // and (2) Route 2 auto-sending staged guides. Used to detect and ignore a
  // spurious turn_complete that the ACP/agent process emits right after it is
  // (re)launched — before the real reply has begun. Without this guard that
  // early turn_complete drops the freshly-created "thinking" state, leaving a
  // blank gap until the reply's first token arrives.
  const pendingReplyStartedAtRef = useRef<Map<string, number>>(new Map());
  const refetchSessionsRef = useRef<((silent?: boolean) => Promise<Session[]>) | null>(null);
  // Holds the latest handleSelectSession so the navigateToSession effect always
  /**
   * Per-session messages cache. Keyed by canonical session id (the id we
   * started the stream with) AND by resolvedId once known. While a session is
   * streaming, we never re-fetch from JSONL on session switch — we use the
   * cached snapshot to avoid duplicating the user message that has already
   * been written to JSONL by the CLI but is also being rendered live by
   * `<StreamingMessage>` from the pending state.
   */
  // Steered user messages queued while the agent is mid-turn. They are NOT
  // inserted into sessionMessages immediately — doing so while the first
  // turn's assistant reply is still streaming (not yet committed to
  // sessionMessages) would place them ABOVE that reply. Instead they are
  // surfaced when the steer continuation's turn completes, slotted between
  // the first reply and the steer response (matching Pi's JSONL order).

  // v0.9.4 需求7 测试期修复三：停止时本地已提交标记。停止链路的时序真相：
  // abort_chat 快速返回（不等 agent_settled）→本地 onAbort 先于
  // TurnComplete(Aborted) 执行。若本地 drop 流，晚到的 TurnComplete 被
  // pushTracked 拒绝，重发收口（steering 重发）永远不执行（用户实测：
  // 引导 B+停止 → B 消失）。改为：本地提交后不 drop、只设此标记；
  // turn_complete(Aborted) 到达时凭标记跳过重复提交，但收口照常。
  // v0.9.5 需求2 测试期修正（会话 01a0ed19 实证）：值语义从「时刻」改为
  // 「回合令牌」（streamStore.turnToken）——同回合重复点停止永久幂等，
  // 新回合（新 start）令牌不同自动放行；旧 10s 墙钟窗口过期后同一滞留
  // 流会再次提交（spawn 期停止后用户连点 6 次、第 4 次落在窗口外 →
  // 用户消息重复渲染，实证根因）。
  const abortLocalCommitRef = useRef<Map<string, number>>(new Map());

  // v0.9.8 评审修复轮 R2：压缩进行态按会话记——这里是「选中会话」的那一份
  //（水位环按钮的禁用态读它）；别的会话在压缩不影响当前会话的入口。
  const compacting = Boolean(
    selectedSession && selectedSession !== NEW_SESSION_PLACEHOLDER && compaction.compactingSessions.has(selectedSession),
  );
  // 需求7 补充轮（2026-11-24）：两个入口共用——水位圆环里的「立即压缩」按钮，
  // 以及输入框发送 `/compact [补充要求]`。评审修复轮 R2（用户裁决 4）：去向
  // 判断在 useCompactionRequest——回合进行中进待发送区（压缩与普通消息等价
  // 处理），引擎空闲立即执行，压缩进行中提示。
  const requestCompaction = useCompactionRequest({
    runCompact: compaction.runCompact,
    isCompacting: compaction.isCompacting,
    activeId,
    projectPathRef,
    selectedSessionRef,
    stagedApiRef,
    alertDialog,
    t,
  });
  const handleCompactSession = useCallback(async (instructions: string | null = null) => {
    devLog("ipc", "手动压缩会话（compact_chat）", {
      session: selectedSessionRef.current,
      customInstructions: instructions,
    });
    try {
      // v0.9.6 需求2：带 agentId/projectPath——无活跃进程的历史会话由后端
      // 先静默连接（resume）再压缩（「先连接会话再压缩」）。
      // instructions = `/compact` 后面的补充要求，作为摘要指令交给引擎。
      await requestCompaction(instructions);
    } catch (err) {
      devLog("ipc", "Compact failed:", err);
      void alertDialog({ title: t("sessions.compactFailed"), description: userFacingError(err) });
    }
  }, [requestCompaction, alertDialog, t]);
  // 排队的压缩轮到它时由事件管线调用（回合结束 / 上一次压缩结束之后）——
  // 发送上下文取条目入队时捕获的那一份（跟会话走，与界面停留项目无关）。
  const runStagedCompactionRef = useRef<StagedCompactionRunner | null>(null);
  runStagedCompactionRef.current = (sessionId, instructions, context) =>
    compaction
      .runCompact(sessionId, instructions, {
        agentId: context.agentId || activeId,
        projectPath: context.projectPath || projectPathRef.current,
      })
      .catch((err) => {
        devLog("ipc", "Compact failed:", err);
        void alertDialog({ title: t("sessions.compactFailed"), description: userFacingError(err) });
        // 提示之后仍如实上抛：事件管线据此把这一条放回待发送区
        throw err;
      });
  // v0.9.4 需求7 测试期重构：steer 队列（外部单例）变更驱动占位重渲染。
  useSyncExternalStore(steerCoordinator.subscribe, steerCoordinator.getVersion, steerCoordinator.getVersion);
  // Live display of steered user messages, scoped per session (v0.9.2 需求4：
  // 此前为单一全局数组，任何会话视图都会渲染其他会话的引导占位——对某个
  // 任务节点发引导会串到所有子节点会话）。Rendered AFTER the streaming
  // bubble (a steer is inserted mid-output, so it must appear below the
  // in-progress assistant reply). Each entry is removed when its turn
  // completes and the steer is committed into sessionMessages at its
  // correct position (between the prior reply and the steer's response).

  // M5：引导占位气泡的 pill 中文名映射（按当前会话加载）。
  const steerToolNames = useSessionToolNames(selectedSession ?? null);
  // Subscribe to streaming state for the currently-selected session. Drives
  // whether the streaming bubble is rendered and whether the input is in Stop mode.
  const currentStream = useSessionStream(selectedSession);
  // 会话头右上角只读的模型名读的值：正在回答 / 最近回答用的模型（不是输入框此刻选的——换了没发出去不算）。
  const replyModel = useReplyModel(selectedSession);

  // ── v0.9.8 需求23：搜索态输入（见 use-search-lens）──
  // 搜索域（useMessageSearch）声明在后面；滚动系统、会话选择都要用它，且只在事件与
  // 副作用里读——渲染期间写入本轮的值（见 useMessageSearch 之后）。
  const searchLensInputRef = useRef<SearchLensInput>({
    query: "",
    selectedSession: null,
    hitSessionIds: new Set(),
  });
  const {
    isInSearchLens,
    landsOnSearchHit,
    searchJump,
    jumpToSearchHit,
    finishSearchJump,
  } = useSearchLens(searchLensInputRef);

  // ── v0.10.1 需求6：聚合会话（切换过智能体的会话）──
  // 页面手里的 sessionMessages 还是「当前这一段」的消息；画出来的那一份（展开的分段 + 当前一段）
  // 交给滚动系统和消息视图。没切换过的会话：画出来的就是 sessionMessages 本身。
  const handoff = useSessionHandoff({
    activeId,
    projectId,
    selectedSession,
    currentProject,
    sessionMessages,
    isSearching: () => searchLensInputRef.current.query.trim().length > 0,
    turnActive: Boolean(currentStream?.isStreaming),
    streamingUserMessage: currentStream?.pendingUserMessage ?? null,
    title: () =>
      sessionNames?.[selectedSession ?? ""] ||
      sessions?.find((s) => s.id === selectedSession)?.display_name ||
      null,
    openSession: (sessionId) => handleSelectSessionRef.current(sessionId),
    onError: (description) => void alertDialog({ title: t("sessionHandoff.switchFailed"), description }),
  });

  // ── 簇A 滚动系统（v0.9.7 需求2 补充：迁自本文件 use-chat-scroll，零逻辑变更）──
  const {
    scrollAction,
    armScroll,
    disarmScroll,
    stopBottomFollow,
    isAwayFromBottomRef,
    isAwayFromBottom,
    activeTurnIndex,
    turnSummaries,
    handleJumpToTurn,
    messageExpandSignal,
    handleScrollToBottom,
    lastScrollPositionOf,
    forgetScrollPosition,
  } = useChatScroll({ messageAreaRef, sessionMessages: handoff.viewMessages, selectedSession, searchLensInputRef });
  // 读消息的实现由 useSessionSelection 填；ref 建在这里是因为要作为它的依赖传进去
  //（重挂载对账也经它重读当前会话）。
  const reloadSessionMessagesRef = useRef<ReloadSessionMessages>(() => Promise.resolve([]));
  // v0.8.0 需求6：正在输出的会话集合（含后台会话）。驱动会话列表行的加载动效；
  // 快照仅在集合成员变化时更新，流式内容增量不会引起列表重渲染。
  const streamingSessionIds = useStreamingSessionIds();
  // v0.8.0 需求4 补充：切换会话时自动收起右侧文件预览面板。
  const { openViewer, closeViewer } = useFileViewer();

  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);

  // Single hook for current project's sessions
  const [listRefreshKey, setListRefreshKey] = useState(0);
  const sessionListArgsValue = projectId && activeId ? sessionListArgs(activeId, projectId, includeLeadSessions) : undefined;
  const { data: sessions, loading: sessionsLoading, error: sessionsError, setData: setSessions, refetch: refetchSessions, loadedArgsKey: sessionsLoadedArgsKey } = useInvoke<Session[]>(
    projectId && activeId ? "list_sessions" : "",
    sessionListArgsValue,
    activeId + "_" + listRefreshKey,
    // 需求9 补充2 续：切标签（args 变化）保留旧列表直至新列表到达——
    // 侧栏不闪空窗（失败时仍清空防误导，见 useInvoke keepStale）。
    { keepStale: true },
  );
  // 手里的清单是不是「现在这个项目」读回来的（换项目那一会儿挂着的还是上一个项目的；见 use-remembered-navigation）。
  const sessionListIsCurrent = sessionListArgsValue !== undefined && sessionsLoadedArgsKey === JSON.stringify(sessionListArgsValue);
  // 需求5 ②：这次清单读取落定了没有——读成（上面）或读失败（error 非空；不再等，免得
  // 读取失败的项目永远打不开跳转带来的会话）都算落定。读成之前正文不开（先列表、后正文）。
  const sessionListSettled = sessionListIsCurrent || sessionsError !== null;
  // Ref mirror for use inside the mount-only stream listener closure.
  const sessionsRef = useRef<Session[] | null>(null);
  sessionsRef.current = sessions ?? null;

  // v0.9.4 需求6 v2：AI 会话标题生成完成信号 → 本地补丁。
  // v0.9.4 需求7 测试期修复：去掉随后的 setListRefreshKey 全列表重拉——本地补丁
  // 已即时更新 display_name，重拉纯冗余且非 silent（sessionsLoading 翻真引发
  // 布局抖动，用户实测「会话完成后刷新两次」的第二次）；标题不改排序，
  // 列表基线由下次自然加载对齐。
  useEffect(() => {
    return subscribeSessionSignals((signal) => {
      if (signal.type !== "session-titled") return;
      const cur = sessionsRef.current;
      if (cur) {
        setSessions(cur.map((s) => (s.id === signal.sessionId ? { ...s, display_name: signal.title } : s)));
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // v0.9.0 需求7 D 域拆分：搜索状态组出界（useMessageSearch，纯移动）。
  // 解构别名保持既有 JSX 用名不变。
  const {
    query: searchQuery,
    setQuery: setSearchQuery,
    deferredQuery: deferredSearchQuery,
    searchResults,
    showMessageSearchControls,
    handleStatusChange: handleMessageSearchStatusChange,
    navigation: messageSearchNavigation,
    requestNavigation: requestMessageSearchNavigation,
    total: messageSearchTotal,
    label: messageSearchLabel,
  } = useMessageSearch({ sessions, selectedSession });
  // v0.9.8 需求23：把本轮的搜索态交给早先声明的消费方（滚动系统 / 节点会话补读 / 会话选择）。
  const searchHitSessionIds = useMemo(
    () => new Set(searchResults.map((result) => result.sessionId)),
    [searchResults],
  );
  searchLensInputRef.current = {
    query: searchQuery,
    selectedSession,
    hitSessionIds: searchHitSessionIds,
  };
  // 进入搜索态：停掉可能还在跑的贴底跟随（打开会话后 10 秒内跟随时，它会和
  // 「滚到命中处」争同一个位置，每帧把视图拉回底部）。
  const hasSearchQuery = searchQuery.trim().length > 0;
  useEffect(() => {
    if (hasSearchQuery) stopBottomFollow();
  }, [hasSearchQuery, stopBottomFollow]);
  // 搜索跳转已处理（消息视图定位完成，或没有可定位的命中）：解除滚动遮蔽、撤掉信号。
  const handleSearchJumpDone = useCallback(() => {
    disarmScroll();
    finishSearchJump();
  }, [disarmScroll, finishSearchJump]);

  useEffect(() => {
    refetchSessionsRef.current = refetchSessions;
  }, [refetchSessions]);

  // v0.9.8 需求23：回合结束时把该会话在列表里的消息换成正文那一份——侧栏搜索与摘要读的是
  // 列表，列表只在读取时从磁盘读一次，不换的话同一个会话第二轮起再聊的内容侧栏搜不到、
  // 徽标数停在旧的一份上。按 id 换这一项，别的会话不动（不重读整个列表）。
  // 评审修复轮 R2（S-11）：替换规则是 chat-core/session-list-sync 的纯函数（有单测）。
  const syncSessionListMessagesRef = useRef<((sessionId: string, messages: Message[], options?: { touchLastActive?: boolean }) => void) | null>(null);
  syncSessionListMessagesRef.current = (sessionId, messages, options) => {
    // v0.10.2 需求10：options.touchLastActive = 回合结束收口——同一行的补丁（换消息 + 补最后活跃时间）
    // 合并成一次 map，其余项保持原引用。没有这个会话（新会话第一轮，列表里还没有）时 replaceSessionMessages
    // 返回原列表，setSessions 拿到同引用不触发重渲染。
    setSessions((cur) => replaceSessionMessages(cur, sessionId, messages, options));
  };

  useEffect(() => {
    // Clear sessions when switching agents to avoid showing stale data from previous agent
    setSessions(null);
  }, [activeId, setSessions]);

  useEffect(() => {
    onProjectSessionsLoadingChange?.(Boolean(projectId && sessionsLoading));
  }, [projectId, sessionsLoading, onProjectSessionsLoadingChange]);

  useEffect(() => {
    return () => onProjectSessionsLoadingChange?.(false);
  }, [onProjectSessionsLoadingChange]);

  // Build display session list with optimistic sessions prepended
  // ── 需求10 收官刀②：会话选择/加载与发送链迁 use-session-selection ──
  //（缓存优先/流式截断/滚动记忆/乐观会话/发送缓存播种/通知定位；
  //  refreshSessionUsage 定义序在钩子后，经 ref 运行时取用）。
  const refreshSessionUsageRef = useRef<(sessionId: string) => void>(() => {});
  // v0.10.2 需求10：给列表里某一行打本地补丁（只换这一项，其余项保持原引用）——
  // 发出消息（经 useSessionSelection）与单行「刷新会话」都走这一个函数：
  // 行就地把数据换上，不重读整张清单、不重画别的行。列表里没有这一行时不动。
  const patchSessionRow = useCallback(
    (sessionId: string, patch: Partial<Session>) =>
      setSessions((cur) => (cur?.some((s) => s.id === sessionId) ? cur.map((s) => (s.id === sessionId ? { ...s, ...patch } : s)) : cur)),
    [setSessions],
  );
  const {
    optimisticSessions,
    setOptimisticSessions,
    handleSelectSession,
    handleSelectSessionRef,
    handleMessageSent,
  } = useSessionSelection({
    projectId,
    activeId,
    currentProject,
    sessions,
    setSessionMessages,
    sessionMessagesRef,
    setSelectedSession,
    selectedSessionRef,
    messageAreaRef,
    scrollMemory,
    visitedSessions,
    scrollAction,
    selectedSession,
    lastScrollPositionOf,
    armScroll,
    newSessionStreamIdsRef,
    reloadSessionMessagesRef,
    // v0.9.8 需求23：搜索态（见 use-search-lens）
    isInSearchLens,
    landsOnSearchHit,
    jumpToSearchHit,
    closeViewer,
    refreshSessionUsageRef,
    // v0.10.2 需求10：已有会话发出消息时给列表这一行打行级补丁（补 last_active），
    // 不重读整张清单。与 syncSessionListMessagesRef 同一条「按行换数据」的口径。
    patchSessionRow,
  });
  // v0.9.8 需求23 补充轮：「进入会话」（搜索结果行的双击 / 右键菜单）——退出搜索，并按平时的方式
  // 打开该会话。已经打开着的会话只退出搜索：清空搜索词时「正在看的消息不动」，视图就停在刚才
  // 看的那处命中上；没打开的会话按平时的方式落位（首次到底 / 重访恢复）。
  const handleEnterSession = useCallback((sessionId: string) => {
    commitEnterSession(
      () => setSearchQuery(""),
      () => handleSelectSessionRef.current(sessionId, { fullView: true }),
    );
  }, [setSearchQuery]);

  // 会话列表：全部会话同列（v0.10.0 清除任务实现后不再有「任务会话」这一类，
  // 之前的任务会话就是普通会话，照常出现在这里）。搜索态只列命中行。
  let displaySessions = sessions ?? [];
  if (deferredSearchQuery.trim() && sessions) {
    displaySessions = uniqueSessionsById(
      searchResults
        .map((r: SessionSearchResult) => sessions.find(s => s.id === r.sessionId))
        .filter((session): session is Session => Boolean(session)),
    );
  } else if (!deferredSearchQuery.trim()) {
    displaySessions = uniqueSessionsById([...optimisticSessions, ...displaySessions]);
  }

  // 需求27（页面分步渲染骨架占位）：跳转指令在途（会话给了、还没选中、也不是发起态）不算「空会话」——
  // 这段时间按真实布局画骨架，不再闪空发起屏（根因：showStartComposer 只看「有没有选中会话」，
  // 「还没加载完」被当成了「空」）。发起屏只留给真正的新空会话；选中之后骨架由 messagesLoading
  // 接管（打开链收口点置位、消息上屏复位），两段衔接不断档。加载态单一来源见 use-session-selection。
  const pendingSessionOpen = !!navigateToSession && !selectedSession && !launchPending;
  // 需求27 批次02（切回会话区闪发起屏反馈）：恢复期（切回会话区后、上次选中会话落定之前）——
  // 跳转指令上层约 500ms 就撤掉（app 层 jumpToSession），deferred open 的挂起自己记着、等清单
  // 落定才开；指令撤掉之后到打开之前这段窗口，pendingSessionOpen 已经翻 false、会话还没选中，
  // 发起屏的判定把它当成「空会话」——这就是反馈里「骨架 → 空发起屏 → 内容」的中段。恢复期纳入
  // 同一份加载态单源（use-session-selection 的模块级 store，由持有挂起的 use-deferred-session-open
  // 置位 / 复位）：没有选中会话的恢复期不算「空会话」，骨架续住、不闪发起屏；人自己在等待期选了
  // 别的（会话 / 新对话）以人选的为准（recoveryWaiting 随选中态落空）。
  const sessionRecoveryPending = useSyncExternalStore(subscribeToSessionRecovery, getSessionRecovery);
  const recoveryWaiting = sessionRecoveryPending && !selectedSession && !launchPending;
  // 需求31 A3：启动期跳过补读的那一拍只认挂载后的第一次（见 [activeId, projectId] 效果）。
  const skipBootNamesRef = useRef(true);
  // 需求31 A2/R6：清单还没落定且手里也没有上一份（启动链 ChatPage 刚挂上那段）不算「新空会话」。
  // 发起适配（指挥台的发起页）不在内：那一屏的契约就是「当场按会话页的样子画」（需求2 第 3 件），
  // 清单在读不换骨架。
  const startListWaiting = !sessionListSettled && sessions === null && !startAdapter;
  const showStartComposer = !!projectId && (!selectedSession || selectedSession === "new") && !launchPending && !pendingSessionOpen && !recoveryWaiting
    // 需求31 A2/R6（R31-3）：清单未到不算新空会话——发起屏等清单到了再出，这段画发起屏骨架
    //（与 app 层读盘期同一副，输入框轮廓不换位置）。
    && !startListWaiting;
  // 需求31 A2：清单等待期（发起屏还没到的那段）——发起容器的居中布局照旧、里面画发起屏骨架
  //（StartComposerContentSkeleton：品牌轮廓 + 输入框轮廓），清单到了同位置原位换真发起屏。
  const startListSkeleton = startListWaiting && !launchPending && !pendingSessionOpen && !recoveryWaiting
    && (!selectedSession || selectedSession === "new");
  // 居中布局 = 发起屏或它的骨架（同一副容器类名，两段交接只有内容填充）。
  const composerCentered = showStartComposer || startListSkeleton;
  const hasSelectedSession = Boolean(selectedSession && selectedSession !== NEW_SESSION_PLACEHOLDER);
  // 骨架可见 = 跳转在途（还没选中）或选中了但首屏消息在读。真正的新空会话两者都不满足，
  // 照旧显示发起屏（不动的：发起屏本身、需求5 deferred open 的时序）。messagesLoading 是
  // use-session-selection 的模块级单源（打开链收口点置位 / 消息上屏出口复位），外部 store +
  // useSyncExternalStore 订阅——画面只认这一个布尔，别处不再各算一套。
  const messagesLoading = useSyncExternalStore(subscribeToMessagesLoading, getMessagesLoading);
  const sessionSkeletonVisible = pendingSessionOpen || (hasSelectedSession && messagesLoading) || recoveryWaiting;
  // M3：访问/权限模式域已上移 use-access-mode（permissionModes 定义处）。
  // 需求9 #3：离开保存——下面两个重置 effect 把选中态置 null，离开位置随之记下
  //（记录挂在选中态的变化上，见 use-session-selection；二轮评审 R3 之前这里要手动补存）。

  // 需求9 补充1：上一个项目的 encoded（离开上报用——effect 执行时
  // currentProject 已是新值，旧值经 ref 传递）。
  const prevProjectEncodedRef = useRef<string | null>(null);

  // Clear session state when project changes
  useEffect(() => {
    // 离开上报（补充1）：旧项目 + 清理前仍在看的会话。
    // 需求11：停在新对话页也记下来（LEAVE_NEW 哨兵）——以前记 null 记录被删，
    // 切回落点漂到 lastSession 旧会话，新对话的半句话看不见。
    const leavingEnc = prevProjectEncodedRef.current;
    if (leavingEnc && leavingEnc !== projectId) {
      onProjectLeaveSession?.(leavingEnc, selectedSessionRef.current ?? LEAVE_NEW);
    }
    prevProjectEncodedRef.current = projectId;
    setSelectedSession(null);
    selectedSessionRef.current = null;
    setSessionMessages([]);
    setOptimisticSessions([]);
    // 需求9 补充2（opencode 式直渲染）：不再 evict 消息缓存——缓存按
    // sessionId 全局键控，跨项目保留后切回标签零 IO 直出（原「切项目即清
    // 空闲缓存」是切换必重读 JSONL 的主因）；内存由 set 侧上限保护。
    newSessionStreamIdsRef.current.clear();
    clearImageCache();
    // 需求11：卸载（切管理页/指挥台，ChatPage 整棵拔掉）也上报离开位置——
    // 回来时经 returnToChat 恢复。项目切换路径的卸载上报与上面 body 重复，
    // 值相同、写入幂等，无害。
    return () => {
      const unmountEnc = prevProjectEncodedRef.current;
      if (unmountEnc) {
        onProjectLeaveSession?.(unmountEnc, selectedSessionRef.current ?? LEAVE_NEW);
      }
    };
  }, [projectId, onProjectLeaveSession]);

  useEffect(() => {
    if (!projectId || !activeId) return;
    setSelectedSession(null);
    selectedSessionRef.current = null;
    setSessionMessages([]);
    setOptimisticSessions([]);
    // 需求9 补充2：同 [projectId] effect——缓存保留直出（见上）。
    newSessionStreamIdsRef.current.clear();
    // 需求5 ③：不再在这里手动 bump listRefreshKey 多触发一次重读——切项目 /
    // 切智能体时清单的入参（encodedName / agentId）已经变了，useInvoke 自己会读一次；
    // 此前这里的 refreshKey 重拉是同一份参数的第二遍（界面用的是后一遍，前一遍白读）。
    // 手动刷新按钮走 handleRefresh 里的 refetchSessions + refreshKey，不在这里。
    // 需求31 A3（R31-4）：挂上后的第一次进这里，app 层的会话名读取在途或已读成（namesDelegated）
    // 就不再补发同一条 get_session_names——启动链上它只读一次；之后换项目 / 换智能体照旧由这里发。
    // namesDelegated 不进依赖（闭包里的值在效果重建——正是参数变化——时才是新的，翻转不重跑这条效果）。
    const skipBootNames = skipBootNamesRef.current;
    skipBootNamesRef.current = false;
    if (!(skipBootNames && namesDelegated)) {
      refetchNames(true).catch((e) => devLog("session", "refetch session names failed:", e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, projectId, refetchNames]);

  // Navigate to a specific session (triggered by floating window restore)
  // 需求5 ②（先列表、后正文）：跳转指令不再当场打开——等「现在这个项目」的清单落定
  // 再开（见 use-deferred-session-open）；挂起、指令撤掉、等待期人去了别处都在钩子里。
  useDeferredSessionOpen({
    target: navigateToSession ?? null,
    listIsCurrent: sessionListIsCurrent,
    listSettled: sessionListSettled,
    selectedSessionRef,
    openSession: (sessionId) => handleSelectSessionRef.current(sessionId),
  });

  const handleRefresh = async () => {
    const newKey = await onRefresh();
    // v0.9.4 需求7 测试期修复（方案 B，用户裁决）：refreshKey 重拉已 silent 化
    //（消除自动刷新场景的 loading 抖动），手动刷新在此显式非 silent 重拉——
    // 保留 loading 转圈反馈。
    await refetchSessions();
    setListRefreshKey(newKey);
    refreshAccessMode();
  };
  // v0.8.0 需求1 A5：从当前会话末尾创建分支（capability SESSION_FORK 门控；
  // 仅 jishu-self——Pi 原生 clone RPC 复制整棵会话树并重绑进程）。后端返回
  // 分支会话 id 并把进程重挂到分支；此处以乐观条目挂载分支并切换加载历史，
  // 原会话条目与文件保留、后续可独立打开。流式中禁止（重绑竞态）。
  // handleSelectSession 在下方以普通函数定义，经回调体延迟引用（不进 deps）。
  const [forking, setForking] = useState(false);
  const handleForkSession = useCallback(async (sessionId: string) => {
    if (!activeId || !projectId || sessionId === "new" || forking) return;
    if (streamStore.isStreaming(sessionId)) {
      void alertDialog({
        title: t("sessions.forkFailedTitle", "创建分支失败"),
        description: t("sessions.forkStreamingHint", "会话正在回复中，请等待本轮完成后再创建分支"),
      });
      return;
    }
    setForking(true);
    try {
      const result = await invokeCommand<{ new_session_id: string }>(
        "fork_agent_session",
        {
          agentId: activeId,
          projectPath: currentProject?.path || "",
          sessionId,
        },
      );
      const newId = result?.new_session_id;
      if (!newId || newId === sessionId) {
        throw new Error(t("sessions.forkNoBranchId", "未返回分支会话 id"));
      }
      const session = sessions?.find(s => s.id === sessionId);
      const name = sessionNames?.[sessionId] || session?.display_name || sessionId.slice(0, 8);
      const forkEntry: Session = {
        id: newId,
        path: currentProject?.path || "",
        messages: [],
        display_name: `${name}${t("sessions.forkSuffix", " (分支)")}`,
        started_at: new Date().toISOString(),
        last_active: new Date().toISOString(),
      };
      setOptimisticSessions(prev => [forkEntry, ...prev.filter(s => s.id !== newId)]);
      // 分支历史在 Pi 侧 JSONL 已就绪，经 get_session_messages 加载（清掉可能
      // 残留的同 id 缓存，避免读到分支前的旧数据）。
      deleteCachedSessionMessages(newId);
      void handleSelectSession(newId);
    } catch (err) {
      devLog("session", "Failed to fork session:", err);
      await alertDialog({ title: t("sessions.forkFailedTitle", "创建分支失败"), description: userFacingError(err) });
    } finally {
      setForking(false);
    }
  }, [activeId, projectId, forking, sessions, sessionNames, currentProject?.path, alertDialog, t]);

  // ── 需求13：编辑最近用户消息（截断重发，原会话原位）────────────────────
  // 链路：Rust 截断 pi 会话 JSONL（校验原文+备份）并回收进程（流式中=停止
  // 回复）→ 本地缓存/视图截断到该消息前 → Route 2 式重发（乐观提交+落盘
  // 由 send_message 承担，turn_complete 不重复提交）。
  const handleEditLastUserMessage = useCallback(async (rawText: string, newText: string, remainingToolIds?: string[]) => {
    const sid = selectedSessionRef.current;
    if (!sid || sid === "new" || !activeId) return;
    try {
      await invokeCommand("edit_last_user_message", {
        agentId: activeId,
        sessionId: sid,
        expectText: rawText,
      });
    } catch (err) {
      devLog("session", "edit_last_user_message failed:", err);
      await alertDialog({ title: t("sessions.editLastFailed", "编辑失败"), description: userFacingError(err) });
      return;
    }
    // 本地截断：删该消息及其后（按落盘原文定位；找不到则仅重发——文件已
    // 是权威截断态，重读会话可对齐）。
    const msgs = sessionMessagesRef.current;
    let cut = -1;
    let editedToolIds: string[] | undefined;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role !== "user") continue;
      const raw = msgs[i].content.find((b) => b.type === "text");
      if (raw && raw.type === "text" && raw.text === rawText) {
        cut = i;
        // 编辑保插件（收版反馈 2026-11-13）：原消息的工具插件 pill 元数据随
        // 重发保留（服务端注入按会话工具集照常发生，落盘块回放同源）。
        editedToolIds = raw.tool_ids?.length ? raw.tool_ids : undefined;
        break;
      }
    }
    const kept = cut >= 0 ? msgs.slice(0, cut) : msgs;
    // 评审 P1-15 修复：编辑重发与发送链同构——过单源 token 管线（复用
    // chat-input 导出的 extractToolTokens）。修前编辑时补写的 @[token] 以原文
    // 进 prompt、无 pill、无注入。
    let outgoing = newText;
    let tokenToolIds: string[] = [];
    try {
      const tools = await invokeCommand<Array<{ id: string; display_name: string }>>(
        "session_tool_list",
        { sessionId: sid },
      );
      const composed = extractToolTokens(outgoing, tools ?? []);
      outgoing = composed.text;
      tokenToolIds = composed.toolIds;
    } catch (err) {
      // 工具清单拉取失败不阻塞重发（token 按原文发送；同 composeOutgoing
      // 的失败策略——阻塞会导致普通消息也发不出）。
      devLog("session", "session_tool_list before edit resend failed:", err);
    }
    // 收版反馈（2026-11-13 用户裁决「编辑的时候能编辑工具」）：编辑态删除/
    // 保留工具调用——重发时把「保留的工具集」作为本条消息的工具集交给
    // 发送入口（send_message 按此写入会话工具集并注入），本地提交的 pill
    // 元数据同步。评审 P1-15：token 派生 id 并入同一次覆写（与发送链
    // 「token 追加」一致）。
    // v0.9.8 评审修复轮 R1-5：不再由这里直接写会话工具集——工具集统一在
    // 发送入口确定；编辑重发把文本之外的意图（编辑态保留的工具）显式
    // 传给 send_message（toolIds），没传则按消息文本解析。
    const keptToolIds = remainingToolIds !== undefined ? remainingToolIds : editedToolIds;
    const finalToolIds =
      keptToolIds || tokenToolIds.length > 0
        ? [...new Set([...(keptToolIds ?? []), ...tokenToolIds])]
        : undefined;
    const updated = [...kept, {
      role: "user" as const,
      content: [{ type: "text" as const, text: outgoing, tool_ids: finalToolIds }],
      timestamp: Date.now(),
    }];
    setCachedSessionMessages(sid, updated);
    setSessionMessages(updated);
    // 流式态清场（流式中编辑场景——进程已被 Rust 侧回收）+ 乐观回复流。
    streamStore.drop(sid);
    streamStore.start(sid, null, [], { committedUserMessage: true });
    // v0.9.8 需求2 D2-1：回滚判定提前算好（纯函数，单测锁行为）。
    const rollback = applyEditResendRollback(msgs, cut, outgoing);
    try {
      await invokeCommand("send_message", {
        agentId: activeId,
        projectPath: currentProject?.path ?? "",
        sessionId: sid,
        message: outgoing,
        modelOverride: null,
        ...(finalToolIds !== undefined ? { toolIds: finalToolIds } : {}),
      });
    } catch (err) {
      devLog("session", "resend after edit failed:", err);
      streamStore.drop(sid);
      // v0.9.8 需求2（F1）：重发失败回滚——乐观追加的编辑消息从缓存与状态
      // 移除，编辑文本回填输入框（停止清队回填同款语义），用户可改后手动
      // 重发。此前不回滚：编辑文本以正常消息形态滞留（生产事故：②「正在
      // 赶来」阶段失败后幽灵消息永久残留）。
      // D2-3：本地找不到原文（cut<0）不再全量恢复——本地列表已不可信
      //（后端已截断删除该消息），改从后端拉权威态覆盖本地缓存，避免
      // 已删旧消息「复活」闪现。
      if (rollback.reload) {
        try {
          const fresh = await invokeCommand<Message[]>("get_session_messages", {
            agentId: activeId,
            sessionId: sid,
            encodedName: projectId,
          });
          const visible = filterInvisibleUserMessages(fresh ?? []);
          // v0.9.8 评审修复轮 R2（S-17）：重载是一次 IPC 往返——期间用户可能
          // 已切到别的会话。缓存按会话写；正文只在仍选中该会话时才动。
          commitSessionMessages(sid, visible, { selectedSessionRef, setSessionMessages });
        } catch (reloadErr) {
          devLog("session", "reload after edit-resend rollback failed:", reloadErr);
        }
      } else {
        commitSessionMessages(sid, rollback.messages ?? [], { selectedSessionRef, setSessionMessages });
      }
      chatInputRef.current?.restoreTexts([rollback.restoreText]);
      await alertDialog({ title: t("sessions.editLastFailed", "编辑失败"), description: userFacingError(err) });
    }
  }, [activeId, currentProject?.path, alertDialog, t, projectId, selectedSessionRef]);

  // ── 需求2（v0.9.8）：清除「未送达」消息（pending 幽灵）─────────────────
  // 编辑重发失败/投递挂死后 pending 行永等不到 ack，加载时并入列表尾部且
  // 无清除通道（永在最新消息之下）。删除走主键 (session_id, sent_at)，本
  // 地列表同步移除；消息仍可复制——用户可改写后手动重发。
  // v0.9.8 评审修复轮 R2（S-17）：数据取自该会话的缓存、正文只在仍选中它时
  // 同步（实现见 chat-core/session-view-sync）。
  const handleDismissUnsent = useUnsentMessageDismiss({ selectedSessionRef, setSessionMessages });

  // ── 斜杠命令面板（A2）：GUI 本地命令注册表，不透传给 agent ──────────────
  // v0.10.3 需求27：hasSelectedSession 上移到 showStartComposer 旁（骨架可见性同用），这里只消费。
  // v0.8.0 需求1 A5：会话分支（capability SESSION_FORK；仅 jishu-self）。
  const supportsFork = capabilities?.has("SESSION_FORK") ?? false;
  // 需求7 补充（2026-11-22 用户裁决二轮）：/ 命令清单不 hub 写死——
  // 动态部分直接调 pi（TUI）get_commands 拉取（扩展/提示模板/技能三源，
  // 发送后 pi prompt 通道原生展开/执行）；builtin 子集（名字对齐 pi
  // slash-commands.ts）+ GUI 特有件（local）由 hub 本地执行。/new 已按裁决
  // 去除（pi 的 /new 语义=pi 内建会话切换，GUI 已有侧栏专门入口）。
  // 需求7 补充轮（2026-11-24 用户裁决「应该点了之后只是落到输入框，只有点击
  // 发送才发送」）：面板里的命令一律选中只填入输入框；hub 内建命令的执行
  // 时机从「选中」改到「发送」（见 chat-input 的 handleSend）。
  const [piSlashCommands, setPiSlashCommands] = useState<
    Array<{ name: string; description: string; source: SlashCommandSource }>
  >([]);
  useEffect(() => {
    let cancelled = false;
    const load = () =>
      invokeCommand<Array<{ name: string; description: string; source: SlashCommandSource }>>(
        "pi_slash_commands",
      )
        .then((cmds) => {
          if (!cancelled && Array.isArray(cmds)) setPiSlashCommands(cmds);
        })
        .catch(() => {});
    void load();
    // 竞态兜底：挂载期探针若失败（spawn 竞争/冷启动超时返回空），8s 后
    // 重拉一次（探针侧 10 分钟缓存已热时秒回）。
    const retry = setTimeout(() => void load(), 8000);
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, []);

  // hub 内建命令的清单：名字来自唯一出处（slash-command.ts 的名单），这里只给
  // 每个名字配标签与可用条件。两份映射都按名单的键联合建表——名单加了名字
  // 而这里没跟上时类型检查即报错（评审修复轮 R2，S-7：此前名单与分发表两处
  // 各写一份，漏改会静默吞掉输入）。
  const localSlashLabels: Record<LocalSlashCommandName, string> = {
    name: t("sessions.slashRename"),
    terminal: t("sessions.slashTerminal"),
    float: t("sessions.slashFloat"),
    compact: t("sessions.slashCompact"),
    fork: t("sessions.slashFork", "创建会话分支"),
  };
  const localSlashAvailable: Record<LocalSlashCommandName, boolean> = {
    name: hasSelectedSession,
    terminal: hasSelectedSession,
    float: hasSelectedSession,
    compact: hasSelectedSession && supportsCompact,
    fork: hasSelectedSession && supportsFork && !currentStream?.isStreaming,
  };
  const slashCommands = useMemo(
    () => [
      // hub 内建命令：发送时由 hub 本地执行（pi 的 prompt 通道只执行扩展
      // 命令，不执行这些内建命令）。不可用时的提示与可用条件同处给出。
      ...LOCAL_SLASH_COMMANDS.map((name) => ({
        name,
        label: localSlashLabels[name],
        available: localSlashAvailable[name],
        local: true,
        unavailableHint: hasSelectedSession ? t("sessions.slashUnavailable") : t("sessions.slashNeedSession"),
      })),
      // 引擎的真实命令集（get_commands 动态拉取）：发送后由引擎原生展开/执行
      // ——提示模板与技能命令展开成一条用户消息，扩展命令立即执行不留痕。
      // 与**任一**内建命令重名的动态项不进面板（内建优先；此前只排除 name
      // 一个，其余四个重名时面板出现两条同名项，动态那条不可达）。
      ...piSlashCommands
        .filter((c) => c.name && !isLocalSlashCommandName(c.name))
        .map((c) => ({
          name: c.name,
          label: c.description || c.source,
          available: true,
          source: c.source,
        })),
    ],
    [hasSelectedSession, supportsCompact, supportsFork, currentStream?.isStreaming, t, piSlashCommands],
  );
  // 发起页（指挥台的新会话页）不列扩展命令：扩展命令由引擎立即执行、不起回合——当成任务的第一句发出去，任务就停在
  // 「还没有方案」。清单里留着但标成不可用，手输时输入框不发送、给出下面这句（和不可用的内建命令同一条路）。
  // 内建命令照旧：没有会话时它们本来就不可用，手输会得到「需要先打开会话」的提示。
  const composerSlashCommands = useMemo(
    () =>
      startAdapter
        ? slashCommands.map((command) =>
            "source" in command && command.source === "extension"
              ? { ...command, available: false, unavailableHint: t("sessions.startExtensionCommandBlocked") }
              : command,
          )
        : slashCommands,
    [startAdapter, slashCommands, t],
  );
  // hub 内建命令的执行——发送时由 chat-input 调用（名字 + 参数）。内建命令
  // 都以「已有选中会话」为可用条件，输入框只在可用时才调到这里；不可用的
  // 内建命令由下面的 handleSlashCommandUnavailable 给出提示。
  const handleSlashCommand = useCallback(
    async (name: string, args: string) => {
      const sessionId = selectedSession;
      if (!sessionId) return;
      await dispatchLocalSlashCommand(name, args, {
        rename: async (newName) => {
          if (newName === null) {
            setRenameOpen(true);
            return;
          }
          try {
            await invokeCommand("rename_session", { sessionId, name: newName });
            refetchNames(true).catch((e) => devLog("session", "refetch session names failed:", e));
          } catch (err) {
            devLog("session", "Rename via /name failed:", err);
            void alertDialog({ title: t("sessions.renameTitle"), description: userFacingError(err) });
          }
        },
        // handleResumeSession / handleFloatSession 定义在本处之后：闭包按运行
        // 时取值，无 TDZ（同此前的写法，故不进依赖数组）。
        openTerminal: () => handleResumeSession(sessionId),
        float: () => handleFloatSession(sessionId),
        // 压缩：去向（立即执行 / 回合进行中进待发送区）由压缩请求入口决定。
        compact: (instructions) => handleCompactSession(instructions),
        fork: () => handleForkSession(sessionId),
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedSession, handleCompactSession, handleForkSession, alertDialog, t, refetchNames],
  );
  // 面板里不显示的内建命令被手输发送：输入框不清空、不发送，这里给出提示
  //（没有会话 / 当前智能体或当前状态不支持）。文案与可用条件同处给出。
  const handleSlashCommandUnavailable = useCallback((_name: string, hint?: string) => {
    void alertDialog({
      title: t("sessions.slashCommandTitle"),
      description: hint ?? t("sessions.slashUnavailable"),
    });
  }, [alertDialog, t]);

  // 这次发送没有成立（附件没存上，或发送调用被当场拒绝）：输入框里的原文还在，
  // 把原因告诉用户。此前原因只进控制台，界面上的乐观流停在「正在赶来」。
  const handleSendFailed = useCallback((error: unknown) => {
    void alertDialog({ title: t("sessions.sendFailed"), description: userFacingError(error) });
  }, [alertDialog, t]);

  // M3：handleAccessModeChange 已迁 use-access-mode（上方解构）。

  // ── 簇A 滚动系统：已迁 use-chat-scroll ──

  // v0.8.0 需求10：从 Hub SQLite（get_session_usage）拉取会话累计用量写入
  // 前端缓存。回合结束与会话打开两个时机调用；失败静默（保留旧缓存）。
  const refreshSessionUsage = (sessionId: string) => {
    invokeCommand<SessionUsageRowFromHub>("get_session_usage", { sessionId })
      .then((row) => {
        setSessionUsage(sessionId, sessionUsageFromRow(row));
      })
      .catch(() => {});
  };
  refreshSessionUsageRef.current = refreshSessionUsage;

  // v0.8.0 需求7：重挂载对账。agent-event 监听随组件卸载移除，卸载期间
  // 结束的回合收不到 turn_complete，streamStore 会永远停在 isStreaming
  // （气泡冻结、「刷新会话」被流式守卫拒绝、列表动效常转）。挂载时逐一
  // 询问后端回合真值（chat_turn_active）：已结束的丢弃流式状态并清其缓存
  // 条目，点击时重读 JSONL 拿完整历史；若正查看该会话则立即重载一次。
  // v0.10.0 流式消息消失修复（原「需求4」）：判定挪进 reconcileStreamingSessions，按对话的全部身份键问——
  // 只问一个键会在「进程被回收后重拉」时把还在跑的回合误判成已结束，用户刚发的
  // 消息气泡随之消失。
  useEffect(() => {
    const streamingIds = streamStore.getStreamingIds();
    if (streamingIds.length === 0) return;
    let cancelled = false;
    void reconcileStreamingSessions({
      streamingIds,
      identityKeysOf: (id) => streamStore.identityKeys(id),
      turnActive: (id) => invokeCommand<boolean>("chat_turn_active", { sessionId: id }),
      onIdle: (idle) => {
        if (cancelled) return;
        // 身份键要在 drop 之前取全：缓存在哪个键下不确定，逐个清。
        const keys = streamStore.identityKeys(idle);
        streamStore.drop(idle);
        for (const key of keys) deleteCachedSessionMessages(key);
        // 正查看的就是它：直接重读磁盘上的最新一份。不走打开函数——同一个会话会被
        // 「已是当前会话」的守卫拦掉，视图停在发送时种下的半截缓存上，少了最后一轮
        //（二轮评审 R3 P2-10）。
        const viewing = selectedSessionRef.current;
        if (viewing !== null && keys.includes(viewing)) {
          void reloadSessionMessagesRef.current(viewing, null, true);
        }
      },
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // v0.10.0 需求2：外面的壳要在某一刻让这条会话就地重读一次消息（见 onRegisterReload 的说明）。登记出去的
  // 办法只做两步：清掉这条会话的消息缓存、按「要求重读」读磁盘上的最新一份（手头的先显示、读回来再替换）。
  // 没有会话号（壳还没读到）就什么都不做。
  useEffect(() => {
    if (!onRegisterReload) return;
    onRegisterReload((sessionId) => {
      if (!sessionId) return;
      deleteCachedSessionMessages(sessionId);
      void reloadSessionMessagesRef.current(sessionId, null, true);
    });
  }, [onRegisterReload]);

  // v0.10.3 需求2 批次07：机枢代送的回合（完成汇报 / 停下转告 / 排队话）结束时页面没接着流——缓存已被
  // 标旧、清掉；正看着这条会话的页面就地重读一次（可见会话不是它就什么都不做，回来时打开链读盘）。
  // 与上面壳层要求的重读同一条路：手头的先显示、读回来再替换，不重挂。
  useEffect(
    () =>
      onRequestSessionReload((sessionId) => {
        if (selectedSessionRef.current !== sessionId) return;
        devLog("session", "机枢代送的回合没接着流：正看着这条会话，补读一次", { session: sessionId });
        void reloadSessionMessagesRef.current(sessionId, null, true);
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // 发话前对账（v0.10.3 需求2 批次07（c））：上次读盘之后这条会话上有过机枢代送的回合、页面没接着流——缓存
  // 里的那一份是旧的，先补读再发，别让这句话排在旧消息后面（2026-12-26 08:41 那一句就是发在 07:38 的旧缓存上：
  // 简报和回复都不在列表里）。补读失败照发（读盘毛刺不该拦住发话）；补读过记一笔，发送成功那一刻的缓存快照
  // 取补读回来的那一份（界面状态慢一拍）。输入框的每个出口（回车 / 斜杠命令 / 提问卡的回答 / 暂存区的话）
  // 与 Route 2 自动送暂存区都经这里。
  const reconcileBeforeSend = useCallback(
    (sessionId: string | null) =>
      reconcileBeforeHubTurn(sessionId, (sid) => reloadSessionMessagesRef.current(sid, null, true)),
    [],
  );
  const reconcileBeforeSendRef = useRef<((sessionId: string) => Promise<void>) | null>(null);
  // 在 effect 里写 ref（不在渲染期写）：事件管线只在 Route 2 真要送话时才读它，晚一拍无妨。
  useEffect(() => {
    reconcileBeforeSendRef.current = reconcileBeforeSend;
  }, [reconcileBeforeSend]);

  const handleNewSession = async () => {
    if (!projectId) return;

    // v0.8.0 需求4 补充：新建会话同样视为切换，收起右侧预览。
    closeViewer();
    // v0.9.3 测试期修复22：同时显式收起会话侧栏（产物中心等 sidebar-panel
    // 形态）——用户实测 A 会话 HTML 预览后点「新对话」，右半空白占位
    //（openId 未清；插件自治收起链在组件测试中为绿，实机仍复现，改为
    // 壳层确定性收起，与 closeViewer 同语义）。
    // v0.10.0 装包后第三轮反馈：右侧栏是公共的——只收会话插件的住户；指挥台在「会话」
    // 页签里挂的会话页点「新对话」时，「需要你处理」那一栏是指挥台的，不动。
    {
      const openId = getSessionSidebarState().openId;
      if (openId !== null && listSessionPlugins().some((p) => p.id === openId)) closeSessionSidebar();
    }

    setSelectedSession("new");
    selectedSessionRef.current = "new";
    setSessionMessages([]);
    // 走查修复轮 F1：点「新对话」就是不等在读的那条首屏了（消息已手动清空，语义一致）——
    // 加载态就地复位。不清的话它一直挂着：新会话发出第一句、选中态落到新会话号上，
    // 画面按「选中了且在读」画骨架，把整段回答盖到回合结束。
    clearMessagesLoading();
    // v0.10.0 需求6-A：新对话从「默认」起步——上一个新对话页上选过但没发出去的档位不留着。
    void resetThinkingLevelToDefault();

    requestAnimationFrame(() => {
      chatInputRef.current?.focus();
    });
  };

  // 点项目标签「凭记忆挑的会话」已经不在这个项目里了：进新对话（标签条里那条记录由应用层清掉）。
  useRememberedNavigation({
    target: navigateToSession ?? null,
    remembered: navigateToSessionRemembered === true,
    listIsCurrent: sessionListIsCurrent,
    sessions,
    optimisticSessions,
    selectedSessionRef,
    onGone: (sessionId) => {
      void handleNewSession();
      onRememberedSessionGone?.(sessionId);
    },
  });

  const handleResumeSession = async (sessionId: string) => {
    setLoadingSessionId(sessionId);
    try {
      const existing = await invokeCommand<{ pid: number; project_path: string; started_at: string } | null>(
        "find_session_terminal", { sessionId }
      );
      if (existing) {
        try {
          await invokeCommand<boolean>("focus_session_terminal", { sessionId });
        } catch (err) {
          devLog("ipc", "Failed to focus session terminal:", err);
        }
        setLoadingSessionId(null);
        return;
      }
      const session = sessions?.find(s => s.id === sessionId);
      const cwd = session?.project_path || currentProject?.path;
      if (!cwd) return;
      const pid = await invokeCommand<number>("open_in_terminal", {
        agentId: activeId ?? "",
        projectPath: cwd,
        resumeSessionId: sessionId,
      });
      await invokeCommand("register_terminal_session", {
        sessionId, pid, projectPath: cwd,
        agentId: activeId ?? "",
      });
    } catch (err) {
      devLog("session", "Failed to resume session:", err);
    } finally {
      setLoadingSessionId(null);
    }
  };

  /**
   * 删一条会话，连同它的联动清理。单个删除和批量删除共用这一条路（v0.10.1 需求11）；
   * 确认框由调用方先问过，这里不问。失败时抛出后端给的那句话。
   */
  const deleteSessionCore = useCallback(async (sessionId: string) => {
    if (!activeId || !projectId) return;
    await invokeCommand("delete_agent_session", {
      agentId: activeId,
      sessionId,
      encodedName: projectId,
    });
    // v0.9.8 评审修复轮 R2（S-14）：会话没了，流存储里它的别名、连接记忆、
    // 进程世代、阶段一并清掉（流 drop 时这些是保留的——那是给迟到的终结者
    // 找键用的；会话删除才是它们的终点）。
    streamStore.forgetSession(sessionId);
    // 会话没了，它的未读条目一并清掉（未读存储只增不减的话会一直留着）。
    clearUnread(sessionId);
    // 按会话键记的其余状态同样清掉（二轮评审 R3 P2-6）：位置记忆与访问记录在本次运行期
    // 一直活着、滚动系统里的位置样本、消息缓存——会话 id 不会串到别的会话上，只是只增不减。
    scrollMemory.current.delete(sessionId);
    visitedSessions.current.delete(sessionId);
    forgetScrollPosition(sessionId);
    deleteCachedSessionMessages(sessionId);
    steerCoordinator.forgetSession(sessionId);
    setOptimisticSessions(prev => prev.filter(s => s.id !== sessionId));
    if (selectedSession === sessionId) {
      void handleNewSession();
    }
  }, [activeId, projectId, selectedSession]);

  // v0.7.4 需求1 B4：删除常规会话（capability SESSION_DELETE 门控；入口在
  // 会话右键菜单）。删除当前打开的会话后自动新建空会话。
  const handleDeleteSession = useCallback(async (sessionId: string) => {
    if (!activeId || !projectId) return;
    const session = sessions?.find(s => s.id === sessionId);
    const name = sessionNames?.[sessionId] || session?.display_name || sessionId.slice(0, 8);
    const confirmed = await confirmDialog({
      title: t("sessions.deleteTitle"),
      description: t("sessions.deleteConfirm", { name }),
      variant: "destructive",
    });
    if (!confirmed) return;
    try {
      await deleteSessionCore(sessionId);
      setListRefreshKey(k => k + 1);
    } catch (err) {
      devLog("session", "Failed to delete session:", err);
      await alertDialog({ title: t("sessions.sessionDeleteFailed", "删除会话失败"), description: userFacingError(err) });
    }
  }, [activeId, projectId, sessions, sessionNames, confirmDialog, alertDialog, t, deleteSessionCore]);

  /**
   * v0.10.1 需求11：批量删除会话。确认框写明数量；逐条走单个删除的同一条路，联动清理一样不少；
   * 哪几条没删掉如实告诉（删掉的那几条不回滚）。返回真删掉了哪些（点了取消就是空）。
   */
  const handleDeleteSessions = useCallback(async (sessionIds: string[]) => {
    if (!activeId || !projectId || sessionIds.length === 0) return { deleted: [] as string[] };
    const confirmed = await confirmDialog({
      title: t("sessions.deleteTitle"),
      description: t("sessions.deleteManyConfirm", "将删除这 {{count}} 个会话，删除后找不回来。", { count: sessionIds.length }),
      variant: "destructive",
    });
    if (!confirmed) return { deleted: [] as string[] };
    const deleted: string[] = [];
    const failed: string[] = [];
    for (const sessionId of sessionIds) {
      try {
        await deleteSessionCore(sessionId);
        deleted.push(sessionId);
      } catch (err) {
        devLog("session", "Failed to delete session:", err);
        failed.push(sessionId);
      }
    }
    if (deleted.length > 0) setListRefreshKey(k => k + 1);
    if (failed.length > 0) {
      await alertDialog({
        title: t("sessions.sessionDeleteFailed", "删除会话失败"),
        description: t("sessions.deleteManyFailed", "有 {{count}} 个会话没删掉，其余的已经删除。", { count: failed.length }),
      });
    }
    return { deleted };
  }, [activeId, projectId, confirmDialog, alertDialog, t, deleteSessionCore]);

  /**
   * v0.10.1 需求11：归档 / 取消归档一批会话。只是清单上的一个标记（在档案库里），会话本身不动。
   * 返回这次改了几条；出了错告诉人、回 0。
   */
  const handleArchiveSessions = useCallback(async (sessionIds: string[], archived: boolean) => {
    try {
      const changed = await invokeCommand<number>("archive_set_sessions", { sessionIds, archived });
      if (changed > 0) setListRefreshKey(k => k + 1);
      return changed;
    } catch (err) {
      devLog("session", "Failed to archive sessions:", err);
      await alertDialog({ title: t("sessions.archiveFailed", "归档失败"), description: userFacingError(err) });
      return 0;
    }
  }, [alertDialog, t]);

  // v0.9.7 需求3 C1：描述需求创建插件——App 层已切 jishu agent 与会话页；
  // 此处按 key 开新会话并预填创作指令（草稿态可改；延迟一拍等新会话输入
  // 框挂载；重复 key 不重复预填）。需求9 #8：①restoreTexts 追加改 setText
  // 替换（第二次点创建时 localStorage 旧草稿+新预填会累积两份）；②消费后
  // 回调清 App 态（chat/manage 互斥渲染致 ChatPage 重挂、防重 ref 归零，
  // App 态不清则重挂重预填并掀掉当前会话）。
  const pluginCreateLaunchRef = useRef(0);
  useEffect(() => {
    if (!pluginCreateLaunch || pluginCreateLaunch.key === pluginCreateLaunchRef.current) return;
    pluginCreateLaunchRef.current = pluginCreateLaunch.key;
    void handleNewSession();
    const prefill = t("chat.pluginCreatePrefill", {
      defaultValue:
        "我想创建一个插件：{{text}}\n请先阅读 jishu-plugin-authoring 技能，与我确认关键设计点后开始实现。",
      text: pluginCreateLaunch.text,
    });
    window.setTimeout(() => {
      chatInputRef.current?.setText(prefill);
      chatInputRef.current?.focus();
    }, 200);
    onPluginCreateLaunchConsumed?.();
  }, [pluginCreateLaunch, handleNewSession, t, onPluginCreateLaunchConsumed]);

  // v0.8.0 需求5：刷新会话（右键菜单与会话头部按钮统一入口，作用于指定
  // 会话）。反馈三层：refreshingSessionId 驱动头部按钮/被刷新行的旋转动画、
  // 最短 400ms 呈现（快于视觉阈值时不再“无感”）、失败经 alertDialog 弹窗。
  const [refreshingSessionId, setRefreshingSessionId] = useState<string | null>(null);
  const handleRefreshSession = useCallback(async (sessionId: string) => {
    if (!sessionId || sessionId === "new" || !projectId || !activeId) return;
    if (refreshingSessionId === sessionId) return;
    // 与头部按钮的禁用条件同源：会话存在流式状态（本轮未收尾）时拒绝重载，
    // 否则 JSONL 半截内容会与直播气泡重叠（重复行）。此处给出弹窗反馈而非
    // 静默返回——菜单点击必须可感知。
    if (streamStore.hasState(sessionId)) {
      void alertDialog({
        title: t("sessions.refreshBlockedTitle", "暂时无法刷新"),
        description: t("sessions.refreshDisabledWhileStreaming"),
      });
      return;
    }
    setRefreshingSessionId(sessionId);
    const startedAt = Date.now();
    try {
      const [msgs] = await Promise.all([
        invokeCommand<Message[]>("get_session_messages", {
          agentId: activeId,
          sessionId,
          encodedName: projectId,
        }),
        // 最短呈现 400ms：保证旋转/高亮反馈可被肉眼捕捉。
        new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, 400 - (Date.now() - startedAt)))),
      ]);
      const visibleMessages = filterInvisibleUserMessages(msgs);
      setCachedSessionMessages(sessionId, visibleMessages);
      if (selectedSessionRef.current === sessionId) {
        setSessionMessages(visibleMessages);
      }
      // 同时刷新这一行——非选中会话刷新时这一行的变化即点击反馈的一部分。
      // v0.10.2 需求10：行级补丁替换整表重拉——刷新一行从此真正只刷一行：只换这一行的消息，别的行不重拉、不重画。
      // 最后活跃时间不动：它决定这一行排在哪个分区，而刷新不是一次对话——写成「现在」，旧会话刷新一下就挪进「今天」。
      patchSessionRow(sessionId, { messages: visibleMessages });
    } catch (e) {
      devLog("session", "refresh_session（刷新会话）failed:", e);
      void alertDialog({
        title: t("sessions.refreshFailedTitle", "刷新会话失败"),
        description: userFacingError(e),
      });
    } finally {
      setRefreshingSessionId(null);
    }
  }, [refreshingSessionId, projectId, activeId, alertDialog, t, patchSessionRow]);

  const handleFloatSession = useCallback((sessionId: string) => {
    const name = sessionNames?.[sessionId]
      || sessions?.find(s => s.id === sessionId)?.display_name
      || sessionId.slice(0, 8);
    openFloatingSession(sessionId, name, activeId || "", currentProject?.encoded_name || "", active?.display_name);
  }, [sessionNames, sessions, activeId, active, currentProject]);

  // v0.10.3 需求6：会话头新加的文件夹钮——用系统的文件管理器打开会话实际所在
  // （或当前项目）的目录。不在项目目录里的会话按它实际所在的目录打开（确认32）；
  // 失败弹窗说清楚（和刷新会话的失败反馈同款），不静默。
  const openProjectDir = useCallback(async (dir: string) => {
    try {
      await invokeCommand<void>("open_with_default_app", { path: dir });
      devLog("session", "会话头打开项目目录", { dir });
    } catch (err) {
      devLog("session", "打开项目目录失败:", err);
      void alertDialog({
        title: t("sessions.openProjectDirFailedTitle", "打开目录失败"),
        description: userFacingError(err),
      });
    }
  }, [alertDialog, t]);

  // v0.9.2 测试期修复：离开会话页（切管理页等，chat-page 卸载）时收起会话
  // 侧栏。面板本体由 chat-page 承载随卸载消失，但顶开 margin 在 app 层
  //（ViewerPushRow 读 session-sidebar 壳层状态）——不收起则管理页布局被
  // 压去一半、原侧栏位置空白（用户实测）。会话侧栏是会话区语义，随宿主
  // 页面生命周期收起，不做跨页面残留。
  // v0.10.0 装包后第三轮反馈：右侧栏成了公共的，收尾挪到 SessionSidebarLayer 自己身上——
  // 它最清楚自己能画哪些住户；离开时只有住户再没人能画才收（指挥台在「会话」页签里
  // 也挂着一个会话页实例，切回看板时看板自己能画的插件要留着）。

  // v0.9.2 测试期（插件机制）：agent 工具事件 → 内核信号管线。preview_html
  // 等工具经 hub_invoke 校验后广播 session-plugin-preview；内核转发为
  // file-preview-request 信号（严格走信号总线），插件（产物中心）经
  // event-hook 消费并自行决定拉起面板——内核不感知具体插件。
  useEffect(() => {
    const unlisten = listen<{ file?: string; url?: string; session_id?: string }>("session-plugin-preview", (event) => {
      // v0.9.3 测试期：url 模式（前端 dev server 预览，如 http://localhost:5173）
      // 优先于 file——产物中心按 http 前缀分流为 iframe 直连。
      const target = event.payload?.url ?? event.payload?.file;
      if (typeof target === "string" && target) {
        emitSessionSignal({
          type: "file-preview-request",
          file: target,
          sessionId: event.payload?.session_id ?? undefined,
        });
      }
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  // v0.9.2 需求1：已启用会话插件集合（plugins-changed 热刷新）。
  const enabledSessionPlugins = useEnabledSessionPlugins();

  // v0.9.2 底座增强：当前会话消息的完整块投影（工具调用/思考/交互/分隔线
  // 均可见——统计/阅读/导出类插件的数据面）。映射本体在 view-model 的
  // buildPluginMessages（评审·域外发现 3：notice 块不投影成空文本块）。
  const ctxMessages = useMemo<PluginMessage[]>(
    () => buildPluginMessages(handoff.fullMessages),
    [handoff.fullMessages],
  );

  // v0.9.2 底座增强：流式状态投影（阅读模式/实时监控类插件消费）。
  const ctxStreamState = useMemo(() => {
    if (!currentStream) return null;
    return {
      isStreaming: currentStream.isStreaming,
      text: currentStream.text ?? "",
      // v0.9.1 需求14 + v0.10.1 需求1 C-6：状态点的悬停提示 = 重试 第几次 · 原因分类 · 多久后重试（拼法在 retryDotState）
      retry: currentStream.autoRetry ? retryDotState(currentStream.autoRetry, t) : null,
      error: currentStream.error || null,
      steerTexts: currentStream.steerTexts ?? [],
    };
    // t 也在依赖里：换了界面语言，重试提示里的原因分类要跟着换
  }, [currentStream, t]);

  // v0.9.2 底座增强：会话元信息（agent/模型/思考档/上下文占用）。
  const ctxSessionMeta = useMemo(
    () => ({
      agentId: chatAgentId,
      agentName: chatAgent?.display_name ?? null,
      model: activeModelValue ?? null,
      thinkingLevel: thinkingLevelValue,
      contextUsed: (() => {
        const u = getSessionUsage(selectedSession ?? "");
        return u?.inputTokens != null && u?.outputTokens != null
          ? u.inputTokens + u.outputTokens
          : null;
      })(),
      contextTotal: getSessionUsage(selectedSession ?? "")?.contextWindowTotal ?? null,
      // v0.9.2 测试期：插件解析 tool_use 相对路径用（html-preview 会话产物）。
      projectPath: currentProject?.path ?? null,
      // 插件按编码名跨会话读取（get_session_messages 的 encodedName 键）。
      projectEncodedName: currentProject?.encoded_name ?? null,
      // v0.10.2 需求13 评审修复 D26：会话有原始记录文件（按当前智能体能力位推导，
      // session_record_location 口子）——「导出会话文件」「打开会话原始目录」按它显隐。
      hasSessionRecordFile: capabilities?.has("SESSION_RECORD_FILE") ?? false,
    }),
    [chatAgentId, chatAgent, activeModelValue, thinkingLevelValue, selectedSession, currentProject, capabilities],
  );

  // v0.9.2 底座增强：消息搜索（搜索插件消费）。
  const searchMessages = useCallback(
    (query: string): PluginSearchMatch[] => {
      if (!query.trim()) return [];
      const matches: PluginSearchMatch[] = [];
      const q = query.toLowerCase();
      ctxMessages.forEach((msg, mi) => {
        msg.blocks.forEach((block, bi) => {
          const text =
            block.type === "text"
              ? block.text ?? ""
              : block.type === "tool_use"
                ? block.text ?? ""
                : "";
          const idx = text.toLowerCase().indexOf(q);
          if (idx >= 0) {
            matches.push({
              messageIndex: mi,
              blockIndex: bi,
              excerpt: text.slice(Math.max(0, idx - 20), idx + q.length + 40),
            });
          }
        });
      });
      return matches;
    },
    [ctxMessages],
  );

  // v0.9.2 底座增强：滚动到指定消息（搜索跳转）。消息按行分组渲染
  //（assistant 组多消息一行），data-message-index 记录行首消息下标，
  // 查找时取「行首 ≤ 目标 index 的最后一行」。
  const scrollToMessage = useCallback((messageIndex: number) => {
    const el = messageAreaRef.current;
    if (!el) return;
    const rows = Array.from(
      el.querySelectorAll<HTMLElement>('[data-turn-scope="main"] [data-message-index]'),
    );
    let best: HTMLElement | null = null;
    for (const row of rows) {
      const idx = Number(row.dataset.messageIndex);
      if (Number.isNaN(idx)) continue;
      if (idx <= messageIndex) {
        best = row;
      } else {
        break;
      }
    }
    if (best) {
      best.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, []);

  // v0.9.2 底座增强：插入文本到输入框（Prompt 模板/引导指令类插件消费）。
  const insertToComposer = useCallback((text: string) => {
    chatInputRef.current?.restoreTexts([text]);
    chatInputRef.current?.focus();
  }, []);

  // v0.9.3 需求3（P1-3）：会话内核数据枢纽——ctx.subscribe 各数据面的真订阅
  // 宿主（监听器集合 + 最新快照）。hub 生命周期 = 页面实例（useRef 惰性建），
  // ctx 重建只重放快照，订阅不丢；数据变更经下方 publish effects 逐个回调。
  // v0.9.3 需求10 A4：审批/交互队列剥离为 hook（纯搬迁；审批面经数据枢纽
  // 发布为插件可消费能力）。置于 ctx 构造前——projection 进 seed。
  const {
    pendingApprovals,
    setPendingApprovals,
    pendingInteractions,
    setPendingInteractions,
    approvalResolving,
    activeApproval,
    approvalDescKey,
    activeInteraction,
    handleInteractionSubmit,
    resolveActiveApproval,
  } = useChatApprovals({ selectedSession, handleMessageSent, activeIdRef, projectPathRef });
  // 审批面投影 + 发布（插件消费：审批中心类组合插件）。
  const approvalProjection = useMemo(
    () =>
      pendingApprovals.map((a) => ({
        sessionId: a.sessionId,
        requestId: a.requestId,
        kind: a.approvalKind ?? "",
      })),
    [pendingApprovals],
  );

  // v0.10.1 需求1 C-8：哪个会话里有几件事等用户回答——登记给会话列表的行首灯、项目标签的
  // 状态灯、会话头的标记、指挥台左栏「会话工作区」入口的角标（见 session-waiting；页面卸载时自动撤掉）。
  const waitingMap = useMemo(
    () => waitingFromQueues(pendingApprovals, pendingInteractions),
    [pendingApprovals, pendingInteractions],
  );
  usePublishSessionWaiting(waitingMap);

  const dataHubRef = useRef<SessionDataHub | null>(null);
  if (!dataHubRef.current) dataHubRef.current = new SessionDataHub();
  const dataHub = dataHubRef.current;

  // 会话内核上下文——插件的唯一取数/命令入口。
  useEffect(() => {
    dataHub.publishApprovals(approvalProjection);
  }, [approvalProjection, dataHub]);

  const sessionKernelCtx = useMemo<SessionKernelContext>(
    () => {
      // ctx 构造即 seed：晚订阅者回放到的永远是当前值；seed 不通知既有
      // 订阅者（通知职责归下方 publish effects，避免 ctx 重建引发重复回调）。
      dataHub.seed({
        messages: ctxMessages,
        streamState: ctxStreamState,
        sessionMeta: ctxSessionMeta,
        turns: turnSummaries,
        approvals: approvalProjection,
      });
      return {
      approvals: approvalProjection,
      turns: turnSummaries,
      activeTurnIndex,
      scrollToTurn: handleJumpToTurn,
      searchMessages,
      scrollToMessage,
      insertToComposer,
      // 经 ref 调最新的打开函数：这份命令面是按清单记忆的，直接拿函数会停在记忆那一刻的闭包
      switchSession: (id: string) => void handleSelectSessionRef.current(id),
      openFileViewer: (path: string) => openViewer({ kind: "file", path }),
      // v0.9.2 测试期：插件展开自己面板的命令（event-hook 收到信号拉起面板，
      // 如 file-preview-request）；经 shell 的激活性落点，由宿主按形态生效。
      // v0.10.3 需求13 批次04：opts.target 透传（双挂载插件显式开侧栏挂载）。
      openPanel: (pluginId: string, opts?: { target?: "sidebar" }) =>
        requestPanelActivation(pluginId, opts?.target),
      closePanel: (opts?: { target?: "sidebar" }) => requestPanelClose(opts?.target),
      // v0.9.3 需求8：压缩命令面（上下文水位环插件消费——自内置渲染迁出）。
      compactSession: () => void handleCompactSession(),
      isCompacting: compacting,
      capabilities: { compact: supportsCompact },
      autoCompaction: autoCompactionPref ?? null,
      setAutoCompaction: (enabled) => void handleAutoCompactionChange(enabled),
      confirmDialog: (opts) => confirmDialog(opts),
      // v0.10.2 需求13：插件动作的用户可见失败反馈（静默吞错 = 「点了没反应」）。
      alertDialog: (opts) => void alertDialog(opts),
      // v0.9.4 需求12：插件底座日志能力（dev 日志中心，plugin 类别）。
      devLog: (message, data) => devLog("plugin", message, data),
      sessionId: selectedSession && selectedSession !== NEW_SESSION_PLACEHOLDER ? selectedSession : null,
      sessionTitle:
        selectedSession && selectedSession !== NEW_SESSION_PLACEHOLDER
          ? sessions?.find((item) => item.id === selectedSession)?.display_name ?? null
          : null,
      messages: ctxMessages,
      streamState: ctxStreamState,
      sessionMeta: ctxSessionMeta,
      // v0.9.3 需求3（P1-3）：真订阅——四个数据面经 SessionDataHub（注册即回放
      // 快照，数据变更 publish 逐个回调，退订真实移除）；events 通道复用信号
      // 总线（本就是真订阅）。v0.9.2 的「cb 调一次返回 no-op」假订阅删除。
      // ── hub 级能力（二十三轮用户裁决）：跨会话/全局只读面 + openUrl ──
      // 第四轮评审修复轮：实现外移 plugins/hub-capabilities（god-component
      // 瘦身 + 可单测）——P1 turnCount 复用 buildSessionRows、sendMessage 经
      // projectPathRef 读取器修 stale currentProject 闭包，均在外移模块内修。
      hub: buildHubCapabilities({
        currentSessionId: selectedSession,
        projectEncodedName: ctxSessionMeta.projectEncodedName,
        getProjectPath: () => projectPathRef.current ?? "",
      }),
      // v0.9.3 需求3（P1-3）：真订阅——四个数据面经 SessionDataHub（注册即回放
      // 快照，数据变更 publish 逐个回调，退订真实移除）；events 通道复用信号
      // 总线（本就是真订阅）。v0.9.2 的「cb 调一次返回 no-op」假订阅删除。
      subscribe: {
        messages: (cb) => dataHub.subscribeMessages(cb),
        streamState: (cb) => dataHub.subscribeStreamState(cb),
        sessionMeta: (cb) => dataHub.subscribeSessionMeta(cb),
        turns: (cb) => dataHub.subscribeTurns(cb),
        approvals: (cb) => dataHub.subscribeApprovals(cb),
        events: (cb) => subscribeSessionSignals(cb),
      },
      resolveSessionInfo: (sessionId: string) => {
        const session = sessions?.find((item) => item.id === sessionId);
        if (session) {
          return {
            title: sessionNames?.[sessionId] || session.display_name || sessionId.slice(0, 12),
            kind: "session",
          };
        }
        return null;
      },
      };
    },
    [turnSummaries, activeTurnIndex, handleJumpToTurn, selectedSession, sessions, ctxMessages, ctxStreamState, ctxSessionMeta, searchMessages, scrollToMessage, insertToComposer, sessionNames, confirmDialog, alertDialog, openViewer, dataHub],
  );

  // v0.10.3 需求6：头部动作收进「…」菜单第二组——可见的插件头部动作映成菜单项；
  // 确认框节点随 hook 返回，挂在会话头里（菜单关了也要在：菜单项先关菜单再弹确认）。
  const pluginMenu = useSessionPluginMenuItems(sessionKernelCtx, enabledSessionPlugins);

  // v0.9.3 需求3：数据面变更 → 枢纽 publish（订阅者逐个回调）。
  useEffect(() => {
    dataHub.publishMessages(ctxMessages);
  }, [dataHub, ctxMessages]);
  useEffect(() => {
    dataHub.publishStreamState(ctxStreamState);
  }, [dataHub, ctxStreamState]);
  useEffect(() => {
    dataHub.publishSessionMeta(ctxSessionMeta);
  }, [dataHub, ctxSessionMeta]);
  useEffect(() => {
    dataHub.publishTurns(turnSummaries);
  }, [dataHub, turnSummaries]);

  /** 5f：/plugin <id>——共享实现（plugin-quick-run，命令面板 5e 同源）。 */
  const handleBeforeSend = useCallback(async (message: string) => {
    // 5f：/plugin <id> 本地命令（面板展开/默认动作）——不发给 agent。
    const pluginMatch = /^\/plugin\s+(\S+)\s*$/.exec(message.trim());
    if (pluginMatch) {
      const fired = await runPluginQuickAction(pluginMatch[1], selectedSession);
      if (!fired) {
        devLog("plugin", `[slash] /plugin ${pluginMatch[1]} 未命中可触发的插件或动作`);
      }
      return true;
    }
    // v0.10.3 需求2 批次07（c）：发话前对账（见 reconcileBeforeSend）。按 ref 读当前会话（这个钩子的依赖是空的）。
    await reconcileBeforeSend(selectedSessionRef.current === "new" ? null : selectedSessionRef.current);
    // 其余消息正常发送。
    return false;
  }, [reconcileBeforeSend]);

  // Stream listener (mount-only). Each chunk is routed into the per-session
  // store entry via streamStore.push, regardless of which session is currently
  // selected — that's what makes parallel streaming work.
  // v0.9.3 需求10 / M1①：agent-event 管线迁 kernel/event-pipeline（见模块头），
  // 壳层只组装依赖并挂载（mount-only，refs/setters——与原 effect 同语义）。
  useEffect(
    () =>
      startAgentEventPipeline({
        activeIdRef,
        chatInputRef,
        isAwayFromBottomRef,
        lastRealSessionIdRef,
        messageAreaRef,
        newSessionStreamIdsRef,
        pendingReplyStartedAtRef,
        abortLocalCommitRef,
        projectIdRef,
        projectPathRef,
        refetchSessionsRef,
        selectedSessionRef,
        sessionsRef,
        stagedApiRef,
        deliverStagedRef,
        supportsSteerRef,
        syncSessionListMessagesRef,
        runStagedCompactionRef,
        takeCompactionRequest: compaction.takeCompactionRequest,
        reconcileBeforeSendRef,
        visitedSessions,
        setLiveThinkingLevel,
        setOptimisticSessions,
        setPendingApprovals,
        setPendingInteractions,
        setSelectedSession,
        setSessionMessages,
        canGenerateSessionTitle,
        refreshSessionUsage,
        t,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Derive display name for the current session
  const displayName = selectedSession
    ? (sessionNames?.[selectedSession] || sessions?.find(s => s.id === selectedSession)?.display_name || optimisticSessions.find(s => s.id === selectedSession)?.display_name || selectedSession.slice(0, 8))
    : "";
  const projectDisplayName = resolveProjectDisplayName(currentProject, currentProjectMeta, t);
  const projectPath = currentProject?.path ?? "";
  // 模型选择：常规用聊天那一套（当前值 / 选择都写回智能体的全局设置）；发起适配给了就只用它的——选的模型是
  // 这一次发起的参数，不回写全局（v0.10.0 需求2 装包后第八轮反馈第 3 条）。
  const pickerOptions = startAdapter ? startAdapter.model.options : modelOptions;
  const pickerValue = startAdapter ? startAdapter.model.value : activeModelValue;
  const pickModel = startAdapter ? startAdapter.model.select : modelPicker.select;
  const labelForModel = startAdapter
    ? (value: string) => pickerOptions.find((o) => o.value === value)?.label ?? value
    : modelPicker.labelFor;
  const activeModelLabel = pickerValue
    ? labelForModel(pickerValue)
    : (t("sessions.activeModel") || "Pick model");
  // 模型那个位置该画什么。发起页的清单由发起表单喂，没内容时写它给的那句话；常规按「清单 + 读的状态」定。
  const modelControl = startAdapter
    ? pickerOptions.length > 0
      ? "menu"
      : "start-empty"
    : modelControlStateOf(pickerOptions, modelPicker.status);
  // 会话头右上角写哪个模型：这个会话回复过就写正在回答 / 最近回答用的那个；还一条回复都没有（新会话）
  // 才写输入框此刻选的——那正是下一条回复会用的。第三方智能体没有模型清单时不显示。
  const headerModelLabel =
    modelControl === "menu" ? (replyModelLabel(replyModel, labelForModel) ?? (pickerValue ? activeModelLabel : null)) : null;
  // 模型选择器+水位圆环（v0.7.3 需求2 收尾）：移至发送按钮左侧同一行（trailingControls）。
  const modelTrailingControls = (
    supportsModelPicker ? (
        // v0.8.0 需求4 补充：min-w-0 + flex-wrap（去 shrink-0）——聊天区被
        // 预览顶窄时模型名/思考档/水位环在右侧组内折行，而不是向左溢出
        // 盖住同一行左侧的控件（重叠缺陷修复）。
        <span ref={modelMenuRef} className="relative inline-flex min-w-0 flex-wrap items-center justify-end gap-1.5">
          {/* v0.8.0 需求4 补充（用户定序）：水位圆环 | 模型 | 思考强度——
              模型居中，圆环在其左（未对话/无用量数据时不渲染），思考档在其右。
              行宽 <560px 时模型名与思考档标签切换为图标（@container 由
              ChatInput 底部行声明，作用于整组）。
              v0.9.3 需求8：水位环迁移为 session.context-ring 插件（composer-
              trailing 挂载点，插件页可停用）。 */}
          <SessionComposerTrailing ctx={sessionKernelCtx} />
          {/* 清单没内容时有三种来历，长得不能一样（v0.10.1 需求1 A2-3）：还在读 / 没读出来 / 确实一个都没配。
              以前只看「清单空不空」，新挂一页、后端还没回的那一小会儿先画成橙色的「前往配置」，读完才换掉。 */}
          {modelControl === "menu" ? (
            <ModelPickerMenu
              options={pickerOptions}
              value={pickerValue}
              label={activeModelLabel}
              ariaLabel={t("sessions.activeModel") || "Active model"}
              open={modelMenuOpen}
              onOpenChange={setModelMenuOpen}
              onSelect={(value) => {
                void pickModel(value);
              }}
            />
          ) : startAdapter ? (
            /* 发起页没有一个模型可选：写一句外面给的话（常规那颗「前往配置」钮在指挥台里没有可去的地方）。 */
            <span
              className="inline-flex h-7 items-center px-2 text-xs text-muted-foreground"
              title={startAdapter.model.emptyText ?? undefined}
              data-start-composer-model-empty=""
            >
              {startAdapter.model.emptyText ?? ""}
            </span>
          ) : modelControl === "configure" ? (
            /* v0.9.2 需求10：「确实一个模型都没配」才画它——点击直达管理页模型设置并定位当前会话智能体（App 层切 manageAgent）。 */
            <button
              type="button"
              onClick={() => onNavigateAgentModels?.()}
              title={t("sessions.modelNotConfigured")}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-l3 bg-fill px-2 text-xs text-(--state-warn-ink) transition-fast hover:bg-fill-hover"
            >
              <Cpu className="h-3 w-3" />
              {t("sessions.goModelConfig")}
            </button>
          ) : (
            /* 还在读：灰着的占位，和模型菜单钮一样高，读完换成它。没读出来：同一副样子，但能点着重读。 */
            <button
              type="button"
              data-model-pending=""
              data-model-pending-state={modelControl}
              disabled={modelControl !== "failed"}
              onClick={modelControl === "failed" ? () => void modelPicker.refresh() : undefined}
              title={modelControl === "failed" ? t("sessions.modelLoadFailed") : undefined}
              className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground/60 transition-fast enabled:hover:bg-hover enabled:hover:text-foreground"
            >
              <Cpu className="h-3 w-3" />
              {t("sessions.activeModel")}
            </button>
          )}
          {/* 思考强度居模型右侧（v0.8.0 需求4 补充用户定序）。发起页也画：候选跟分派模型走，
              选的随这次发起带给主智能体的新会话（见 use-thinking-level 的交接说明）。
              发起以后、会话还没建出来这一小会儿不画：这时再选，选的会记给这家智能体「下一个新会话」，
              和正在建的那一条对不上。 */}
          {!launchPending && (
            <ThinkingLevelSelect
              levels={startAdapter ? startComposerThinkingLevels(pickerOptions, pickerValue) : modelPicker.thinkingLevels}
              value={thinkingLevelValue}
              onChange={(level) => void handleThinkingLevelChange(level)}
            />
          )}
        </span>
      ) : null
  );

  // 新会话那一屏输入框下面的一行：发起适配给了就用它的（指挥台的发起页：项目范围 + 分派者），常规是项目路径 + 智能体。
  // 项目这一组为什么用 ComposerFooterItem（宽度上限加在组上）：见 composer-context-footer.tsx（需求10）。
  const startComposerFooter = startAdapter ? (
    startAdapter.footer
  ) : currentProject ? (
    <ComposerContextFooter>
      {projectPath && (
        <ComposerFooterItem
          item="project"
          icon={<FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--icon-folder)]" />}
          label={projectPath}
          labelTitle={`${t("sessions.projectPath")}: ${projectPath}`}
          // 单个左右堆叠箭头图标：进入项目管理页（切换项目）
          trigger={
            <button
              type="button"
              onClick={onSwitchProject}
              title={t("sessions.switchProject")}
              className={COMPOSER_FOOTER_TRIGGER_CLASS}
            >
              <ArrowLeftRight className="h-3.5 w-3.5" />
            </button>
          }
        />
      )}
      {!supportsModelPicker && (
        /* v0.9.3 需求8：水位环迁移为 session.context-ring 插件（无模型行位点）。 */
        <SessionComposerTrailing ctx={sessionKernelCtx} />
      )}
      {/* v0.7.0 需求一：原静态智能体展示位改为可切换（AgentSwitcher 受控）。
          新会话可切换（切换 = 新建会话）。外面包一层限宽：这一行不换行，名字太长时在这里省略。 */}
      <div className="min-w-0 max-w-[55%]">
        <AgentSwitcher value={activeId} onChange={setChatAgent} dropUp>
          {active && (
            <span className="truncate">{active.display_name}</span>
          )}
        </AgentSwitcher>
      </div>
    </ComposerContextFooter>
  ) : null;

  return (
    <BlockRenderersProvider enabled={enabledSessionPlugins}>
    <PluginSignalBridge enabled={enabledSessionPlugins} ctx={sessionKernelCtx} />
    <div className="flex h-full">
      {!hideSidebar && (
      <ChatSidebar
        currentProject={currentProject}
        projectDisplayName={projectDisplayName}
        projectId={projectId}
        sidebarCollapsed={sidebarCollapsed}
        setSidebarCollapsed={setSidebarCollapsed}
        searchQuery={searchQuery}
        setSearchQuery={setSearchQuery}
        showMessageSearchControls={showMessageSearchControls}
        messageSearchLabel={messageSearchLabel}
        messageSearchTotal={messageSearchTotal}
        requestMessageSearchNavigation={requestMessageSearchNavigation}
        searchResults={searchResults}
        displaySessions={displaySessions}
        // 清单第一次读到之前（刚挂上、切了项目）是「还没读到」：侧栏不画任何分区，不下「一个会话都没有」的结论
        // 清单「读到过、且是现在这个项目读回来的」才算到了（需求31 C1/R6）：换项目重读期间
        // （keepStale 手里挂的还是上一个项目的清单）侧栏回到行骨架，不留旧清单——组头与行永远同一项目，
        // 「beta 的组头配 alpha 的行」那种错数据帧不再出现。需求5 的「消息缓存不清」不动：只改侧栏这一处判定。
        sessionsLoaded={sessionListIsCurrent}
        sessionNames={sessionNames}
        selectedSession={selectedSession}
        streamingSessionIds={streamingSessionIds}
        refreshingSessionId={refreshingSessionId}
        // v0.10.1 需求11：换了项目或智能体就退出多选
        selectionScope={`${projectId ?? ""}:${activeId ?? ""}`}
        canForkSession={Boolean(capabilities?.has("SESSION_FORK"))}
        canDeleteSession={Boolean(capabilities?.has("SESSION_DELETE"))}
        forking={forking}
        onLaunchMenuPlugin={(prompt) => {
          void handleNewSession();
          window.setTimeout(() => {
            chatInputRef.current?.restoreTexts([prompt]);
            chatInputRef.current?.focus();
          }, 200);
        }}
        handleNewSession={handleNewSession}
        handleRefresh={handleRefresh}
        onOpenCommandCenter={onOpenCommandCenter}
        handleSelectSession={handleSelectSession}
        onEnterSession={handleEnterSession}
        handleFloatSession={handleFloatSession}
        handleResumeSession={handleResumeSession}
        handleForkSession={handleForkSession}
        handleDeleteSession={handleDeleteSession}
        handleDeleteSessions={handleDeleteSessions}
        onArchiveSessions={handleArchiveSessions}
        handleRefreshSession={handleRefreshSession}
        setRenameOpen={setRenameOpen}
      />
      )}

      {/* Right: Chat area。`data-chat-column`：会话区域（消息 + 输入框）的边界——输入框上方方案胶囊的面板按它定高度的上限。
          `data-session-dock-scope`：停靠面板让位范围标记（面板层找这个标记把停靠占宽写上来）——声明在消息列与输入框列的
          共同祖先上，两列读同一份让位宽度才同宽对齐（消息滚动容器消费它收 padding、输入框外壳消费它让 margin）。 */}
      <div className="relative flex-1 flex flex-col min-w-0 bg-background" data-chat-column="" data-session-dock-scope="">
        {/* v0.9.2 需求1 P4 + v0.9.4 需求7 测试期（用户裁决）：贴边挂件宿主
            定位于「标题以下会话区」（top 避开标题栏、上下留固定间隔）——
            导航条在该区间居中，不顶格。 */}
        <div className="absolute left-0 top-24 bottom-10 w-6 pointer-events-none">
          <SessionRailSlot ctx={sessionKernelCtx} />
        </div>
        {/* 二十二轮：菜单页宿主——菜单挂载插件的独立页面。挂会话区顶层
            （无条件渲染，无选中会话也能开页——修前挂消息区导致空态点击
            无效）；absolute inset-0 覆盖整个会话区（页面自带页头）。 */}
        <MenuPageHost ctx={sessionKernelCtx} />
        {showStartComposer || startListSkeleton ? (
          // Start-composer view: the heading + centered ChatInput are rendered
          // in the unified ChatInput block below (kept in ONE React element
          // position across start-composer and active-session views so the
          // ChatInput instance — and its stagedMessagesBySession state — is
          // preserved across session switches). This branch collapses the
          // message area so the unified block can take flex-1 and center.
          // 需求31 A2：startListSkeleton（清单未到的等待期）同这一支的容器（新对话条），
          // 内容区里画的是发起屏骨架——清单到了同位置原位换真发起屏，只有内容填充。
          <>
            <div
              className="flex items-center justify-end px-5 h-[44px] border-b border-l1"
              style={{ background: "var(--color-layer-1)" }}
              data-session-new-bar=""
            >
              <SessionFolderButton dir={currentProject?.path ?? null} onOpen={(dir) => void openProjectDir(dir)} />
            </div>
            <div className="hidden" />
          </>
        ) : (
          <>
            {/* Session header。发起态排最前（v0.10.2 需求2 第 3 件）：发起那一次当前会话已切到直播编号，
                没有这一支挡着会先走「完整会话头」——标题变成直播编号、还冒出一排对还不存在的会话没有定义的按钮。 */}
            {launchPending ? (
              // 主智能体的会话还没建出来：标题栏先照会话页的样子画（任务名 + 智能体 + 模型）；悬浮、刷新、
              // 终端这些要有会话才有的按钮，等会话号到了随真正的会话头一起出来。
              <div className="px-5 h-[44px] flex items-center justify-between border-b border-l1" style={{ background: "var(--color-layer-1)" }} data-session-pending="">
                <span className="font-medium text-sm truncate min-w-0" data-session-title="">{launchPending.title}</span>
                <span className="flex shrink-0 items-center gap-1 pl-3">
                  {active?.display_name && <span className="text-xs text-muted-foreground truncate">{active.display_name}</span>}
                  {/* 主智能体的会话还没建出来、一条回复也没有：写发起时选的模型（下一条回复会用的那个）。 */}
                  <ActiveModelLabel label={modelControl === "menu" && pickerValue ? activeModelLabel : null} />
                  {/* v0.10.3 需求6：发起中就有文件夹入口——打开项目目录不要会话才有定义；
                      刷新 / 悬浮 / 插件动作等有会话才有的按钮，等会话号到了随真正的会话头一起出来。 */}
                  <SessionFolderButton dir={currentProject?.path ?? null} onOpen={(dir) => void openProjectDir(dir)} />
                </span>
              </div>
            ) : selectedSession && selectedSession !== NEW_SESSION_PLACEHOLDER ? (
              // v0.10.3 需求6：会话头收进 session-header 新件——右上角只留文件夹（新加）/ 打开终端 /
              // 重命名三个，刷新、悬浮窗口和插件头部动作收进跟在会话名后面的「…」菜单（两组、
              // 灰态写原因、点外或 Esc 收起）；短号同项目重复时自动加长（D1 甲）。身份区和分界线不动。
              <SessionHeaderBar
                title={handoff.title ?? displayName}
                sessionId={selectedSession}
                sessionIds={displaySessions.map((s) => s.id)}
                titleTrailing={
                  /* v0.10.1 需求1 C-8：这个会话里有事等你回答时，头上挂一枚标记，点一下定位到那张卡。 */
                  <SessionWaitingPill sessionId={selectedSession} onLocate={() => locateWaitingPanel()} />
                }
                identity={
                  <>
                    {/* v0.10.1 需求6：会话头的智能体处——点开直接选，在原会话上切到另一家智能体。 */}
                    <HandoffSwitcher
                      currentId={activeId ?? ""}
                      currentLabel={active?.display_name ?? ""}
                      candidates={handoff.candidates}
                      disabled={handoff.switchDisabled}
                      disabledHint={handoff.finishedSegmentView ? t("sessionHandoff.finishedSegmentHint") : t("sessionHandoff.busyHint")}
                      onSelect={(agentId) => void handoff.switchTo(agentId)}
                    />
                    {/* 会话头右上角：智能体旁只读地摆上正在回答的模型（要换去输入框的模型菜单；
                        换了没发出去，这里不变）；第三方智能体没有模型清单时不显示。 */}
                    <ActiveModelLabel label={headerModelLabel} />
                  </>
                }
                streaming={Boolean(currentStream)}
                refreshing={refreshingSessionId === selectedSession}
                terminalBusy={loadingSessionId === selectedSession}
                projectDir={displaySessions.find((s) => s.id === selectedSession)?.project_path || currentProject?.path || null}
                onRefresh={() => void handleRefreshSession(selectedSession)}
                onFloat={() => handleFloatSession(selectedSession)}
                onOpenTerminal={() => handleResumeSession(selectedSession)}
                onRename={() => setRenameOpen(true)}
                onOpenProjectDir={(dir) => void openProjectDir(dir)}
                pluginItems={pluginMenu.items}
                pluginConfirmNode={pluginMenu.confirmNode}
              />
            ) : sessionSkeletonVisible ? (
              // 需求27：会话正在打开（跳转在途 / 首屏消息在读）——头部画骨架条，不落到「新对话」
              // 头部（选中态还没到，真实会话名 / 智能体位等读到了随真实会话头一起出）。
              <SessionHeaderSkeleton />
            ) : (
              <div className="px-5 h-[44px] flex items-center justify-between border-b border-l1" style={{ background: "var(--color-layer-1)" }}>
                <span className="font-medium text-sm text-muted-foreground">{t("sessions.newChat")}</span>
                {/* v0.10.3 需求6 验收 8：还没开始对话的新对话页上文件夹入口在、能用；
                    「…」里没有能用的项（刷新 / 悬浮 / 插件动作都要有会话），不出现。 */}
                <SessionFolderButton dir={currentProject?.path ?? null} onOpen={(dir) => void openProjectDir(dir)} />
              </div>
            )}
              {/* Messages */}
              {/* isolate：让内容区自成一层叠放上下文——氛围光那一层（排在最前、所有内容后面）靠它压在
                  内容区自己的底色上面。v0.10.1 需求1 A4-3。 */}
              <div className="relative isolate flex-1 min-h-0">
                <AmbientLightLayer />
                {/* v0.9.2 需求1：停靠面板宿主（五槽位/浮动/快捷图标）——通用容器，
                    无已显示面板时零渲染。 */}
                <SessionPanelLayer ctx={sessionKernelCtx} />
                {/* v0.9.2 测试期：侧边栏面板宿主（sidebar-panel 挂载形态，挤压式
                    布局；与悬浮宿主平行，由能力中心统一调度）。 */}
                <SessionSidebarLayer ctx={sessionKernelCtx} />
                {/* 钉住页面：会话主区切换为清单 / 就地
                    编辑的整页视图（盖在消息区之上，页头保留），不是弹窗不是抽屉。 */}
                {pinnedEntry.pinnedPageOpen && pinnedEntry.activeSessionId !== null ? (
                  <SessionPinnedPage
                    sessionId={pinnedEntry.activeSessionId}
                    projectPath={currentProject?.path ?? null}
                    onBack={pinnedEntry.closePinnedPage}
                  />
                ) : null}
                {/* v0.9.7 需求6 F2（P2-15）：产物引用上下文——校验基准
                    project_root 来自 currentProject（不依赖进程表），sessionId
                    用 selectedSession；projectPath 判空（null 时仅绝对路径可点）。 */}
                <SessionArtifactContext.Provider
                  value={{ projectPath: currentProject?.path ?? null, sessionId: selectedSession }}
                >
                {/* v0.9.8 需求15-F3：dock 面板避让——面板层（SessionPanelLayer）
                    把左/右缘停靠占用宽度写在父容器 CSS 变量上，消息列据此收缩，
                    长消息不再钻到面板底下；无 dock 面板时变量为 0 零影响。 */}
                {/* v0.10.1 需求1 B2-3 补：滚动条的位置常留着（scrollbar-gutter: stable）——消息列按 70% 算最大宽度，
                    底数要扣掉滚动条；输入区在外面，右边让出同样的宽度（见下面输入区外壳），两边才同宽。 */}
                <div
                  ref={messageAreaRef}
                  style={composerAbove != null && !showStartComposer ? { paddingBottom: MESSAGE_AREA_BOTTOM_RESERVE_PX } : undefined}
                  className={[
                    "h-full overflow-y-auto pl-[var(--jishu-panel-dock-left,0px)] pr-[var(--jishu-panel-dock-right,0px)] [scrollbar-gutter:stable]",
                    // 需求8 批次03 反馈：任务会话（输入框上方悬浮着方案胶囊那条列）时，消息区底部
                    // 预留一条悬浮列（滚到底按钮 h-8 32px + mb-2 8px + 胶囊≈34px = 74px）再加一档
                    // 间距 mb-2 8px = 82px，账与常量 MESSAGE_AREA_BOTTOM_RESERVE_PX 单源在
                    // scroll-to-bottom-button.tsx。走查修复轮 F3：底部预留改内联 style 直接用常量
                    //（原先写静态字面量 pb-[82px] 是迁就 Tailwind 扫源码文本生成类，再配一条读源码
                    // 的对账测试防两处漂移——「两处 + 一条测试」守一个常量，改成内联样式后常量单源、
                    // 对账测试删除）。滚到底后最后一条消息落在悬浮列上方一档间距处，不再紧贴 /
                    // 被胶囊盖住（改前底部留白只有内层列表的 py-3 = 12px）。预留计入 scrollHeight，
                    // 滚到底后离底 = 0：贴底跟随、复核补滚、按钮 100px 显示阈值都不受影响
                    //（82 < 100，到底后按钮照旧消失）。普通会话（不传 composerAbove）与发起屏
                    //（showStartComposer）不加，留白不变。
                  ].join(" ")}
                >
                {selectedSession && selectedSession !== NEW_SESSION_PLACEHOLDER ? (
                  // v0.9.1 需求5：data-turn-scope="main" 圈定主会话列表——横杠
                  // 导航轨的轮次定位/滚动侦测只在此作用域内查询。无样式普通块级 div，
                  // 不影响内层 mx-auto 居中布局。
                  <div data-turn-scope="main">
                    <MessageView
                      messages={handoff.viewMessages}
                      sessionId={selectedSession}
                      searchQuery={searchQuery}
                      searchNavigation={messageSearchNavigation}
                      onSearchStatusChange={handleMessageSearchStatusChange}
                      searchJump={searchJump}
                      onSearchJumpDone={handleSearchJumpDone}
                      flat
                      scrollContainerRef={messageAreaRef}
                      expandSignal={messageExpandSignal}
                      onEditLastUserMessage={handoff.editAllowed ? handleEditLastUserMessage : null}
                      onDismissUnsent={handleDismissUnsent}
                      turnLive={currentStream?.isStreaming === true}
                      rowHeader={handoff.rowHeader}
                      trailing={handoff.trailing}
                      leading={listLeading}
                      projectPath={currentProject?.path ?? null}
                    />
                  </div>
                ) : null}
                {/* Only show StreamingMessage while the stream is active.
                    Once isStreaming flips to false the turn is complete and the
                    committed messages are already rendered by MessageView above —
                    keeping the streaming preview would duplicate interaction cards
                    and other content. */}
                {currentStream?.isStreaming && selectedSession && selectedSession !== NEW_SESSION_PLACEHOLDER && (
                  <StreamingMessage
                    key={selectedSession}
                    sessionId={selectedSession}
                    isComplete={false}
                    scrollContainerRef={messageAreaRef}
                    isAwayFromBottomRef={isAwayFromBottomRef}
                    agentDisplayName={active?.display_name}
                    onEditUserMessage={handleEditLastUserMessage}
                  />
                )}
              {/* Live placeholders for guided (steer) messages that have NOT
                  yet been injected. Shown the instant the user clicks "guide",
                  positioned AFTER the streaming bubble so they sit at the guide
                  position (below the in-progress reply). Once Pi delivers a
                  steer (steer_injected marker) it is rendered INLINE inside
                  <StreamingMessage> (via steerTexts) at its real split position
                  AND consumed from the coordinator queue at the same moment —
                  so this bottom block shows exactly the not-yet-injected rest
                  of the queue (no slicing by injected count: the queue IS the
                  not-injected set; slicing it hid later guides — v0.10.1
                  需求9). They stay here until the turn completes, at which
                  point turn_complete commits them into sessionMessages and
                  drops them from this list. */}
                {(() => {
                if (!selectedSession || selectedSession === "new") return null;
                // v0.9.4 需求7 测试期重构：占位从 SteerCoordinator 队列派生
                //（单一真源；投影/取键收口 steer-projection）。
                const visible = steerPlaceholderItems(steerCoordinator, selectedSession, currentStream)
                  .map((item) => ({
                    role: "user" as const,
                    // v0.9.4 需求8 补充：stage 文本即发送文本（含附件标记块），
                    // 占位文本剥标记显示，附件经 InlineImages 渲染缩略。
                    content: [{
                      type: "text" as const,
                      // 剥标记后为空（纯图片引导）→ 通用附件提示，不回退原文
                      //（用户实测：标记块全文被 || 回退显示）。
                      text: stripImagePrompt(item.text) || (item.text.includes("JISHU_HUB_IMAGES") ? t("sessions.imageOnlyBubble", "📎 发送了附件") : item.text),
                      tool_ids: item.toolIds ?? [],
                    }],
                    attachmentsText: item.text,
                    timestamp: 0,
                  }));
                if (visible.length === 0) return null;
                return (
                  <div className="mx-auto w-full max-w-[var(--message-content-max-width)] space-y-(--space-3) px-4 py-1">
                    {visible.map((msg, i) => {
                      const textBlock = msg.content.find((c) => c.type === "text");
                      const text = textBlock?.text ?? "";
                      const attachmentsText = (msg as { attachmentsText?: string }).attachmentsText ?? "";
                      const steerToolIds = (textBlock && textBlock.type === "text" ? textBlock.tool_ids : undefined) ?? [];
                      return (
                        <div
                          key={`pending-steer-${i}`}
                          className="w-full flex justify-end"
                          data-user-message="true"
                        >
                          <div className={USER_BUBBLE_WRAP_CLASS}>
                            <div className="flex items-center gap-2 mb-0.5 text-2xs">
                              <span className="font-medium text-muted-foreground">{t("sessions.user")}</span>
                              <span className="inline-flex items-center gap-1 rounded-full bg-fill px-1.5 py-0.5 font-medium text-(--state-warn-ink)">
                                <span className="h-1.5 w-1.5 rounded-full bg-(--state-warn)" />
                                {t("sessions.steered")}
                              </span>
                            </div>
                            <div
                              className={`${USER_BUBBLE_CLASS} overflow-hidden min-w-0 max-w-full`}
                              style={{ fontSize: "var(--font-size-prose)" }}
                            >
                              {/* 反馈#9：引导最多 3 行（第 3 行裁一半），超长末尾入口
                                  开「完整消息」浮层；队列数据逻辑不动。 */}
                              <FoldableUserContent lines={3}>
                                <InlineImages text={attachmentsText} />
                                <UserTextWithPills text={text} toolIds={steerToolIds} toolNames={steerToolNames} />
                              </FoldableUserContent>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
                </div>
                </SessionArtifactContext.Provider>
                {/* 需求27：会话正在打开（跳转在途 / 首屏消息在读）——骨架覆盖层盖在消息区上（不进滚动容器、
                    不改 scrollHeight，需求8 滚动链路零接触；不带 z-index，停靠面板 / 侧边栏层 z-20 在其上）。
                    内容就绪时覆盖层淡出、内容在下层原位显现（交叉溶解、不跳版）。 */}
                <SessionSkeletonOverlay active={sessionSkeletonVisible} />
              </div>
          </>
        )}
        {/* Unified ChatInput — rendered in ONE React element position across
            the start-composer view and the active-session view. Keeping the
            component instance stable (same parent, same child slot, no key)
            preserves its stagedMessagesBySession state across session switches;
            previously two separate <ChatInput> instances in mutually-exclusive
            branches unmounted/remounted on switch, losing staged guides.
            Layout adapts via conditional
            sibling elements + className — ChatInput itself never moves. */}
        {projectId && (
          <div
            className={composerCentered
            ? "relative flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-10"
            : // 右边让出：消息区滚动条占的那条（--classic-scrollbar-w，悬浮滚动条的机器上是 0）+ 停靠面板占的宽度
              //（--jishu-panel-dock-*，面板层写在 data-session-dock-scope 上、消息列的 padding 消费的是同一份）——
              // 两列的居中盒底数一致，同一个 max(820px,70%) 才同宽对齐；此前只让滚动条那条，停靠右缘时消息列让了、
              // 输入列没让，两列错位（需求13 批次02 反馈）
              "relative shrink-0 ml-[var(--jishu-panel-dock-left,0px)] mr-[calc(var(--jishu-panel-dock-right,0px)+var(--classic-scrollbar-w,0px))]"
          }>
            {/* 输入框正上方、居中的悬浮位（v0.10.2 需求15 批次03：主会话的方案胶囊）：浮在消息区上、
                不挤占它。本身不接指针（里头的东西自己接），免得挡住底下消息的点击。
                「滚到底」按钮也落在这条列里（需求8 批次02 反馈）：悬浮位有东西（任务会话的方案胶囊）时
                按钮在列首、悬浮在胶囊正上方，mb-2 与列到输入框的间距同档——不再让到右边贴缘（v0.10.2
                「上方有悬浮的一排就让到右边」的口径随这轮反馈退役）；悬浮位空（普通会话）保持输入框
                正上方居中的老位置。方案卡面板的落位按这条列的顶自动让位（胶囊上方那组浮动物），
                按钮入组后面板让到按钮上方，不用这里管。 */}
            {composerAbove != null && (
              <div className="pointer-events-none absolute inset-x-0 bottom-full z-20 mb-2 flex flex-col items-center" data-composer-above="">
                {!showStartComposer && isAwayFromBottom && (
                  <ScrollToBottomButton variant="stack" onClick={handleScrollToBottom} title={t("sessions.scrollToBottom", "滚动到底部")} />
                )}
                {composerAbove}
              </div>
            )}
            {/* 需求27：骨架期顶部方案胶囊位置占位（悬浮位空时补位——任务会话的真实胶囊由 LeadPlanFloating
                自己管渲染时机，占位只在没东西时顶上；高度取胶囊 ≈34px 那一档，账在
                scroll-to-bottom-button.tsx 的 MESSAGE_AREA_BOTTOM_RESERVE_PX，走查修复轮 F3 起对账
                测试已删、以常量单源）。 */}
            {composerAbove == null && sessionSkeletonVisible && (
              <div className="pointer-events-none absolute inset-x-0 bottom-full z-20 mb-2 flex flex-col items-center" data-composer-above-skeleton="">
                <Skeleton className="h-[34px] w-64 rounded-full" />
              </div>
            )}
            {startListSkeleton ? null : showStartComposer ? (
              // 新会话那一屏顶上的标题。指挥台发起后「那句话画在顶上」的老做法没有了：发起页当场换成会话页的
              // 样子（launchPending），那句话在消息列第一行。startListSkeleton（清单等待期）时品牌轮廓在下面的
              // StartComposerContentSkeleton 里，这里不重复画。
              <StartComposerBrand heading={startAdapter ? startAdapter.heading : t("sessions.startPrompt", { project: projectDisplayName })} />
            ) : composerAbove == null && isAwayFromBottom ? (
              <ScrollToBottomButton variant="free" onClick={handleScrollToBottom} title={t("sessions.scrollToBottom", "滚动到底部")} />
            ) : null}
            {startListSkeleton ? (
              // 需求31 A2（R2/R7）：清单未到的等待期——与真发起屏同一容器（上面的居中类名）里画发起屏骨架
              //（品牌轮廓 + 输入框轮廓，同宽度令牌同圆角）；清单到了同位置原位换成真发起屏，只有内容填充。
              <StartComposerContentSkeleton />
            ) : (
            <ChatInput
              ref={chatInputRef}
              sessionId={selectedSession === "new" ? null : selectedSession}
              projectPath={currentProject?.path ?? null}
              agentId={activeId}
              readonlyMode={!startAdapter && accessModeValue === "readonly"}
              showSceneSuggest={showStartComposer}
              stagedApiRef={stagedApiRef}
              onStagedStranded={handleStagedStranded}
              onDraftCarried={handleDraftCarried}
              onAttachmentsCarried={handleAttachmentsCarried}
              // 发起那一次也走普通发送的同一条路（v0.10.2 需求2 第 3 件）：通知照发——直播由页面的处理函数起、
              // 当前会话由它切到直播编号、画面由直播渲染画出来；输入框一侧不再另起一次直播（会把刚起的整条重置）。
              onMessageSent={handleMessageSent}
              // 发起适配：发送不起流、不建普通会话，把那句话交给外面（指挥台拿它建任务）；它说还没准备好（建任务的
              // 候选没到齐）时可以照常打字，发送钮灰着、回车不发。
              onSubmitMessage={
                startAdapter
                  ? async (message, details) => {
                      try {
                        await startAdapter.submit(message, details);
                      } catch (err) {
                        // 发起没成：上面的通知已经起了直播、把页面切到直播编号——这一轮不会再有事件来收场，
                        // 直播收掉、页面回到发起页（那句话已由输入框放回原文，原因交给页面提示）。
                        streamStore.drop(details.liveId);
                        setOptimisticSessions((prev) => prev.filter((session) => session.id !== details.liveId));
                        setSelectedSession(null);
                        selectedSessionRef.current = null;
                        throw err;
                      }
                    }
                  : undefined
              }
              // 主智能体的会话还没建出来时（launchPending）也不能发：这时发出去会另起一个普通会话。
              sendDisabled={startAdapter ? startAdapter.ready === false : Boolean(launchPending)}
              onBeforeSend={handleBeforeSend}
              allowFiles={capabilities ? (capabilities.has("FILE_INPUT") || capabilities.has("IMAGE_INPUT")) : true}
              agentDisplayName={active?.display_name}
              placeholder={startAdapter?.placeholder}
              initialDraft={sessionDraftValue}
              historyScope={projectId}
              onDraftChange={setSessionDraftValue}
              // 发起页不列扩展命令、手输也不发（为什么见 `composerSlashCommands`）。
              slashCommands={composerSlashCommands}
              trailingControls={modelTrailingControls}
              onSlashCommand={handleSlashCommand}
              onSlashCommandUnavailable={handleSlashCommandUnavailable}
              onSendFailed={handleSendFailed}
              // v0.10.2 需求8：清单里有候选但这个会话没选、全局也没默认——发送
              // 拦在前端，提示先在输入框选一个模型（发起页的候选归发起表单管，不拦）。
              onModelGuard={
                startAdapter || !supportsModelPicker
                  ? undefined
                  : () =>
                      modelSendNeedsPick({
                        status: modelPicker.status,
                        options: modelOptions,
                        shownValue: activeModelValue,
                      })
                        ? t("sessions.pickModelFirst")
                        : null
              }
              containerClassName={showStartComposer ? "mx-auto w-full max-w-[var(--message-content-max-width)] px-0 pb-0 pt-0" : undefined}
              panelClassName={showStartComposer ? "rounded-[22px] border-l2 bg-card/98 shadow-[0_18px_48px_rgba(0,0,0,0.10)]" : undefined}
              contextFooter={startComposerFooter}
              // 「+」右边的胶囊：发起适配给了就是它的（指挥台的发起页在这里选审批方式），常规是工具权限。
              accessModeLabel={startAdapter?.chip.label ?? accessModeLabel}
              accessModeTitle={startAdapter?.chip.title ?? (supportsAccessModeSwitch ? t("sessions.accessMode") : t("sessions.accessModeReadOnly"))}
              accessModeReadOnly={startAdapter ? false : !supportsAccessModeSwitch}
              accessModeOptions={startAdapter?.chip.options ?? accessModeOptions}
              accessModeValue={startAdapter?.chip.value ?? accessModeValue ?? undefined}
              accessModeStatus={startAdapter ? "ready" : accessModeStatus}
              onAccessModeChange={startAdapter?.chip.onChange ?? handleAccessModeChange}
              accessModeIcon={startAdapter?.chip.icon}
              // 那枚胶囊后面紧跟的一颗：发起页是发起适配给的那枚「执行设置」；主会话是外面挂进来的只读那枚
              // （v0.10.2 需求15 第 9 条）；常规会话没有。
              afterAccessChip={startAdapter?.afterChip ?? composerAfterChip}
              // v0.10.2 需求15 批次02（E48）：主会话出方案那一轮，人的话进待发送区（原样转给输入框）。
              queueBehindPlanTurn={queueBehindPlanTurn}
              interactionRequest={activeInteraction?.request}
              onInteractionSubmit={handleInteractionSubmit}
              onAbort={async () => {
                if (selectedSession) {
                  const state = streamStore.getState(selectedSession);
                  const finalKey = state?.resolvedId ?? selectedSession;
                  // v0.9.5 需求2 测试期修正（会话 01a0ed19 实证）：停止幂等改
                  // 「回合令牌」比对（废弃 v0.9.4 需求7 修复六的 10s 墙钟窗口）。
                  // 实证链：spawn 期（②正在赶来）停止后终结者可滞后数十秒（握手
                  // 预算 150s），期间②气泡与停止键不撤 → 用户连点 6 次，第 4 次
                  //（首次提交后 13.1s）落在 10s 窗口外 → 同一滞留流再次本地提交
                  // pendingUserMessage → 用户消息重复渲染。同令牌（同回合）永久
                  // 跳过；新回合（新 start 铸新令牌）自动放行，不依赖时间假设。
                  {
                    const committedToken = abortLocalCommitRef.current.get(finalKey)
                      ?? abortLocalCommitRef.current.get(selectedSession);
                    if (committedToken !== undefined && committedToken === state?.turnToken) {
                      devLog("session", "onAbort 幂等命中（跳过重复提交）", { session: selectedSession });
                      return;
                    }
                  }
                  if (state) {
                    // v0.9.4 需求13：纯压缩流（压缩 divider 起的续流）停止时
                    // 跳过本地提交——无可提交的回合内容（pending=null、无
                    // partial 文本/思考/工具），提交只会产生一条"压缩中…"
                    // 占位消息，与压缩结束沿统一提交的"已压缩/已取消"divider
                    // 形成双条。pi 的 abort 含 abortCompaction：取消后
                    // compaction_end(aborted) → pipeline 终结沿统一收口。
                    const isPureCompaction = state.pendingUserMessage === null
                      && !state.committedUserMessage
                      && state.text === "" && state.thinking === ""
                      && state.tools.length === 0 && state.steerTexts.length === 0
                      && state.content.length > 0
                      && state.content.every((b) => b.type === "phase_divider" && b.phase === "compaction");
                    // v0.9.8 评审修复轮 R2（契约 C1）：扩展命令起的流同理——
                    // 引擎不落用户消息，流上没有可提交的用户内容。停止时也不把
                    // 命令文本提交成气泡（与 pi 原生 TUI 一致），等终结者收口。
                    if (isPureCompaction || state.extensionCommand) {
                      devLog("session", "onAbort 无可提交内容的流（跳过本地提交，等待终结者收口）", {
                        session: finalKey,
                        kind: isPureCompaction ? "compaction" : "extension-command",
                      });
                      abortLocalCommitRef.current.set(finalKey, state.turnToken);
                      if (selectedSession !== finalKey) {
                        abortLocalCommitRef.current.set(selectedSession, state.turnToken);
                      }
                      return;
                    }
                    const newMessages: Message[] = [];
                    if (state.pendingUserMessage) {
                      newMessages.push({
                        role: "user",
                        content: [{ type: "text", text: state.pendingUserMessage }],
                        timestamp: Date.now(),
                        // v0.10.3 需求2 批次07：机枢代送的回合里的那条用户消息是 hub 替人落的，带上 origin = hub。
                        ...(state.hubTurnNo !== undefined ? { origin: "hub" as const } : {}),
                      });
                    }
                    const assistantContent = buildAssistantContentFromStreamState(state);
                    const interactionInsertions = buildInteractionInsertions({
                      assistantContent,
                      interactionSplits: state.interactionSplits,
                      includePending: true,
                    });
                    // v0.9.4 需求7 缺陷一：已注入 steer 的交错提交必须在本地
                    //（停止时）完成——晚到的 TurnComplete(Aborted) 依赖事件
                    // 异步到达，用户新消息可能先 append，导致 steer 落位在
                    // 新消息之后（顺序错乱）。与 turn_complete 的 interaction
                    // 分支同构（steerInsertions 参数）。
                    const steerSplits = sanitizeSteerSplits(state.steerSplits, state.content.length);
                    // 注入事实以流内 steerTexts 为准（steer_injected 已同步
                    // 消费 coordinator 队列）。
                    const injectedSteerTexts = state.steerTexts ?? [];
                    const midSteerCount = Math.min(steerSplits.length, injectedSteerTexts.length);
                    const committed = commitAssistantWithInteractions({
                      assistantContent,
                      interactionInsertions,
                      steerInsertions: steerSplits.slice(0, midSteerCount).map((index, i) => ({
                        index,
                        text: injectedSteerTexts[i],
                      })),
                      error: state.error,
                      // 这一段回复用的模型也写进提交的助手消息（和回合正常收口同一条规矩）
                      reply: state.replyModel
                        ? { provider: state.replyModel.provider, model: state.replyModel.model }
                        : undefined,
                    });
                    newMessages.push(...committed.messages);
                    // v0.10.1 需求9：已注入 steer 的队列消费归 steer_injected
                    // 到达时刻（consumeInjected 逐条删），这里不再按注入数
                    // 二次消费——旧代码会把队首**未注入**条目一并删掉，它的
                    // 占位当场消失、之后也没有任何路径提交或投递它。

                    if (newMessages.length > 0) {
                      const baseMessages =
                        getCachedSessionMessages(finalKey)
                        ?? getCachedSessionMessages(selectedSession)
                        ?? [];
                      const updated = [...baseMessages, ...newMessages];
                      setCachedSessionMessages(finalKey, updated);
                      if (selectedSession !== finalKey) {
                        setCachedSessionMessages(selectedSession, updated);
                      }
                      setSessionMessages(updated);
                    }

                    if (interactionInsertions.length > 0) {
                      const sessionList = sessionsRef.current;
                      const sessionPath = sessionList?.find(s => s.id === finalKey)?.path
                        ?? sessionList?.find(s => s.id === selectedSession)?.path
                        ?? "";
                      invokeCommand("persist_interaction_blocks", {
                        agentId: activeId ?? "",
                        sessionPath,
                        sessionId: finalKey,
                        encodedName: projectId,
                        interactions: interactionInsertions.map((ins: InteractionInsertion) => ({
                          index: ins.index,
                          request_id: ins.requestId ?? null,
                          prompt: ins.prompt,
                          options: ins.options,
                          answer: ins.answer,
                          selected_options: ins.selectedOptions ?? [],
                          origin: ins.origin ?? null,
                        })),
                      }).catch((err: unknown) => {
                        devLog("session", "Failed to persist interaction blocks after abort:", err);
                      });
                    }

                    // Persist the in-progress assistant text/thinking of this
                    // aborted turn so it survives a refresh (twin of the call
                    // in the turn_complete(Aborted) handler). Idempotent on the
                    // backend, so the two racing paths never double-write.
                    if (state.text || state.thinking) {
                      const sessionList = sessionsRef.current;
                      const partialSessionPath = sessionList?.find(s => s.id === finalKey)?.path
                        ?? sessionList?.find(s => s.id === selectedSession)?.path
                        ?? "";
                      invokeCommand("persist_partial_assistant", {
                        agentId: activeId ?? "",
                        sessionPath: partialSessionPath,
                        sessionId: finalKey,
                        encodedName: projectId,
                        text: state.text,
                        thinking: state.thinking,
                      }).catch((err: unknown) => {
                        devLog("session", "Failed to persist partial assistant after abort:", err);
                      });
                    }
                    // v0.9.4 需求7 测试期重构：本地提交后**不再 drop**（旧 drop 在
                    // TurnComplete(Aborted) 到达前杀流，晚到终结者被 pushTracked
                    // 拒绝 → 重发收口永远不执行，用户实测引导 B+停止后 B 消失）。
                    // 改设标记：turn_complete(Aborted) 凭标记跳过重复提交，收口
                    //（steering 重发）照常——turn_complete 是唯一回合终结者。
                    devLog("session", "onAbort 本地提交+标记", { session: finalKey });
                    abortLocalCommitRef.current.set(finalKey, state.turnToken);
                    if (selectedSession !== finalKey) {
                      abortLocalCommitRef.current.set(selectedSession, state.turnToken);
                    }
                    // v0.9.5 需求2 测试期修复（会话 01a0ed19 实证）：②「正在赶来」
                    //（spawn 握手期：零事件/零内容/连接未解析）停止的本地终结。
                    // 此阶段无回合可收口——后端 abort_chat 走 ACP cancel 通道仅
                    // 入队（连接循环握手完成后才处理，预算 150s），终结者可滞后
                    // 数十秒；旧逻辑不 drop → ②气泡（含 pendingUserMessage 用户
                    // 消息）与已提交的本地副本即时双渲染，且停止键永驻诱导用户
                    // 反复点击。此处提交（仅用户消息，无回合内容可提交）后立即
                    // drop：气泡/停止键/列表动效同步撤下。晚到的 session_resolved
                    // 照常推进会话键解析（别名/resolvedOnce/乐观行升级与流状态
                    // 无关）；若 pi 竟先吐内容，pushTracked 以新回合自起续流
                    //（pending=null，无重复用户消息）；晚到的终结者无状态可终结
                    //（生命周期事件不能起续流）→ 静默跳过，无重复提交。
                    const isSpawnPhaseStream = state.isStreaming
                      && !state.hasReceivedEvent && !state.sessionResolved
                      && state.content.length === 0
                      && state.text === "" && state.thinking === ""
                      && state.tools.length === 0
                      && state.steerTexts.length === 0
                      && state.interactionSplits.length === 0
                      && state.autoRetry === null && state.retryFailed === null
                      && state.error === "";
                    if (isSpawnPhaseStream) {
                      streamStore.drop(finalKey);
                      if (selectedSession !== finalKey) {
                        streamStore.drop(selectedSession);
                      }
                      // v0.10.1 需求9：这一路没有终结者收口（turn_complete
                      // 永不到来）——引导队列残留与暂存重发在此合并重发
                      //（send_message 重新拉起引擎处理），否则占位永挂、
                      // 重载即消失（改前复现 p4：停止后三个占位挂 20 秒）。
                      closeSteerQueueOnLocalDrop([finalKey, selectedSession], {
                        viewedSession: selectedSession,
                        // 内核不引页面类型：这里收窄回 Message[]
                        onSessionMessages: (messages) => setSessionMessages(messages as Message[]),
                        markPendingReply: (key) => pendingReplyStartedAtRef.current.set(key, Date.now()),
                      });
                      devLog("session", "onAbort spawn 期终结（本地 drop：无回合可收口，②气泡/停止键立即撤下）", { session: finalKey });
                    }
                  }

                  setPendingInteractions((current) =>
                    current.filter((item) => item.sessionId !== selectedSession),
                  );
                  if (
                    !state
                    && !hasCachedSessionMessages(selectedSession)
                  ) {
                    // A null `state` here means the abort-originated
                    // turn_complete (e.g. Claude Code's ACP cancel, which races
                    // this callback) already committed the turn's content from
                    // the stream state and dropped it — so the cache (and thus
                    // sessionMessages) is already authoritative and complete.
                    // Re-fetching from the backend would clobber that with JSONL
                    // that lags the live stream for a cancelled turn, visibly
                    // rolling back already-shown content (Claude-Code-specific).
                    // The aborted-turn turn_complete commit (which now uses
                    // includePending, covering pending interactions) is the
                    // source of truth, so we only fall back to the backend when
                    // we genuinely have nothing cached for this session.
                    try {
                      const msgs = await invokeCommand<Message[]>("get_session_messages", {
                        agentId: activeId ?? "",
                        sessionId: selectedSession,
                        encodedName: projectId,
                      });
                      const visibleMessages = filterInvisibleUserMessages(msgs);
                      setCachedSessionMessages(selectedSession, visibleMessages);
                      setSessionMessages(visibleMessages);
                    } catch (e) {
                      devLog("session", "Failed to refresh messages after abort", e);
                    }
                  }
                }
              }}
              onGuideStaged={async (content: string, toolIds?: string[]) => {
                // 需求11-1：赶来阶段（新会话 id 未 resolve）不再静默丢弃——
                // 抛错让 chat-input un-claim 保留暂存条目，回合完成的 Route 2
                // 自动发送兜底（旧版直接 return：暂存被移除=消息蒸发）。
                if (!selectedSession || selectedSession === "new") {
                  throw new Error("session-resolving");
                }
                // v0.10.2 需求15 批次02（E48）：主会话正被引擎代跑一轮方案——引导这时候不能发
                // （会搅了正在出的方案，见 17.4）。待发送区里按钮已收起，这里挡渲染与点击之间的
                // 竞态：抛哨兵，输入框把条目留在待发送区，那一轮结束 Route 2 送出。
                if (queueBehindPlanTurn) {
                  throw new Error(LEAD_ENGINE_TURN_ERROR_PREFIX);
                }
                // Pi-RPC delivers the guide as a real mid-turn injection
                // (steer_chat + steer_injected event). ACP (claude-code) has no
                // mid-turn steer — steer_chat just queues a follow-up prompt and
                // never injects — so skip it; the guide still queues below and
                // becomes a real message when the user stops or the reply
                // completes (Route 2 / turn_complete commit).
                // 需求11-2（逐条投递）：仅队首直发 pi（pi steeringMode
                // one-at-a-time 单条注入）；后续条仅登记前端队列——回合
                // 完成后由 event-pipeline 的 turn_complete 链投下一条
                //（回合级逐条，改「一口气全给」）。
                const queueEmptyForSend = steerCoordinator.textsOf(selectedSession).length === 0;
                let sentToEngine = false;
                if (supportsSteer && queueEmptyForSend) {
                  try {
                    await invokeCommand("steer_chat", {
                      sessionId: selectedSession,
                      message: content,
                    });
                    sentToEngine = true;
                  } catch (err) {
                    // v0.10.2 需求15 批次02（E48 第二道保险）：引擎问主智能体的那一轮还活着时，
                    // 后端把「引导」拦下、错误带 [lead_engine_turn] 前缀。这句话不算发出去：抛错让
                    // 输入框把条目留在待发送区（不报错、不丢），那一轮结束由 Route 2 送出；
                    // 登记也没做（sentToEngine 仍为 false）。其余错误原样上抛（输入框同样保留条目）。
                    if (!isLeadEngineTurnRejection(err)) throw err;
                    throw new Error(LEAD_ENGINE_TURN_ERROR_PREFIX);
                  }
                }
                // Queue for commit at turn_complete AND show live now.
                // Rendered after the streaming bubble (see pendingSteerDisplay
                // below) so it sits below the in-progress reply; committed into
                // sessionMessages between that reply and the guide's response
                // when the turn completes (or sent by Route 2 if it wasn't a
                // real mid-turn injection).
                // v0.9.4 需求7 测试期重构：登记入 SteerCoordinator（占位由队列
                // 派生，双状态同步问题根除）。v0.9.8 需求3：入队即捕获会话
                // 发送上下文（用户此刻正看该会话，无歧义）——背景补发跟会话走。
                // v0.10.1 需求9：登记「是否已投引擎」（队首直发 = 是；被闸门
                // 拦下仅登记 = 否）——回合结束时队首闸门据此补投，不再按
                // 「本回合有无注入」粗判（那条判据在第一条被注入后把后面的
                // 条目永远锁在队列里）。
                steerCoordinator.stage(selectedSession, content, toolIds, {
                  projectPath: currentProject?.path ?? "",
                  agentId: activeId ?? "",
                }, sentToEngine);
              }}
            />
            )}
            {/* 发起适配要给人看的一句话（比如「还没有能用的智能体」）：紧跟在输入框下面、和输入框同宽。 */}
            {startAdapter?.notice && (
              <div className="mt-3 w-full max-w-[var(--message-content-max-width)]" data-start-composer-notice="">
                {startAdapter.notice}
              </div>
            )}
          </div>
        )}
      </div>

      <RenameSessionDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        sessionId={selectedSession ?? ""}
        currentName={displayName}
        onRenamed={refetchNames}
      />
      {confirmDialogNode}
      <Dialog
        open={Boolean(activeApproval)}
        onOpenChange={(open) => {
          if (!open && activeApproval && !approvalResolving) {
            void resolveActiveApproval(false);
          }
        }}
      >
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{t("sessions.permissionTitle")}</DialogTitle>
            <DialogDescription>{t(approvalDescKey)}</DialogDescription>
          </DialogHeader>
          <pre className="max-h-72 overflow-auto rounded-md border border-l2 bg-muted/50 p-3 text-xs whitespace-pre-wrap break-all">
            {JSON.stringify(activeApproval?.payload ?? {}, null, 2)}
          </pre>
          <DialogFooter className="flex-wrap gap-2 sm:flex-nowrap">
            <Button
              variant="outline"
              disabled={approvalResolving}
              onClick={() => void resolveActiveApproval(false)}
            >
              {t("sessions.permissionReject")}
            </Button>
            <Button
              variant="outline"
              disabled={approvalResolving}
              onClick={() => void resolveActiveApproval(true, false)}
            >
              {t("sessions.permissionApproveOnce")}
            </Button>
            {/* 变更前审批档（full-approve）策略链不含 Once 记忆（每次变更都
                确认），「始终允许」在该档不生效——隐藏第三键。 */}
            {approvalAlwaysHidden ? null : (
              <Button
                disabled={approvalResolving}
                onClick={() => void resolveActiveApproval(true, true)}
              >
                {approvalResolving
                  ? t("sessions.permissionResolving")
                  : t("sessions.permissionApproveAlways")}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
    </BlockRenderersProvider>
  );
}

import {
  getCachedSessionMessages,
  setCachedSessionMessages,
  deleteCachedSessionMessages,
  hasCachedSessionMessages,
} from "@/features/session-kernel/kernel/session-cache";
import { startAgentEventPipeline } from "@/features/session-kernel/kernel/event-pipeline";
import { useChatApprovals } from "./chat-approvals";
