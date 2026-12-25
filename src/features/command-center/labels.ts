/**
 * 任务指挥台——纯函数与文案键映射（v0.10.0 需求2）。
 *
 * 状态 / 档位 / 种类的显示名一律走 i18n：这里只放「取值 → 文案键」，组件里
 * `t(KEY_MAP[value])`。动态键静态扫描看不到，所以 ALL_LABEL_KEYS 单列出来
 * 给文案守卫用（i18n.test.ts）。
 */
import type {
  Attention,
  CommandCenterAgent,
  CommandCenterProject,
  CommandCenterStep,
  DispatcherTurnKind,
  RequestKind,
  RequestOption,
  RequestPayload,
  RequestState,
  StepStatus,
  TaskBatch,
  TaskGroupInfo,
  TaskListItem,
  TaskStatus,
  Tier,
  UnusableReason,
} from "./types";

// ── 文案键 ────────────────────────────────────────────────────────────

export const TIER_ORDER: readonly Tier[] = ["full_auto", "smart_review", "manual_review"];

export const TIER_LABEL_KEY: Record<Tier, string> = {
  full_auto: "commandCenter.tier.fullAuto",
  smart_review: "commandCenter.tier.smartReview",
  manual_review: "commandCenter.tier.manualReview",
};

/** 三档的一句话说明（取自三档审批的定义）。 */
export const TIER_DESC_KEY: Record<Tier, string> = {
  full_auto: "commandCenter.tier.fullAutoDesc",
  smart_review: "commandCenter.tier.smartReviewDesc",
  manual_review: "commandCenter.tier.manualReviewDesc",
};

export const TASK_STATUS_LABEL_KEY: Record<TaskStatus, string> = {
  pending: "commandCenter.status.task.pending",
  dispatching: "commandCenter.status.task.dispatching",
  confirming: "commandCenter.status.task.confirming",
  active: "commandCenter.status.task.active",
  attention: "commandCenter.status.task.attention",
  done: "commandCenter.status.task.done",
  cancelled: "commandCenter.status.task.cancelled",
};

export const STEP_STATUS_LABEL_KEY: Record<StepStatus, string> = {
  queued: "commandCenter.status.step.queued",
  ready: "commandCenter.status.step.ready",
  running: "commandCenter.status.step.running",
  completed: "commandCenter.status.step.completed",
  failed: "commandCenter.status.step.failed",
  interrupted: "commandCenter.status.step.interrupted",
  blocked: "commandCenter.status.step.blocked",
  skipped: "commandCenter.status.step.skipped",
  cancelled: "commandCenter.status.step.cancelled",
  // 已暂缓（v0.10.2 需求15）：轮到它也不开跑；「…」里取消暂缓后回到排队中。
  paused: "commandCenter.status.step.paused",
};

export type MarkedAttention = Exclude<Attention, "none">;

export const ATTENTION_LABEL_KEY: Record<MarkedAttention, string> = {
  stuck: "commandCenter.step.attention.stuck",
  blocked: "commandCenter.step.attention.blocked",
  failed: "commandCenter.step.attention.failed",
  manual_review: "commandCenter.step.attention.manualReview",
};

export const REQUEST_KIND_LABEL_KEY: Record<RequestKind, string> = {
  approval: "commandCenter.requestKind.approval",
  interaction: "commandCenter.requestKind.interaction",
};

/** 智能体能不能在指挥台里用：候选清单给了 `usable`；没给时按能用算。 */
export function isUsableAgent(agent: Pick<CommandCenterAgent, "usable">): boolean {
  return agent.usable !== false;
}

/**
 * 分派者 / 执行者的默认智能体：之前选的 → 上次建任务选的 → 内置智能体 → 第一个可用的（公司实测反馈轮
 * 第 3 条 + 一页纸批注第 6 条）。`usableAgents` 只列能用的。新建任务表单和「在会话里直接发起任务」
 * 用的是同一条规则（v0.10.0 需求2 装包后第七轮反馈第 1 条，用户裁决：「是取默认值」）。
 */
export function pickDefaultAgent(
  previous: string | null,
  remembered: string | null | undefined,
  usableAgents: CommandCenterAgent[],
): string | null {
  const usable = (id: string | null): id is string => id !== null && usableAgents.some((agent) => agent.id === id);
  // 默认值是内置智能体：候选清单带了 builtin 标志，这里只认标志（任务页不写死智能体的 id）。
  const builtinAgentId = usableAgents.find((agent) => agent.builtin)?.id ?? null;
  if (usable(previous)) return previous;
  if (usable(remembered ?? null)) return remembered ?? null;
  return builtinAgentId ?? usableAgents[0]?.id ?? null;
}

