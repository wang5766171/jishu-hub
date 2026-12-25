/**
 * 待办面板里的「任务步骤」面（v0.10.3 需求13 批次05）：数据 + 选中态 + 行 / 节 / 侧栏的画法。
 *
 * 任务指挥台的步骤执行者是引擎拉起的**常规会话**（记在步骤档案的会话号上），不是 pi-subagents
 * 的子会话——主会话与步骤会话的消息流里都没有 `subagent` 调用，待办面板从消息流里认不出它们，
 * 用户在任务的主会话里打开待办卡片就看不到进子智能体的入口（批次05 反馈的根因之一）。这里把
 * 「当前会话属于哪个任务、它有哪些带会话号的步骤」交给她，并画成行；待办插件只挂载。
 *
 * 内核零任务语义（守卫 kernel-zero-task-semantics：会话内核不含任务实现的标识符 / 命令名 / 模块路径）：任务语义——指挥台的查询命令、步骤形状、状态文案键、
 * 读步骤会话的命令、步骤行与步骤侧栏的画法——都留在这个特性目录；待办插件
 * （plugins/builtin/todo-board-subagent.tsx）只挂载（与侧边任务面板同一先例）。所以本文件对外
 * 的名字里不带任务实现的标识符（零任务语义守卫按任务实现的驼峰 / 下划线标识符扫 src/features 下的源码，
 * 引用的名字要能原样写进内核源码）。
 *
 * 口径：
 * - 哪些步骤列出来：**有会话号的都列**（还没开跑、没有会话号的点不进去，不列）；不管运行中 /
 *   已完成 / 失败 / 已打断都能点开看——只读视图读的是落盘的会话文件（用户反馈第 2 点）。
 * - 老任务：不需要补救——步骤与状态本来就在任务档案里，不靠「发起时记清单」，装新版打开就看得见
 *   （用户反馈第 1 点：不必重新发起）。
 * - 读正文的节奏：步骤在跑时每 1.5s 整份重读一次（与子代理面 E(需求13)-5 同节奏），不跑了读一次就停；
 *   后端解析有缓存，传输整份 Message[]。
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { CircleAlert, CircleCheck, ListOrdered, Loader2 } from "lucide-react";
import { devLog } from "@/lib/dev-log";
import { SubagentTranscriptView } from "@/features/session-kernel/plugins/builtin/subagent-transcript-view";
import type { SessionKernelContext, SidebarPanelProps } from "@/features/session-kernel/plugins/types";
import type { Message } from "@/types";
import type { SubagentCallView } from "@/features/session-kernel/plugins/builtin/todo-subagent";
import { getCommandCenterStepSessionMessages } from "./api";
import { STEP_STATUS_LABEL_KEY } from "./labels";
import { useCommandCenterStepForSession } from "./use-command-center";
import type { SessionTaskInfo, StepBrief, StepStatus } from "./types";

/** 待办面板画一行任务步骤要的全部数据。 */
export interface TodoStepView {
  stepId: string;
  taskId: string;
  /** 任务里的显示序号（与看板一致，1 起）。 */
  position: number;
  title: string;
  status: StepStatus;
  /** 状态文案的 i18n 键（与侧边任务面板同一份键）。 */
  statusLabelKey: string;
  running: boolean;
  failed: boolean;
  /** 执行者会话号（接得上的真实会话号；只列有会话号的步骤）。 */
  sessionId: string;
  /** 跑这一步的智能体（步骤自己记的优先，没有则任务默认）。 */
  agentId: string | null;
  projectPath: string;
}

/**
 * 指挥台的结论（主会话 → LeadInfo / 步骤会话 → StepInfo，普通会话 → null）变成待办面板的步骤行：
 * 只列有会话号的步骤，按任务里的序号排。纯函数便于测试。
 */
export function toTodoSteps(info: SessionTaskInfo | null): TodoStepView[] {
  if (!info) return [];
  return info.steps
    .filter((step) => (step.session_id ?? "").trim() !== "")
    .sort((a, b) => a.position - b.position)
    .map((step: StepBrief) => ({
      stepId: step.id,
      taskId: info.task_id,
      position: step.position,
      title: step.title,
      status: step.status,
      statusLabelKey: STEP_STATUS_LABEL_KEY[step.status] ?? "commandCenter.unknown.status",
      running: step.status === "running",
      failed: step.status === "failed",
      sessionId: step.session_id as string,
      agentId: step.agent_id ?? info.executor_agent_id ?? null,
      projectPath: step.project_path,
    }));
}

/**
 * 当前会话所属任务的步骤（主会话与步骤会话都认；普通会话为空表）。结论与侧边任务面板同源
 * （`useCommandCenterStepForSession`：先问属于哪一步，再问是不是主会话），任务层有变更时重查，
 * 步骤状态跟着走。`loading`：当前会话还没有结论。
 */
