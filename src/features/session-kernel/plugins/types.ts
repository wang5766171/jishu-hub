import type { ComponentType } from "react";
import type { TurnSummary } from "@/features/session-kernel/view-model";
import type { DockSlot } from "../shell/dock-layout";

export type { DockSlot };

/**
 * 会话能力插件契约（v0.9.2 需求1，三大纪律是它的架构演进接缝）。
 *
 * 三大纪律（演进接缝）：
 * 1. 插件只经 `SessionKernelContext` 取数/发命令，禁止 import 内核与页面模块
 *    （lint 约束随后续版本补齐）；
 * 2. 契约面数据可序列化（为 Stage 2 沙箱 postMessage 协议化预留）；
 * 3. 描述符携带 `contractVersion` 与 `source`（本期恒为 1/builtin，字段先行）。
 */

export const SESSION_PLUGIN_CONTRACT_VERSION = 1;

/** 契约版本 bump 判据（v0.9.5 需求1（原需求26）1e 明确）：
 *  - **不 bump**（兼容加法）：新增可选段/可选字段（如 [[agent-tool]]、
 *    has_pipeline）、既有字段放宽（如 source/render 改可选——旧清单必然
 *    兼容：缺失即旧行为，校验只拒绝「双臂全无」的空清单）；
 *  - **必须 bump**：语义变更（既有字段含义变化，如 emit-signal 改变
 *    action.type 联合的含义）、字段类型变化、删除既有段/字段、配对矩阵
 *    收紧（原本合法的源×挂载组合变为非法）。
 *    bump 时同步：描述符 contractVersion、旧版本清单装载时的明确迁移
 *    错误提示（对齐 PLUGIN_API_VERSION 的迁移纪律）。 */

// ── 数据面类型（可序列化契约，供 subscribe 消费）──

/** 完整消息（含全部块类型；插件按需取用，只读约定）。 */
export interface PluginMessage {
  role: string;
  blocks: PluginBlock[];
}

/** 内容块（序列化友好投影；工具调用/思考/交互/图片/分隔线均可见）。 */
export interface PluginBlock {
  type:
    | "text"
    | "thinking"
    | "tool_use"
    | "tool_result"
    | "interaction"
    | "phase_divider"
    | "image";
  /** text 块正文；tool_use 为工具名；interaction 为 prompt；分隔线为 phase。 */
  text?: string;
  /** tool_use 调用 id。 */
  id?: string;
  /** tool_use 输入（JSON 对象）。 */
  input?: Record<string, unknown>;
  /** tool_result 输出。 */
  output?: string;
  /** tool_result 是否错误。 */
  isError?: boolean;
  /** v0.9.5 需求12：工具结果的结构化 details（如 rpiv-todo 的全量任务快照
   * TaskDetails.tasks）——待办看板类插件消费；可选，无 details 工具不携带。 */
  details?: Record<string, unknown>;
  /** interaction 选项（description 为选项说明次行；v0.9.5 需求5 T6 透传）。 */
  options?: Array<{ id: string; label: string; description?: string | null }>;
  /** phase_divider 标题（v0.9.3 需求10 B1：插件接管渲染所需的完整块数据）。 */
  title?: string;
  /** interaction 来源（v0.9.4 需求11：插件委托内置卡时的 origin 透传）。 */
  origin?: string;
  /** 渲染链路徽标（插件渲染/内置渲染）——插件委托卡时透传到卡内 header。 */
  renderSource?: string;
  /** interaction 已选答案。 */
  answer?: string;
  /** interaction 已选选项 id 列表（多选高亮；v0.9.5 需求5 T6——此前插件
   * 中转丢字段致多选回放仅剩答案文字行）。 */
  selectedOptions?: string[];
  /** thinking 内容。 */
  thinking?: string;
}