/** 不可用的原因 → 下拉选项里跟在名字后面那半句的文案键（评审 S6 的原因说明；v0.10.0 公司
 * 实测反馈轮第 2 条：说明行去掉，原因写进选项——打开下拉就能看到装没装）。 */
export const UNUSABLE_OPTION_KEY: Record<UnusableReason, string> = {
  cli_transport: "commandCenter.create.agentOptionCliOnly",
  not_installed: "commandCenter.create.agentOptionNotInstalled",
};

export const DISPATCHER_TURN_KIND_LABEL_KEY: Record<DispatcherTurnKind, string> = {
  dispatch: "commandCenter.transcript.kind.dispatch",
  replan: "commandCenter.transcript.kind.replan",
  review: "commandCenter.transcript.kind.review",
  decide: "commandCenter.transcript.kind.decide",
  relay: "commandCenter.transcript.kind.relay",
  ask: "commandCenter.transcript.kind.ask",
  batch: "commandCenter.transcript.kind.batch",
  handle: "commandCenter.transcript.kind.handle",
  replan_confirm: "commandCenter.transcript.kind.replanConfirm",
};

// ── 任务列表分组（v0.10.0 评审 R4 ①）─────────────────────────────────

/** 需要你处理 → 进行中 → 已结束 → 已归档（v0.10.1 需求11）。 */
export type TaskGroup = "attention" | "running" | "ended" | "archived";

export const TASK_GROUP_ORDER: readonly TaskGroup[] = ["attention", "running", "ended", "archived"];

export const TASK_GROUP_LABEL_KEY: Record<TaskGroup, string> = {
  attention: "commandCenter.list.groupAttention",
  running: "commandCenter.list.groupRunning",
  ended: "commandCenter.list.groupEnded",
  archived: "commandCenter.list.groupArchived",
};

/** 已结束的任务：已完成 / 已取消（只能删除，不能重新分派或取消）。 */
export function isEndedTask(status: TaskStatus): boolean {
  return status === "done" || status === "cancelled";
}

/**
 * 这个任务在清单里属于哪一组：归档了的进「已归档」，不管它是什么状态（归档只是为了把不重要的内容
 * 从眼前收起来，不改任务自己的状态）；其余按状态。
 */
export function taskGroupOf(status: TaskStatus, archived = false): TaskGroup {
  if (archived) return "archived";
  if (status === "attention") return "attention";
  if (isEndedTask(status)) return "ended";
  return "running";
}

/**
 * 走完的任务（任务批次）：已完成 / 需要处理 / 已取消——这一批走到底了、或走不动了、或被
 * 取消了，可以带着前面所有批次的结果安排下一批。进行中（含待分派 / 分派中 / 待确认
 * 方案）不行：一批还没走完不叠下一批。
 */
export function isSettledTask(status: TaskStatus): boolean {
  return status === "done" || status === "attention" || status === "cancelled";
}

/** 还没到终态的步骤：排队中 / 就绪 / 执行中 / 已暂缓（批次没结束它就不算完，v0.10.2 需求15）。 */
export function isLiveStep(status: StepStatus): boolean {
  return status === "queued" || status === "ready" || status === "running" || status === "paused";
}

/** 步骤按批次归组后的一组。 */
export interface BatchGroup {
  /** 档案里的批次记录；步骤的批次号对不上任何记录时为 null（不丢步骤，照样成一组）。 */
  batch: TaskBatch | null;
  no: number;
  steps: CommandCenterStep[];
}

/**
 * 把任务的步骤按批次归组（批次号升序）。有记录没步骤的批次也列出来（正在安排的新批次）；
 * 步骤按档案给的顺序落在各自的组里。
 */
export function groupStepsByBatches(
  batches: readonly TaskBatch[],
  steps: readonly CommandCenterStep[],
): BatchGroup[] {
  const groups = new Map<number, BatchGroup>();
  for (const batch of batches) groups.set(batch.no, { batch, no: batch.no, steps: [] });
  for (const step of steps) {
    const group = groups.get(step.batch_no) ?? { batch: null, no: step.batch_no, steps: [] };
    group.steps.push(step);
    groups.set(step.batch_no, group);
  }
  return [...groups.values()].sort((a, b) => a.no - b.no);
}