export function useTodoSteps(sessionId: string | null): { steps: TodoStepView[]; loading: boolean } {
  const { info, loading } = useCommandCenterStepForSession(sessionId);
  const steps = useMemo(() => toTodoSteps(info), [info]);
  return { steps, loading };
}

/** 读步骤会话正文的轮询节奏（毫秒）：与子代理面同一节奏（代定 E(需求13)-5）。 */
export const STEP_POLL_INTERVAL_MS = 1500;

// ── 选中态（悬浮卡片点一步 → 右侧侧栏看它的会话）──────────────────────────
// 模块级 store + 会话作用域（切会话不串）+ version 自增驱动重读，照待办插件的子代理选中态
// （plugins/builtin/todo-board-subagent.tsx）与产物中心 previewState 的样式。

interface StepSelection {
  /** 归属会话（null = 已清空）；与当前会话不等 = 该会话看不到这个选中。 */
  sessionKey: string | null;
  step: TodoStepView | null;
  version: number;
}

let selection: StepSelection = { sessionKey: null, step: null, version: 0 };
const listeners = new Set<() => void>();

function setSelection(step: TodoStepView | null, sessionKey: string | null): void {
  selection = { sessionKey, step, version: selection.version + 1 };
  for (const fn of listeners) fn();
}

function getSelectionSnapshot(): StepSelection {
  return selection;
}

