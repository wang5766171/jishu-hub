/**
 * 待办面板（v0.9.5 需求12，2026-10-10 测试期改版：rail 细条→dock-panel
 * 右缘标准面板，用户裁决「参考任务看板的形式，在右侧」）——rpiv-todo 的
 * `todo` 工具全量快照（tool_result.details.tasks，与 rpiv 自身回放机制
 * 同源）+ pi-subagents 并行执行指示（subagent tool_use 未配对 result 计数）。
 *
 * 集成（用户裁决）：与 rpiv-todo 在用户层面是**一个「待办」插件**——
 * registry 代理映射（session.todo-board 启用态 ← 插件中心 pi-todo 条目），
 * 开关「待办」= 工具与面板联动。
 * 全屏自动展开：面板层（session-panel-layer）统一承担（进入全屏展开最近
 * 使用的面板），本组件不处理。
 *
 * v0.10.3 需求13：批次01 分组 / 切批；批次03 子代理——子代理自己建的待办
 * 列进面板（标执行者名、自成一批，确认60）；批次04（用户裁决推翻确认58）：
 * 卡片改回**纯悬浮右上角**（与工具统计 / 会话大纲同类，打开 / 收起 / 拖动
 * 不改会话区布局，停靠形态整个退役）；点子代理（或它的待办）不再切换卡片
 * 内容，而是照产物中心的挂法把过程视图开到**右侧侧边栏**（sidebar-panel
 * 第二挂载 + ctx.openPanel 带 target，见 todo-board-subagent.tsx）。派生逻辑
 *（切批 / 分组 / 子代理调用识别）在 todo-subagent.ts（主会话与子会话同一把
 * 尺子），UI 装配在 todo-board-subagent.tsx。
 *
 * v0.10.3 需求13 批次05（用户装包反馈「没有进入子 agent 的方法、侧边栏没出现过」）：任务指挥台的
 * 步骤执行者是引擎拉起的常规会话、消息流里没有 subagent 调用，面板认不出——改为当前会话属于某个
 * 任务（主会话 / 步骤会话）时把有会话号的步骤列成子智能体行（数据与选中态在
 * features/command-center/todo-task-steps.ts，内核零任务语义），有会话号的不管运行中 / 已完成 /
 * 失败都能点开在右侧侧栏看；子代理面的后端命令改用内置智能体的真号（jishu-self）。
 */
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2, ChevronRight, ListTodo, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { devLog } from "@/lib/dev-log";
import { SESSION_PLUGIN_CONTRACT_VERSION } from "../types";
import type { SessionKernelContext, SessionPluginDescriptor } from "../types";
import { deriveSubagentCalls, deriveTodoState } from "./todo-subagent";
import type { TodoState, TodoTask } from "./todo-subagent";
import {
  childTodoState,
  openSubagentTranscript,
  openTodoStepTranscript,
  SubagentCallRow,
  TODO_BOARD_PLUGIN_ID,
  TodoStepsSection,
  TodoTranscriptSidebar,
  useSubagentChildren,
  useTodoSteps,
} from "./todo-board-subagent";
import type { TodoStepView } from "./todo-board-subagent";

// v0.10.3 需求13 批次03：deriveTodoState 与类型搬去 todo-subagent.ts（主会话
// 与子代理待办派生只有一份）；这里按原路径再导出，既有消费方（测试、可能
// 的插件）不受搬动影响。
export { deriveTodoState } from "./todo-subagent";
export type { TodoState, TodoTask } from "./todo-subagent";

/** 需求13 三轮：胶囊缩略（缩小态与能力中心按钮并排）——信息缩略而非
 * 模块名：ListTodo 图标 + done/total（无数据显示模块名兜底）。 */
function TodoCapsule({ ctx }: { ctx: SessionKernelContext }) {
  const { t } = useTranslation();
  const [messages, setMessages] = useState<Parameters<typeof deriveTodoState>[0] | null>(null);
  useEffect(() => ctx.subscribe.messages((msgs) => setMessages(msgs)), [ctx]);
  const state = useMemo(() => (messages ? deriveTodoState(messages) : null), [messages]);
  const visible = state ? state.batches.flat() : [];
  const done = visible.filter((task) => task.status === "completed").length;
  return (
    <>
      <ListTodo className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate text-2xs font-medium text-foreground/90">
        {visible.length > 0
          ? `${done}/${visible.length}`
          : t("sessionPlugins.todoBoard.title", "待办")}
      </span>
    </>
  );
}