/**
 * 把任务排成「需要你处理 → 进行中 → 已结束 → 已归档」，组内新的在前；空组不出现。
 * 归档了的收在最后的「已归档」里，不看状态（v0.10.1 需求11）。
 */
export function groupTasks(
  tasks: readonly TaskListItem[],
): Array<{ group: TaskGroup; tasks: TaskListItem[] }> {
  const byGroup = new Map<TaskGroup, TaskListItem[]>();
  for (const task of tasks) {
    const group = taskGroupOf(task.status, task.archived);
    const list = byGroup.get(group);
    if (list) list.push(task);
    else byGroup.set(group, [task]);
  }
  const groups: Array<{ group: TaskGroup; tasks: TaskListItem[] }> = [];
  for (const group of TASK_GROUP_ORDER) {
    const list = byGroup.get(group);
    if (!list || list.length === 0) continue;
    groups.push({ group, tasks: [...list].sort((a, b) => b.created_at - a.created_at) });
  }
  return groups;
}

// ── 自己建的任务分组（v0.10.3 需求19）─────────────────────────────

/** 分组数上限（你定的：最多添加 5 个分组）。建满以后「新建分组…」灰掉；后端在创建命令里再拦一道。 */
export const TASK_GROUP_LIMIT = 5;

/** 自己建的分组节：档案库里的一个分组 + 当下落在它里面的（没归档的）任务。 */
export interface UserTaskGroupSection {
  group: TaskGroupInfo;
  tasks: TaskListItem[];
}

/**
 * 有分组的任务收进它们自己的分组节（在列表最上面，按建的先后从上到下排），其余照旧走状态分组：
 *
 * - **归档优先**（确认84）：归档了的任务只出现在「已归档」里、不占分组的位置——它不进分组节，
 *   照旧被 [`taskGroupOf`] 收进「已归档」；取消归档后数据没动过，它自己回到分组里。
 * - **空分组也显示**（确认83，不然没法往里加）；`hideEmpty`（搜索时）不给——搜索是找任务，
 *   没有命中任务的分组条不跟着出现，命中的照常落在它的分组节里。
 * - 分组节里组内照旧新的在前（确认86；组内拖动排序第一批不做）。
 */
export function groupTasksWithUserGroups(
  tasks: readonly TaskListItem[],
  groups: readonly TaskGroupInfo[],
  options: { hideEmpty?: boolean } = {},
): { userSections: UserTaskGroupSection[]; statusGroups: Array<{ group: TaskGroup; tasks: TaskListItem[] }> } {
  // 分组不在了（后端删除了、清单还没刷新到）的任务不丢：当没进分组处理。
  const known = new Set(groups.map((group) => group.id));
  const byGroup = new Map<string, TaskListItem[]>();
  const rest: TaskListItem[] = [];
  for (const task of tasks) {
    const groupId = task.group_id;
    if (groupId != null && known.has(groupId) && task.archived !== true) {
      const list = byGroup.get(groupId);
      if (list) list.push(task);
      else byGroup.set(groupId, [task]);
    } else {
      rest.push(task);
    }
  }
  const userSections: UserTaskGroupSection[] = [];
  for (const group of groups) {
    const list = [...(byGroup.get(group.id) ?? [])].sort((a, b) => b.created_at - a.created_at);
    if (list.length === 0 && options.hideEmpty) continue;
    userSections.push({ group, tasks: list });
  }
  return { userSections, statusGroups: groupTasks(rest) };
}

/**
 * 任务行上「涉及：…」那一行（评审 R4-bis ①）：一两个项目逐个列出，超过两个写成
 * 「A 等 N 个项目」；没有项目（还没有方案）时为 null，这一行不出现。
 */
export function involvesLabel(
  paths: readonly string[],
  labelOf: (path: string) => string | null,
  t: Translate,
): string | null {
  const names: string[] = [];
  for (const path of paths) {
    const name = labelOf(path)?.trim();
    if (name && !names.includes(name)) names.push(name);
  }
  if (names.length === 0) return null;
  if (names.length > 2) {
    return t("commandCenter.list.involvesMany", { first: names[0], count: String(names.length) });
  }
  return t("commandCenter.list.involves", { projects: names.join(t("common.listSeparator")) });
}