/** 流式状态（阅读模式/实时监控/自动滚动类插件消费）。 */
export interface PluginStreamState {
  isStreaming: boolean;
  /** 流式文本（累积）。 */
  text: string;
  /** 当前重试状态（null = 无重试）。v0.10.1 需求1 C-6：delayMs = 引擎这次要等多久
   * （毫秒；没有 / 0 = 不写秒数）。 */
  retry: { attempt: number; max: number; reason: string; delayMs?: number | null } | null;
  /** 错误信息（null = 无）。 */
  error: string | null;
  /** steer 注入文本列表。 */
  steerTexts: string[];
}

/** 会话元信息。 */
export interface PluginSessionMeta {
  agentId: string | null;
  agentName: string | null;
  model: string | null;
  thinkingLevel: string | null;
  /** 上下文占用（token；null = 未知）。 */
  contextUsed: number | null;
  contextTotal: number | null;
  /** 当前项目根绝对路径（v0.9.2 测试期：插件解析 tool_use 相对路径用，
   * 如产物中心把会话产出的相对路径解析为可读的绝对路径）。 */
  projectPath: string | null;
  /** 项目编码名（get_session_messages 的 encodedName 键；插件按编码名跨会话读取用）。 */
  projectEncodedName: string | null;
  /** 这个会话有没有原始记录文件（v0.10.2 需求13 评审修复 D26）：按智能体能力位
   *  `SESSION_RECORD_FILE` 下发（session_record_location 口子推导），插件据此决定
   *  「导出会话文件」「打开会话原始目录」显隐，不再按 agentId 判断。可选段（纯加法，
   *  不 bump 契约版本）；旧宿主不给时插件按 false 处理。 */
  hasSessionRecordFile?: boolean;
}

/** 消息搜索结果。 */
export interface PluginSearchMatch {
  messageIndex: number;
  blockIndex: number;
  /** 命中文本片段（上下文截断）。 */
  excerpt: string;
}

/** 宿主代给产物中心的清单文案：`*Key` 是 i18n 键，`*Fallback` 是键没登记时显示的原话。 */
export interface ArtifactFilesLabels {
  listKey: string;
  listFallback: string;
  emptyKey: string;
  emptyFallback: string;
}

/** 会话内核提供给插件的受控上下文（插件可触达的全部世界）。 */
export interface SessionKernelContext {
  // ── 数据（快照式；插件可经 subscribe 声明持续订阅）──
  /** 轮次摘要（统一视图模型同源）。 */
  turns: TurnSummary[];
  /** 当前阅读位置所在轮（scroll-spy），-1 = 未知。 */
  activeTurnIndex: number;
  /** 当前会话 id（null = 未选中/新会话）。 */
  sessionId: string | null;
  /** 当前会话显示名。 */
  sessionTitle: string | null;
  /** 完整消息（含全部块类型的只读投影）。 */
  messages: PluginMessage[];
  /**
   * 会话消息读到了没有（v0.10.1 评审 P2-2）：进会话 / 切会话的那一会儿消息还在从磁盘读，`messages` 是空的。
   * 从会话消息里认东西的插件（产物中心）靠它分开「还没读到 / 读不到」和「确实没有」——没读到就是不知道。
   * 可选：宿主没给（任务看板这类没有会话的地方）按读到了算。
   */
  messagesStatus?: "loading" | "ready" | "error";
  /** v0.9.3 需求10 A4：审批面（插件可消费的待审批投影，订阅经 ctx.subscribe）。 */
  approvals: import("../kernel/data-hub").PluginApprovalInfo[];
  /** 流式状态快照（null = 无流式会话）。 */
  streamState: PluginStreamState | null;
  /** 会话元信息。 */
  sessionMeta: PluginSessionMeta;
  /** 宿主代给的产物文件（v0.10.0，用户：「应该将会话的产物中心引进来进行使用，不要单独实现」）：看板这类
   *  没有会话的地方打开产物中心时，宿主把「这里该列哪些文件」交给它——最终位置的绝对路径，`owner` 是
   *  这批产物归谁的记号（换记号 = 换了一批产物，预览与标签按它分开记）。`labels` 是清单上的两句文案
   *  （清单叫什么、一件都没有时说什么）：这批产物是谁的只有宿主知道，所以由宿主给，不给就用产物中心
   *  自己的说法。会话页不给（undefined）：产物中心自己从 messages 里认。宿主通用，内核不认识任务。 */
  artifactFiles?: { owner: string; files: string[]; labels?: ArtifactFilesLabels } | null;

