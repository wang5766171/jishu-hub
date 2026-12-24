import { useState, useRef, useCallback, useEffect, useMemo, forwardRef, useImperativeHandle, memo } from "react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { invokeCommand } from "@/hooks/use-invoke";
import { useDismiss } from "@/hooks/use-dismiss";
import { streamStore, useIsSessionStreaming } from "@/hooks/use-stream-store";
import { Button } from "@/components/ui/button";
import {
  Blocks, Check, ChevronDown, Download, KeyRound, Loader2, Package, Paperclip, Plus, Send, Server, Square, Sparkles, Wrench, X } from "lucide-react";
// v0.10.1 需求5：输入框建议条只认「项目标签 + 输入」（项目画像 + 同一套命中规则）。
import { fetchEquipConfig, fetchEquipmentTags, fetchProjectProfile, type ProjectProfile } from "@/features/equipment/api";
import { MATCH_RULES, buildCatalog, fold, rankCandidates, termHits, type RankTarget } from "@/features/equipment/match";
import { showGuideForRefs } from "@/features/equipment/guide-card";
// 口径小字（官方 / 下载 N / 周下载 N / …）：胶囊与浮卡共用。
import { EquipBasisNote } from "@/features/equipment/stars";
import { requestProjectProfileFocus } from "@/features/equipment/profile-nav";
import { openManagePage } from "@/lib/app-nav";
// v0.9.8 评审修复轮 R2（R2-6 / R2-7）：已装集与安装出口——与市场页、会话推荐卡同源。
import { fetchInstalledRefs } from "@/features/equipment/installed";
import { installRef, useConflictAsker } from "@/features/equipment/install";
import { InstallProgressLine } from "@/features/equipment/install-progress-line";
import { userFacingError } from "@/lib/user-facing-error";
import { FilePreview } from "./file-preview";
import { InteractionComposer } from "./interaction-composer";
import { MessageStaging, type StagedMessage } from "./message-staging";
import type { SessionSendContext } from "@/features/session-kernel/kernel/steer-coordinator";
import { closeSteerQueueOnLocalDrop } from "@/features/session-kernel/kernel/steer-resend";
import type { StartComposerSubmitDetails } from "@/features/chat-core/start-composer-adapter";
// v0.10.0 需求5：输入框「+」旁的 git 分支徽标（只在 git 项目出现；一行挂载，实现在 features/git-branch）。
import { GitBranchBadge } from "@/features/git-branch/git-branch-badge";
import { COMPOSER_CHIP_HEIGHT_CLASS, COMPOSER_CHIP_ICON_ONLY_CLASS } from "./composer-chip";
import {
  findExtensionSlashCommand,
  findLocalSlashCommand,
  findSlashCommandEntry,
  type SlashCommandInfo,
} from "./slash-command";
import { open } from "@tauri-apps/plugin-dialog";
import { formatInteractionReply } from "@/lib/conversation-interaction";
import { pushInputHistory, useInputHistory, useSessionAttachments, type AttachedFile } from "@/lib/input-history";
import { devLog } from "@/lib/dev-log";
import { fuzzyRank } from "@/lib/fuzzy-match";
import { useProjectFiles } from "@/lib/project-files";
import { Command, FileText } from "lucide-react";
import type {
  ChatSession,
  ConversationInteractionRequest,
  ConversationInteractionSubmission,
  SavedFile,
} from "@/types";
import { cn } from "@/lib/utils";
import { EmbeddedToolPill } from "./embedded-tools";
import { detectAtToken } from "./at-file";

/** 会话工具插件条目（v0.8.1 需求7，后端 session_tool_list）。 */
interface SessionTool {
  id: string;
  display_name: string;
  description: string;
  usage: string;
  enabled: boolean;
  /** M3：有 [tool] 段（可 CLI 注入）；false = 仅 pi 扩展形态。 */
  injectable?: boolean;
  /** 能力类别（cli | mcp | skill | extension）——+ 菜单两级分组；
   * extension = 已装 pi 扩展（v0.9.8 需求5：+ 菜单可引用/消息可点名）。 */
  category?: string;
  /** @[名] 引用时保留消息原文（true=扩展：点名即信息，无说明块可注入）。 */
  keep_text?: boolean;
}

/** 内联工具 token：`@[显示名]`（v0.8.1 需求7）。全局正则——用前 reset /
 * 用后 reset，避免 lastIndex 残留（有 /g 标志时 test 会推进状态）。 */
const TOOL_TOKEN_RE = /@\[([^\]]+)\]/g;

/** 工具 token 管线的最小条目（id + display_name 子集；session_tool_list
 * 返回形态即满足）——评审 P1-15 修复：导出供 chat-page 编辑重发复用同一
 * 剥离/归一实现（单源），组件内 SessionTool 结构兼容可直接传入。 */
export interface ToolTokenSource {
  id: string;
  display_name: string;
  /** v0.9.8 需求5：扩展条目 true——@[名] 保留原文（点名传给 agent），
   * 仅归一 id 进 toolIds（pill 渲染/编辑重发一致）。 */
  keep_text?: boolean;
}

/** 解析消息中的工具 token：剥离文本并把显示名归一为插件 id
 * （35ee638a P0：归一缺失会让后端 set_session_tools 拒绝未知 id）。
 * 未匹配任何插件的 token 原样保留（避免吞字）。 */
export function extractToolTokens(text: string, tools: ToolTokenSource[]): { text: string; toolIds: string[] } {
  const ids: string[] = [];
  const replaced = text.replace(TOOL_TOKEN_RE, (match, name: string) => {
    const tool = tools.find((t) => t.display_name === name);
    if (!tool) return match;
    ids.push(tool.id);
    // v0.9.8 需求9 路线甲（用户裁决「用户放在哪就是哪」）：**全部类型**
    // 保留 @[名] 原文——用户填入位置随消息文本持久（落盘/回放），渲染时
    // 就地内联 pill 化；模型可见点名及其位置（工具说明块照常由 hub 注入，
    // 需求5 扩展件 keep_text 语义推广至全部类型）。历史剥离消息无字样，
    // 渲染回退尾随 pill（旧形态）。
    return match;
  });
  TOOL_TOKEN_RE.lastIndex = 0;
  return { text: replaced.trimStart(), toolIds: ids };
}

/**
 * 把点名的工具标记（`@[名]`，只去认得工具的那些）从一句话里摘掉——发送改道时外面拿它当任务目标
 * （v0.10.0 需求2 装包后第八轮反馈第 3 条：发起任务的页面上可以挂技能，任务标题 / 目标里不该出现标记；
 * 原样发给主智能体的那一句由 `extractToolTokens` 保留标记）。标记两侧的空格 / 制表符一起摘掉，
 * 摘掉空隙的那一处留一个空格（原本紧挨着的不添）。
 */
export function stripToolTokens(text: string, tools: ToolTokenSource[]): string {
  const stripped = text.replace(/[ \t]*@\[([^\]]+)\][ \t]*/g, (match, name: string) => {
    if (!tools.some((tool) => tool.display_name === name)) return match;
    return match.trim() === match ? "" : " ";
  });
  return stripped.trim();
}

/** 是否含工具 token（无副作用：独立正则，不动全局 RE 的 lastIndex）。 */
function messageHasToolToken(text: string): boolean {
  return /@\[([^\]]+)\]/.test(text);
}

/** mirror 层文本：把 `@[显示名]` 渲染为 pill，其余文本原样（v0.8.1 需求7
 * ——与 textarea 同字体同 padding，文字层透明时用户看到的是这层）。 */