/** 上面全部映射里的文案键（去重），文案守卫逐个核对 zh / en 都有。 */
export const ALL_LABEL_KEYS: readonly string[] = [
  ...new Set([
    ...Object.values(TIER_LABEL_KEY),
    ...Object.values(TIER_DESC_KEY),
    ...Object.values(TASK_STATUS_LABEL_KEY),
    ...Object.values(STEP_STATUS_LABEL_KEY),
    ...Object.values(ATTENTION_LABEL_KEY),
    ...Object.values(REQUEST_KIND_LABEL_KEY),
    ...Object.values(DISPATCHER_TURN_KIND_LABEL_KEY),
    ...Object.values(TASK_GROUP_LABEL_KEY),
    ...Object.values(UNUSABLE_OPTION_KEY),
  ]),
];

// ── 后端错误（给程序分支用的前缀，界面只留人话）────────────────────────

/** 后端以这些前缀开头的错误：前缀给程序认，界面上去掉前缀、原样显示后面的话。 */
const ERROR_PREFIXES = [
  "TASK_NOT_CONFIRMABLE",
  "TASK_NOT_FINISHED",
  "TASK_DONE",
  "TASK_NOT_SETTLED",
] as const;

/** 认后端错误的前缀（`前缀:话`）；不是登记过的前缀返回 null。 */
function commandCenterErrorPrefix(error: unknown): (typeof ERROR_PREFIXES)[number] | null {
  const text = error instanceof Error ? error.message : String(error);
  for (const prefix of ERROR_PREFIXES) {
    const head = `${prefix}:`;
    if (text.startsWith(head)) return prefix;
  }
  return null;
}

/** 去掉 `前缀:`（例如 `TASK_NOT_CONFIRMABLE:这个任务不在待确认状态` → 后半句）；不是这些前缀则原样返回。 */
export function stripCommandCenterErrorPrefix(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const prefix = commandCenterErrorPrefix(error);
  if (prefix) return text.slice(prefix.length + 1).trim();
  return text;
}

/**
 * 这个错误是不是「任务已经结束」（`TASK_DONE:`）：删除前先取消的那一步碰到它，
 * 说明任务在列表缓存之后恰好自己结束了（评审遗留第 2 条）——取消这一步当成
 * 了，接着删。
 */
export function isTaskAlreadyEndedError(error: unknown): boolean {
  return commandCenterErrorPrefix(error) === "TASK_DONE";
}

// ── 读取执行者请求 ────────────────────────────────────────────────────

/** 请求还没到终态、且轮到用户答复的两种状态：已转述给用户 / 处理失败。 */
export function isAnswerable(state: RequestState): boolean {
  return state === "escalated" || state === "failed";
}

/** 字符串字段：缺失、非字符串或空白一律当作没有。 */
function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

export interface RequestView {
  kind: RequestKind;
  /** 给人看的问题 / 操作说明：分派者的转述优先，其次是请求自带的说明。 */
  text: string | null;
  options: RequestOption[];
  /** 是否允许自由填写；null = 请求里没有说明。 */
  allowCustomText: boolean | null;
}

/** 选项列表容错读取：两种字段名（id / option_id）都认，没有 id 的项丢弃。 */
export function readRequestOptions(payload: RequestPayload | null | undefined): RequestOption[] {
  const raw = payload?.options;
  if (!Array.isArray(raw)) return [];
  const out: RequestOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    // SAFETY: 运行时形状是任意的 JSON 对象（三种运行时的选项形状不同），上面已筛过 object；
    // 这里收成键值表按字段名读，读不到就跳过——不是类型收窄，是防御式读取。
    const rec = item as unknown as Record<string, unknown>;
    const id = nonEmpty(rec.id) ?? nonEmpty(rec.option_id);
    if (!id) continue;
    out.push({
      id,
      // 没有标签时留空，由界面换成一个中性的名字——选项 id 是执行者内部的标识，不给人看。
      label: nonEmpty(rec.label) ?? "",
      description: nonEmpty(rec.description),
    });
  }
  return out;
}

