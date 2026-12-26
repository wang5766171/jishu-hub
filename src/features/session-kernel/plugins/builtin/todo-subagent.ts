/**
 * 待办面板 · 子代理面（v0.10.3 需求13 批次03）——纯逻辑：从主会话消息流认出
 * subagent 调用（谁、什么活、跑完没），把「还在跑的调用」和子会话落盘文件
 * 对上号。数据路线是实测定的「机枢直读子会话文件」（开工实测的结论：扩展
 * 表面只给运行状态与定位依据——结束结果的 details.results[0] 带 runId /
 * agent / exitCode；完整流从后端 subagent_child_* 命令读）。
 *
 * 子代理待办的派生复用主会话同一把尺子（todo-board 的 deriveTodoState 吃
 * buildPluginMessages 后的子会话消息）——切批 / 分组逻辑只有一份。
 */
import { devLog } from "@/lib/dev-log";

/** rpiv-todo TaskDetails 的最小消费面（tool_result.details.tasks）。搬到这里作
 * 唯一定义（v0.10.3 需求13 批次03：子代理待办派生复用同一把尺子，纯类型与
 * 纯函数归纯逻辑模块，todo-board 从这里引，不再各存一份）。 */
export interface TodoTask {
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

export interface TodoState {
  /** 分批任务列表（按「旧批全部完成后出现新任务」切批；最后一批为当前批）。 */
  batches: TodoTask[][];
  /** 运行中的 subagent 调用数（tool_use 无配对 result）。 */
  subagentsRunning: number;
}

/** 后端 subagent_child_runs 的清单行（Rust ChildRunSummary 同形）。 */
export interface SubagentChildRun {
  run_id: string;
  index: number;
  session_file: string;
  size_bytes: number;
  modified_ms: number;
  /** 子会话首个用户消息的截断（pi-subagents 落成 `Task: <task>…`）。 */
  task_preview: string;
}

/** 主会话流里的一个 subagent 调用（面板子代理行的数据）。 */
export interface SubagentCallView {
  /** tool_use 的调用 id（配对 tool_result 用）。 */
  callId: string;
  /** 执行者名：优先结束时结果里的 agent，在跑时取 input.agent。 */
  agentName: string;
  /** 派单任务原文（input.task；进行中匹配子会话文件用它）。 */
  task: string;
  /** 还在跑（tool_use 没等到配对 tool_result——与面板「N 个子代理执行中」同源）。 */
  running: boolean;
  /** 结束即失败（tool_result isError）。 */
  isError: boolean;
  /** 结束结果的退出码（0 = 成功；缺 = 旧记录没带）。 */
  exitCode?: number;
  /** 结束结果 details.results[0].runId（精确定位子会话文件用）。 */
  runId?: string;
  /** 最终输出截断（行上预览）。 */
  finalOutputPreview?: string;
}

/** 任务文本的规整（匹配前统一空白——派单原文与子会话落盘之间只差空白也应认得）。 */
export function normalizeTaskText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * 子会话首个用户消息（`Task: <task>…`，可能后接验收提示）与派单任务原文
 * 是不是同一个活：剥掉 `Task: ` 前缀后规整空白，一方包含另一方即认——
 * 任务短时 preview 里带验收尾巴（包含），任务长被截断时 preview 是任务
 * 的前缀（反向包含）。两边都空不算匹配。
 */
export function childRunMatchesTask(taskPreview: string, task: string): boolean {
  const body = normalizeTaskText(taskPreview).replace(/^Task:\s*/i, "");
  const wanted = normalizeTaskText(task);
  if (!body || !wanted) return false;
  return body.includes(wanted) || wanted.includes(body);
}

/**
 * 把一个 subagent 调用对到子会话落盘文件：带 runId 的先按号精确；对不上（或没带）落任务文本
 * 同源匹配（清单按新→旧排，并列取最新——devLog 记分支决策）。`runs` 传空或对不上返回 null，
 * 调用方如实显示「过程不可用」，不猜。
 *
 * 文本对号不再区分在跑 / 已配对（2026-12-27 修复轮 P-5 第二处）：pi-subagents 0.72.0 的异步派单
 * 回执 `details.runId` 是「异步运行」的号，与子会话目录里的 run 号不是一个东西（后者由 runner
 * 自己生成），精确对号永远落空；已配对的异步调用 running=false，旧口径「只有在跑的才文本对号」
 * 把它挡在外面——派完即回的异步派单从此无论如何对不上号，面板永远无行。同源匹配的误配风险
 * （同会话两笔同任务派单并列取最新）由 ambiguous 分支留痕。
 */
export function matchChildRun(
  call: SubagentCallView,
  runs: readonly SubagentChildRun[],
): { run: SubagentChildRun | null; ambiguous: boolean } {
  if (call.runId) {
    const exact = runs.find((r) => r.run_id === call.runId);
    if (exact) return { run: exact, ambiguous: false };
    // 号对不上（异步派单的回执号与子会话 run 号不同源，见函数头）：落文本匹配。
  }
  const hits = runs.filter((r) => childRunMatchesTask(r.task_preview, call.task));
  if (hits.length === 0) return { run: null, ambiguous: false };
  if (hits.length > 1) {
    devLog("panel", `子代理过程匹配：任务同源的子会话有 ${hits.length} 个，取最新（清单首项）`, {
      agent: call.agentName,
      取: hits[0].run_id,
      action: "subagent-match",
    });
  }
  return { run: hits[0], ambiguous: hits.length > 1 };
}

/** 一次 subagent 工具调用是不是真的派了一个子智能体（批次05）：pi-subagents 的同一个工具也承担
 * 管理动作（`action: list / guide / status / get / update / eject / reset / steer …`），这些调用没有
 * 子会话、不是「谁在干活」，列进面板只是噪声（真机实测：一轮里 12 次调用有 6 次是管理动作，画成了
 * 6 行「子代理」）。没有 `action` 的才是派单（单个子代理或 workflow）。纯函数便于测试。 */
export function isSubagentDispatch(input: Record<string, unknown> | undefined): boolean {
  const action = input?.action;
  return !(typeof action === "string" && action.trim() !== "");
}

/** 从主会话消息流推导 subagent 调用清单（出现顺序；纯函数便于测试）。管理动作不算派单（见
 * [`isSubagentDispatch`]）。 */
export function deriveSubagentCalls(
  msgs: ReadonlyArray<{
    role: string;
    blocks: ReadonlyArray<{
      type: string;
      id?: string;
      text?: string;
      input?: Record<string, unknown>;
      isError?: boolean;
      details?: Record<string, unknown>;
    }>;
  }>,
): SubagentCallView[] {
  interface Open {
    call: SubagentCallView;
  }
  const byId = new Map<string, Open>();
  const order: SubagentCallView[] = [];
  for (const msg of msgs) {
    for (const block of msg.blocks) {
      if (block.type === "tool_use" && block.text === "subagent" && block.id) {
        if (byId.has(block.id)) continue;
        const input = block.input ?? {};
        if (!isSubagentDispatch(input)) continue;
        const call: SubagentCallView = {
          callId: block.id,
          agentName:
            typeof input.agent === "string" && input.agent.trim() ? input.agent.trim() : "子代理",
          task: typeof input.task === "string" ? input.task : "",
          running: true,
          isError: false,
        };
        byId.set(block.id, { call });
        order.push(call);
      } else if (block.type === "tool_result" && block.id && byId.has(block.id)) {
        const open = byId.get(block.id)!;
        const call = open.call;
        call.running = false;
        call.isError = block.isError === true;
        const details = block.details as
          | { results?: Array<Record<string, unknown>>; runId?: unknown }
          | undefined;
        const first =
          Array.isArray(details?.results) && details.results.length > 0
            ? details.results[0]
            : undefined;
        if (typeof details?.runId === "string") call.runId = details.runId;
        if (first) {
          if (typeof first.runId === "string" && !call.runId) call.runId = first.runId;
          if (typeof first.agent === "string" && first.agent.trim())
            call.agentName = first.agent.trim();
          const code = first.exitCode;
          if (typeof code === "number") call.exitCode = code;
          const output = first.finalOutput;
          if (typeof output === "string" && output.trim()) {
            call.finalOutputPreview = output.replace(/\s+/g, " ").trim().slice(0, 120);
          }
        }
      }
    }
  }
  return order;
}

/** 从消息流推导分批待办状态：重放 todo 快照序列（与 rpiv 回放同源），
 * 批次边界 = ①当前批任务全部完成后出现新任务即切批（v0.10.3 需求13 放宽
 * ——不再要求中间隔一条真实用户消息，确认60）；②action=clear 封批。
 * 同一批里没做完时新建仍并入当前批（同轮连建不切批，验收#2 依赖）。
 * 任务状态以各任务最后出现的快照为准（clear 后消失的旧任务保留封存态）；
 * 批内排序见 sortBatch。纯函数便于测试。
 * （v0.10.3 需求13 批次03 从 todo-board.tsx 搬来：子代理名下的待办派生
 * 复用这同一把尺子，主会话与子会话的切批 / 分组只有一份逻辑。） */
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

/**
 * 子会话正文的插件侧投影（批次03）：把 `get_session_messages` 同形的
 * Message[] 映射成 deriveTodoState 认的块形状。放在纯逻辑层、不引内核的
 * 视图模型——层向守卫钉着「内建插件不引用内核的视图模型」（那套投影是
 * 主会话 ctx 消息的装配面，子会话正文在插件本地，够不着也不该够着）。
 * 块形状与后端 session::ContentBlock 的序列化一一对应（tool_use / tool_result
 * / text / thinking；其余跳过，不伪造空块）。
 */
export function childTodoProjection(
  msgs: ReadonlyArray<{ role: string; content: ReadonlyArray<Record<string, unknown>> }>,
): Array<{
  role: string;
  blocks: Array<{ type: string; id?: string; text?: string; details?: Record<string, unknown> }>;
}> {
  return msgs.map((msg) => ({
    role: msg.role,
    blocks: msg.content.flatMap((block): Array<{ type: string; id?: string; text?: string; details?: Record<string, unknown> }> => {
      const type = typeof block.type === "string" ? block.type : "";
      if (type === "tool_use" && typeof block.id === "string") {
        return [{ type: "tool_use", id: block.id, text: typeof block.name === "string" ? block.name : "" }];
      }
      if (type === "tool_result" && typeof block.tool_use_id === "string") {
        return [
          {
            type: "tool_result",
            id: block.tool_use_id,
            details: (block.details && typeof block.details === "object" ? block.details : undefined) as
              | Record<string, unknown>
              | undefined,
          },
        ];
      }
      if (type === "text" && typeof block.text === "string") {
        return [{ type: "text", text: block.text }];
      }
      return [];
    }),
  }));
}