function subscribeSelection(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** 清选中（「回到待办」/ 子代理行被点开时）。 */
export function clearTodoStepSelection(): void {
  if (selection.step === null && selection.sessionKey === null) return;
  setSelection(null, null);
}

/** 测试复位：模块级选中态跨用例残留会互相污染。 */
export function resetTodoStepSelectionForTest(): void {
  selection = { sessionKey: null, step: null, version: 0 };
  for (const fn of listeners) fn();
}

/** 当前会话作用域内选中的步骤（切了会话 → null，侧栏如实空态）。 */
export function useTodoStepSelection(sessionId: string | null): TodoStepView | null {
  const sel = useSyncExternalStore(subscribeSelection, getSelectionSnapshot);
  return sel.sessionKey !== null && sel.sessionKey === sessionId ? sel.step : null;
}

/**
 * 悬浮卡片点一步：记选中并把它的会话开到右侧侧栏（照产物中心开文件预览的路：
 * ctx.openPanel 带 target="sidebar"；插件号由待办插件给，这里不认识具体插件）。
 */
export function openTodoStepTranscript(
  ctx: Pick<SessionKernelContext, "sessionId" | "openPanel">,
  step: TodoStepView,
  pluginId: string,
): void {
  setSelection(step, ctx.sessionId);
  ctx.openPanel(pluginId, { target: "sidebar" });
  devLog("panel", `任务步骤会话开到右侧侧栏：第 ${step.position} 步「${step.title}」`, {
    stepId: step.stepId,
    taskId: step.taskId,
    sessionId: step.sessionId,
    status: step.status,
    action: "task-step-transcript-open",
  });
}

/** 步骤会话正文的装配结果。 */
export interface StepMessages {
  messages: Message[];
  /** 读取失败的原因（如实给侧栏显示，不吞）。 */
  error: string | null;
}

const EMPTY_MESSAGES: StepMessages = { messages: [], error: null };

/**
 * 一步执行者会话的正文：经指挥台按步骤号读（与界面上打开步骤会话同一条读法——跑这一步的智能体 +
 * 步骤项目的编码名 + 会话号，由后端定）。步骤在跑时每 1.5s 整份重读一次，不跑了读一次就停；
 * 换步骤 / 状态变化（在跑 → 不在跑）重排。`step` 为 null 不读。
 */
export function useTodoStepSessionMessages(step: TodoStepView | null): StepMessages {
  const stepId = step?.stepId ?? null;
  const running = step?.running ?? false;
  const status = step?.status ?? "";
  const [state, setState] = useState<{ key: string; messages: Message[]; error: string | null }>({
    key: "",
    messages: [],
    error: null,
  });

  useEffect(() => {
    if (!stepId) return;
    let alive = true;
    let seq = 0;
    const read = async () => {
      const mine = ++seq;
      try {
        const messages = await getCommandCenterStepSessionMessages(stepId);
        if (!alive || mine !== seq) return;
        setState({ key: stepId, messages, error: null });
      } catch (error) {
        if (!alive || mine !== seq) return;
        const message = String(error).slice(0, 160);
        // 分支决策：读不到（步骤还没有会话号 / 临时号 / 文件读失败）如实记、如实显示。
        devLog("panel", `任务步骤会话正文读取失败：${message}`, {
          stepId,
          action: "task-step-messages-error",
        });
        setState((prev) => ({ key: stepId, messages: prev.key === stepId ? prev.messages : [], error: message }));
      }
    };
    void read();
    const timer = running ? window.setInterval(read, STEP_POLL_INTERVAL_MS) : null;
    return () => {
      alive = false;
      if (timer !== null) window.clearInterval(timer);
    };
  }, [stepId, running, status]);

  if (!step || state.key !== step.stepId) return EMPTY_MESSAGES;
  return state;
}

/** 「第 N 步」的文案（行的名字与侧栏标题共用一个键）。 */
function stepPositionText(
  tr: (key: string, fallback: string) => string,
  position: number,
): string {
  return tr("sessionPlugins.todoBoard.stepPosition", "第 {{n}} 步").replace("{{n}}", String(position));
}

/**
 * 任务步骤行：任务指挥台的步骤执行者当子智能体列（与子代理行同一副样子、同一条点击路——
 * 点它把这一步的会话开到右侧侧栏）。状态文案走指挥台的状态键（与侧边任务面板同一份）。
 */
export function TodoStepRow({ step, onOpen }: { step: TodoStepView; onOpen: () => void }) {
  const { t } = useTranslation();
  const tr = (key: string, fallback: string) => (t(key) === key ? fallback : t(key));
  const statusText = tr(step.statusLabelKey, step.status);
  return (
    <button
      type="button"
      onClick={onOpen}
      data-todo-step-row={step.stepId}
      data-todo-step-status={step.status}
      className="flex w-full items-center gap-1.5 px-3 py-1 text-left text-xs leading-snug transition-fast hover:bg-hover"
    >
      {step.running ? (
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary-ink" />
      ) : step.failed ? (
        <CircleAlert className="h-3.5 w-3.5 shrink-0 text-(--state-warn-ink)" />
      ) : (
        <CircleCheck className="h-3.5 w-3.5 shrink-0 text-[var(--icon-success)]" />
      )}
      <span className="min-w-0 flex-1 truncate font-medium">
        <ListOrdered className="mr-1 inline h-3 w-3 align-[-1px]" />
        <span className="font-normal text-muted-foreground">{stepPositionText(tr, step.position)}</span>{" "}
        {step.title}
        <span className="ml-1.5 font-normal text-muted-foreground">{statusText}</span>
      </span>
    </button>
  );
}

/**
 * 任务步骤节：当前会话属于某个任务（主会话或步骤会话）时，把任务里有会话号的步骤列成子智能体行
 * ——不管运行中 / 已完成 / 失败都能点开看；点一行开右侧侧栏读它的会话。没有带会话号的步骤就不画
 * （有就显示、没有不占位，与子代理节同口径）。
 */
export function TodoStepsSection({
  steps,
  onOpen,
}: {
  steps: TodoStepView[];
  onOpen: (step: TodoStepView) => void;
}) {
  const { t } = useTranslation();
  const tr = (key: string, fallback: string) => (t(key) === key ? fallback : t(key));
  if (steps.length === 0) return null;
  return (
    <div className="border-b border-l1 pb-1" data-todo-steps-section="">
      <div className="px-3 pb-0.5 pt-1 text-2xs font-medium text-foreground/80">
        {tr("sessionPlugins.todoBoard.steps", "任务步骤")}
      </div>
      {steps.map((step) => (
        <TodoStepRow key={step.stepId} step={step} onOpen={() => onOpen(step)} />
      ))}
    </div>
  );
}

/**
 * 任务步骤侧栏（待办插件 sidebar-panel 挂载的内容件之一）：当前会话作用域内选中了一步时，读它的
 * 会话正文、用子代理同一个过程视图（MessageView 只读，确认61「不自画」不动）画出来；「回到待办」
 * 清选中 + 只收侧栏（卡片是落点）。没有选中步骤返回 null——由待办插件自己的侧栏接着画子代理那一路。
 */
export function TodoStepTranscriptSidebar({ ctx }: SidebarPanelProps) {
  const { t } = useTranslation();
  const tr = (key: string, fallback: string) => (t(key) === key ? fallback : t(key));
  const step = useTodoStepSelection(ctx.sessionId);
  const { messages, error } = useTodoStepSessionMessages(step);
  if (!step) return null;
  // 把步骤行投影成过程视图要的调用形状（名字写「第 N 步 · 标题」；在跑 / 失败照状态）。
  const call: SubagentCallView = {
    callId: `step:${step.stepId}`,
    agentName: `${stepPositionText(tr, step.position)} · ${step.title}`,
    task: "",
    running: step.running,
    isError: step.failed,
  };
  return (
    <SubagentTranscriptView
      call={call}
      messages={messages}
      error={error}
      running={step.running}
      sessionId={step.sessionId}
      projectPath={step.projectPath}
      onBack={() => {
        clearTodoStepSelection();
        ctx.closePanel({ target: "sidebar" });
        devLog("panel", "任务步骤会话侧栏收起，回到待办卡片", { stepId: step.stepId, action: "task-step-transcript-close" });
      }}
    />
  );
}