/** 把一条请求记录读成界面要用的几项。后端少给字段时降级（没有选项、没有说明），不报错。 */
export function readRequestView(request: {
  kind: RequestKind;
  payload: RequestPayload | null;
  dispatcher_summary: string | null;
}): RequestView {
  const payload = request.payload;
  const own = request.kind === "approval"
    ? nonEmpty(payload?.summary) ?? nonEmpty(payload?.tool)
    : nonEmpty(payload?.prompt);
  const allowCustomText = payload?.allow_custom_text;
  return {
    kind: request.kind,
    text: nonEmpty(request.dispatcher_summary) ?? own,
    options: request.kind === "interaction" ? readRequestOptions(payload) : [],
    allowCustomText: typeof allowCustomText === "boolean" ? allowCustomText : null,
  };
}

/** 执行者的原话，不经分派者转述：审批请求 = 工具 + 说明，提问 = 问题 + 选项。 */
export interface RawRequestView {
  tool: string | null;
  summary: string | null;
  prompt: string | null;
  options: RequestOption[];
}

/** 读出执行者的原话（评审 R2「查看执行者原话」、R5 高风险卡的正文都用它）。 */
export function rawRequestView(request: {
  kind: RequestKind;
  payload: RequestPayload | null;
}): RawRequestView {
  const payload = request.payload;
  const approval = request.kind === "approval";
  return {
    tool: approval ? nonEmpty(payload?.tool) : null,
    summary: approval ? nonEmpty(payload?.summary) : null,
    prompt: approval ? null : nonEmpty(payload?.prompt),
    options: approval ? [] : readRequestOptions(payload),
  };
}

// ── 分派者的建议 ──────────────────────────────────────────────────────

export type Suggestion =
  | { kind: "approve" }
  | { kind: "deny" }
  | { kind: "option"; id: string }
  | { kind: "text"; text: string };

/**
 * 分派者的建议与后端同一写法：`approve` / `deny` / `option:<id>` / `text:<内容>`。
 * 认不出的整句当作自由答复，不丢给用户一个空建议。
 */
export function parseSuggestion(raw: string | null | undefined): Suggestion | null {
  const text = raw?.trim();
  if (!text) return null;
  const colon = text.indexOf(":");
  const head = (colon === -1 ? text : text.slice(0, colon)).trim().toLowerCase();
  const tail = colon === -1 ? "" : text.slice(colon + 1).trim();
  switch (head) {
    case "approve":
    case "approved":
    case "allow":
    case "allowed":
    case "yes":
      return { kind: "approve" };
    case "deny":
    case "denied":
    case "reject":
    case "rejected":
    case "no":
      return { kind: "deny" };
    case "option":
      return tail ? { kind: "option", id: tail } : { kind: "text", text };
    case "text":
      return tail ? { kind: "text", text: tail } : { kind: "text", text };
    default:
      return { kind: "text", text };
  }
}

/** 建议的一句话（选项换成它的标签）。键由调用方翻译，这里只算出键与参数。 */
export function suggestionLabel(
  suggestion: Suggestion,
  options: readonly RequestOption[],
): { key: string; params?: Record<string, string> } {
  switch (suggestion.kind) {
    case "approve":
      return { key: "commandCenter.attention.suggestionApprove" };
    case "deny":
      return { key: "commandCenter.attention.suggestionDeny" };
    case "option": {
      // 选项里找不到（或没有标签）：不把选项 id 给人看，只说建议另选一项。
      const label = options.find((o) => o.id === suggestion.id)?.label;
      return label
        ? { key: "commandCenter.attention.suggestionOption", params: { label } }
        : { key: "commandCenter.attention.suggestionOptionUnknown" };
    }
    case "text":
      return { key: "commandCenter.attention.suggestionText", params: { text: suggestion.text } };
  }
}

export const ALL_SUGGESTION_KEYS: readonly string[] = [
  "commandCenter.attention.suggestionApprove",
  "commandCenter.attention.suggestionDeny",
  "commandCenter.attention.suggestionOption",
  "commandCenter.attention.suggestionOptionUnknown",
  "commandCenter.attention.suggestionText",
];

// ── 显示名：给人看的是名字，不是内部标识 ──────────────────────────────

export interface AgentNameEntry {
  id: string;
  /** 显示名；空白或等于 id 都当作没有。 */
  label: string | null | undefined;
}

/**
 * 智能体的显示名。第一来源与聊天页的智能体切换器是同一处：聊天作用域的智能体
 * 清单（`agent_list_statuses` 给的 display_name）。指挥台自己的候选清单
 * （`command_center_agents`）是同一个字段的副本，排在后面。
 * 两处都给不出显示名时返回 null，由调用方换一个中性的占位——界面上任何时候
 * 都不显示智能体的内部标识。
 */