  // ── 命令 ──
  scrollToTurn(index: number): void;
  /** 搜索消息文本，返回全部命中。 */
  searchMessages(query: string): PluginSearchMatch[];
  /** 滚动定位到指定消息。 */
  scrollToMessage(messageIndex: number): void;
  /** 插入文本到输入框光标处（不发送）。 */
  insertToComposer(text: string): void;
  /** 切换到指定会话。 */
  switchSession(sessionId: string): void;
  /** 打开文件预览面板。 */
  openFileViewer(path: string): void;
  /** 展开插件自己的面板（v0.9.2 测试期）：按插件声明的形态生效——dock-panel
   * 悬浮展开 / sidebar-panel 侧栏顶开；单选互斥（展开一个收起其他）。
   * event-hook 收到信号需要拉起面板时使用。
   * `opts.target`（v0.10.3 需求13 批次04）：双挂载插件（既有 dock 又有
   * sidebar 挂载，如待办：悬浮卡片 + 子代理过程侧栏）默认激活 dock 挂载；
   * 传 "sidebar" 明确开侧栏挂载（照产物中心开文件预览的路）。 */
  openPanel(pluginId: string, opts?: { target?: "sidebar" }): void;
  /** 收起当前展开的面板（openPanel 的对称命令）。`opts.target="sidebar"`
   * 只收右侧栏、不动悬浮面板（待办过程侧栏的「回到待办」：卡片是落点）。 */
  closePanel(opts?: { target?: "sidebar" }): void;
  /** 会话消息读失败以后重读（`messagesStatus` 为 "error" 时的重试入口）。宿主没给就没有重试入口。
   *  写成函数属性而不是方法简写：面板把它原样当「重试」钮的动作交给下面，不当方法解出来用。 */
  reloadMessages?: () => void;
  /** v0.9.3 需求8：会话压缩命令（上下文占用环等插件消费）——异步触发，
   *  进度经 isCompacting 观察。仅在 capabilities.compact 为真时插件应提供
   *  压缩控制（与原内置门控同口径）。 */
  compactSession(): void;
  isCompacting: boolean;
  /** 当前会话智能体的能力面（CONTEXT_COMPACT 等）。 */
  capabilities: { compact: boolean };
  /** 自动压缩偏好（null = 跟随 agent 默认/未配置）。 */
  autoCompaction: boolean | null;
  setAutoCompaction(enabled: boolean): void;
  /** v0.9.4 需求12：开发日志（插件问题排查）——写入 dev 日志中心（dev only，
   *  生产 no-op）。message 约定以 `[插件id]` 开头以便区分来源；data 为可选
   *  结构化载荷（JSON 序列化展示，超长截断）。
   *  示例：ctx.devLog("[session.context-ring] 水位更新", { used, total }); */
  devLog(message: string, data?: unknown): void;
  /** 弹确认对话框（Promise<boolean>）。 */
  confirmDialog(opts: { title: string; description?: string; variant?: "default" | "destructive" }): Promise<boolean>;
  /** 弹提示对话框（单按钮「知道了」；v0.10.2 需求13：插件动作的用户可见失败
   *  反馈——静默吞错 = 「点了没反应」）。可选：宿主没给时插件只能 devLog。 */
  alertDialog?(opts: { title: string; description?: string }): void;
  /** 会话信息解析：id → 标题 + 类型（"unknown" = 当前项目 / 智能体下查不到这个会话）。 */
  resolveSessionInfo(
    sessionId: string,
  ): { title: string; kind: "session" | "unknown" } | null;

