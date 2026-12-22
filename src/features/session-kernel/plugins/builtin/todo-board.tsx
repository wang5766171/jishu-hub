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
 */
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2, ChevronRight, ListTodo, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { devLog } from "@/lib/dev-log";
import { SESSION_PLUGIN_CONTRACT_VERSION } from "../types";
import type { SessionKernelContext, SessionPluginDescriptor } from "../types";

/** rpiv-todo TaskDetails 的最小消费面（tool_result.details）。 */
interface TodoTask {
  id: number;
  subject: string;
  status: "pending" | "in_progress" | "completed" | "deleted";
  activeForm?: string;
  blockedBy?: number[];
}

/** 批内排序（v0.10.3 需求13 分组）：正在做 → 没开始 → 已完成；同级保持
 * 出现顺序（id 序，Array.sort 稳定）。deleted 不入批（sealBatch 已滤），
 * 排序权重收尾防御。面板据此分「正在进行 / 已完成」两组。 */
const BATCH_STATUS_ORDER: Record<TodoTask["status"], number> = {
  in_progress: 0,
  pending: 1,
  completed: 2,
  deleted: 3,
};
const sortBatch = (tasks: TodoTask[]): TodoTask[] =>
  [...tasks].sort((a, b) => BATCH_STATUS_ORDER[a.status] - BATCH_STATUS_ORDER[b.status]);

interface TodoState {
  /** 分批任务列表（按「旧批全部完成后出现新任务」切批；最后一批为当前批）。 */
  batches: TodoTask[][];
  /** 运行中的 subagent 调用数（tool_use 无配对 result）。 */
  subagentsRunning: number;
}

/** 从消息流推导分批待办状态：重放 todo 快照序列（与 rpiv 回放同源），
 * 批次边界 = ①当前批任务全部完成后出现新任务即切批（v0.10.3 需求13 放宽
 * ——不再要求中间隔一条真实用户消息，确认60）；②action=clear 封批。
 * 同一批里没做完时新建仍并入当前批（同轮连建不切批，验收#2 依赖）。
 * 任务状态以各任务最后出现的快照为准（clear 后消失的旧任务保留封存态）；
 * 批内排序见 sortBatch。纯函数便于测试。 */
export function deriveTodoState(
  msgs: ReadonlyArray<{ role: string; blocks: ReadonlyArray<{
    type: string;
    id?: string;
    text?: string;
    details?: Record<string, unknown>;
  }> }>,
): TodoState | null {
  const openSubagentCalls = new Set<string>();
  const batches: TodoTask[][] = [];
  /** 批成员最后已知状态（跨快照累积；封批/收尾时取此）。 */
  const lastById = new Map<number, TodoTask>();
  let currentIds = new Set<number>();
  let anyTodo = false;

  const sealBatch = () => {
    if (currentIds.size === 0) return;
    batches.push(
      sortBatch(
        [...currentIds]
          .map((id) => lastById.get(id))
          .filter((t): t is TodoTask => !!t && t.status !== "deleted"),
      ),
    );
    currentIds = new Set();
  };

  for (const msg of msgs) {
    for (const block of msg.blocks) {
      if (block.type === "tool_use") {
        if (block.text === "subagent" && block.id) {
          openSubagentCalls.add(block.id);
        }
      } else if (block.type === "tool_result") {
        if (block.id) openSubagentCalls.delete(block.id);
        const details = block.details as { tasks?: unknown; action?: unknown } | undefined;
        const tasks = details?.tasks;
        if (!Array.isArray(tasks)) continue;
        anyTodo = true;
        const live = (tasks as TodoTask[]).filter((t) => t.status !== "deleted");
        if (details?.action === "clear") {
          sealBatch();
          continue;
        }
        for (const t of live) lastById.set(t.id, t);
        const freshIds = live.filter((t) => !currentIds.has(t.id));
        // 上一批全部完成 → 新建即切批（v0.10.3 需求13 放宽，不等说话）；
        // 没做完的新建仍并入当前批（同轮连建不切批，验收#2 依赖）。
        const sealDue =
          freshIds.length > 0 &&
          currentIds.size > 0 &&
          [...currentIds].every((id) => lastById.get(id)?.status === "completed");
        if (sealDue) sealBatch();
        // 只纳入新任务（封批后的旧任务不得回流新批；未封批时等价全量幂等加）。
        for (const t of freshIds) currentIds.add(t.id);
      }
    }
  }
  sealBatch();
  const visible = batches.flat();
  if (!anyTodo || visible.length === 0) return null;
  return { batches: batches.filter((b) => b.length > 0), subagentsRunning: openSubagentCalls.size };
}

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

/** 需求12 二轮：新增待办自动打开面板的跨层信号（DOM 事件桥——插件组件
 * 无法直接触达面板层 showPanel；session-panel-layer 监听此事件）。 */
export const OPEN_TODO_PANEL_EVENT = "jishu:open-panel";