function TodoBoardPanel({ ctx }: { ctx: SessionKernelContext }) {
  const { t } = useTranslation();
  const tr = (key: string, fallback: string) => (t(key) === key ? fallback : t(key));
  const [messages, setMessages] = useState<Parameters<typeof deriveTodoState>[0] | null>(null);

  useEffect(() => ctx.subscribe.messages((msgs) => setMessages(msgs)), [ctx]);

  const state = useMemo(() => (messages ? deriveTodoState(messages) : null), [messages]);
  // 批次03：主会话流里的 subagent 调用（面板子代理行 / 它名下的待办）。批次04：
  // 点行不再切换卡片内容，而是把过程视图开到右侧侧栏（卡片恒显示待办列表）。
  const calls = useMemo(() => (messages ? deriveSubagentCalls(messages) : []), [messages]);
  const children = useSubagentChildren(ctx, calls);
  // 批次05：当前会话所属任务的步骤（主会话 / 步骤会话都认）——任务指挥台的步骤执行者是引擎拉起的
  // 常规会话，消息流里没有 subagent 调用，面板从指挥台按步骤列；有会话号的都能点开看。
  const steps = useTodoSteps(ctx.sessionId);
  const openTranscript = (callId: string, agentName: string) =>
    openSubagentTranscript(ctx, callId, agentName);
  const openStep = (step: TodoStepView) => openTodoStepTranscript(ctx, step, TODO_BOARD_PLUGIN_ID);
  const runningSteps = steps.steps.filter((step) => step.running).length;

  // v0.10.3 需求13：批次结构变化打给日志中心（面板类别）——状态变化留痕，
  // 不逐快照刷屏（批数不变不记）。
  const batchCount = state?.batches.length ?? 0;
  const firstBatchSize = state?.batches[state.batches.length - 1]?.length ?? 0;
  useEffect(() => {
    if (batchCount > 0) {
      devLog("panel", `待办批次更新：共 ${batchCount} 批，当前批 ${firstBatchSize} 条`, {
        批数: batchCount,
        当前批条数: firstBatchSize,
        action: "todo-batches",
      });
    }
  }, [batchCount, firstBatchSize]);

  // v0.10.3 需求13 批次04：卡片不再内容切换——过程视图在右侧侧栏（照产物中心的
  // 挂法，见 TodoTranscriptSidebar）；这里永远是待办列表（含子代理节）。
  if ((!state || state.batches.length === 0) && calls.length === 0 && steps.steps.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-4 text-xs text-muted-foreground">
        {tr("sessionPlugins.todoBoard.empty", "暂无待办——让智能体「创建几条待办并跟踪执行」")}
      </div>
    );
  }

  // 需求12 测试期二轮：分批展示——历史批折叠为可展开条目；当前批（最后一批）
  // v0.10.3 需求13 按「正在进行 / 已完成」两组展示（确认59）：derive 已把
  // 批内排成 正在做 → 没开始 → 已完成，这里按状态切成两组；已完成组可收起
  // （details，默认展开）。旧的批照旧折叠、排在当前批下面（需求口径
  // 「旧的批照旧折叠在最下面」——此前实现画在当前批上面，这次一并对齐）。
  // 批次03：子代理节排在主会话当前批之后、历史批之前——它名下的待办自成
  // 一批（确认60），标执行者名；没有待办但派过子代理的，节里只有可点的行。
  const visible = state ? state.batches.flat() : [];
  const historicalBatches = state ? state.batches.slice(0, -1) : [];
  const currentBatch = state ? state.batches[state.batches.length - 1] : [];
  const activeTasks = currentBatch.filter((task) => task.status !== "completed");
  const doneTasks = currentBatch.filter((task) => task.status === "completed");

  const row = (task: TodoTask, scope: TodoTask[], onClick?: () => void) => {
    const blocked =
      task.status === "pending" &&
      (task.blockedBy ?? []).some(
        (dep) => scope.some((x) => x.id === dep && x.status !== "completed"),
      );
    const label =
      task.status === "in_progress" && task.activeForm ? task.activeForm : task.subject;
    const content = (
      <>
        {task.status === "completed" ? (
          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--icon-success)]" />
        ) : task.status === "in_progress" ? (
          <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-primary-ink" />
        ) : (
          <span
            className={cn(
              "mt-1 h-2.5 w-2.5 shrink-0 rounded-full border border-muted-foreground/50",
              blocked && "border-l4",
            )}
          />
        )}
        <span
          className={cn(
            "min-w-0 flex-1 break-words",
            task.status === "completed" && "line-through decoration-muted-foreground/60",
            task.status === "in_progress" && "font-medium",
          )}
          title={task.subject}
        >
          {label}
          {blocked && <span className="ml-1 text-(--state-warn-ink)">⛓</span>}
        </span>
      </>
    );
    if (!onClick) {
      return (
        <div
          key={task.id}
          className="flex items-start gap-2 px-3 py-1.5 text-xs leading-snug"
          data-todo-row={`${task.id}`}
        >
          {content}
        </div>
      );
    }
    return (
      <button
        type="button"
        key={task.id}
        onClick={onClick}
        data-todo-row={`${task.id}`}
        className={cn(
          "flex w-full items-start gap-2 px-3 py-1.5 text-left text-xs leading-snug transition-fast hover:bg-hover",
          task.status === "completed" && "opacity-55",
        )}
      >
        {content}
      </button>
    );
  };

  /** 一个子代理的批内两组（与主会话当前批同一画法；行可点 → 它的过程）。 */
  const subagentSection = (call: ReturnType<typeof deriveSubagentCalls>[number]) => {
    const entry = children.get(call.callId);
    const childState = entry?.messages.length ? childTodoState(entry.messages) : null;
    const childCurrent = childState?.batches[childState.batches.length - 1] ?? [];
    const childActive = childCurrent.filter((task) => task.status !== "completed");
    const childDone = childCurrent.filter((task) => task.status === "completed");
    const childHistorical = childState ? childState.batches.slice(0, -1) : [];
    const childVisible = childState ? childState.batches.flat() : [];
    return (
      <div key={call.callId} className="border-b border-l1 pb-1" data-subagent-section={call.callId}>
        <SubagentCallRow call={call} onClick={() => openTranscript(call.callId, call.agentName)} />
        {childActive.length > 0 && (
          <div className="px-3 pb-0.5 pt-1 text-2xs font-medium text-foreground/80">
            {tr("sessionPlugins.todoBoard.groupActive", "正在进行")}
          </div>
        )}
        {childActive.map((task) => row(task, childVisible, () => openTranscript(call.callId, call.agentName)))}
        {childDone.length > 0 && (
          <details open className="group px-2 py-0.5">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 px-1 text-2xs text-muted-foreground">
              <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" />
              {tr("sessionPlugins.todoBoard.groupDone", "已完成 · {{n}} 条").replace(
                "{{n}}",
                String(childDone.length),
              )}
            </summary>
            <div className="pt-0.5">
              {childDone.map((task) => row(task, childVisible, () => openTranscript(call.callId, call.agentName)))}
            </div>
          </details>
        )}
        {childHistorical.map((batch, i) => (
          <details key={`child-${call.callId}-batch-${i}`} className="group px-2 py-0.5">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 px-1 text-2xs text-muted-foreground">
              <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" />
              {tr("sessionPlugins.todoBoard.batchDone", "已完成批次 · {{n}} 条").replace(
                "{{n}}",
                String(batch.length),
              )}
            </summary>
            <div className="pt-0.5">
              {batch.map((task) => row(task, childVisible, () => openTranscript(call.callId, call.agentName)))}
            </div>
          </details>
        ))}
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 概要头：进度 + 子代理并行指示。子代理行的清单在下面第 3 块。 */}
      <div className="flex items-center gap-2 border-b border-l1 px-3 py-1.5 text-2xs text-muted-foreground">
        <span className="font-mono">
          {completedOf(state)}/{visible.length}
        </span>
        {(state?.subagentsRunning ?? 0) + runningSteps > 0 && (
          <span className="ml-auto inline-flex items-center gap-1 font-medium text-primary-ink">
            <Loader2 className="h-3 w-3 animate-spin" />
            {tr("sessionPlugins.todoBoard.agents", "{{n}} 个子代理执行中").replace(
              "{{n}}",
              String((state?.subagentsRunning ?? 0) + runningSteps),
            )}
          </span>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {state && state.batches.length > 1 && (
          <div className="px-3 pb-1 pt-2 text-2xs font-medium text-foreground/80">
            {tr("sessionPlugins.todoBoard.batchCurrent", "当前批次")}
          </div>
        )}
        {/* 需求13 分组：正在进行（正在做的在前、没开始在后——derive 排序保证）。 */}
        {activeTasks.length > 0 && (
          <div className="px-3 pb-1 pt-2 text-2xs font-medium text-foreground/80">
            {tr("sessionPlugins.todoBoard.groupActive", "正在进行")}
          </div>
        )}
        {activeTasks.map((task) => row(task, visible))}
        {doneTasks.length > 0 && (
          <details open className="group border-b border-l1 px-2 py-1">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-2xs text-muted-foreground">
              <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" />
              {tr("sessionPlugins.todoBoard.groupDone", "已完成 · {{n}} 条").replace(
                "{{n}}",
                String(doneTasks.length),
              )}
            </summary>
            <div className="pt-0.5">{doneTasks.map((task) => row(task, visible))}</div>
          </details>
        )}
        {/* 批次03：子代理节（在跑 / 已完成各一行；它名下的待办自成一批、标执行者名）。 */}
        {calls.map(subagentSection)}
        {/* 批次05：任务步骤节——任务指挥台的步骤执行者当子智能体列，有会话号的都能点开看。 */}
        <TodoStepsSection steps={steps.steps} onOpen={openStep} />
        {/* 旧的批照旧折叠，排在当前批与子代理节下面。 */}
        {historicalBatches.map((batch, i) => {
          return (
            <details key={`batch-${i}`} className="group border-b border-l1 px-2 py-1">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 text-2xs text-muted-foreground">
                <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" />
                {tr("sessionPlugins.todoBoard.batchDone", "已完成批次 · {{n}} 条").replace("{{n}}", String(batch.length))}
              </summary>
              <div className="pt-0.5">{batch.map((task) => row(task, visible))}</div>
            </details>
          );
        })}
      </div>
    </div>
  );
}

/** 概要头的完成数：主会话批（含历史批）口径——子代理待办有自己的节计数，
 * 不混进这个总数（E(需求13)-6：面板概要数仍按主会话批计）。 */
function completedOf(state: TodoState | null): number {
  if (!state) return 0;
  return state.batches.flat().filter((task) => task.status === "completed").length;
}

export const todoBoardPlugin: SessionPluginDescriptor = {
  id: TODO_BOARD_PLUGIN_ID,
  displayNameKey: "sessionPlugins.todoBoard.name",
  displayNameFallback: "待办面板",
  descriptionKey: "sessionPlugins.todoBoard.description",
  descriptionFallback: "悬浮待办卡片（待办快照可视化 + 子代理并行指示；随「待办」插件启停）",
  contractVersion: SESSION_PLUGIN_CONTRACT_VERSION,
  source: "builtin",
  permissions: ["read:messages", "panel:open"],
  mounts: [
    {
      kind: "dock-panel",
      titleKey: "sessionPlugins.todoBoard.title",
      titleFallback: "待办",
      Component: TodoBoardPanel,
      // v0.10.3 需求13 批次04（用户裁决推翻确认58，2026-12-24 原话「停靠这个
      // 功能就不应该保留」）：改回纯悬浮右上角（与工具统计 / 会话大纲同类，
      // 打开 / 收起 / 拖动不改会话区布局）；floatOnly——停靠形态对它整个退役，
      // 行为键归所（管理面 ui.slot）也不覆写。v5 时期的停靠记录由布局存储升
      // v6 清除后生效。
      defaultSlot: "float",
      floatOnly: true,
      CapsuleComponent: TodoCapsule,
      // 需求12 四轮（通用底座声明式）：todo 工具 create 动作触发自动打开
      //（update/list 不打扰）——底座统一监测，本插件零检测代码。
      autoOpenOn: { tool: "todo", inputContains: { action: "create" } },
    },
    {
      // 批次04：子代理过程侧栏——照产物中心开文件预览的挂法（sidebar-panel +
      // ctx.openPanel 带 target:"sidebar"；悬浮卡片点子代理时打开，「回到待办」
      // 只收侧栏）。不在能力中心单列（副视图，代定 E(需求13)-10）。
      kind: "sidebar-panel",
      titleKey: "sessionPlugins.todoBoard.transcriptTitle",
      titleFallback: "子代理过程",
      Component: TodoTranscriptSidebar,
    },
  ],
};