  // ── hub 级能力（二十三轮）：跨会话/全局异步查询面 ──
  hub: HubCapabilities;

  // ── 订阅（声明制；未订阅不推送）──
  subscribe: {
    /** 完整消息流（含全部块类型）。 */
    messages(cb: (msgs: PluginMessage[]) => void): Unsubscribe;
    /** 流式状态（进行中/内容/重试/错误/steer）。 */
    streamState(cb: (state: PluginStreamState | null) => void): Unsubscribe;
    /** 会话元信息（agent/模型/思考档/上下文占用）。 */
    sessionMeta(cb: (meta: PluginSessionMeta) => void): Unsubscribe;
    /** 轮次摘要（已有 turns 快照的持续版）。 */
    turns(cb: (turns: TurnSummary[]) => void): Unsubscribe;
    /** v0.9.3 需求10 A4：审批面订阅（注册即回放）。 */
    approvals(cb: (list: import("../kernel/data-hub").PluginApprovalInfo[]) => void): Unsubscribe;
    /** 内核信号（通知/音效等）。 */
    events(cb: (signal: SessionSignal) => void): Unsubscribe;
  };
}

/** ── hub 级能力面（二十三轮用户裁决 2026-11-15：开放跨会话/全局面给
 * 插件——「梳理底层 pi/hub 有哪些 API 可以提供出来」；不局限于会话列表。
 * 异步查询命名空间（区别于 ctx 顶层的当前会话快照）。 ===== */

/** 会话摘要（ctx.hub.listSessions）。 */
export interface HubSessionSummary {
  id: string;
  title: string | null;
  agentId: string | null;
  projectPath: string | null;
  startedAt: string | null;
  lastActive: string | null;
  messageCount: number;
  /** usage.db 精确记账 join（无记录为 null）。 */
  totalCost: number | null;
  toolCallsTotal: number | null;
}

/** 会话统计（ctx.hub.sessionStats）。 */
export interface HubSessionStats {
  sessionId: string;
  messageCount: number;
  /** assistant 应答轮数（工具中间轮不计）。 */
  turnCount: number;
  /** 工具调用分布（工具名 → 次数）。 */
  toolCalls: Record<string, number>;
  /** usage.db 精确记账（无记录为 null；与 toolCalls 分布口径互补）。 */
  totalCost: number | null;
  toolCallsTotal: number | null;
}

/** 项目摘要（ctx.hub.listProjects）。 */
export interface HubProjectSummary {
  name: string;
  path: string;
}

/** 智能体摘要（ctx.hub.listAgents）。 */
export interface HubAgentSummary {
  id: string;
  displayName: string;
  installed: boolean;
}

/** 模型选项（hub.agent.models）。 */
export interface HubModelOption {
  value: string;
  label: string;
}

/** pi 智能体定制面（二十四轮用户裁决：「把 pi 智能体的能力逐步明确开放，
 * 插件可自由为 pi 做定制」）——驱动/引导/中止/模型控制，全部经 hub 既有
 * 命令通道（send_message/steer_chat/abort_chat/session_model_*）。 */
export interface HubAgentCapabilities {
  /** 发消息驱动智能体（不传 sessionId = 新建会话；返回会话 id）。 */
  sendMessage(opts: { message: string; sessionId?: string; projectPath?: string }): Promise<{ sessionId: string | null }>;
  /** 中途引导当前回合（注入不起新轮）。 */
  steer(opts: { sessionId: string; message: string }): Promise<void>;
  /** 中止指定会话的当前回合。 */
  abort(sessionId: string): Promise<void>;
  /** 可选模型清单（内置智能体引擎——二十四轮开放面绑定内置引擎，非跟随会话 agent）。 */
  models(): Promise<HubModelOption[]>;
  /** 会话锁定模型（null = 跟随全局）。 */
  getModel(sessionId: string): Promise<{ provider: string; model: string } | null>;
  /** 设置/清除会话锁定模型（model 空串 = 清除）。 */
  setModel(opts: { sessionId: string; provider: string; model: string }): Promise<void>;
}