function renderMirrorText(text: string, tools: SessionTool[]) {
  const parts: import("react").ReactNode[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  TOOL_TOKEN_RE.lastIndex = 0;
  while ((match = TOOL_TOKEN_RE.exec(text)) !== null) {
    const name = match[1];
    const tool = tools.find((t) => t.display_name === name);
    if (!tool) continue; // 未匹配插件的 token 按 plain text 走（mirror 层与剥离逻辑一致）
    if (match.index > last) parts.push(text.slice(last, match.index));
    // 需求7 补充：实时预览 pill 同款按类型出图标（+ 菜单同款映射）。
    parts.push(
      <EmbeddedToolPill key={`${match.index}-${name}`} name={name} kind={tool?.category} />,
    );
    last = match.index + match[0].length;
  }
  TOOL_TOKEN_RE.lastIndex = 0;
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

type StagedMessageUpdater = StagedMessage[] | ((prev: StagedMessage[]) => StagedMessage[]);

/** 待发送区为空时的共享空数组（引用稳定，下游 memo 不必因空数组重算）。 */
const NO_STAGED_MESSAGES: StagedMessage[] = [];

/**
 * Imperative bridge so the parent (chat-page) can participate in the staging
 * area's lifecycle — specifically Route 2: auto-sending staged guides when the
 * agent's turn completes. The staging state still lives here (Route 1, manual
 * guide, owns it); the parent only reads/claims/clears through this handle.
 *
 * Each method takes a `sessionKey` so the parent can target the session whose
 * turn just completed — even when the user is viewing a DIFFERENT session.
 * Staging state is partitioned by session (the per-session staging map), so a
 * background session's turn_complete claims only its own staged guides, never
 * another session's.
 *
 * A per-session claimed-id set backs `claimAll`/`restore` so that whichever
 * route (manual guide mid-turn, or auto-send at turn_complete) claims a message
 * FIRST wins, and the other sees it as already sent — guaranteeing each staged
 * guide is delivered exactly once even across the await boundary.
 */
export interface StagedGuideApi {
  /** Atomically claim ALL unclaimed staged messages for `sessionKey` auto-send:
   *  mark them claimed (blocking concurrent manual guide / re-click), clear
   *  that session's staging UI, and return what was claimed. */
  claimAll(sessionKey: string): StagedMessage[];
  /** Roll back a failed auto-send for `sessionKey`: un-claim the ids and put
   *  the messages back into that session's staging UI so the user can retry. */
  restore(sessionKey: string, messages: StagedMessage[]): void;
  /** v0.9.8 需求21：会话 id 解析后（临时键 → 真实 id）把该对话的待发送区
   *  整体搬到新键（保序；「已领取」标记随条目走，exactly-once 不因换键
   *  失效）。与引导队列的 `moveKey` 在同一事件点调用。 */
  moveKey(from: string, to: string): void;
  /** v0.9.8 评审修复轮 R2（裁决 4）：往该会话的待发送区末尾追加一条——回合
   *  进行中发起的上下文压缩从这里入队，与用户在此期间暂存的消息同队同序。 */
  stage(sessionKey: string, message: StagedMessage): void;
}

/**
 * v0.9.8 评审修复轮 R2（裁决 4）：执行一条**轮到了的**排队压缩——引擎此刻
 * 空闲（回合结束或上一次压缩结束之后）。`context` 是条目入队时捕获的发送
 * 上下文（跟会话走，与界面停留项目无关）。
 *
 * 结果如实回报：`"done"` = 压缩执行到了结束；`"skipped"` = 没有启动（这个会话
 * 已有压缩在途）；执行失败以拒绝回报。事件管线据此决定条目是销掉还是放回
 * 待发送区（修前两种情况条目都被领走，排在后面的消息从此没人投递）。
 */
export type StagedCompactionRunner = (
  sessionId: string,
  instructions: string | null,
  context: SessionSendContext,
) => Promise<"done" | "skipped">;

interface ChatInputProps {
  sessionId: string | null;
  projectPath: string | null;
  /** v0.7.0 需求一：会话绑定的智能体 id（send_message 必填）。 */
  agentId: string | null;
  /** v0.9.8 需求10 D10-3：只读会话（+菜单底部披露「动作类工具不加载」）。 */
  readonlyMode?: boolean;
  disabled?: boolean;
  /** 只拦发送（v0.10.0 需求2 装包后第八轮反馈第 3 条）：可以照常打字、加附件，发送钮灰着、回车不发——外面还没
   *  准备好接这条消息（比如建任务的候选没到齐）。和 `disabled`（整个输入框不能用）不是一回事。 */
  sendDisabled?: boolean;
  isSessionStreaming?: boolean;
  allowFiles?: boolean;
  agentDisplayName?: string;
  placeholder?: string;
  /** 切换会话时恢复的草稿文本（v0.7.3 需求2-A6）。 */
  initialDraft?: string;
  /** 输入历史的作用域（项目维度；空则禁用历史导航）。 */
  historyScope?: string | null;
  /** 斜杠命令清单（A2）：行首 `/` 触发，available=false 的命令不显示。
   * 需求7 补充（2026-11-24 用户裁决「应该点了之后只是落到输入框，只有点击
   * 发送才发送」）：面板里的命令一律选中只填入 `/name `，不执行。点发送时
   * local（hub 内建命令）本地执行，其余发给智能体。
   * v0.9.8 评审修复轮 R2：`source: "extension"` 的是扩展命令——引擎立即执行、
   * 不落用户消息、不起回合（正在输出时也一样，不进待发送区）。 */
  slashCommands?: readonly SlashCommandInfo[];
  /** hub 内建命令的执行回调——**发送时**调用（名字、参数），输入框已清空。
   * 与是否正在输出无关：命令的去向（立即执行还是排队）由执行方决定。 */
  onSlashCommand?: (name: string, args: string) => void | Promise<void>;
  /** hub 内建命令当前不可用（面板里不显示）却被手输发送：输入框不清空、
   * 不发送，交给这里给出提示。`hint` 是清单里给出的说明，缺省由页面补。 */
  onSlashCommandUnavailable?: (name: string, hint?: string) => void;
  /** 这次发送没有成立（附件没存上，或发送调用被当场拒绝）：输入框里的原文还在，
   *  乐观流已收掉；交给页面把原因提示给用户。 */
  onSendFailed?: (error: unknown) => void;
  /** 发送前模型护栏（v0.10.2 需求8）：返回一句文案 = 拦下这次发送（原文留在
   *  输入框，经 onSendFailed 提示）；null / 未给 = 放行。清单里有候选但这个
   *  会话没选、全局也没默认时页面用它提示「先在输入框选一个模型」，不让后端
   *  那句报错露出来。 */
  onModelGuard?: () => string | null;
  /** 这个会话刚从「回合在跑」翻回「不在跑」，待发送区里却还有话：这些话进队时页面以为回合还在跑，
   *  可回合其实早结束了（比如在别的页面上跑完的），不会再有「回合结束」事件来领它们——壳层按同一个出口领一条。 */
  onStagedStranded?: (sessionKey: string) => void;
  /** 新对话的第一句发出去以后会话号才出来，在途里接着打的字要跟着会话号走：输入框把这份草稿交出来，
  *  由外面记到新会话号名下（旧键下那份同时清掉）。只在「同一个对话换了个号」时叫，切到别的对话不叫。 */
  onDraftCarried?: (text: string) => void;
  /** 需求28：同一事件点的附件随迁——输入框认出「自己发的流解析出的会话号」时叫（无条件，
  *  不管在途里有没有接着打的字），外面把旧键名下的附件随迁到新会话号（取走式、幂等）。 */
  onAttachmentsCarried?: () => void;
  /** 渲染在发送按钮左侧同一行的控件（v0.7.3 需求2：模型选择器+水位圆环）。 */
  trailingControls?: ReactNode;
  onDraftChange?: (value: string) => void;
  /** 发送前钩子（5f：`/plugin <id>` 本地命令）。返回 true = 这条消息已被本地处理，
   *  不发给智能体；扩展命令不经此钩子。 */
  onBeforeSend?: (message: string) => Promise<boolean | void> | boolean | void;
  onMessageSent?: (chatSessionId: string, userMessage: string, toolIds?: string[]) => void;
  /** 发送改道（v0.10.0 需求2 装包后第八轮反馈第 3 条：指挥台的发起页就是常规会话页的输入框，发送 = 建任务，
   *  不建普通会话）。给了它，发送就不起流、不调 `send_message`，把组装好的那句话交给外面：
   *  `message` 是原样发出去的那句（点名的技能 `@[…]` 留着、附件说明块跟在后面）；`details.text` 是附件说明块
   *  之前的那一段、`@[…]` 已摘掉（任务目标用它）；`details.toolIds` 是这条点名的工具；`details.liveId` 是
   *  这一次发送的直播编号（v0.10.2 需求2 第 3 件：后台起主智能体那一轮用它，前端起的直播才接得上事件）。 */
  onSubmitMessage?: (message: string, details: StartComposerSubmitDetails) => Promise<{ sessionId?: string } | void>;
  containerClassName?: string;
  panelClassName?: string;
  contextFooter?: ReactNode;
  accessModeLabel?: string;
  accessModeTitle?: string;
  accessModeReadOnly?: boolean;
  accessModeOptions?: Array<{ value: string; label: string; description?: string }>;
  accessModeValue?: string;
  /** v0.10.0 D5：当前模式值的状态——"loading" 时入口禁用、不开菜单；"error" 时入口
   *  显示中性的「未知」但照常可开菜单（仍可以去选）。缺省按已读到处理。 */
  accessModeStatus?: "loading" | "error" | "ready";
  onAccessModeChange?: (value: string) => void | Promise<void>;
  /** 这个胶囊里的图标（「+」右边那个）。缺省是钥匙（工具权限）；换一个含义的选择器可以换图标
   *  （v0.10.0 需求2 装包后第八轮反馈第 3 条：指挥台发起页在这个位置选审批方式）。 */
  accessModeIcon?: ReactNode;
  /** 紧跟在那个胶囊后面再画的一颗（v0.10.1 需求4 批次08：指挥台发起页的「执行设置」）。缺省不画。 */
  afterAccessChip?: ReactNode;
  interactionRequest?: ConversationInteractionRequest | null;
  onInteractionSubmit?: (submission: ConversationInteractionSubmission) => void | Promise<void>;
  /** Called when user clicks "guide" on a staged message during streaming.
   *  For Jishu Agent: steer. For others: parent should stop + send. */
  onGuideStaged?: (content: string, toolIds?: string[]) => Promise<void>;
  /**
   * v0.10.2 需求15 批次02（E48，主会话出方案时的话排队）：这一栏的会话正被引擎代跑一轮方案
   * （出方案 / 调整方案）。给了它：发送不直接发给后端——一律进待发送区；`hint` 画在输入框上方、
   * `note` 标在待发送区的条目上（「引导」按钮收起）；那一轮结束由事件管线的 Route 2 自动送出。
   * 普通会话不给。正常发送那条路（send_message）在后端本来就是排队的——这样输入框也不显得卡死。
   */
  queueBehindPlanTurn?: { hint?: ReactNode; note?: string } | null;
  /** Called when the user clicks the Stop button and the session is aborted. */
  onAbort?: () => void;
  /** When provided, the parent can auto-send staged guides at turn_complete
   *  (Route 2) and share the claimed-id dedup. */
  stagedApiRef?: React.MutableRefObject<StagedGuideApi | null>;
  /** v0.9.8 需求6：空会话（新对话起始态）时展示场景联动建议条——按引导
   *  选择的场景推荐「已装未挂」工具，点击注入 pill。仅默认工作空间生效。 */
  showSceneSuggest?: boolean;
}

function isInsideProject(filePath: string, projectPath: string): boolean {
  const normFile = filePath.replace(/\\/g, "/").toLowerCase();
  const normProject = projectPath.replace(/\\/g, "/").toLowerCase();
  return normFile.startsWith(normProject.endsWith("/") ? normProject : normProject + "/");
}

/** v0.9.1 需求3 #1：ChatInput 命令句柄——focus 沿用原 textarea 转发语义；
 * restoreTexts 供 chat-page 在收到 steer_queue_cleared（停止清队）时把被清空
 * 的排队文本追加回草稿，不打字丢失。setText（需求9 #8）为替换语义——
 * 预填场景（创建插件/流水线）用：旧草稿+新预填追加会累积两份。 */
export interface ChatInputHandle {
  focus: () => void;
  restoreTexts: (texts: string[]) => void;
  setText: (text: string) => void;
}

/** 从输入框当前的草稿里去掉刚发出去的那一段（按回车那一刻的原文）：草稿还是原样 → 清空；
 *  原文后面接着打了字 → 只留后面新打的；原文被改过 → 原样留着（改过的那句还没发出去）。 */
function withoutSentDraft(current: string, sent: string): string {
  if (current === sent) return "";
  if (sent.length > 0 && current.startsWith(sent)) return current.slice(sent.length);
  return current;
}

const ChatInputBase = forwardRef<ChatInputHandle, ChatInputProps>(function ChatInput({
  sessionId,
  projectPath,
  agentId,
  readonlyMode,
  showSceneSuggest = false,
  disabled = false,
  sendDisabled = false,
  isSessionStreaming: isSessionStreamingProp = false,
  allowFiles = true,
  agentDisplayName,
  placeholder: placeholderOverride,
  initialDraft,
  historyScope,
  slashCommands,
  onSlashCommand,
  onSlashCommandUnavailable,
  onSendFailed,
  onModelGuard,
  onStagedStranded,
  onDraftCarried,
  onAttachmentsCarried,
  trailingControls,
  onDraftChange,
  onBeforeSend,
  onMessageSent,
  onSubmitMessage,
  containerClassName,
  panelClassName,
  contextFooter,
  accessModeLabel,
  accessModeTitle,
  accessModeReadOnly = true,
  accessModeOptions = [],
  accessModeValue,
  accessModeStatus = "ready",
  onAccessModeChange,
  accessModeIcon,
  afterAccessChip,
  interactionRequest = null,
  onInteractionSubmit,
  onGuideStaged,
  queueBehindPlanTurn = null,
  onAbort,
  stagedApiRef,
}: ChatInputProps, ref) {
  const { t } = useTranslation();
  const [message, setMessage] = useState("");
  // v0.9.1 需求3 #1：命令句柄的 fresh mirror——restoreTexts 经 useImperativeHandle
  // 空依赖暴露，须读最新草稿而非挂载期闭包值。
  const messageRef = useRef(message);
  messageRef.current = message;
  // 需求28：附件与文字同一份按会话的草稿存储（同一把键 <项目>:<会话号或 new>，
  // 与 chat-page 的 draftSessionKey 同构——selectedSession === "new" 时上面传的
  // sessionId 就是 null，两边天然一致）。键变化快照自动跟着走——切会话隔离即成；
  // 卸载不清缓存（模块级），重挂原样恢复。
  const attachmentKey = historyScope ? `${historyScope}:${sessionId ?? "new"}` : null;
  const { files: storedFiles, setFiles: setStoredFiles } = useSessionAttachments(attachmentKey);
  // 键空（没给 historyScope）退回组件内 state：文字键空只是不落库、字还在框里；
  // 附件的显示就靠这份账，不能跟着键空一起被静默吃掉——不持久，行为同键空文字（不跨切页）。
  const [unkeyedFiles, setUnkeyedFiles] = useState<AttachedFile[]>([]);
  const files = attachmentKey ? storedFiles : unkeyedFiles;
  const setFiles = attachmentKey ? setStoredFiles : setUnkeyedFiles;
  const [sending, setSending] = useState(false);
  const [interactionSubmitting, setInteractionSubmitting] = useState(false);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [toolMenuOpen, setToolMenuOpen] = useState(false);
  // 需求20 第二轮：+ 菜单两级——MCP 服务 / Skill 子菜单展开态（null = 收起）。
  // v0.9.8 需求5（归需求7 补充）：extension=已装 pi 扩展子菜单。
  const [toolSubmenu, setToolSubmenu] = useState<"mcp" | "skill" | "extension" | "agent-tool" | null>(null);
  const [accessMenuOpen, setAccessMenuOpen] = useState(false);
  // v0.8.1 需求7：会话工具插件（+[菜单] 列表 + token 归一依据）。
  const [sessionTools, setSessionTools] = useState<SessionTool[]>([]);
  const [guideLoading, setGuideLoading] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // v0.9.1 需求4 测试期修复二：输入框根容器——高度等比伸缩的宽度基准测量点。
  const inputRootRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  // 待发送区（按会话键分区）的唯一真源——同步可读可写。回合结束时的自动领取
  // 与会话 id 解析后的搬家可能落在同一个 React 批次里：此前领取读的是渲染期
  // 镜像，搬家的更新还没提交，读到的是搬家前的旧位置，同一条被领两次。
  // v0.9.8 评审修复轮 R2 起读写都直接走这份状态，渲染只订阅版本号。
  const stagedBySessionRef = useRef<Record<string, StagedMessage[]>>({});
  const [stagedVersion, setStagedVersion] = useState(0);
  const stagingSessionKey = sessionId ?? "__new_session__";
  const stagedMessages = useMemo<StagedMessage[]>(
    () => stagedBySessionRef.current[stagingSessionKey] ?? NO_STAGED_MESSAGES,
    // stagedBySessionRef 是真源本身（不随渲染换引用），版本号才是它的变更信号。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stagedVersion, stagingSessionKey],
  );
  // Single source of truth for "this staged message was already claimed/sent".
  // Mutated SYNCHRONOUSLY before any await by BOTH routes (manual guide here,
  // auto-send via stagedApiRef in the parent), so whichever claims first wins
  // and the other short-circuits — exactly-once across the race window.
  const claimedStagedIdsBySessionRef = useRef<Map<string, Set<string>>>(new Map());
  // ── 输入历史（v0.7.3 需求2-A6）──────────────────────────────────────────
  // historyPos：null = 不在历史浏览；数字 = 当前指向的历史下标。
  // 浏览前的输入文本存 ref，Down 回到底部或用户编辑时恢复。
  const [historyPos, setHistoryPos] = useState<number | null>(null);
  const draftBeforeHistoryRef = useRef("");
  const historyListRef = useRef<string[]>([]);
  historyListRef.current = useInputHistory(historyScope);

  // 切换会话时恢复该会话的草稿（此前行为是残留上一会话的文本，改为按会话恢复）。
  // 初始挂载也走此路径；initialDraft 仅在 sessionId 变化时读取，避免父组件
  // 每次 render 的新字符串导致输入被意外重置。
  const initialDraftRef = useRef(initialDraft);
  initialDraftRef.current = initialDraft;
  // 草稿改成了后端读取（异步）：切会话时缓存里还没有就读到以后再填。用户在
  // 草稿到达前已经开始打字的话，旧草稿不能盖掉他打的字。
  const typedSinceSessionSwitchRef = useRef(false);
  // 需求11（串字根因）：项目切换时输入框必须跟新项目的草稿键对齐。以前切到
  // 「落新对话页」的项目时 sessionId 前后都是 null、下面的 [sessionId] effect 不重跑，
  // [initialDraft] effect 又被 typedSince 闸门挡住——上一项目的字留在框里，接着打就
  // 写进新项目的 new 键（串字），切回原项目框里还是串字内容、原文找不回。
  // 这里在项目变更（historyScope 即 projectId）时把闸门复位，且声明必须在
  // [initialDraft] effect 之前：同一提交内先复位后填，新项目草稿（常为空）一到就换上。
  // 用户切换后已打下的新字仍受 onChange 置回的闸门保护，不被后到的草稿盖掉（语义不变）。
  const draftScopeRef = useRef(historyScope);
  useEffect(() => {
    if (draftScopeRef.current !== historyScope) {
      draftScopeRef.current = historyScope;
      typedSinceSessionSwitchRef.current = false;
      // 按新项目草稿键的当前快照重设输入框：initialDraft 值可能没变（两边的 new 键都是空），
      // [initialDraft] effect 不会触发——必须由这里直接换上，否则上一项目的字留在框里（串字）。
      setMessage(initialDraftRef.current ?? "");
    }
  }, [historyScope]);
  useEffect(() => {
    setHistoryPos(null);
    // 新对话的第一句发出去以后，会话号才从「还没有」换成真实会话号：这是同一个对话接着往下，不是切到别的对话。
    // 发送在途（等引擎起来）那一两秒里人已经接着打了字的话，留着它——不拿新会话号的草稿（这时还是空的）去盖掉，
    // 并叫外面把这份草稿挪到新会话号名下。认「同一个对话换了个号」的办法：我刚发出去的那条流解析出来的会话号就是它
    //（真机上会话号比发送调用先回来，所以不看发送返回值）。typedSince 保持为真：新会话号的草稿异步读回来是空的，也不补填。
    const ownStream = activeSessionId ? streamStore.getState(activeSessionId) : null;
    const renamedFromOwnSend = ownStream !== null && ownStream !== undefined && ownStream.resolvedId === sessionId;
    if (renamedFromOwnSend) {
      // 需求28：附件随迁与文字 carry 同事件点，无条件（在途里补挂的附件没有文字条件也要跟着会话号走）。
      onAttachmentsCarried?.();
      if (typedSinceSessionSwitchRef.current && messageRef.current.trim().length > 0) {
        typedSinceSessionSwitchRef.current = true;
        onDraftCarried?.(messageRef.current);
        return;
      }
    }
    typedSinceSessionSwitchRef.current = false;
    setMessage(initialDraftRef.current ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);
  // 草稿异步到达（或同会话重新读到）时补填——用户没动过输入框才填。
  useEffect(() => {
    if (!typedSinceSessionSwitchRef.current) {
      setMessage(initialDraftRef.current ?? "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialDraft]);

  // ── 输入建议（A2 斜杠命令 + A1 @ 文件引用）───────────────────────────────
  // slashFilter：行首 "/" 且未出现空白时激活命令面板；
  // atToken：光标前最近的 @ token（@ 前须为行首/空白）激活文件补全。
  const [slashFilter, setSlashFilter] = useState<string | null>(null);
  const [atToken, setAtToken] = useState<string | null>(null);
  const [suggestIndex, setSuggestIndex] = useState(0);
  const atActive = atToken !== null && allowFiles;
  const projectFiles = useProjectFiles(projectPath, atActive);

  const slashFilterText = slashFilter ?? "";
  const slashItems = (slashCommands ?? []).filter(
    (cmd) =>
      cmd.available &&
      (slashFilterText === "" ||
        cmd.name.toLowerCase().includes(slashFilterText.toLowerCase()) ||
        cmd.label.toLowerCase().includes(slashFilterText.toLowerCase())),
  );
  const fileItems = atToken !== null ? fuzzyRank(atToken, projectFiles, (f) => f, 12) : [];
  const suggestionsActive = slashFilter !== null ? slashItems.length > 0 : fileItems.length > 0;

  const closeSuggestions = useCallback(() => {
    setSlashFilter(null);
    setAtToken(null);
    setSuggestIndex(0);
  }, []);

  const updateSuggestions = useCallback(
    (value: string, caret: number) => {
      // 斜杠：行首 / 开头且尚无空白（不支持参数，输入空格即关闭）
      if (value.startsWith("/") && !/\s/.test(value)) {
        setSlashFilter(value.slice(1));
        setAtToken(null);
        setSuggestIndex(0);
        return;
      }
      setSlashFilter(null);
      // @ 文件（v0.9.0 需求10：行中触发——@ 前是非 ASCII 词字符即可，中文
      // 语句中间 @ 可用；邮箱/路径保护与关闭条件见 at-file.ts 规则单点）。
      if (!allowFiles) {
        setAtToken(null);
        return;
      }
      const token = detectAtToken(value.slice(0, caret));
      if (token !== null) {
        setAtToken(token);
        setSuggestIndex(0);
      } else {
        setAtToken(null);
      }
    },
    [allowFiles],
  );

  const commitSlash = useCallback(
    (name: string) => {
      // 需求7 补充（2026-11-24 用户裁决）：面板选中**只填入** `/name `，由用户
      // 补参后点发送——hub 内建命令在发送时本地执行，pi 动态命令发送后由 pi
      // 原生展开/执行。此前 hub 内建命令是「一选中就清空输入框并执行」。
      closeSuggestions();
      const token = `/${name} `;
      setMessage((prev) => {
        // 截掉行首 "/" + 当前过滤串，替换为 "/name "（保留其余草稿）。
        const next = slashFilter !== null && prev.startsWith("/")
          ? prev.slice(0, Math.max(0, prev.length - slashFilter.length - 1)) + token
          : prev + token;
        onDraftChange?.(next);
        return next;
      });
    },
    [closeSuggestions, onDraftChange, slashFilter],
  );

  const commitFile = useCallback(
    (relPath: string) => {
      const textarea = textareaRef.current;
      const caret = textarea?.selectionStart ?? message.length;
      const beforeCaret = message.slice(0, caret);
      const atIdx = beforeCaret.lastIndexOf("@");
      if (atIdx < 0) {
        closeSuggestions();
        return;
      }
      const basename = relPath.split("/").pop() || relPath;
      const next =
        message.slice(0, atIdx) + basename + message.slice(caret);
      closeSuggestions();
      setMessage(next);
      onDraftChange?.(next);
      // 复用既有附件管线：项目内文件以路径引用（发送时拼 JISHU_HUB_IMAGES 块）
      if (projectPath) {
        const localPath = `${projectPath.replace(/[\\/]+$/, "")}/${relPath}`;
        setFiles((prev) => {
          if (prev.some((f) => f.localPath?.replace(/\\/g, "/").toLowerCase() === localPath.replace(/\\/g, "/").toLowerCase())) {
            return prev;
          }
          const ext = basename.includes(".") ? basename.split(".").pop()!.toLowerCase() : "";
          const imageExts = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico"]);
          return [
            ...prev,
            {
              id: `at-${Date.now()}`,
              data: "",
              filename: basename,
              label: basename.replace(/\.\w+$/, ""),
              isImage: imageExts.has(ext),
              localPath,
            },
          ];
        });
      }
      requestAnimationFrame(() => {
        const pos = atIdx + basename.length;
        textarea?.setSelectionRange(pos, pos);
        textarea?.focus();
      });
    },
    [closeSuggestions, message, onDraftChange, projectPath, setFiles],
  );
  // stagedApiRef 的方法（挂载时建一次）按会话键直接读写上面的真源——不必是
  // 当前查看的会话：后台会话的回合在用户看着别的对话时结束，它的暂存照样
  // 能被领走（Route 2）。
  const claimedIdsForSession = useCallback((key: string) => {
    let ids = claimedStagedIdsBySessionRef.current.get(key);
    if (!ids) {
      ids = new Set<string>();
      claimedStagedIdsBySessionRef.current.set(key, ids);
    }
    return ids;
  }, []);

  const setStagedMessagesForSession = useCallback((key: string, updater: StagedMessageUpdater) => {
    const prev = stagedBySessionRef.current;
    const current = prev[key] ?? [];
    const next = typeof updater === "function" ? updater(current) : updater;
    let rest: Record<string, StagedMessage[]>;
    if (next.length === 0) {
      if (!(key in prev)) return;
      rest = { ...prev };
      delete rest[key];
    } else {
      if (next === current) return;
      rest = { ...prev, [key]: next };
    }
    stagedBySessionRef.current = rest;
    setStagedVersion((version) => version + 1);
  }, []);

  const setCurrentStagedMessages = useCallback((updater: StagedMessageUpdater) => {
    setStagedMessagesForSession(stagingSessionKey, updater);
  }, [setStagedMessagesForSession, stagingSessionKey]);

  // v0.8.1 需求7：按会话加载工具插件启用集（M0 修复：键 = 会话身份
  // stagingSessionKey——此前误用 activeSessionId（流式中止引用，每轮流结束
  // 必被置 null），导致切会话不刷新、写入全部落到暂存键）。
  // Array.isArray 防御：测试/异常环境下后端返回形状不符时不炸渲染。
  useEffect(() => {
    let cancelled = false;
    invokeCommand<SessionTool[]>("session_tool_list", { sessionId: stagingSessionKey })
      .then((tools) => {
        if (!cancelled) setSessionTools(Array.isArray(tools) ? tools : []);
      })
      .catch(() => {
        if (!cancelled) setSessionTools([]);
      });
    return () => {
      cancelled = true;
    };
  }, [stagingSessionKey]);

  // ── v0.10.1 需求5：输入框建议条——只认「项目标签 + 输入」 ──────────────────
  // 自动推荐是纯自动的，出现的推荐一定和当前项目对得上；项目标签和输入都对不上
  // 的一件不出，没有「入门推荐」这类兜底（宁缺毋滥）。命中与打分走与 hub 侧
  // 同一套规则（features/equipment/match，读同一份规则表与样例）。
  // 取用顺序：输入命中（2 分）→ 项目标签命中（具体 1 分 / 泛 0.5 分）→ 都没有
  // 就不出。标题写依据，项目依据点一下跳到管理页的项目画像。
  // 条目两类：未装件（点击出浮卡：口径小字 + 描述 + 安装钮，meta.via=input-bar，
  // 最多 3 件）+ 已装可引用的技能与插件（同一规则筛，最多 3 个，多出来的收进
  // 「更多」；输入里已经 @ 引用过的不出现）。
  // 配置闸：总开关 + input_bar 链路开关；× 关闭落 settings 持久化。
  interface SuggestItem {
    ref: string;
    title: string;
    stars: number;
    kind?: string;
    description?: string;
    starsBasis?: string;
    starsNote?: string;
    /** 技能市场的总下载量与取值时间（口径小字用）。 */
    downloads?: number | null;
    downloadsAt?: number | null;
  }
  const [sceneSuggest, setSceneSuggest] = useState<{
    basis: "input" | "project";
    /** 输入命中的那个词（标题用）。 */
    inputTerm?: string;
    /** 实际对上东西的项目标签（标题用；点一下跳到项目画像）。 */
    matchedTags: string[];
    installItems: SuggestItem[];
    mountItems: Array<{ id: string; title: string }>;
  } | null>(null);
  /** 已装技能的「更多 ▾」展开态（换一次建议就收起）。 */
  const [mountedMoreOpen, setMountedMoreOpen] = useState(false);
  // 草稿 debounce 快照（避免每个按键触发重算）。
  const [draftSnapshot, setDraftSnapshot] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setDraftSnapshot(message), 400);
    return () => clearTimeout(timer);
  }, [message]);

  // 项目画像：后端读一次会扫一遍项目顶层，所以按项目取一次，不跟着每次击键重取。
  // 推荐开关关着（默认）时不取（评审修复 C17）——画像只有建议条用得上。
  const [projectProfile, setProjectProfile] = useState<ProjectProfile | null>(null);
  useEffect(() => {
    if (!projectPath) {
      setProjectProfile(null);
      return;
    }
    let cancelled = false;
    void fetchEquipConfig()
      .then((config) => {
        if (cancelled || !config.enabled || !config.input_bar) return null;
        return fetchProjectProfile(projectPath);
      })
      .then((profile) => {
        if (profile && !cancelled) setProjectProfile(profile);
      })
      .catch(() => {
        // 配置读不到（= 按「关」处理）：这一挂载不取画像。
      });
    return () => {
      cancelled = true;
    };
  }, [projectPath]);

  useEffect(() => {
    if (!showSceneSuggest) {
      setSceneSuggest(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const [dismissed, config] = await Promise.all([
          invokeCommand<boolean>("get_scene_suggest_dismissed").catch(() => false),
          fetchEquipConfig(),
        ]);
        if (cancelled || dismissed || !config.enabled || !config.input_bar) {
          setSceneSuggest(null);
          return;
        }
        // 目录合并 + 已装集（三份台账同一处归一——与市场页、会话推荐卡同源）。
        const [curated, tagRows, installedRefs] = await Promise.all([
          invokeCommand<Array<{ id: string; kind: string; title: string; description: string; required: boolean; tags?: string[]; stars?: number }>>(
            "market_list_curated",
            { scene: null },
          ).catch(() => []),
          fetchEquipmentTags(),
          fetchInstalledRefs(),
        ]);
        if (cancelled) return;
        // 读不到已装集：已装态不明，不推荐（不把可能已装的当未装推）。
        if (!installedRefs) {
          setSceneSuggest(null);
          return;
        }
        const catalog = buildCatalog(curated ?? [], tagRows);
        const projectTags = (projectProfile?.tags ?? []).map((tag) => tag.tag);
        const hits = rankCandidates(catalog, {
          projectTags,
          input: draftSnapshot,
          installedRefs,
          officialOnly: !config.third_party,
          limit: MATCH_RULES.limits.suggest_install,
        });
        const installItems: SuggestItem[] = hits.map((h) => ({
          ref: h.ref,
          title: h.entry.title,
          stars: h.entry.stars,
          kind: h.entry.kind,
          description: h.entry.description,
          starsBasis: h.entry.stars_basis,
          starsNote: h.entry.stars_note,
          downloads: h.entry.downloads,
          downloadsAt: h.entry.downloads_at,
        }));

        // 已装可引用的：**已装技能本体**（用户装的 skill 类）∪ curated 非 required
        // 命中件。同一规则筛——只列和项目标签或输入对得上的；不按 enabled 过滤
        //（那是会话级挂载选中态，未挂恰是建议对象）。
        const curatedTagsOf = new Map((curated ?? []).map((c) => [c.id, c.tags ?? []]));
        const shelfTagsOf = new Map(tagRows.map((r) => [r.ref.replace(/^skillhub:/, ""), r.tags]));
        const seen = new Set<string>();
        const mountTargets: RankTarget[] = [];
        const titleOf = new Map<string, string>();
        for (const tool of sessionTools) {
          const isSkill = tool.category === "skill";
          const inCuratedNonRequired = (curated ?? []).some((c) => !c.required && c.id === tool.id);
          if (!(isSkill || inCuratedNonRequired)) continue;
          if (tool.injectable === false) continue;
          if (seen.has(tool.id)) continue;
          seen.add(tool.id);
          titleOf.set(tool.id, tool.display_name);
          mountTargets.push({
            ref: `installed:${tool.id}`,
            // 标签：货架里这件的标签 ∪ 官方件的标签；名称与说明也参与匹配。
            tags: [...new Set([...(shelfTagsOf.get(tool.id) ?? []), ...(curatedTagsOf.get(tool.id) ?? [])])],
            title: tool.display_name,
            // 已装的件没有「一句话说明才进推荐」这一说（它是用户自己装的）：
            // 说明为空时拿名称顶上，好让它过得了候选资格里的那一条。
            description: tool.description || tool.display_name,
            stars: 5,
          });
        }
        const mountedHits = rankCandidates(mountTargets, {
          projectTags,
          input: draftSnapshot,
          limit: MATCH_RULES.limits.mounted_more,
        });
        // 输入里已经用 @ 引用过的不再出现。
        const referenced = new Set([...draftSnapshot.matchAll(/@\[([^\]]+)\]/g)].map((m) => m[1]));
        const mountItems = mountedHits
          .filter((h) => !referenced.has(h.entry.title))
          .map((h) => ({ id: h.entry.ref.slice("installed:".length), title: h.entry.title }));
        if (installItems.length === 0 && mountItems.length === 0) {
          setSceneSuggest(null);
          return;
        }
        // 依据：输入命中排前，其次项目标签。写进标题的项目标签 = 真正对上了东西的那几个。
        const all = [...hits, ...mountedHits];
        const byInput = all.find((h) => h.basis === "input");
        const matchedTags = projectTags
          .filter((tag) =>
            all.some((h) => termHits(fold([...h.entry.tags, h.entry.title, h.entry.description ?? ""].join("\n")), tag)),
          )
          .slice(0, 3);
        if (!cancelled) {
          setMountedMoreOpen(false);
          setSceneSuggest({
            basis: byInput ? "input" : "project",
            inputTerm: byInput?.terms[0],
            matchedTags,
            installItems,
            mountItems,
          });
          devLog(
            "capability",
            `equip-suggest ${byInput ? "input" : "project"}: install=${installItems.map((i) => i.ref).join(",")} mount=${mountItems.map((i) => i.id).join(",")}`,
          );
        }
      } catch {
        if (!cancelled) setSceneSuggest(null);
      }
    })();
    return () => {
      cancelled = true;
    };
    // sessionTools 后到（会话工具清单异步装载）+ 草稿快照变化重算 + 项目画像
    // 到了 / 换项目重算。
  }, [showSceneSuggest, projectProfile, sessionTools, draftSnapshot]);

  const handleDismissSceneSuggest = useCallback(() => {
    setSceneSuggest(null);
    invokeCommand("set_scene_suggest_dismissed", { value: true }).catch(() => {});
  }, []);

  // 未装件浮卡（点击建议条胶囊展开：星级+描述+安装）。
  const [suggestPopover, setSuggestPopover] = useState<SuggestItem | null>(null);
  /** 这一件上次安装没成的原因（显示在浮卡里；换一件或关掉浮卡时清）。 */
  const [suggestError, setSuggestError] = useState<string | null>(null);
  const [suggestInstalling, setSuggestInstalling] = useState(false);
  // 撞名确认卡（扩展工具与已装能力重叠时弹出）——与市场页同一组件、同一份文案。
  const conflictAsk = useConflictAsker();
  const handleSuggestInstall = useCallback(async (item: { ref: string; title: string; description?: string }) => {
    setSuggestInstalling(true);
    setSuggestError(null);
    try {
      // 安装与结果判读都经 installRef（评审修复轮 R2 / R2-7：修前不看返回值，
      // 扩展撞名被后端回滚时照样把这件从建议条摘掉）。撞名且取消 = 保持未装，
      // 浮卡与建议条都保留。
      const result = await installRef(item.ref, { via: "input-bar", title: item.title }, conflictAsk.ask);
      if (result.kind === "declined") return;
      setSuggestPopover(null);
      // 装成即从建议条摘除该件（下次重算自然刷新）。
      setSceneSuggest((prev) =>
        prev ? { ...prev, installItems: prev.installItems.filter((i) => i.ref !== item.ref) } : prev,
      );
      // v0.10.1 需求5 F1：装完有下文——与其他入口同一个出口出引导卡（装了什么 /
      // 要不要配置 / 怎么用）。执行时已装的不算这次装的，不出卡。
      if (result.kind === "installed") {
        void showGuideForRefs([{ ref: item.ref, title: item.title, description: item.description }]);
      }
    } catch (e) {
      // 没装成：原因显示在浮卡里，浮卡与建议条都保留（可以重试）。出口交出来的
      // 已经是给用户看的文字（二轮评审 R3 P2-7：修前这里什么都不显示，转圈停了、
      // 浮卡原样留着——「无法读取已安装清单，本次未安装」这类原因只有这一条路径到不了用户眼前）。
      setSuggestError(userFacingError(e));
    } finally {
      setSuggestInstalling(false);
    }
  }, [conflictAsk.ask]);

  /** 在光标处插入 `@[显示名] ` token（+ 菜单点击入口）。 */
  const insertToolToken = useCallback((displayName: string) => {
    const textarea = textareaRef.current;
    const token = `@[${displayName}] `;
    if (!textarea) {
      setMessage((prev) => prev + token);
      return;
    }
    const caret = textarea.selectionStart ?? message.length;
    const next = message.slice(0, caret) + token + message.slice(caret);
    setMessage(next);
    onDraftChange?.(next);
    requestAnimationFrame(() => {
      const pos = caret + token.length;
      textarea.setSelectionRange(pos, pos);
      textarea.focus();
    });
  }, [message, onDraftChange]);

  /** v0.9.1 需求4 修复五（重构，取代修复四的运行时同步）：「外滚内长」——
   * 固定高度的滚动容器（inputScrollRef）内，mirror（in-flow 撑起内容高度）
   * 与 textarea（absolute 覆盖同几何、自身 overflow hidden 永不内部滚动）随
   * 同一条滚动条整体滚动。两层对齐由 DOM 构造保证，无需 scrollTop/滚动条
   * 占宽逐项同步（修复四的同步方案在 WebView2 下滚动后仍出现两层视口错位
   * 重影，用户 2026-09-05 二次实测）。 */
  const inputScrollRef = useRef<HTMLDivElement>(null);
  /** mirror（in-flow 文本层）引用——撑高量测基准（见 syncProportionalInputHeight）。 */
  const inputMirrorRef = useRef<HTMLDivElement>(null);

  /** v0.9.1 需求4 测试期修复二/六：输入框高度随宽度等比伸缩——基准：初始
   * 内容宽 820px ↔ 空态高 76px；宽度自适应（70%）后高度同比变高（用户裁决：
   * 保持初始宽高比）；窄于基准不缩。
   *
   * 修复六（用户 2026-09-06 新裁决，取代修复四"恒定高度"）：内容可撑高
   * 输入框，但有**约 11 行文字**的高度上限——超出上限才内部滚动；发送后
   * 消息清空即回到初始高度。高度 = clamp(mirror 内容高, 76×scale 地板,
   * (11×20+24)×scale 上限)：20px = text-sm 行高（1.25rem），24 = mirror
   * 自身 py-3 上下 padding。量高用 mirror.offsetHeight（真实文本层）——
   * 不能用 scroller.scrollHeight（≥ clientHeight，收缩时读不出更小值，
   * 撑高后删行就缩不回去了）。
   *
   * 宽度守卫（修复三）：写高度会改变容器尺寸、再次触发 ResizeObserver——
   * 回声通知宽度未变，跳过即断开回环（否则浏览器报「ResizeObserver loop
   * completed with undelivered notifications」）；内容驱动路径（键入/粘贴/
   * 回填/发送清空，经 [message] effect）传 force 绕过守卫。 */
  const lastProportionalWidthRef = useRef(0);
  const syncProportionalInputHeight = useCallback((options?: { force?: boolean }) => {
    const root = inputRootRef.current;
    const scroller = inputScrollRef.current;
    const mirror = inputMirrorRef.current;
    if (!root || !scroller) return;
    const width = root.clientWidth;
    if (width <= 0) return;
    if (!options?.force && width === lastProportionalWidthRef.current) return;
    lastProportionalWidthRef.current = width;
    const scale = Math.max(1, width / 820);
    const minH = Math.round(76 * scale);
    const maxH = Math.round((11 * 20 + 24) * scale);
    const contentH = mirror?.offsetHeight ?? 0;
    const h = Math.max(minH, Math.min(contentH, maxH));
    scroller.style.height = `${h}px`;
    scroller.style.minHeight = `${minH}px`;
    scroller.style.maxHeight = `${maxH}px`;
  }, []);

  /** 内容变化即时重算高度：键入/粘贴/回填/发送清空统一入口——发送后
   * message 归空，mirror 塌回 padding 高度，高度落回地板即"恢复初始高度"。 */
  useEffect(() => {
    syncProportionalInputHeight({ force: true });
  }, [message, syncProportionalInputHeight]);

  /** 键入/回填后跟随光标：光标在末尾（常见键入与停止回填场景）滚到底；
   * 中间位置不打断用户滚轮（textarea 全内容高度、自身不滚，光标定位由
   * 用户滚动控制）。 */
  const scrollInputCaretIntoView = useCallback(() => {
    const scroller = inputScrollRef.current;
    const textarea = textareaRef.current;
    if (!scroller || !textarea) return;
    if ((textarea.selectionStart ?? 0) >= textarea.value.length - 1) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  }, []);

  // 容器宽度变化（窗口缩放/最大化/侧栏开合）即时重算；挂载时先同步一次。
  // RO 回调走宽度守卫（自身写高度引发的回声通知宽度未变，跳过断开回环）。
  useEffect(() => {
    const root = inputRootRef.current;
    if (!root) return;
    syncProportionalInputHeight();
    const observer = new ResizeObserver(() => syncProportionalInputHeight());
    observer.observe(root);
    return () => observer.disconnect();
  }, [syncProportionalInputHeight]);

  /** M2：+ 菜单勾选切换会话启用集（会话级真源；乐观更新 + 失败回滚提示，
   * 不再静默吞错）。key 与发送同源（stagingSessionKey——新会话勾选落暂存
   * 键，首条消息由后端 compose 前迁移到会话键）。 */
  useImperativeHandle(
    ref,
    () => ({
      focus: () => textareaRef.current?.focus(),
      // v0.9.1 需求3 #1：停止清队回填——被清空的排队文本追加到草稿尾部
      // （多条换行拼接），同步草稿持久化（onDraftChange）并聚焦、光标置末。
      restoreTexts: (texts: string[]) => {
        const addition = texts.filter((text) => text.trim().length > 0).join("\n");
        if (!addition) return;
        const current = messageRef.current;
        const next = current.trim().length > 0 ? `${current}\n${addition}` : addition;
        messageRef.current = next;
        setMessage(next);
        onDraftChange?.(next);
        requestAnimationFrame(() => {
          const textarea = textareaRef.current;
          if (!textarea) return;
          const pos = next.length;
          textarea.setSelectionRange(pos, pos);
          textarea.focus();
          // 程序性回填（末尾）后滚动容器跟到底，尾部可见（修复五结构）。
          scrollInputCaretIntoView();
        });
      },
      // 需求9 #8：替换语义回填——预填专用（restoreTexts 追加语义保留给停止
      // 清队回填），同步草稿持久化避免 localStorage 旧草稿闭环再混入。
      setText: (text: string) => {
        const next = text;
        messageRef.current = next;
        setMessage(next);
        onDraftChange?.(next);
        if (!next) return;
        requestAnimationFrame(() => {
          const textarea = textareaRef.current;
          if (!textarea) return;
          const pos = next.length;
          textarea.setSelectionRange(pos, pos);
          textarea.focus();
          scrollInputCaretIntoView();
        });
      },
    }),
    [onDraftChange, scrollInputCaretIntoView],
  );

  // Expose the staging-area lifecycle to the parent (Route 2: auto-send at
  // turn_complete). Set up ONCE on mount; methods take an explicit sessionKey
  // and read live refs so they always target the right session — including a
  // background session whose turn completed while the user views another.
  useEffect(() => {
    if (!stagedApiRef) return;
    stagedApiRef.current = {
      claimAll: (sessionKey: string) => {
        const claimedIds = claimedIdsForSession(sessionKey);
        const staged = stagedBySessionRef.current[sessionKey] ?? [];
        const unclaimed = staged.filter((m) => !claimedIds.has(m.id));
        for (const m of unclaimed) claimedIds.add(m.id);
        setStagedMessagesForSession(sessionKey, []);
        return unclaimed;
      },
      restore: (sessionKey: string, messages: StagedMessage[]) => {
        const claimedIds = claimedIdsForSession(sessionKey);
        for (const m of messages) claimedIds.delete(m.id);
        // 需求11 #2 逐条发送：放回=保序插回**队首**（领取时的原序在前，
        // 失败回滚与「发一条放回剩余」都不被打乱；期间新暂存的排其后）。
        setStagedMessagesForSession(sessionKey, (prev) => [...messages, ...prev]);
      },
      moveKey: (from: string, to: string) => {
        if (from === to) return;
        const moving = stagedBySessionRef.current[from];
        if (moving && moving.length > 0) {
          setStagedMessagesForSession(from, []);
          setStagedMessagesForSession(to, (prev) => [...prev, ...moving]);
        }
        // 已领取标记随条目搬到新键（同一条消息不会因换键被再领一次）。
        const claimed = claimedIdsForSession(from);
        if (claimed.size > 0) {
          const target = claimedIdsForSession(to);
          for (const id of claimed) target.add(id);
          claimed.clear();
        }
      },
      stage: (sessionKey: string, message: StagedMessage) => {
        setStagedMessagesForSession(sessionKey, (prev) => [...prev, message]);
      },
    };
  }, [claimedIdsForSession, setStagedMessagesForSession, stagedApiRef]);

  // Derive whether current session is streaming (per-session, parallel-safe)
  const isOwnStreaming = useIsSessionStreaming(sessionId);
  const isOwnAbortStreaming = useIsSessionStreaming(activeSessionId);
  const isStreaming = isSessionStreamingProp || isOwnStreaming || isOwnAbortStreaming;

  // Reset sending state when stream finishes for this session
  useEffect(() => {
    if (!isStreaming && sending) {
      setSending(false);
      setActiveSessionId(null);
    }
  }, [isStreaming, sending]);

  // 这个会话从「回合在跑」翻回「不在跑」以后，待发送区里还有话没发出去 = 这些话进队时页面以为回合还在跑，
  // 可回合其实早结束了（比如在别的页面上跑完的，「回合结束」事件没经过这一页）。待发送区平时只在回合结束
  // 事件里投递，这种时候不会再有事件——这里叫壳层补领一条（和回合结束同一个出口；领不到就什么都不发生）。
  // 先让一让：正常收尾时下一轮（或排队的压缩）在同一个事件里就起来了，待发送区随之被领空；
  // 翻回空闲只是那个间隙的话，这一声不会发出去。
  const wasStreamingForStagedRef = useRef(false);
  useEffect(() => {
    if (isStreaming) {
      wasStreamingForStagedRef.current = true;
      return;
    }
    if (!wasStreamingForStagedRef.current) return;
    wasStreamingForStagedRef.current = false;
    const key = stagingSessionKey;
    const timer = setTimeout(() => {
      const waiting = stagedBySessionRef.current[key] ?? [];
      if (waiting.length === 0) return;
      devLog("session", "会话翻回空闲了，待发送区里还有话没发出去", { session: key, waiting: waiting.length });
      onStagedStranded?.(key);
    }, 800);
    return () => clearTimeout(timer);
  }, [isStreaming, stagingSessionKey, onStagedStranded]);

  // When the user switches to a different session, clear the local "active" abort
  // reference so the Stop button targets the new session, not the previous send.
  // (The claimed-id sets are keyed per session and stay — a staged message that
  // was claimed is not delivered twice when the user comes back.)
  useEffect(() => {
    setActiveSessionId(null);
  }, [sessionId]);

  // 「+」菜单和权限菜单：点到工具条外面关、按 Esc 关（v0.10.1 需求1 A2-2：浮层一律 Esc 可关——
  // 原来只挂了「点外面」的监听，按 Esc 没反应）。两个面板都画在 toolbarRef 里面。
  useDismiss(toolbarRef, toolMenuOpen, () => setToolMenuOpen(false));
  useDismiss(toolbarRef, accessMenuOpen, () => setAccessMenuOpen(false));

  const placeholder = placeholderOverride ?? (
    files.length === 0
      ? t("sessions.chatPlaceholder")
      : files.length === 1
        ? t("sessions.chatPlaceholderSingleFile", { agent: agentDisplayName ?? t("sessions.currentAgent") })
        : t("sessions.chatPlaceholderMultiFile")
  );
  // 发送改道在途（外面正拿上一句话建任务，v0.10.0 需求2）：这段时间发送钮灰着、回车 / 再点发送都不再交出去——
  // 中间再按一次会建出第二个任务。ref 是闸（按下去当场生效，不等重画）；state 只管按钮的样子。`sending`
  // 顶不上这个用处：没有流的时候它一置位就被上面那条效果复位。
  // ref 里放的是「在途的那一次」的牌子：发起页按一下回车，闸在存附件之前就合上（带文件时要先等上传完，这段时间
  // 再按一次会再存一遍文件、再建一个任务——二轮评审 R2-A P1）；汇集点上的闸凭着牌子认得「这是我自己那一次」。
  const redirectedInFlightRef = useRef<object | null>(null);
  const [redirectedInFlight, setRedirectedInFlight] = useState(false);
  // 现在能不能发：有内容，外面没有说「还没准备好接」（sendDisabled），上一句也不在途。
  const canSend = !sendDisabled && !redirectedInFlight && (message.trim().length > 0 || files.length > 0);

  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      if (!allowFiles) return;
      const imageExts = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico"]);
      const items = e.clipboardData.items;
      const osFiles = e.clipboardData.files;

      // 1. OS file copy (Windows: files appear in clipboardData.files, not items)
      if (osFiles && osFiles.length > 0) {
        let hasNonText = false;
        for (let i = 0; i < items.length; i++) {
          if (!items[i].type.startsWith("text/")) { hasNonText = true; break; }
        }
        if (!hasNonText) {
          e.preventDefault();
          // Get actual file paths from system clipboard via backend
          invokeCommand<string[]>("get_clipboard_file_paths").then((clipPaths) => {
            const newFiles: AttachedFile[] = [];
            Array.from(osFiles).forEach((file, i) => {
              const filename = file.name || `file-${i + 1}`;
              const ext = filename.includes(".") ? filename.split(".").pop()!.toLowerCase() : "";
              const isImage = imageExts.has(ext) || file.type.startsWith("image/");
              const idx = files.length + i + 1;

              // Match clipboard path by filename
              const clipPath = clipPaths?.find((p) => {
                const clipName = p.replace(/\\/g, "/").split("/").pop();
                return clipName === filename;
              });

              if (clipPath && projectPath && isInsideProject(clipPath, projectPath)) {
                // Project-local file: reference path directly, no base64 needed
                newFiles.push({
                  id: `paste-${Date.now()}-${i}`,
                  data: "",
                  filename,
                  label: isImage ? t("projects.imageLabel", { index: idx }) : filename.replace(/\.\w+$/, ""),
                  isImage,
                  localPath: clipPath,
                });
              } else {
                // External file or unknown path: read base64
                const reader = new FileReader();
                reader.onload = () => {
                  const base64 = (reader.result as string).split(",")[1];
                  const entry: AttachedFile = {
                    id: `paste-${Date.now()}-${i}`,
                    data: base64,
                    filename,
                    label: isImage ? t("projects.imageLabel", { index: idx }) : filename.replace(/\.\w+$/, ""),
                    isImage,
                  };
                  if (clipPath) entry.localPath = clipPath;
                  setFiles((prev) => [...prev, entry]);
                };
                reader.readAsDataURL(file);
                return; // skip push below, handled in async callback
              }

              setFiles((prev) => [...prev, ...newFiles.splice(0)]);
            });

            // Push any remaining local files that were added synchronously
            if (newFiles.length > 0) {
              setFiles((prev) => [...prev, ...newFiles]);
            }
          }).catch(() => {
            // Fallback: read as base64 without path detection
            const newFiles: AttachedFile[] = [];
            Array.from(osFiles).forEach((file, i) => {
              const filename = file.name || `file-${i + 1}`;
              const ext = filename.includes(".") ? filename.split(".").pop()!.toLowerCase() : "";
              const isImage = imageExts.has(ext) || file.type.startsWith("image/");
              const idx = files.length + i + 1;
              const reader = new FileReader();
              reader.onload = () => {
                const base64 = (reader.result as string).split(",")[1];
                newFiles.push({
                  id: `paste-${Date.now()}-${i}`,
                  data: base64,
                  filename,
                  label: isImage ? t("projects.imageLabel", { index: idx }) : filename.replace(/\.\w+$/, ""),
                  isImage,
                });
                if (newFiles.length === osFiles.length) {
                  setFiles((prev) => [...prev, ...newFiles]);
                }
              };
              reader.readAsDataURL(file);
            });
          });
          return;
        }
      }

      // 2. Blob-based paste (screenshots, image copies from browser, etc.)
      const newFiles: AttachedFile[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.type.startsWith("text/")) continue;
        const file = item.getAsFile();
        if (!file) continue;
        const reader = new FileReader();
        reader.onload = () => {
          const base64 = (reader.result as string).split(",")[1];
          const idx = files.length + newFiles.length + 1;
          const isImage = file.type.startsWith("image/");
          newFiles.push({
            id: `paste-${Date.now()}-${i}`,
            data: base64,
            filename: file.name || (isImage ? `pasted-image-${idx}.png` : `pasted-file-${idx}`),
            label: isImage ? t("projects.imageLabel", { index: idx }) : (file.name || t("projects.defaultFileLabel", "文件{{index}}", { index: idx })).replace(/\.\w+$/, ""),
            isImage,
          });
          setFiles((prev) => [...prev, ...newFiles.splice(0)]);
        };
        reader.readAsDataURL(file);
      }
    },
    [allowFiles, files.length, projectPath, t, setFiles],
  );

  const handleFileSelect = async () => {
    if (!allowFiles || !projectPath || disabled || sending || isStreaming) return;
    const selected = await open({ multiple: true, directory: false });
    if (!selected) return;
    const paths = Array.isArray(selected) ? selected : [selected];

    const newFiles: AttachedFile[] = paths.map((filePath, i) => {
      const filename = filePath.replace(/\\/g, "/").split("/").pop() || "file";
      const ext = filename.includes(".") ? filename.split(".").pop()!.toLowerCase() : "";
      const imageExts = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico"]);
      const isImage = imageExts.has(ext);
      const local = isInsideProject(filePath, projectPath);
      const idx = files.length + i + 1;

      return {
        id: `file-${Date.now()}-${i}`,
        data: local ? "" : "",  // will be filled below if needed
        filename,
        label: isImage ? t("projects.imageLabel", { index: idx }) : filename.replace(/\.\w+$/, ""),
        isImage,
        localPath: local ? filePath : undefined,
      };
    });

    // For external files, read base64 via backend command
    for (let i = 0; i < newFiles.length; i++) {
      if (!newFiles[i].localPath) {
        try {
          const base64 = await invokeCommand<string>("read_file_as_base64", { path: paths[i] });
          newFiles[i].data = base64;
        } catch {
          newFiles[i].data = "";
        }
      }
    }

    setFiles((prev) => [...prev, ...newFiles]);
  };

  const handleLabelChange = (id: string, label: string) => {
    setFiles((prev) => prev.map((f) => (f.id === id ? { ...f, label } : f)));
  };

  const handleRemoveFile = (id: string) => {
    setFiles((prev) => prev.filter((f) => f.id !== id));
  };

  // 发送目标会话 id（M0 修复：与 sendPreparedMessage 同源——续聊用真实
  // sessionId，新会话用 pending-<ts>；调用方先算好传入，保证工具集写入键
  // 与 send_message 携带的 sessionId 严格一致，不再各算各的）。
  const nextPendingId = useCallback(
    () => sessionId || `pending-${Date.now()}`,
    [sessionId],
  );

  /** M5 → v0.9.0 需求3 方案 C：发送/引导共用的消息组装（单源）。用户裁决保持
   * workbuddy 形态：本条消息里的 @[token] 集合 = 本条工具集（所见即所得，空
   * token = 本条不带工具）。消息文本不再嵌 [JISHU-TOOLS] 标记——工具快照
   * 以 toolIds 返回值显式传递（流式渲染/引导占位用），回放由后端从注入块
   * 派生（extract_tool_snapshot）。 */
  // v0.9.8 评审修复轮 R1-5：这里只负责**算出本条消息的工具引用**（流式
  // 渲染 pill、引导占位用）并同步 + 菜单勾选态。「把工具集写进会话」不再
  // 由各个出口各自做——「本条带哪些工具」完全由消息文本决定，后端
  // send_message 入口统一解析写入（所有用户消息出口的必经点）；回合结束
  // 自动发送、停止后重发等出口此前绕过这里直接发原文，消息里点名的
  // 工具说明不注入。
  const composeOutgoing = useCallback(
    (rawText: string): { message: string; sessionKey: string; toolIds: string[]; plain: string } => {
      const sessionKey = nextPendingId();
      const hasTokens = TOOL_TOKEN_RE.test(rawText);
      TOOL_TOKEN_RE.lastIndex = 0;
      if (!hasTokens && !sessionTools.some((t) => t.enabled)) {
        return { message: rawText, sessionKey, toolIds: [], plain: rawText };
      }
      const { text: strippedText, toolIds } = extractToolTokens(rawText, sessionTools);
      setSessionTools((prev) =>
        prev.map((t) => ({ ...t, enabled: toolIds.includes(t.id) })),
      );
      return { message: strippedText, sessionKey, toolIds, plain: stripToolTokens(strippedText, sessionTools) };
    },
    [nextPendingId, sessionTools],
  );

  // v0.9.4 需求8 补充（用户实测：steer 带附件/图片丢失）：附件上传管线
  // 提取共用——普通发送与引导暂存（steering）同源。返回文件标记行
  //（批次/路径引用，模型经 Read 工具查看），空数组表示无附件。
  const saveInputFiles = useCallback(
    async (inputFiles: AttachedFile[]): Promise<string[]> => {
      if (!projectPath || inputFiles.length === 0) return [];
      const localFiles = inputFiles.filter((f) => f.localPath && projectPath && isInsideProject(f.localPath, projectPath));
      const externalPathFiles = inputFiles.filter((f) => f.localPath && !(projectPath && isInsideProject(f.localPath, projectPath)));
      const uploadFiles = inputFiles.filter((f) => !f.localPath);
      const allFileLines = [];
      for (const f of localFiles) {
        allFileLines.push(`${f.label}: ${f.localPath}`);
      }
      const filesToUpload = [...uploadFiles, ...externalPathFiles];
      if (filesToUpload.length > 0) {
        for (const f of externalPathFiles) {
          if (!f.data && f.localPath) {
            try {
              f.data = await invokeCommand("read_file_as_base64", { path: f.localPath });
            } catch { f.data = ""; }
          }
        }
        const payload = filesToUpload.map((f) => ({
          data: f.data,
          filename: f.filename,
          label: f.label || null,
        }));
        const saved = await invokeCommand<SavedFile[]>("save_session_files", {
          projectPath,
          // v0.9.7 需求5 E5：默认空间上传按会话分目录（新会话首传为 null，
          // 后端沿平铺——首条消息带附件先于会话创建）。
          sessionId: sessionId ?? null,
          files: payload,
        });
        for (const sv of saved) {
          allFileLines.push(`${sv.label}（批次 ${sv.batch_id}）: ${sv.path}`);
        }
      }
      return allFileLines;
    },
    [projectPath, sessionId],
  );

  // 发送没成时把原文放回输入框（普通发送、扩展命令在输出中直发、发起任务三处共用）。
  // 清空发生在发起（乐观流起来）的那一刻，到「没成」判定之间人可能又打了字：
  // 输入框空着就放回原文；已有新字则原文在前、新字跟在后面，中间空一行——不许丢任何一边。
  // 附件放回现有附件的前面。messageRef 读的是最新草稿（发起那次渲染的闭包值会停在原地）；
  // 调用方清空时要同步把 messageRef.current 置空（与 restoreTexts / setText 同一条
  // 规矩）——发送当场被拒、还没重画时，不能把清空前的旧草稿当成「新打的字」。
  const restoreDraftAfterFailedSend = (sent: string, sentFiles: AttachedFile[]) => {
    const current = messageRef.current;
    const next = current.trim().length > 0 ? `${sent}\n\n${current}` : sent;
    messageRef.current = next;
    setMessage(next);
    onDraftChange?.(next);
    setFiles((prev) => (sentFiles.length > 0 ? [...sentFiles, ...prev] : prev));
  };

  const sendPreparedMessage = async (
    fullMessage: string,
    clearComposer: boolean,
    pendingIdOverride?: string,
    toolIds?: string[],
    options?: {
      extensionCommand?: boolean;
      /** 附件说明块之前的那一段（`@[…]` 已摘掉）——发送改道时外面拿它当任务目标；不给就是 `fullMessage`。 */
      plainText?: string;
      /** 发送改道那一次的牌子：闸是在存附件之前合上的，汇集点凭着它认得「这是我自己那一次」。 */
      redirectToken?: object;
    },
  ) => {
    if (!projectPath) {
      throw new Error("project path is required");
    }
    // 发送改道在途：这句话不交出去（外面正拿上一句建任务），原文留在输入框里——除非它就是在途的那一次自己。
    // 闸放在这个汇集点上，所以每个出口都过它：回车 / 点发送、斜杠命令、提问卡的回答、暂存区的引导。
    // 后两个出口（`clearComposer = false` 的那两处）在发起页上走不到——发起页是新会话，没有进行中的回合，
    // 也就没有提问卡和暂存区。
    const inFlight = redirectedInFlightRef.current;
    if (onSubmitMessage && inFlight !== null && inFlight !== options?.redirectToken) return;

    // 扩展命令就是命令本身：不经发送前钩子（它面向「发给智能体的消息」，
    // 改写后引擎拿到的就不是这条命令了）。
    const handled = options?.extensionCommand ? false : await onBeforeSend?.(fullMessage);
    if (handled) {
      if (clearComposer) {
        setMessage("");
        onDraftChange?.("");
        setFiles([]);
      }
      setSending(false);
      setActiveSessionId(null);
      return;
    }

    const pendingId = pendingIdOverride ?? (sessionId || `pending-${Date.now()}`);
    setActiveSessionId(pendingId);

    if (onSubmitMessage) {
      // 发起的那一次在 `handleSend` 里就把闸合上了；从别的出口进来、走到这里闸还开着的，现在合上。
      if (redirectedInFlightRef.current === null) {
        redirectedInFlightRef.current = options?.redirectToken ?? {};
        setRedirectedInFlight(true);
      }
        if (onMessageSent) onMessageSent(pendingId, fullMessage, toolIds);
        // 发起的那一次：通知把直播起起来了（页面自己的直播渲染画那句话），输入框这里同时清空——后端建任务要
        // 一两秒到十几秒，输入框里再留着原文，屏幕上同一句话就有两份。没建成（外面抛错）时把原文和附件放回来，
        // 直播由页面那一侧的失败回退收掉，和普通发送没发成一个样。
        const restore = clearComposer ? { message, files } : null;
        if (clearComposer) {
          setMessage("");
          messageRef.current = "";
          onDraftChange?.("");
          setFiles([]);
        }
        try {
          const result = await onSubmitMessage(fullMessage, {
            text: options?.plainText ?? fullMessage,
            toolIds: toolIds ?? [],
            liveId: pendingId,
          });
          if (result?.sessionId && result.sessionId !== pendingId) {
            setActiveSessionId(result.sessionId);
          }
        } catch (err) {
          if (restore) {
            // 放回去不冲掉这段时间里新打的字（原文在前、新字跟在后面）。
            restoreDraftAfterFailedSend(restore.message, restore.files);
          }
          throw err;
        } finally {
          // 成了、没成都收尾（没成时原文已经放回输入框里，原因由 handleSend 交给页面提示）。
          redirectedInFlightRef.current = null;
          setRedirectedInFlight(false);
          setSending(false);
          setActiveSessionId(null);
        }
      return;
    }

    streamStore.start(pendingId, fullMessage, toolIds ?? [], options);
    if (onMessageSent) onMessageSent(pendingId, fullMessage, toolIds);

    // 输入框在乐观流起来的这一刻就清空（v0.10.1 缺陷修复：原来等 send_message 返回
    // 才清，新会话第一次发送要先等引擎起来（一两秒），这段时间里接着打的字会在返回
    // 的那一下被一并清掉）。没成时由 restoreDraftAfterFailedSend 把原文放回去。
    // 命令只带文本：附件对命令没有意义（随消息组装还会拼进命令参数），扩展命令
    // 不清附件、也就不放回。
    // 放回去的是按回车那一刻的草稿（`message`）；清空的也只清这一段——走到这里之前
    // 可能等过（带附件要先上传），那段等待里接着打的字留在输入框里，不跟着这句话走。
    const restore = clearComposer ? { message, files: options?.extensionCommand ? [] : files } : null;
    if (clearComposer) {
      const rest = withoutSentDraft(messageRef.current, message);
      messageRef.current = rest;
      setMessage(rest);
      onDraftChange?.(rest);
      if (!options?.extensionCommand) setFiles([]);
    }

    let chatSession: ChatSession;
    try {
      chatSession = await invokeCommand<ChatSession>(
        "send_message",
        {
          agentId: agentId ?? "",
          projectPath,
          sessionId: pendingId,
          message: fullMessage,
        },
      );
    } catch (err) {
      // 这次发送没有成立：上面刚起的那条乐观流（界面上的「正在赶来」）没有人给它收尾——
      // 没有回合，永远不会有回合事件来终结它。不收掉的话界面一直停在「正在赶来」、
      // 停止钮常亮，原因只进了控制台（收口轮在安装包上实跑抓到）。谁起的流谁收尾；
      // 原文已经放回输入框里，原因由 handleSend 交给页面提示。
      streamStore.drop(pendingId);
      setActiveSessionId(null);
      if (restore) restoreDraftAfterFailedSend(restore.message, restore.files);
      throw err;
    }
    // v0.9.4 需求12：send 受理确认（spawn 完成 + prompt 已发出）——阶段文案
    // 从②「正在赶来」切③「思考中」（模型首响应慢不再误导为连接中）。
    // C20：携带 process_id（连接世代）——新进程重连不凭旧记忆直升③。
    streamStore.noteProcess(pendingId, chatSession.process_id);
    streamStore.markPromptAccepted(pendingId, chatSession.process_id);

    setActiveSessionId(chatSession.session_id);
    if (chatSession.session_id !== pendingId) {
      streamStore.alias(pendingId, chatSession.session_id);
    }
  };

  const handleSend = async () => {
    if (!projectPath || disabled || sendDisabled || redirectedInFlightRef.current) return;
    if (!message.trim() && files.length === 0) return;

    // ── hub 内建命令（/compact 等）：发送时本地执行 ──
    // 需求7 补充（2026-11-24 用户裁决）：内建命令在发送时本地执行——不发给
    // 智能体，也不进暂存区；立即执行还是排队由执行方决定（压缩与普通消息
    // 等价处理：回合进行中进待发送区，见页面的压缩请求入口）。
    const matchedEntry = findSlashCommandEntry(message, slashCommands);
    // 命令不可用时要弹提示：先把斜杠面板收起来——它浮在输入框上方、层级比弹窗还高，「没有匹配的命令」那一条会压在弹窗文字上。
    if (matchedEntry && (!matchedEntry.local || !matchedEntry.available)) closeSuggestions();
    if (matchedEntry?.local) {
      const localCommand = findLocalSlashCommand(message, slashCommands);
      if (!localCommand) {
        // 当前端不可用的内建命令（面板里不显示）：手输也不执行。输入框
        // 不清空，交给页面给出提示。
        onSlashCommandUnavailable?.(matchedEntry.name, matchedEntry.unavailableHint);
        return;
      }
      if (!onSlashCommand) return; // 没有执行器：不动输入，也不当作消息发出去
      setMessage("");
      onDraftChange?.("");
      // 命令执行与附件无关：附件留在输入框，随下一条消息走。
      await onSlashCommand(localCommand.name, localCommand.args);
      return;
    }
    // 面板里当前不可用的扩展命令（比如发起任务的页面上不列它们）：手输也不发——不然它会被当成一句话发出去。
    // 和不可用的内建命令一样：输入框不清空，交给页面给出提示。
    if (matchedEntry && !matchedEntry.available) {
      onSlashCommandUnavailable?.(matchedEntry.name, matchedEntry.unavailableHint);
      return;
    }

    // ── 扩展命令：引擎立即执行，不落用户消息、不起回合（与 pi 原生 TUI 一致）──
    const extensionCommand = findExtensionSlashCommand(message, slashCommands);
    // 正在输出时引擎同样立即执行——目标就是当前流所属的会话。
    const liveKey = activeSessionId ?? sessionId;
    const liveTarget = liveKey ? streamStore.getState(liveKey)?.resolvedId ?? liveKey : null;
    if (extensionCommand && (!isStreaming || liveTarget)) {
      const text = message.trim();
      // 输入历史记录用户原始输入（A6）：发送即入列。
      pushInputHistory(historyScope, message);
      setHistoryPos(null);
      draftBeforeHistoryRef.current = "";
      if (isStreaming) {
        // 不进待发送区、不开乐观流、不显示气泡；出错走既有的错误事件。
        // 输入框在这一刻就清空、不等 send_message 返回（与普通发送同一条规矩：
        // 返回的那一下才清会连这段时间里接着打的字一起清掉）；没成时原文放回
        // 输入框。`message` 是这一次渲染的闭包值，清空 / 放回都不改它，放回用的
        // 就是刚发出去的原文；附件不随命令走，本来就没清、不放回。
        setMessage("");
        messageRef.current = "";
        onDraftChange?.("");
        try {
          await invokeCommand<ChatSession>("send_message", {
            agentId: agentId ?? "",
            projectPath,
            sessionId: liveTarget,
            message: text,
          });
        } catch (err) {
          restoreDraftAfterFailedSend(message, []);
          devLog("session", "Failed to send extension command:", err);
        }
        return;
      }
      setSending(true);
      try {
        await sendPreparedMessage(text, true, nextPendingId(), [], { extensionCommand: true });
      } catch (err) {
        devLog("session", "Failed to send extension command:", err);
        setSending(false);
      }
      return;
    }

    // If the agent is currently streaming, stage the message instead of
    // interrupting the output. The user can then click "Guide" on the
    // staged message to deliver it (stop+send or steer).
    // v0.10.2 需求15 批次02（E48）：主会话正被引擎代跑一轮方案时也一样——发送不直达后端，
    // 进待发送区等那一轮结束（那一刻不一定有流可看，所以不能只靠 isStreaming）。
    if (isStreaming || queueBehindPlanTurn !== null) {
      // v0.9.4 需求8 补充：暂存同步入列（files 随行，UI 即时可见）；附件
      // 上传后台执行并回填 fileLines——旧实现 files 直接丢弃，带图引导
      // 丢失附件（用户实测）。引导发送时若上传未完成则兜底等待。
      // 进了待发送区记一笔（带是哪一路让页面以为回合还在跑的）：这句话要等「回合结束」才会发出去，
      // 卡住的时候靠这一笔对时间线。
      devLog("session", "一句话进了待发送区", {
        session: stagingSessionKey,
        why:
          queueBehindPlanTurn !== null
            ? "等主智能体出完方案"
            : isSessionStreamingProp
              ? "页面被告知这个会话在输出"
              : isOwnStreaming
                ? "这个会话的流还没收"
                : "上一条发送的流还没收",
      });
      const stagedId = crypto.randomUUID();
      const stagedFiles = files;
      setCurrentStagedMessages((prev) => [
        ...prev,
        {
          id: stagedId,
          content: message.trim(),
          files: stagedFiles,
          // v0.9.8 需求3：入队即捕获会话发送上下文（面单写地址）——Route 2
          // 自动发送消费此值，不再读当前界面项目（双项目并行串台根因）。
          context: { projectPath: projectPath ?? "", agentId: agentId ?? "" },
        },
      ]);
      void saveInputFiles(stagedFiles)
        .then((lines) => {
          if (lines.length > 0) {
            setStagedMessagesForSession(stagingSessionKey, (prev) =>
              prev.map((m) => (m.id === stagedId ? { ...m, fileLines: lines } : m)),
            );
          }
        })
        .catch((err) => devLog("session", "Failed to save staged files:", err));
      setMessage("");
      onDraftChange?.("");
      setFiles([]);
      return;
    }

    // v0.10.2 需求8：无默认也无会话锁时拦在前端——提示先在输入框选一个模型，
    // 原文留在输入框里（与「没发成」同一条出路）。拦的是普通发送；正在输出的
    // 会话早已定过模型，上面进待发送区的路不受影响。
    const modelBlocked = onModelGuard?.() ?? null;
    if (modelBlocked) {
      onSendFailed?.(new Error(modelBlocked));
      return;
    }

    setSending(true);
    // 发起页（发送改道）：闸在这里就合上。下面带附件时要先等上传，这段时间里再按一次回车会再存一遍文件、
    // 建出第二个任务（二轮评审 R2-A P1）。牌子跟着这一次调用走到汇集点；没走到汇集点就失败的，在这里放开。
    const redirectToken = onSubmitMessage && redirectedInFlightRef.current === null ? {} : null;
    if (redirectToken) {
      redirectedInFlightRef.current = redirectToken;
      setRedirectedInFlight(true);
    }
    try {
      let fullMessage = message.trim();
      // 内联工具 pill（v0.8.1 → v0.9.0 需求3 元数据化 → 评审修复轮 R1-5）：
      // - @[名] = 本条消息的工具引用：归一为 id，以 toolIds 元数据随流传递
      //   （流式渲染 / 引导占位用），并同步 + 菜单的勾选态；@[名] 原文随消息
      //   保留，模型看得见点名及其位置；
      // - 「把工具集写进会话」统一在后端 send_message 入口按消息文本完成
      //   （所有用户消息出口的必经点），这里不再写；
      // - 回放由后端从注入块派生（extract_tool_snapshot）。
      const pendingId = nextPendingId();
      const composed = composeOutgoing(fullMessage);
      fullMessage = composed.message;
      // 输入历史记录用户原始输入（A6）：发送即入列，与附件组装后的内容无关
      pushInputHistory(historyScope, message);
      setHistoryPos(null);
      draftBeforeHistoryRef.current = "";

      // 附件说明块之前的那一段（点名的技能 `@[…]` 已摘掉）——发送改道时它当任务目标，附件说明不进去。
      // 只挂了附件、一个字没写时它就是空串：外面按「先写一句要做什么」拦住（和只点技能没打字同一条规矩）；
      // 没正文时补的那句占位话「请查看这些文件」只在这句原话里，不当任务目标（二轮评审 R2-A P2-4）。
      let plainText = composed.plain;
      if (allowFiles && files.length > 0) {
        const allFileLines = await saveInputFiles(files);
        if (!fullMessage) {
          fullMessage = t("projects.defaultFileMessage");
        }
        if (allFileLines.length > 0) {
          const fileListStr = allFileLines.join("\n");
          fullMessage += `\n\n<!--JISHU_HUB_IMAGES_BEGIN-->\n[用户在本次对话中上传了以下文件，请使用 Read 工具查看对应的文件路径：]\n${fileListStr}\n<!--JISHU_HUB_IMAGES_END-->`;
        }
      }

      await sendPreparedMessage(fullMessage, true, pendingId, composed.toolIds, { plainText, redirectToken: redirectToken ?? undefined });
    } catch (err) {
      devLog("session", "Failed to send message:", err);
      setSending(false);
      // 这次发送没有成立（附件没存上，或发送调用被当场拒绝）：交给页面提示用户原因。
      // 原文还在输入框里。此前只进控制台——界面上的乐观流没人收，停在「正在赶来」。
      onSendFailed?.(err);
    } finally {
      // 走到了汇集点的，那边已经放开；这里只管「没走到就失败」的那一次（比如附件没存上）。
      if (redirectToken && redirectedInFlightRef.current === redirectToken) {
        redirectedInFlightRef.current = null;
        setRedirectedInFlight(false);
      }
    }
  };

  // Guide a staged message — deliver it to the agent.
  // For ACP/Pi-RPC agents (onGuideStaged provided): steer — inject the text
  // mid-turn without interrupting output.
  // For CLI/embedded agents (no onGuideStaged): stop the current generation,
  // then send as a new message.
  const handleGuideStaged = async (id: string, rawContent: string) => {
    if (!projectPath || disabled) return;
    // v0.10.2 需求15 批次02（E48）：主会话正被引擎代跑一轮方案——「引导」这时候不能发给后端
    // （会搅了正在出的方案）。按钮在待发送区里已经收起，这里再挡一道渲染与点击之间的竞态：
    // 什么都不做，条目照留（还没领，不用回退）。
    if (queueBehindPlanTurn !== null) return;
    // exactly-once: if this staged message was already claimed — by a prior
    // click of the same button (claude multi-click), or by Route 2's auto-send
    // racing this manual click — do nothing. Claim synchronously BEFORE any
    // await so a concurrent Route 2 sees it as already sent.
    const claimedIds = claimedIdsForSession(stagingSessionKey);
    if (claimedIds.has(id)) return;
    claimedIds.add(id);
    setGuideLoading(id);
    try {
      // 排队的压缩条目没有手动「发送」（message-staging 不出这个按钮）：它只按
      // 顺序轮到时执行（裁决 4）。这里只处理普通消息。
      // 引导路径与普通发送共用同一工具管线（composeOutgoing）：归一 @[名]
      // 为 toolIds、同步 + 菜单的勾选态；@[名] 原文随消息保留。引导通道不
      // 重组装消息，工具说明块的注入不在它这条路上。
      const { message, sessionKey, toolIds } = composeOutgoing(rawContent);
      // v0.9.4 需求8 补充：引导消息附加暂存附件的标记行（与普通发送同通道
      // ——文件落盘 + Read 引用）。上传未完成时在此兜底等待（guide loading
      // 态已覆盖等待期）。
      const staged = stagedMessages.find((m) => m.id === id);
      let fullGuide = message;
      if (staged) {
        let fileLines = staged.fileLines;
        if (!fileLines && staged.files && staged.files.length > 0) {
          const lines = await saveInputFiles(staged.files as AttachedFile[]);
          if (lines.length > 0) {
            fileLines = lines;
            setStagedMessagesForSession(stagingSessionKey, (prev) =>
              prev.map((m) => (m.id === id ? { ...m, fileLines: lines } : m)),
            );
          }
        }
        if (fileLines && fileLines.length > 0) {
          fullGuide = `${message}\n\n<!--JISHU_HUB_IMAGES_BEGIN-->\n[用户在本次对话中上传了以下文件，请使用 Read 工具查看对应的文件路径：]\n${fileLines.join("\n")}\n<!--JISHU_HUB_IMAGES_END-->`;
        }
      }
      if (onGuideStaged) {
        // Caller handles delivery (steer for Pi RPC / ACP).
        await onGuideStaged(fullGuide, toolIds);
      } else {
        // CLI/embedded agents have no mid-turn steer. Stop the current turn
        // first, then send. The abort MUST be awaited so its streamStore.drop
        // settles before sendPreparedMessage's streamStore.start — an
        // un-awaited abort racing with the send was what corrupted stream
        // state and cleared the UI previously.
        if (isStreaming) {
          await handleAbort();
        }
        await sendPreparedMessage(message, true, sessionKey, toolIds);
      }
      setCurrentStagedMessages((prev) => prev.filter((m) => m.id !== id));
    } catch (err) {
      devLog("session", "Failed to guide staged message:", err);
      // Delivery failed — un-claim so the message stays in staging and can be
      // retried (by manual click or a later Route 2 turn_complete).
      claimedIds.delete(id);
    } finally {
      setGuideLoading(null);
    }
  };

  const handleInteractionSubmit = async (
    submission: ConversationInteractionSubmission,
  ) => {
    if (!interactionRequest || disabled || interactionSubmitting) return;

    setInteractionSubmitting(true);
    try {
      if (onInteractionSubmit) {
        await onInteractionSubmit(submission);
      } else {
        const reply = formatInteractionReply(interactionRequest, submission);
        await sendPreparedMessage(reply, false);
      }
    } catch (err) {
      devLog("approval", "Failed to submit interaction:", err);
      throw err;
    } finally {
      setInteractionSubmitting(false);
    }
  };

  const handleAbort = async () => {
    if (onSubmitMessage && onAbort) {
      await onAbort();
      setSending(false);
      setActiveSessionId(null);
      return;
    }

    // Prefer the abortKey recorded by the store when we started the stream.
    // It tracks the canonical id the backend registered the process under,
    // even if a real session id was later resolved.
    const abortKey =
      streamStore.getState(sessionId)?.abortKey
      ?? streamStore.getState(activeSessionId)?.abortKey
      ?? activeSessionId
      ?? sessionId;
    if (abortKey) {
      const abortRes = await invokeCommand<{ process_found?: boolean }>("abort_chat", { sessionId: abortKey });
      await onAbort?.();
      // v0.9.4 需求7 测试期重构：此处不再 drop 任何流键——抢先 drop 会让
      // 晚到的 turn_complete(Aborted)（唯一回合终结者：重复提交防重 + steering
      // 重发收口 + 流 drop）被 pushTracked 拒绝，收口死。流的生命周期归属
      // turn_complete 处理；极端丢失（进程崩溃）由重挂载对账（chat_turn_active）
      // 兜底。
      // v0.9.8 需求19-D 例外：process_found=false（引擎进程已死——进程表无
      // 此会话）时 turn_complete(Aborted) 回执**永远不会来**（无接收者），
      // 重挂载对账只在重启后生效——不等，onAbort 本地提交完成后直接 drop
      // 收口（停止救回：②气泡/停止键立即退场，消息已入缓存，可继续发消息）。
      if (abortRes && abortRes.process_found === false) {
        streamStore.drop(abortKey);
        devLog("store", "abort 引擎已死：本地收口（不等回执）", { id: abortKey });
        // v0.10.1 需求9：回执永不到来，引导队列的收口（重发）在这里补上——
        // 修前队列残留无人对账，占位永挂、重载即消失。
        closeSteerQueueOnLocalDrop([abortKey, activeSessionId, sessionId], {
          viewedSession: sessionId,
        });
      }
      setSending(false);
      setActiveSessionId(null);
    } else {
      await onAbort?.();
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!allowFiles || !projectPath || sending) return;

    const droppedFiles = Array.from(e.dataTransfer.files);
    if (droppedFiles.length === 0) return;

    const imageExts = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico"]);
    const newFiles: AttachedFile[] = droppedFiles.map((file, i) => {
      const filename = file.name;
      const ext = filename.includes(".") ? filename.split(".").pop()!.toLowerCase() : "";
      const isImage = imageExts.has(ext) || file.type.startsWith("image/");
      const idx = files.length + i + 1;
      return {
        id: `drop-${Date.now()}-${i}`,
        data: "",
        filename,
        label: isImage ? t("projects.imageLabel", { index: idx }) : filename.replace(/\.\w+$/, ""),
        isImage,
      };
    });

    // Read base64 for each dropped file
    for (let i = 0; i < droppedFiles.length; i++) {
      const file = droppedFiles[i];
      const base64 = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve((reader.result as string).split(",")[1]);
        reader.onerror = () => resolve("");
        reader.readAsDataURL(file);
      });
      newFiles[i].data = base64;
    }

    setFiles((prev) => [...prev, ...newFiles]);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // ── 输入建议键盘交互（A2/A1）：激活时优先于发送与历史导航 ─────────────
    if (suggestionsActive) {
      const listLength = slashFilter !== null ? slashItems.length : fileItems.length;
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        const delta = e.key === "ArrowUp" ? -1 : 1;
        setSuggestIndex((prev) => (prev + delta + listLength) % listLength);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        if (slashFilter !== null) {
          commitSlash(slashItems[Math.min(suggestIndex, listLength - 1)].name);
        } else {
          commitFile(fileItems[Math.min(suggestIndex, listLength - 1)].item);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeSuggestions();
        return;
      }
    }
    // ── v0.8.1 需求7：内联工具 pill 整体删除——Backspace/Delete 命中完整
    // `@[显示名]` token 时一次删整段，不退化为逐字删（mirror 层 pill 的
    // 原子性对齐：视觉是一个整体，删除也必须是一个整体）。 ──────────────
    if (e.key === "Backspace" || e.key === "Delete") {
      const textarea = e.currentTarget as HTMLTextAreaElement;
      const caret = textarea.selectionStart ?? 0;
      if (caret === (textarea.selectionEnd ?? caret)) {
        const before = message.slice(0, caret);
        const after = message.slice(caret);
        const hit = e.key === "Backspace" ? before.match(/@\[[^\]]*\]$/) : after.match(/^@\[[^\]]*\]/);
        if (hit) {
          e.preventDefault();
          const next =
            e.key === "Backspace"
              ? before.slice(0, before.length - hit[0].length) + after
              : before + after.slice(hit[0].length);
          setMessage(next);
          onDraftChange?.(next);
          requestAnimationFrame(() => {
            const pos = e.key === "Backspace" ? before.length - hit[0].length : caret;
            textarea.setSelectionRange(pos, pos);
          });
          return;
        }
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
      return;
    }
    // ── 输入历史导航（A6）───────────────────────────────────────────────────
    // ↑：输入为空，或光标位于首行行首时进入/后退历史（多行编辑的行首 ↑ 不劫持）。
    // ↓：仅在历史浏览中响应，回退到更近的历史，浏览到底则恢复浏览前草稿。
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      const textarea = e.currentTarget as HTMLTextAreaElement;
      const history = historyListRef.current;
      const caretToEnd = (text: string) => {
        requestAnimationFrame(() => {
          textarea.setSelectionRange(text.length, text.length);
        });
      };
      if (e.key === "ArrowUp" && history.length > 0) {
        const beforeCaret = message.slice(0, textarea.selectionStart ?? 0);
        const firstLine = !beforeCaret.includes("\n");
        const atLineStart = beforeCaret.length === 0 || beforeCaret.endsWith("\n");
        if (message.length === 0 || (firstLine && atLineStart)) {
          e.preventDefault();
          const nextPos = historyPos === null ? 0 : Math.min(historyPos + 1, history.length - 1);
          if (historyPos === null) draftBeforeHistoryRef.current = message;
          setHistoryPos(nextPos);
          setMessage(history[nextPos]);
          caretToEnd(history[nextPos]);
          return;
        }
      }
      if (e.key === "ArrowDown" && historyPos !== null) {
        e.preventDefault();
        if (historyPos > 0) {
          const nextPos = historyPos - 1;
          setHistoryPos(nextPos);
          setMessage(history[nextPos]);
          caretToEnd(history[nextPos]);
        } else {
          setHistoryPos(null);
          setMessage(draftBeforeHistoryRef.current);
          caretToEnd(draftBeforeHistoryRef.current);
          draftBeforeHistoryRef.current = "";
        }
        return;
      }
    }
  };

  return (
    <div ref={inputRootRef} className={cn("mx-auto w-full max-w-[var(--message-content-max-width)] px-4 pb-4 pt-2", containerClassName)}>
      {/* 建议条安装的撞名确认卡。弹层经 portal 挂在 body；节点放在建议条外面——
          建议条重算后消失时，还没答完的确认卡不能跟着卸载（否则安装流程悬住）。 */}
      {conflictAsk.dialogNode}
      {/* v0.10.1 需求5：输入框建议条（新对话起始态）——只认「项目标签 + 输入」。
          标题写依据：输入命中写「因为你输入了“…”」，否则写「适合这个项目：…」
         （点一下跳到管理页的项目画像，标签在那里看得见、改得了）。
          两类条目：未装件（点击出浮卡：口径小字 + 描述 + 安装钮）+ 已装可引用的技能与
          插件（同一规则筛，默认 3 个，多出来的收进「更多 ▾」；@[引用] 过的不再出现）。
          两类胶囊视觉区分：安装类 = 实线 + 口径小字，引用类 = 虚线 + Plus 徽标。 */}
      {sceneSuggest && (sceneSuggest.installItems.length > 0 || sceneSuggest.mountItems.length > 0) && (
        <div
          data-scene-suggest={sceneSuggest.basis}
          className="relative mb-2 flex flex-wrap items-center gap-1.5 rounded-xl border border-l2 bg-muted/25 px-3 py-2 text-xs text-muted-foreground"
        >
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--icon-theme)]" />
          <span data-equip-suggest-basis="">
            {sceneSuggest.basis === "input"
              ? t("sessions.equipSuggestByInput", { term: sceneSuggest.inputTerm ?? "" })
              : sceneSuggest.matchedTags.length > 0 && projectPath
                ? (() => {
                    const label = t("sessions.equipSuggestByProject", { tags: sceneSuggest.matchedTags.join("、") });
                    return (
                      <button
                        type="button"
                        data-equip-suggest-project=""
                        title={t("sessions.equipSuggestProjectHint", "查看和修改这个项目的标签")}
                        onClick={() => {
                          // 跳到管理页的「插件推荐」页签，项目画像那一块取走这个项目并选中它。
                          requestProjectProfileFocus(projectPath);
                          openManagePage("recommend");
                        }}
                        className="rounded-md underline-offset-2 transition-fast hover:text-foreground hover:underline"
                      >
                        {label}
                      </button>
                    );
                  })()
                : t("sessions.equipSuggestByProject", { tags: sceneSuggest.matchedTags.join("、") })}
          </span>
          {sceneSuggest.installItems.map((item) => (
            <button
              key={item.ref}
              type="button"
              data-equip-suggest={item.ref}
              title={t("sessions.equipSuggestInstallHint", "点击安装使用")}
              onClick={() => {
                setSuggestError(null);
                setSuggestPopover(suggestPopover?.ref === item.ref ? null : item);
              }}
              className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-background/70 px-2.5 py-0.5 text-foreground/85 transition-fast hover:border-primary/60 hover:text-foreground"
            >
              <EquipBasisNote
                entry={{ ref: item.ref, stars_basis: item.starsBasis, stars_note: item.starsNote, downloads: item.downloads, downloads_at: item.downloadsAt }}
                t={t}
              />
              {item.title}
            </button>
          ))}
          {sceneSuggest.mountItems.slice(0, MATCH_RULES.limits.suggest_mounted).map((item) => (
            <button
              key={item.id}
              type="button"
              data-mount-suggest={item.id}
              title={t("sessions.equipSuggestMountHint", "点击使用")}
              onClick={() => insertToolToken(item.title)}
              className="inline-flex items-center gap-1 rounded-full border border-dashed border-l2 bg-background/70 px-2.5 py-0.5 text-foreground/75 transition-fast hover:border-primary/50 hover:text-foreground"
            >
              <Plus className="h-2.5 w-2.5 shrink-0 text-muted-foreground" />
              {item.title}
            </button>
          ))}
          {/* 对得上的已装技能多于 3 个：其余的收进「更多 ▾」，不占建议条。 */}
          {sceneSuggest.mountItems.length > MATCH_RULES.limits.suggest_mounted && (
            <button
              type="button"
              data-equip-suggest-more=""
              aria-expanded={mountedMoreOpen}
              title={t("sessions.equipSuggestMoreHint", "还有对得上的已装技能")}
              onClick={() => setMountedMoreOpen((open) => !open)}
              className="inline-flex items-center gap-0.5 rounded-full border border-dashed border-l2 bg-background/70 px-2 py-0.5 text-foreground/75 transition-fast hover:border-primary/50 hover:text-foreground"
            >
              {t("sessions.equipSuggestMore", "更多")}
              <ChevronDown className={`h-2.5 w-2.5 transition-fast ${mountedMoreOpen ? "rotate-180" : ""}`} />
            </button>
          )}
          <button
            type="button"
            onClick={handleDismissSceneSuggest}
            title={t("sessions.sceneSuggestDismiss")}
            className="ml-auto rounded-md p-0.5 text-muted-foreground/70 transition-fast hover:bg-hover hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
          {mountedMoreOpen && (
            <div
              data-equip-suggest-more-list=""
              className="absolute left-3 top-full z-30 mt-1 w-64 rounded-lg border border-l3 bg-popover p-1.5 text-xs shadow-lg"
            >
              {sceneSuggest.mountItems.slice(MATCH_RULES.limits.suggest_mounted).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  data-mount-suggest-more={item.id}
                  onClick={() => {
                    setMountedMoreOpen(false);
                    insertToolToken(item.title);
                  }}
                  className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-foreground/85 transition-fast hover:bg-hover hover:text-foreground"
                >
                  <Plus className="h-2.5 w-2.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{item.title}</span>
                </button>
              ))}
            </div>
          )}
          {/* 未装件浮卡：口径小字+描述+安装（不直接装——先确认再装）。 */}
          {suggestPopover && (
            <div
              data-equip-popover={suggestPopover.ref}
              className="absolute left-3 top-full z-30 mt-1 w-72 rounded-lg border border-l3 bg-popover p-3 text-xs shadow-lg"
            >
              <div className="flex items-center gap-1.5">
                <span className="font-medium text-foreground">{suggestPopover.title}</span>
                <EquipBasisNote
                  entry={{
                    ref: suggestPopover.ref,
                    stars_basis: suggestPopover.starsBasis,
                    stars_note: suggestPopover.starsNote,
                    downloads: suggestPopover.downloads,
                    downloads_at: suggestPopover.downloadsAt,
                  }}
                  t={t}
                />
              </div>
              {suggestPopover.description && (
                <p className="mt-1 line-clamp-3 text-2xs leading-snug text-muted-foreground">
                  {suggestPopover.description}
                </p>
              )}
              {suggestError && (
                <p role="alert" data-equip-suggest-error="" className="mt-1 break-all text-2xs leading-snug text-(--state-err-ink)">
                  {suggestError}
                </p>
              )}
              <div className="mt-2 flex justify-end gap-1.5">
                {/* 次级按钮（取消）和主按钮（安装）用同一套组件：v0.10.1 需求1 A2-3 */}
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    setSuggestError(null);
                    setSuggestPopover(null);
                  }}
                >
                  {t("common.cancel", "取消")}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  disabled={suggestInstalling}
                  onClick={() => void handleSuggestInstall(suggestPopover)}
                >
                  {suggestInstalling ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
                  {suggestInstalling ? t("equip.installing", "安装中") : t("market.install", "安装")}
                </Button>
              </div>
              {/* 需求14：装中显示「安装中·已用时·走到哪一步」（同一出口同一份进度）。 */}
              {suggestInstalling && <InstallProgressLine ref={suggestPopover.ref} />}
            </div>
          )}
        </div>
      )}

      {/* v0.10.2 需求15 批次02（E48）：主智能体正在出方案——输入框上方的一句提示（这时候发送
          不直达后端，进待发送区等那一轮结束），免得输入框看着像卡死。 */}
      {queueBehindPlanTurn?.hint != null && (
        <p className="mb-1.5 px-1 text-xs text-muted-foreground" data-composer-queue-hint="">
          {queueBehindPlanTurn.hint}
        </p>
      )}

      {/* v0.10.1 需求1 A4-3：描边画进立体三件套；聚焦时不换描边颜色、不加白圈，
          叠一圈很淡的光晕——读作「亮起来了」而不是「变颜色了」。键盘操作的焦点框仍由各控件自己画。
          B2-3（紧凑工作台）：18px 圆角，面是「抬起的面板」那一档（hairline 描边 + 很淡的投影），聚焦时叠光晕。
          data-composer-panel：输入区这一块的落点标记（拖附件的用例靠它找，不再靠描边的类名）。 */}
      <div
        data-composer-panel=""
        className={cn(
          "relative flex flex-col overflow-visible rounded-xl bg-card shadow-panel focus-within:shadow-[var(--elevation-panel),var(--glow-focus)] transition-shadow",
          panelClassName,
        )}
        onDrop={handleDrop}
        onDragOver={handleDragOver}
      >
        {interactionRequest ? (
          <InteractionComposer
            request={interactionRequest}
            disabled={disabled}
            submitting={interactionSubmitting}
            onSubmit={handleInteractionSubmit}
          />
        ) : null}
        {stagedMessages.length > 0 && (
          <div className="px-3 pt-2">
            <MessageStaging
              messages={stagedMessages}
              heldNote={queueBehindPlanTurn !== null ? queueBehindPlanTurn.note : undefined}
              onEdit={(id, content) =>
                setCurrentStagedMessages((prev) =>
                  prev.map((m) => (m.id === id ? { ...m, content } : m)),
                )
              }
              onDelete={(id) =>
                setCurrentStagedMessages((prev) => prev.filter((m) => m.id !== id))
              }
              onReorder={(fromId, toId) =>
                setCurrentStagedMessages((prev) => {
                  const from = prev.findIndex((m) => m.id === fromId);
                  const to = prev.findIndex((m) => m.id === toId);
                  if (from < 0 || to < 0 || from === to) return prev;
                  const next = [...prev];
                  const [moved] = next.splice(from, 1);
                  next.splice(to, 0, moved);
                  return next;
                })
              }
              onSend={handleGuideStaged}
              sendLoadingId={guideLoading}
              toolNames={Object.fromEntries(
                Array.isArray(sessionTools)
                  ? sessionTools.map((t) => [t.id, t.display_name])
                  : [],
              )}
            />
          </div>
        )}
        <FilePreview files={files} onLabelChange={handleLabelChange} onRemove={handleRemoveFile} />

        {/* 需求9（回归修复）：@ 无匹配时不弹层——能带出补全才算引入文件，
            带不出即普通 @ 文本输出（atToken 兜底条件移除；slash 的
            slashNoMatch 提示保留——命令集合封闭，提示有价值）。 */}
        {(suggestionsActive || slashFilter !== null) && (
          <div className="absolute bottom-[calc(100%-0.35rem)] left-3 z-[90] max-h-56 w-80 overflow-auto rounded-xl border border-border bg-popover p-1.5 shadow-xl">
            {slashFilter !== null ? (
              slashItems.length > 0 ? (
                slashItems.map((cmd, i) => (
                  <button
                    key={cmd.name}
                    type="button"
                    data-slash-name={cmd.name}
                    data-slash-source={"source" in cmd ? cmd.source : undefined}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      commitSlash(cmd.name);
                    }}
                    onMouseEnter={() => setSuggestIndex(i)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-fast",
                      i === Math.min(suggestIndex, slashItems.length - 1)
                        ? "bg-active text-foreground"
                        : "text-muted-foreground hover:bg-hover",
                    )}
                  >
                    <Command className="h-3.5 w-3.5 shrink-0 text-[var(--icon-action)]" />
                    <span className="font-mono font-medium">/{cmd.name}</span>
                    <span className="min-w-0 flex-1 truncate text-muted-foreground/70">{cmd.label}</span>
                  </button>
                ))
              ) : (
                <div className="px-2.5 py-2 text-xs text-muted-foreground/70">{t("sessions.slashNoMatch")}</div>
              )
            ) : (
              fileItems.map(({ item }, i) => (
                <button
                  key={item}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    commitFile(item);
                  }}
                  onMouseEnter={() => setSuggestIndex(i)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-fast",
                    i === Math.min(suggestIndex, fileItems.length - 1)
                      ? "bg-active text-foreground"
                      : "text-muted-foreground hover:bg-hover",
                  )}
                >
                  <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--icon-folder)]" />
                  <span className="truncate font-mono" dir="ltr">{item}</span>
                </button>
              ))
            )}
          </div>
        )}

        {/* v0.8.1 需求7 内联工具 pill：mirror 层方案——textarea 文字透明
            （caret 仍可见），同字体同 padding 视觉层把 `@[工具名]` token
            渲染成 pill，其余文本原样显示。
            v0.9.1 需求4 修复五「外滚内长」重构：固定高度滚动容器内，
            mirror（in-flow 撑内容高度）与 textarea（absolute 覆盖同几何、
            overflow hidden 自身不滚）随同一条滚动条整体滚动——两层对齐由
            DOM 构造保证（滚动条占宽对两层同时生效），杜绝滚动后重影。
            修复六（用户 2026-09-06 裁决，取代修复四恒定高度）：内容可撑高
            （上限约 11 行文字），超出才整体滚动；发送清空回初始高度。 */}
        <div
          ref={inputScrollRef}
          className="min-h-[76px] overflow-x-hidden overflow-y-auto"
        >
          {/* 修复五补充：min-h-full——空草稿时 mirror（in-flow）只剩 padding
              高度，absolute 的 textarea 会塌到 ~24px、placeholder 只露半行；
              内层以滚动容器高度为最小值，空态铺满、长文超出照常滚动。 */}
          <div className="relative min-h-full">
            <div
              ref={inputMirrorRef}
              aria-hidden
              className="pointer-events-none whitespace-pre-wrap break-words px-4 py-3 text-sm"
            >
              {renderMirrorText(message, sessionTools)}
              {/* 尾部换行对齐（撑满后回车重影根因，测试期修复19）：div 的
                  pre-wrap 不渲染末尾换行的空行而 textarea 计入——两层高度
                  分叉，textarea 被浏览器自动内滚一行与 mirror 错位成重影；
                  补零宽字符让 mirror 同样产出该空行，两层始终同高。 */}
              {message.endsWith("\n") ? "\u200b" : null}
            </div>
            <textarea
              ref={textareaRef}
              value={message}
              onChange={(e) => {
                if (historyPos !== null) {
                  // 用户在历史浏览中编辑：退出浏览模式，从当前显示文本继续
                  setHistoryPos(null);
                  draftBeforeHistoryRef.current = "";
                }
                const value = e.target.value;
                const caret = e.target.selectionStart ?? value.length;
                typedSinceSessionSwitchRef.current = true;
                setMessage(value);
                updateSuggestions(value, caret);
                onDraftChange?.(value);
              }}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              placeholder={placeholder}
              disabled={disabled}
              rows={1}
              className={cn(
                "absolute inset-0 z-10 h-full w-full resize-none overflow-hidden bg-transparent px-4 py-3 text-sm focus:outline-none",
                messageHasToolToken(message) && "text-transparent caret-foreground",
              )}
              style={{ overflow: "hidden" }}
              onInput={() => {
                // 需求4 修复五：光标在末尾时滚动容器跟到底（中间位置不打断
                // 用户滚轮）。
                scrollInputCaretIntoView();
              }}
            />
          </div>
        </div>

        {/* v0.8.0 需求4 补充：底部两侧允许换行 + min-w-0——右侧预览顶开
            聊天区收窄时，模式/权限/模型等 chips 折行而不是溢出输入框。
            外面这一层只声明 @container（容器查询只对它的后代生效，声明的那一个自己查不了自己——B2-3 踩过）：
            行宽 <560px 时各 chip 切换为图标展示、收成正方，里面这一行的间距也收紧，输入区被右侧栏挤到
            225px 宽时整行还排得下。 */}
        <div className="@container">
        <div className="flex items-end justify-between gap-2 pl-2 pr-2.5 pb-2 pt-0 @max-[559px]:gap-0.5 @max-[559px]:px-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1 @max-[559px]:gap-px">
            <div ref={toolbarRef} className="relative flex min-w-0 flex-wrap items-center gap-1 @max-[559px]:gap-px">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className={cn("w-(--control-h-sm) rounded-md text-muted-foreground hover:text-foreground", COMPOSER_CHIP_HEIGHT_CLASS)}
                onClick={() => {
                  setToolMenuOpen((open) => !open);
                  setAccessMenuOpen(false);
                }}
                disabled={disabled || sending || isStreaming}
                title={t("sessions.addContext")}
              >
                <Plus className="h-4 w-4" strokeWidth={2.3} />
              </Button>
              <GitBranchBadge
                projectPath={projectPath}
                turnActive={sending || isStreaming}
                sessionId={sessionId}
                agentId={agentId}
              />
              {toolMenuOpen && (
                <div className="absolute bottom-[calc(100%+0.45rem)] left-0 z-[80] w-44 rounded-xl border border-border bg-popover p-1.5 shadow-xl">
                  {/* v0.9.8 需求7：+ 菜单按「输入素材 / 能力挂载」两类归组
                      （信息架构分层，历史平铺混合菜单收敛为两级）。 */}
                  <div className="px-2.5 pb-1 pt-0.5 text-2xs font-medium uppercase tracking-wide text-muted-foreground/70">
                    {t("sessions.menuGroupInput", "输入素材")}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setToolMenuOpen(false);
                      setToolSubmenu(null);
                      handleFileSelect();
                    }}
                    disabled={disabled || sending || isStreaming || !allowFiles}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-foreground transition-fast hover:bg-hover disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Paperclip className="h-4 w-4 text-[var(--icon-action)]" />
                    <span>{t("sessions.attachFile")}</span>
                  </button>
                  {sessionTools.length > 0 && (() => {
                    // 需求20 第二轮：两级分组——CLI 插件平铺；MCP 服务 / Skill
                    // 折叠子菜单（点组名展开，点具体服务插入 pill）。选中即注入
                    // 提示小节；未选中经解析器通道仍在线可用（动态性）。
                    // v0.9.1 需求8：不可注入项（MCP/SKILL 解析器等 pi 扩展形态）
                    // 此前渲染成置灰，用户裁决直接不显示——分组时即过滤。
                    const injectable = (t: SessionTool) => t.injectable !== false;
                    const cliTools = sessionTools.filter(
                      (t) =>
                        (!t.category || t.category === "cli") &&
                        injectable(t),
                    );
                    const mcpTools = sessionTools.filter((t) => t.category === "mcp" && injectable(t));
                    const skillTools = sessionTools.filter((t) => t.category === "skill" && injectable(t));
                    // v0.9.8 需求5（合并版）：已装 pi 扩展同款可引用（推荐
                    // 能推扩展，用户也得能主动点名——体验一致）。
                    const extensionTools = sessionTools.filter((t) => t.category === "extension" && injectable(t));
                    // 需求7 补充四：自建 [[agent-tool]] 混合件（无 UI 工具型
                    // 插件，如视频流水线）——@点名让 agent 本轮优先用。
                    const agentToolPlugins = sessionTools.filter((t) => t.category === "agent-tool" && injectable(t));
                    const hasSelectableTools =
                      cliTools.length + mcpTools.length + skillTools.length + extensionTools.length + agentToolPlugins.length > 0;
                    // v0.9.1 需求8：子项图标与所属类型组一致（MCP→Server、
                    // Skill→Sparkles），CLI 插件保持 Blocks——内置服务与类型
                    // 标识视觉统一（用户裁决，原全部为 Blocks 四小方形）。
                    const renderToolButton = (tool: SessionTool, Icon: typeof Blocks, iconColor: string, indent = false) => (
                      <button
                        key={tool.id}
                        type="button"
                        onClick={() => {
                          setToolMenuOpen(false);
                          setToolSubmenu(null);
                          insertToolToken(tool.display_name);
                        }}
                        disabled={disabled || sending || isStreaming}
                        title={tool.description}
                        data-tool-category={tool.category ?? "cli"}
                        data-tool-name={tool.display_name}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-foreground transition-fast hover:bg-hover disabled:cursor-not-allowed disabled:opacity-45",
                          indent && "pl-4",
                        )}
                      >
                        <Icon className={cn("h-4 w-4 shrink-0", iconColor)} />
                        <span className="flex-1 truncate">{tool.display_name}</span>
                      </button>
                    );
                    return (
                    hasSelectableTools && (
                    <div className="my-1 border-t border-l1 pt-1">
                      {readonlyMode && (
                      <p className="px-2 pb-1 text-2xs leading-snug text-muted-foreground/80">
                        {t("sessions.readonlyToolNote", "只读模式不加载插件动作类工具")}
                      </p>
                    )}
                    <div className="px-2.5 pb-1 pt-0.5 text-2xs font-medium uppercase tracking-wide text-muted-foreground/70">
                        {t("sessions.menuGroupAbility", "能力挂载")}
                      </div>
                      {cliTools.length > 0 && cliTools.map((tool) => renderToolButton(tool, Blocks, "text-[var(--icon-config)]"))}
                      {mcpTools.length > 0 && (
                        <>
                          <button
                            type="button"
                            aria-expanded={toolSubmenu === "mcp"}
                            onClick={() => setToolSubmenu((cur) => (cur === "mcp" ? null : "mcp"))}
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-foreground transition-fast hover:bg-hover"
                          >
                            <Server className="h-4 w-4 shrink-0 text-[var(--icon-action)]" />
                            <span className="flex-1">{t("sessions.mcpSection", "MCP 服务")}</span>
                            <ChevronDown className={cn("h-3.5 w-3.5 text-muted-foreground transition-transform", toolSubmenu === "mcp" && "rotate-180")} />
                          </button>
                          {toolSubmenu === "mcp" && mcpTools.map((tool) => renderToolButton(tool, Server, "text-[var(--icon-action)]", true))}
                        </>
                      )}
                      {skillTools.length > 0 && (
                        <>
                          <button
                            type="button"
                            aria-expanded={toolSubmenu === "skill"}
                            onClick={() => setToolSubmenu((cur) => (cur === "skill" ? null : "skill"))}
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-foreground transition-fast hover:bg-hover"
                          >
                            <Sparkles className="h-4 w-4 shrink-0 text-[var(--icon-theme)]" />
                            <span className="flex-1">{t("sessions.skillSection", "Skill")}</span>
                            <ChevronDown className={cn("h-3.5 w-3.5 text-muted-foreground transition-transform", toolSubmenu === "skill" && "rotate-180")} />
                          </button>
                          {toolSubmenu === "skill" && skillTools.map((tool) => renderToolButton(tool, Sparkles, "text-[var(--icon-theme)]", true))}
                        </>
                      )}
                      {extensionTools.length > 0 && (
                        <>
                          <button
                            type="button"
                            aria-expanded={toolSubmenu === "extension"}
                            onClick={() => setToolSubmenu((cur) => (cur === "extension" ? null : "extension"))}
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-foreground transition-fast hover:bg-hover"
                          >
                            <Package className="h-4 w-4 shrink-0 text-[var(--icon-config)]" />
                            <span className="flex-1">{t("sessions.extensionSection", "扩展")}</span>
                            <ChevronDown className={cn("h-3.5 w-3.5 text-muted-foreground transition-transform", toolSubmenu === "extension" && "rotate-180")} />
                          </button>
                          {toolSubmenu === "extension" && extensionTools.map((tool) => renderToolButton(tool, Package, "text-[var(--icon-config)]", true))}
                        </>
                      )}
                      {agentToolPlugins.length > 0 && (
                        <>
                          <button
                            type="button"
                            aria-expanded={toolSubmenu === "agent-tool"}
                            onClick={() => setToolSubmenu((cur) => (cur === "agent-tool" ? null : "agent-tool"))}
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-foreground transition-fast hover:bg-hover"
                          >
                            <Wrench className="h-4 w-4 shrink-0 text-[var(--icon-action)]" />
                            <span className="flex-1">{t("sessions.agentToolSection", "插件工具")}</span>
                            <ChevronDown className={cn("h-3.5 w-3.5 text-muted-foreground transition-transform", toolSubmenu === "agent-tool" && "rotate-180")} />
                          </button>
                          {toolSubmenu === "agent-tool" && agentToolPlugins.map((tool) => renderToolButton(tool, Wrench, "text-[var(--icon-action)]", true))}
                        </>
                      )}
                      {/* 需求15-F10：CLI 平铺与 MCP 组均空（已装件多为 pi 扩展
                          形态被设计过滤）时给一行占位说明——否则组内只剩
                          Skill 一项，用户无从得知为什么没有别的。 */}
                      {cliTools.length === 0 && mcpTools.length === 0 && extensionTools.length === 0 && (
                        <div className="px-2.5 pb-1 pt-0.5 text-2xs leading-relaxed text-muted-foreground/60">
                          {t("sessions.abilityEmptyHint", "暂无可挂载的插件工具，可在插件市场安装")}
                        </div>
                      )}
                    </div>
                    )
                    );
                  })()}
                </div>
              )}
              {accessModeLabel && (
                <div className="relative">
                  {/* v0.10.0 D5：真实模式还没读到之前入口禁用、不开菜单——此时显示的是中性文字，
                      不是任何一档模式；读失败时照常可开菜单，让人仍能去选。 */}
                  <button
                    type="button"
                    data-access-mode-status={accessModeStatus}
                    aria-busy={accessModeStatus === "loading" ? "true" : undefined}
                    onClick={() => {
                      if (accessModeReadOnly || accessModeOptions.length === 0 || accessModeStatus === "loading") return;
                      setAccessMenuOpen((open) => !open);
                      setToolMenuOpen(false);
                    }}
                    disabled={disabled || sending || isStreaming || accessModeStatus === "loading"}
                    title={accessModeTitle ?? t("sessions.accessMode")}
                    className={cn(
                      "flex items-center gap-1.5 rounded-md border border-l3 bg-background/80 px-2 text-xs text-muted-foreground transition-fast hover:bg-hover hover:text-foreground",
                      COMPOSER_CHIP_HEIGHT_CLASS,
                      COMPOSER_CHIP_ICON_ONLY_CLASS,
                      accessModeReadOnly && "cursor-default hover:bg-background/80 hover:text-muted-foreground",
                    )}
                  >
                    {accessModeIcon ?? <KeyRound className="h-3.5 w-3.5 shrink-0 text-[var(--icon-config)]" />}
                    <span className="max-w-[8rem] truncate @max-[559px]:hidden">{accessModeLabel}</span>
                    {!accessModeReadOnly && <ChevronDown className="h-3 w-3 @max-[559px]:hidden" />}
                  </button>
                  {accessMenuOpen && !accessModeReadOnly && accessModeStatus !== "loading" && (
                    <div className="absolute bottom-[calc(100%+0.45rem)] left-0 z-[80] w-60 rounded-xl border border-border bg-popover p-1.5 shadow-xl">
                      {accessModeOptions.map((option) => (
                        <button
                          key={option.value}
                          type="button"
                          onClick={() => {
                            setAccessMenuOpen(false);
                            onAccessModeChange?.(option.value);
                          }}
                          className={cn(
                            "flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-fast hover:bg-hover",
                            option.value === accessModeValue ? "bg-active" : "",
                          )}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 text-sm text-foreground">
                              <span>{option.label}</span>
                            </div>
                            {option.description && (
                              <div className="mt-0.5 text-2xs leading-tight text-muted-foreground/70">
                                {option.description}
                              </div>
                            )}
                          </div>
                          {option.value === accessModeValue && (
                            <Check className="mt-1 h-4 w-4 shrink-0 text-[var(--icon-action)]" />
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {/* 紧跟在那枚胶囊后面的一颗（指挥台发起页的「执行设置」）：长相由给的那一边定，这里只管排在它后面 */}
              {afterAccessChip}
            </div>
          </div>

          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5 @max-[559px]:gap-1">
            {trailingControls ? (
              <span className="mr-2.5 inline-flex min-w-0 flex-wrap items-center justify-end gap-1.5 @max-[559px]:mr-0.5 @max-[559px]:gap-0.5">{trailingControls}</span>
            ) : null}
            {isStreaming && !(message.trim() || files.length > 0) ? (
              <Button
                type="button"
                variant="destructive"
                size="icon-sm"
                className={cn("w-(--control-h-sm) rounded-md", COMPOSER_CHIP_HEIGHT_CLASS)}
                onClick={handleAbort}
                aria-label={t("sessions.stop")}
                title={t("sessions.stop")}
              >
                <Square className="h-4 w-4" />
              </Button>
            ) : (
              <Button
                type="button"
                // 外面还没准备好接（sendDisabled）时，哪怕有内容也按「发不了」的样子画。
                variant={canSend ? "default" : "secondary"}
                size="icon-sm"
                className={cn(
                  "w-(--control-h-sm) rounded-md transition-colors transition-shadow",
                  COMPOSER_CHIP_HEIGHT_CLASS,
                  canSend
                    ? "bg-[var(--icon-send-bg)] text-[var(--icon-send-fg)] shadow-sm hover:opacity-90"
                    : "text-muted-foreground opacity-50",
                )}
                style={canSend ? { backgroundColor: 'var(--icon-send-bg)', color: 'var(--icon-send-fg)' } : undefined}
                onClick={handleSend}
                disabled={disabled || !canSend}
                aria-label={t("sessions.send")}
                title={t("sessions.send")}
              >
                <Send className="h-4 w-4 ml-[2px]" />
              </Button>
            )}
          </div>
        </div>
        </div>
        {contextFooter}
      </div>
    </div>
  );
});

export const ChatInput = memo(ChatInputBase);