function TodoBoardPanel({ ctx }: { ctx: SessionKernelContext }) {
  const { t } = useTranslation();
  const tr = (key: string, fallback: string) => (t(key) === key ? fallback : t(key));
  const [messages, setMessages] = useState<Parameters<typeof deriveTodoState>[0] | null>(null);

  useEffect(() => ctx.subscribe.messages((msgs) => setMessages(msgs)), [ctx]);

  const state = useMemo(() => (messages ? deriveTodoState(messages) : null), [messages]);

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

  if (!state || state.batches.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-4 text-xs text-muted-foreground">
        {tr("sessionPlugins.todoBoard.empty", "暂无待办——让智能体「创建几条待办并跟踪执行」")}
      </div>
    );
  }

  // 需求12 测试期二轮：分批展示——历史批折叠为可展开条目；当前批（最后一批）
  // v0.10.3 需求13 按「正在进行 / 已完成」两组展示（确认59）：derive 已把
  // 批内排成 正在做 → 没开始 → 已完成，这里按状态切成两组；已完成组可收起
  // （details，默认展开）。旧的批照旧折叠、排在当前批下面（02 §1.2
  // 「旧的批照旧折叠在最下面」——此前实现画在当前批上面，这次一并对齐）。
  const visible = state.batches.flat();
  const completed = visible.filter((task) => task.status === "completed");
  const historicalBatches = state.batches.slice(0, -1);
  const currentBatch = state.batches[state.batches.length - 1];
  const activeTasks = currentBatch.filter((task) => task.status !== "completed");
  const doneTasks = currentBatch.filter((task) => task.status === "completed");

  const row = (task: TodoTask) => {
    const blocked =
      task.status === "pending" &&
      (task.blockedBy ?? []).some(
        (dep) => visible.some((x) => x.id === dep && x.status !== "completed"),
      );
    const label =
      task.status === "in_progress" && task.activeForm ? task.activeForm : task.subject;
    return (
      <div
        key={task.id}
        className={cn(
          "flex items-start gap-2 px-3 py-1.5 text-xs leading-snug",
          task.status === "completed" && "opacity-55",
        )}
      >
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
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 概要头：进度 + 子代理并行指示。 */}
      <div className="flex items-center gap-2 border-b border-l1 px-3 py-1.5 text-2xs text-muted-foreground">
        <span className="font-mono">
          {completed.length}/{visible.length}
        </span>
        {state.subagentsRunning > 0 && (
          <span className="ml-auto inline-flex items-center gap-1 font-medium text-primary-ink">
            <Loader2 className="h-3 w-3 animate-spin" />
            {tr("sessionPlugins.todoBoard.agents", "{{n}} 个子代理执行中").replace(
              "{{n}}",
              String(state.subagentsRunning),
            )}
          </span>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {state.batches.length > 1 && (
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
        {activeTasks.map(row)}
        {doneTasks.length > 0 && (
          <details open className="group border-b border-l1 px-2 py-1">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-2xs text-muted-foreground">
              <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" />
              {tr("sessionPlugins.todoBoard.groupDone", "已完成 · {{n}} 条").replace(
                "{{n}}",
                String(doneTasks.length),
              )}
            </summary>
            <div className="pt-0.5">{doneTasks.map(row)}</div>
          </details>
        )}
        {/* 旧的批照旧折叠，排在当前批下面。 */}
        {historicalBatches.map((batch, i) => {
          return (
            <details key={`batch-${i}`} className="group border-b border-l1 px-2 py-1">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 text-2xs text-muted-foreground">
                <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" />
                {tr("sessionPlugins.todoBoard.batchDone", "已完成批次 · {{n}} 条").replace("{{n}}", String(batch.length))}
              </summary>
              <div className="pt-0.5">{batch.map(row)}</div>
            </details>
          );
        })}
      </div>
    </div>
  );
}

export const todoBoardPlugin: SessionPluginDescriptor = {
  id: "session.todo-board",
  displayNameKey: "sessionPlugins.todoBoard.name",
  displayNameFallback: "待办面板",
  descriptionKey: "sessionPlugins.todoBoard.description",
  descriptionFallback: "右缘待办列表面板（待办快照可视化 + 子代理并行指示；随「待办」插件启停）",
  contractVersion: SESSION_PLUGIN_CONTRACT_VERSION,
  source: "builtin",
  permissions: ["read:messages"],
  mounts: [
    {
      kind: "dock-panel",
      titleKey: "sessionPlugins.todoBoard.title",
      titleFallback: "待办",
      Component: TodoBoardPanel,
      // v0.10.3 需求13（确认58）：默认停在右边侧边栏（停靠右缘），不再默认
      // 悬浮右上角；想拖出去悬浮照旧（标题栏拖拽到 float 落点）。旧用户的
      // 悬浮位置记忆由布局存储升版（v4→v5）清除后生效。
      defaultSlot: "right",
      CapsuleComponent: TodoCapsule,
      // 需求12 四轮（通用底座声明式）：todo 工具 create 动作触发自动打开
      //（update/list 不打扰）——底座统一监测，本插件零检测代码。
      autoOpenOn: { tool: "todo", inputContains: { action: "create" } },
    },
  ],
};