/** hub 级能力（插件触达全局数据的受控面——实现经 hub 命令，插件不直连）。 */
export interface HubCapabilities {
  /** 会话列表（默认跨全部项目，可指定项目编码名限定单项目）。 */
  listSessions(opts?: { projectEncodedName?: string }): Promise<HubSessionSummary[]>;
  /** 会话统计（默认当前会话）。 */
  sessionStats(sessionId?: string): Promise<HubSessionStats>;
  /** 项目列表。 */
  listProjects(): Promise<HubProjectSummary[]>;
  /** 已装智能体及安装态。 */
  listAgents(): Promise<HubAgentSummary[]>;
  /** 用系统默认浏览器打开外部链接（详情页跳转等）。 */
  openUrl(url: string): void;
  /** pi 智能体定制面（二十四轮）。 */
  agent: HubAgentCapabilities;
}

/** 订阅取消句柄。 */
export type Unsubscribe = () => void;

/** app-overlay 形态的受限 ctx（第四轮评审修复）：应用浮层挂载在会话树外
 * （app.tsx AppOverlayHost），无会话数据面/命令面——仅注入 hub 全局面。
 * 修前该形态 ctx 为 undefined，插件按 API.md 调 ctx.hub 直接 TypeError。
 * 实现见 plugins/hub-capabilities.ts 的 buildOverlayPluginContext。 */
export type OverlayPluginContext = Pick<SessionKernelContext, "hub">;

// ── 挂载点 ──

/** 贴边挂件挂载点：贴消息流左/右缘的细条（无标题栏）。 */
export interface RailWidgetMount {
  kind: "rail-widget";
  Component: ComponentType<{ ctx: SessionKernelContext }>;
  /** 初始侧位（无布局记忆时）；默认 left。v0.9.3 需求3：流式状态挂件等
   *  与导航列（左缘）同屏的挂件声明 right 避让。 */
  defaultSide?: import("../shell/dock-layout").RailSide;
}

/** 停靠面板挂载点：标准面板（标题栏+内容+收起钮）。 */
export interface DockPanelMount {
  kind: "dock-panel";
  /** 标题 i18n key 与兜底文案。 */
  titleKey: string;
  titleFallback: string;
  Component: ComponentType<{ ctx: SessionKernelContext }>;
  /** 首次启用时的默认停靠槽位（此后跟随用户布局记忆）。 */
  defaultSlot: DockSlot;
  /** v0.10.3 需求13 批次04（用户裁决「停靠这个功能就不应该保留」）：悬浮
   * 专属面板——声明后不进停靠槽：默认槽位恒 float，行为键归所（ui.slot
   * 的 left/right/sidebar）不覆写；悬浮形态标题栏本就不可拖靠，三条口全堵。
   * 底座的停靠能力与通用让位代码留给别的面板。 */
  floatOnly?: boolean;
  /** v0.9.5 需求13 三轮：胶囊信息缩略渲染（缩小态与能力中心按钮并排）——
   * 插件自定义缩略格式（如待办 done/total）；缺省 fallback 图标+标题。 */
  CapsuleComponent?: ComponentType<{ ctx: SessionKernelContext }>;
  /** v0.9.5 需求12 四轮（通用底座）：自动打开声明——匹配的工具被调用时
   * 本面板自动展开（底座统一监测，插件零代码；agent 侧无需感知）。声明
   * 式三字段：tool=工具名；inputContains=输入字段匹配（如 rpiv-todo 的
   * {action:"create"}——只创建触发，update/list 不打扰）；缺省全调用触发。
   * 会话首轮消息（历史回放）不触发——仅订阅后的增量调用。 */
  autoOpenOn?: {
    tool: string;
    inputContains?: Record<string, string>;
  };
}