export function resolveAgentLabel(
  id: string | null | undefined,
  chatAgents: readonly AgentNameEntry[],
  commandCenterAgents: readonly AgentNameEntry[],
): string | null {
  if (!id) return null;
  const pick = (list: readonly AgentNameEntry[]): string | null => {
    const label = list.find((entry) => entry.id === id)?.label?.trim();
    return label && label !== id ? label : null;
  };
  return pick(chatAgents) ?? pick(commandCenterAgents);
}

/** 任务上记的模型在候选里对应哪一项：「服务商/模型」或只有模型名；找不到为 null。 */
export function modelOptionLabel(
  options: ReadonlyArray<{ value: string; label: string }>,
  provider: string | null | undefined,
  model: string | null | undefined,
): string | null {
  if (!model) return null;
  const value = provider ? `${provider}/${model}` : model;
  const hit = options.find((option) => option.value === value)?.label.trim();
  return hit || null;
}

/**
 * 任务上记的分派模型给人看的样子：模型选择器里那一项的显示名（与聊天选模型
 * 同一来源）；那一项找不到、或任务只记了模型没记服务商时只显示模型名；
 * 没有模型为 null。绝不把「服务商/模型」这种内部标识拼给人看。
 */
export function modelDisplayLabel(
  options: ReadonlyArray<{ value: string; label: string }>,
  provider: string | null | undefined,
  model: string | null | undefined,
): string | null {
  if (!model) return null;
  return modelOptionLabel(options, provider, model) ?? model;
}

// ── 路径与时间 ────────────────────────────────────────────────────────

/** 路径最后一段作为项目名（`\` 与 `/` 都认）；空路径返回 null。 */
export function projectNameOf(path: string | null | undefined): string | null {
  if (!path) return null;
  const parts = path.split(/[\\/]+/).filter((part) => part !== "");
  return parts.length > 0 ? parts[parts.length - 1] : null;
}

/**
 * 项目给人看的名字：候选清单里给的显示名（几个项目同名时带上级目录，例如
 * `test（work）`），按路径对上；对不上退回清单里的名字，再退回路径最后一段。
 * 完整路径不在这里——需要时放在 title 里。
 */
export function projectLabelOf(
  path: string | null | undefined,
  projects: readonly Pick<CommandCenterProject, "path" | "name" | "display_name">[],
): string | null {
  const fallback = projectNameOf(path);
  if (!path) return fallback;
  const known = projects.find((project) => isSamePath(project.path, path));
  return known?.display_name?.trim() || known?.name?.trim() || fallback;
}

function normalizePath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/\/+$/, "");
}

/** 两个路径是否指向同一个项目：斜杠与末尾斜杠归一后比较，大小写不敏感。 */
export function isSamePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const na = normalizePath(a);
  const nb = normalizePath(b);
  return na === nb || na.toLowerCase() === nb.toLowerCase();
}

/** 时刻 → 当地时间 `HH:mm`。 */
export function formatClock(at: number | null | undefined): string {
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return "";
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 距某个时刻过了多少分钟（不足一分钟按一分钟算）。时刻缺失或在未来 → null。 */
export function minutesSince(at: number | null | undefined, now: number): number | null {
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0 || at > now) return null;
  return Math.max(1, Math.floor((now - at) / 60_000));
}

type Translate = (key: string, options?: Record<string, string>) => string;

/**
 * 时刻 → 相对时间（刚刚 / N 分钟前 / N 小时前 / N 天前），一周以上给日期。
 * 文案键与聊天列表的相对时间同一套（`time.*`）。
 */
export function relativeTimeLabel(at: number | null | undefined, t: Translate, now: number = Date.now()): string {
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return "";
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return t("time.justNow");
  if (minutes < 60) return t("time.minutesAgo", { count: String(minutes) });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("time.hoursAgo", { count: String(hours) });
  const days = Math.floor(hours / 24);
  if (days < 7) return t("time.daysAgo", { count: String(days) });
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 「步骤 N 疑似卡住」里用的时刻：优先最近一次进展，旧档案里没有就用标记时刻。 */
export function lastProgressOf(step: { last_progress_at?: number | null; stuck_since: number | null }): number | null {
  return step.last_progress_at ?? step.stuck_since;
}