/**
 * 侧边栏面板的组件入参：除了受控上下文，还拿到「这个侧栏是怎么开起来的」。
 *
 * `requested`：是插件自己请求展开的（ctx.openPanel，如自动预览），不是人点开的；人再点开同一个面板就改回 false。
 * 这是壳层的布局状态，由侧栏的挂载宿主当入参交给面板（插件不引用内核的布局，只经受控
 * 上下文取数、发命令；宿主知道的布局状态由宿主给）。可选：任务看板这类宿主不给，面板按人点开的算。
 */
export interface SidebarPanelProps {
  ctx: SessionKernelContext;
  requested?: boolean;
}

/** 侧边栏面板挂载点（v0.9.2 测试期，用户裁决：能力中心支持两种形态）：
 * 挤压式布局——面板展开时主区被顶开让位（同文件预览形态），区别于
 * dock-panel 的悬浮覆盖。宽度固定 50vw（会话侧栏 shell 统一管理）。 */
export interface SidebarPanelMount {
  kind: "sidebar-panel";
  /** 标题 i18n key 与兜底文案。 */
  titleKey: string;
  titleFallback: string;
  Component: ComponentType<SidebarPanelProps>;
}

/** 菜单页挂载点（二十二轮用户裁决 2026-11-15：菜单与面板是**同等挂载
 * 形式**——面板=代码实现的弹窗/停靠呈现；菜单=代码实现的独立页面呈现，
 * 入口在侧栏「新对话」下方，点击打开整页（非会话页）。内容自由：注册表
 * 组件或 @file: 自定义代码页面，可消费数据面源。 */
export interface MenuPageMount {
  kind: "menu";
  /** 标题 i18n key 和兜底文案。 */
  titleKey: string;
  titleFallback: string;
  Component: ComponentType<{ ctx: SessionKernelContext }>;
}

/** 块渲染器挂载点（v0.9.2 底座增强）：按匹配域判别联合（测试期修复23
 * 结构收口）——两种匹配语义（代码块语言匹配 / 核心块类型接管）此前共用
 * 一个形状且字段全可选，组合引擎把 block-type 源适配成 languages=[] +
 * detect 恒真即命中一切代码块；联合后跨域匹配在类型层不可表达。
 * 匹配域只有一条进入路径：code → matchBlockRenderer（语言咨询），
 * block-type → matchBlockTypeRenderer（块类型咨询）。 */
export interface CodeBlockRendererMount extends RendererSourceMeta {
  kind: "block-renderer";
  matching: "code";
  /** 语言匹配（小写，如 ["html"]）——**显式封闭集，无通配**：插件只接管
   *  自己声明的语言；bash 等未声明的常规对话代码块结构上不可命中（空集
   *  同样不匹配任何语言）。 */
  languages: string[];
  /** 内容判定（如 HTML 是否完整文档）。 */
  detect: (language: string, code: string) => boolean;
  Component: ComponentType<{ code: string; language: string }>;
}

export interface BlockTypeRendererMount extends RendererSourceMeta {
  kind: "block-renderer";
  matching: "block-type";
  /** 接管的核心块类型（interaction / phase_divider 等）。 */
  blockTypes: string[];
  /** 块渲染组件（接收完整 PluginBlock；联合臂必带，不再有"空挂载"态）。 */
  BlockComponent: ComponentType<{ block: PluginBlock }>;
}

export type BlockRendererMount = CodeBlockRendererMount | BlockTypeRendererMount;

/** 需求14 M1（K5）：块渲染接管可见性——mount 附来源插件（渲染头部
 *  「由插件 X 渲染」角标；内置组合件同标——「装了什么、谁管这块」统一可见）。 */
export interface RendererSourceMeta {
  pluginId?: string;
  pluginLabel?: string;
}

/** composer 尾部控制行挂载点（v0.9.3 需求8：上下文占用环迁移）：渲染在
 *  模型选择器/思考档同一行的内联槽位（模型行与无模型行两处互斥位点，
 *  宿主按启用集渲染）。 */
export interface ComposerTrailingMount {
  kind: "composer-trailing";
  Component: ComponentType<{ ctx: SessionKernelContext }>;
}

export type PluginMount =
  | RailWidgetMount
  | DockPanelMount
  | SidebarPanelMount
  | MenuPageMount
  | BlockRendererMount
  | ComposerTrailingMount
  | EventHookMount
  | HeaderActionMount
  | ToolResultRendererMount
  | AppOverlayMount;

/** 内核信号（事件钩子挂载点的数据面）。 */
export type SessionSignal =
  | { type: "turn-complete"; sessionId: string; agentId: string; error?: boolean }
  /** v0.9.4 需求6 v2：AI 会话标题已生成落盘（session_info）——会话列表可刷新。 */
  | { type: "session-titled"; sessionId: string; title: string }
  | { type: "approval-request"; sessionId: string; agentId: string }
  /** 文件预览请求（v0.9.2 测试期）：agent 工具（如 preview_html）经内核
   * 事件管线转发——插件自行决定是否响应（产物中心打开侧栏渲染）。 */
  | { type: "file-preview-request"; file: string; sessionId?: string }
  /** v0.9.5 需求1（原需求26）5b：插件间自定义信号（emit-signal 动作产生；
   *  命名空间前缀 plugin:<pluginId>:<name> 防跨插件冲突——订阅方在
   *  [source].signals 里声明带前缀全名；depth 为触发深度（发射端 +1 传播，
   *  总线层 >3 阻断防循环）；payload 携带业务数据（payload_key 取自渲染
   *  payload 顶层字段）。 */
  | { type: `plugin:${string}:${string}`; sessionId?: string; payload?: unknown; depth?: number };

/** 工具返回值渲染挂载（v0.9.5 需求1（原需求26）8b——方向：渲染在
 *  tool_use 卡的 output 区，替换默认文本/嗅探）：声明 tool_name 精确匹配
 *  或 tool_pattern 正则；组件 props 形状 {payload:{kind:"tool-result",
 *  toolName, output}, options, actions}。 */
export interface ToolResultRendererMount {
  kind: "tool-result-renderer";
  /** 精确工具名（优先）。 */
  toolName?: string;
  /** 工具名正则（toolName 未声明时生效）。 */
  toolPattern?: string;
  component: ComponentType<Record<string, unknown>>;
  options?: Record<string, unknown>;
}

/** 事件钩子挂载点：无 UI 的事件消费（通知/音效等）。 */
export interface EventHookMount {
  kind: "event-hook";
  /** v0.9.2 测试期：补 ctx 入参——常驻事件消费可能需要内核命令（如
   * file-preview-request → ctx.openPanel 展开面板）。 */
  onSignal: (signal: SessionSignal, ctx: SessionKernelContext) => void;
}

/** 会话头部动作挂载点：头部工具条按钮（导出等轻动作）。 */
export interface HeaderActionMount {
  kind: "header-action";
  labelKey: string;
  labelFallback: string;
  icon?: ComponentType<{ className?: string }>;
  onClick: (ctx: SessionKernelContext) => void;
  /** 可见性门槛（v0.10.2 需求13，确认43）：宿主渲染前先问它——返回 false
   *  就不渲染（如只在内置引擎 jishu-self 的会话上显示的动作）。可选：缺省
   *  恒显示（存量挂载零改动）。新增可选字段，契约版本不 bump（见文件头判据）。 */
  visible?: (ctx: SessionKernelContext) => boolean;
}

/** 会话能力插件描述符（前端注册表条目）。 */
export interface SessionPluginDescriptor {
  id: string;
  /** 显示名 i18n key 与兜底（插件页/快捷图标消费）。 */
  displayNameKey: string;
  displayNameFallback: string;
  /** 需求14 M4（B15）：组合清单 [plugin].icon 声明（icon-picker 注册表键）
   *  ——能力中心/插件中心图标统一优先来源；内置 TS 件无此字段（id 映射
   *  兜底，M6 批3 外置时随迁为清单声明）。 */
  icon?: string;
  /** 需求14 M2（S3）：主题声明（app-theme 挂载件）——应用级装载器消费
   *  （后端读 css → 内联 <style> + data-jishu-theme；base 归一化非空）。
   *  contract = 主题契约版本（v0.10.1 需求1 D-1）：向导写 2；没写的是 v1，照常生效、不迁移。 */
  theme?: { css: string; base: string; preview?: string[]; contract?: number };
  /** v0.9.3 需求12 P1：配置面声明——详情抽屉自动生成设置表单，组件经
   * usePluginConfig 取值（代码常量抽离为可编辑参数的挂点）。 */
  configSchema?: import("./config-plane").PluginConfigField[];
  /** v0.9.3 需求13 C4：阶段流水线声明（pipeline 型组合插件——编排定义）。 */
  pipeline?: import("../capabilities/pipeline/contracts").PipelineDeclaration;
  /** 需求7 修1d：菜单入口声明（组合清单 [menu] 段——侧栏「新对话」下方入口）。 */
  menu?: { label: string; prompt: string; icon?: string };
  descriptionKey?: string;
  descriptionFallback?: string;
  /** 描述符契约版本（演进接缝：Stage 2 版本协商基础）。 */
  contractVersion: number;
  /** 来源标记（本期恒 builtin）。 */
  source: "builtin" | "config" | "dynamic";
  /** v0.9.5 需求1 GUI 改造 批次2：实现维度标记（双维度分类 X 轴）——
   * 组合式由 engine 装配时计算（combo=流水线与数据面臂并存 > code=含
   * @file: 代码组件 > config=纯清单）；内置插件不写（消费侧按 source=builtin
   * 判「内置」）。管理面双徽标/筛选消费（plugins-page）。 */
  implKind?: "config" | "code" | "combo";
  /** 声明制授权（本期仅数据订阅面）。 */
  permissions: string[];
  mounts: PluginMount[];
  /** 快捷键（如 "ctrl+f"）：按下组合键切换对应面板显隐。null = 无绑定。 */
  shortcut?: string;
  /** v0.10.0 装包后第三轮反馈（用户：「在声明插件的时候增加一项是否支持任务看板使用」）：
   *  这个插件的面板能不能在任务指挥台的看板里打开——看板的能力中心只列声明了的。
   *  只是描述符上的一项声明：看板那一侧谁来渲染由指挥台自己的宿主决定（内核不认识
   *  任务）；声明了就意味着它的面板组件不依赖会话数据（看板上没有会话，
   *  ctx 的会话字段为空）。组合清单写 `[plugin] taskBoard = true`。 */
  taskBoard?: boolean;
}

/** 需求14 M5（06-P2）：应用级浮层挂载——页面层外常驻（AppOverlayHost 消费），
 *  无会话 ctx（全局形态；数据自取）。 */
export interface AppOverlayMount {
  kind: "app-overlay";
  Component: React.ComponentType;
}

export function dockPanelsOf(plugin: SessionPluginDescriptor): DockPanelMount[] {
  return plugin.mounts.filter((m): m is DockPanelMount => m.kind === "dock-panel");
}

export function sidebarPanelsOf(plugin: SessionPluginDescriptor): SidebarPanelMount[] {
  return plugin.mounts.filter((m): m is SidebarPanelMount => m.kind === "sidebar-panel");
}

export function railWidgetsOf(plugin: SessionPluginDescriptor): RailWidgetMount[] {
  return plugin.mounts.filter((m): m is RailWidgetMount => m.kind === "rail-widget");
}

export function composerTrailingsOf(plugin: SessionPluginDescriptor): ComposerTrailingMount[] {
  return plugin.mounts.filter((m): m is ComposerTrailingMount => m.kind === "composer-trailing");
}
