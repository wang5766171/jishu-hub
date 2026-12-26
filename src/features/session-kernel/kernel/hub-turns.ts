/**
 * 机枢代送的回合（v0.10.3 需求2 批次07）：应用级的两条事件 + 一份「哪些会话的缓存旧了」的账。
 *
 * 来历：2026-12-26 08:37 任务完成的汇报（完成汇报）由 hub 替人送进主会话、主智能体 15 秒答完，会话文件里
 * 两行都在（第 959 / 960 行），用户在开着的页面上却一条都没看到。复现（需求2 批次07 的 02 §一）：那一轮
 * 跑的时候页面在别的会话上——`agent-event` 只有人挂着会话页、正好看这条会话、正好是这家智能体时才有人收，
 * 整串事件落地即丢；回来时读的是 07:38 的旧缓存，打开链上的对账（`chat_turn_active`）只问「这一轮还在跑吗」，
 * 回答「不在跑」就什么都不做。直播那条路也有一处不一致：简报气泡写的是「用户」不是「机枢」（`origin = hub`
 * 只在读盘投影上打）。
 *
 * 做法：后端在代送回合开始（接入层拿到发言权、话送出去之前）和结束（这一轮的收场过门）各发一条显式事件，
 * 不认页面、不认智能体；这里应用级监听（app.tsx 挂一次，和日志中心的运行时桥同一个挂法）：
 * - **开始**：给这条会话的流打上回合号（没有流就起一条等用户消息的流，复用现有接流机制）、记进「缓存旧了」
 *   的账；页面开着这条会话时简报气泡直播时就带「机枢」角标；
 * - **结束**：这一轮要是没人接着流（页面不在、或智能体对不上），把缓存里的旧一份清掉、叫正看着这条会话的
 *   页面补读一次；接上了（直播提交过）就只记一笔；
 * - **打开发话前对账**：缓存旧了的会话，打开时不用缓存直接读盘；发话前先补读再发（Route 2 自动送暂存区的话
 *   同样）。
 */
import { streamStore } from "@/hooks/use-stream-store";
import { devLog } from "@/lib/dev-log";
import { deleteCachedSessionMessages, onCachedSessionMessages } from "./session-cache";

/** 后端 `LeadMessageKind`（`command_center/service.rs`）的跨端镜像，snake_case。 */
export type HubTurnKind = "completion_report" | "stop_report" | "queued_message" | "replan_retry";

/** 一轮的身份（后端 `HubTurn`，字段跨端 snake_case）。 */
export interface HubTurn {
  turn_no: number;
  task_id: string;
  kind: HubTurnKind;
  /** 跑在哪个会话上（在册的规范键）。 */
  session_id: string;
  started_at: number;
}

/** `hub-turn-started` 的载荷（后端 `HubTurnStartedEvent`：身份平铺）。 */
export interface HubTurnStartedEvent extends HubTurn {}

/** `hub-turn-ended` 的载荷（后端 `HubTurnEndedEvent`）：身份 + 怎么结束的。 */
export interface HubTurnEndedEvent extends HubTurn {
  /** `turn_complete` = 这一轮正常收场；`send_failed` = 话没发出去，根本没有这一轮。 */
  reason: "turn_complete" | "send_failed";
  at: number;
}

export const HUB_TURN_STARTED_EVENT = "hub-turn-started";
export const HUB_TURN_ENDED_EVENT = "hub-turn-ended";

/** 上次读盘之后这条会话上有过机枢代送的回合——缓存里的那一份不可信（打开 / 发话前先读盘）。 */
const stale = new Set<string>();
/** 进行中的代送回合（按会话键）。 */
const active = new Map<string, HubTurn>();
/** 最近一次由直播提交进缓存的代送回合号（按会话键）：结束事件据此判「接上了」。 */
const committed = new Map<string, number>();
/** 正看着某条会话的页面登记的补读办法（每个挂着的会话页一个，各自判「可见会话是不是它」）。 */
const reloadHandlers = new Set<(sessionId: string) => void>();
/** 发话前刚补读过（一次性的）：发送成功那一刻的缓存快照要取补读回来的那一份，不取慢一拍的界面状态。 */
const justReconciled = new Set<string>();

// 缓存一写（读盘 / 直播提交 / 补读）这条会话就不旧了。
onCachedSessionMessages((key) => {
  stale.delete(key);
});

function asHubTurn(payload: unknown): HubTurn | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.turn_no !== "number" || typeof p.session_id !== "string") return null;
  return {
    turn_no: p.turn_no,
    task_id: typeof p.task_id === "string" ? p.task_id : "",
    kind: (typeof p.kind === "string" ? p.kind : "completion_report") as HubTurnKind,
    session_id: p.session_id,
    started_at: typeof p.started_at === "number" ? p.started_at : 0,
  };
}

/** 开始：记回合号、起流 / 打标、缓存记旧。页面开不开着都做（流状态是模块级的，页面来了就用得上）。 */
export function onHubTurnStarted(payload: unknown): void {
  const turn = asHubTurn(payload);
  if (!turn) {
    devLog("session", "机枢代送回合开始：载荷认不出，忽略", { payload });
    return;
  }
  active.set(turn.session_id, turn);
  stale.add(turn.session_id);
  streamStore.markHubTurn(turn.session_id, turn.turn_no);
  devLog("session", `机枢代送回合开始：${kindLabel(turn.kind)} → 会话 ${turn.session_id} 回合 #${turn.turn_no}（流已就位，等简报气泡）`, {
    session: turn.session_id,
    task: turn.task_id,
    kind: turn.kind,
    turnNo: turn.turn_no,
  });
}

/**
 * 结束：这一轮接上了（直播提交过、或流正被喂着）就只记一笔；没接上——页面不在、或智能体对不上——
 * 把开始事件起的空流撤掉、缓存里的旧一份清掉、叫正看着这条会话的页面补读一次。
 * 话没发出去（`send_failed`）：没有这一轮，撤流、把「旧了」的记号退回去。
 */
export function onHubTurnEnded(payload: unknown): void {
  const turn = asHubTurn(payload);
  if (!turn) {
    devLog("session", "机枢代送回合结束：载荷认不出，忽略", { payload });
    return;
  }
  const reason = (payload as { reason?: unknown }).reason;
  const sid = turn.session_id;
  active.delete(sid);
  const state = streamStore.getState(sid);
  if (reason === "send_failed") {
    if (state && state.hubTurnNo === turn.turn_no && state.chunks.length === 0) streamStore.drop(sid);
    stale.delete(sid);
    devLog("session", `机枢代送回合没发出去：${kindLabel(turn.kind)} 会话 ${sid} 回合 #${turn.turn_no}（撤掉接的流）`, {
      session: sid, task: turn.task_id, kind: turn.kind, turnNo: turn.turn_no,
    });
    return;
  }
  const fedHere = state !== null && state.hubTurnNo === turn.turn_no && state.chunks.length > 0;
  const handled = committed.get(sid) === turn.turn_no || fedHere;
  if (handled) {
    devLog("session", `机枢代送回合结束：${kindLabel(turn.kind)} 会话 ${sid} 回合 #${turn.turn_no}（页面接着流，直播已提交）`, {
      session: sid, task: turn.task_id, kind: turn.kind, turnNo: turn.turn_no,
    });
    return;
  }
  // 没接上：开始事件起的空流撤掉（没人喂它，留着就是一条永远等不到结束的流）、旧缓存清掉、可见页面补读。
  if (state && state.hubTurnNo === turn.turn_no && state.chunks.length === 0) streamStore.drop(sid);
  deleteCachedSessionMessages(sid);
  let notified = 0;
  for (const handler of reloadHandlers) {
    try {
      handler(sid);
      notified += 1;
    } catch (error) {
      devLog("session", "机枢代送回合结束：补读的页面出错", { session: sid, error: String(error) });
    }
  }
  devLog("session", `机枢代送回合结束：${kindLabel(turn.kind)} 会话 ${sid} 回合 #${turn.turn_no}（页面没接着流 → 缓存标旧，${notified} 个页面补读）`, {
    session: sid, task: turn.task_id, kind: turn.kind, turnNo: turn.turn_no, pages: notified,
  });
}

/** 应用级监听两条事件（app.tsx 挂一次；非 Tauri 环境动态导入失败静默跳过）。返回反订阅函数。 */
export async function attachHubTurnListeners(): Promise<() => void> {
  try {
    const { listen } = await import("@tauri-apps/api/event");
    const offStarted = await listen<unknown>(HUB_TURN_STARTED_EVENT, (event) => onHubTurnStarted(event.payload));
    const offEnded = await listen<unknown>(HUB_TURN_ENDED_EVENT, (event) => onHubTurnEnded(event.payload));
    return () => {
      offStarted();
      offEnded();
    };
  } catch {
    return () => {};
  }
}

/** 这条会话的缓存旧不旧（上次读盘之后有过代送回合、还没被新的一次读盘 / 提交盖掉；或正跑着一轮）。 */
export function isStaleAfterHubTurn(sessionId: string | null | undefined): boolean {
  if (!sessionId) return false;
  return stale.has(sessionId) || active.has(sessionId);
}

/** 这条会话上此刻的代送回合（只读；没有 → null）。 */
export function activeHubTurn(sessionId: string): HubTurn | null {
  return active.get(sessionId) ?? null;
}

/** 直播把这一轮提交进缓存了（事件管线在回合提交处调）：结束事件据此判「接上了」。 */
export function noteHubTurnCommitted(sessionId: string, turnNo: number): void {
  committed.set(sessionId, turnNo);
}

/** 发话前刚补读过（发送成功那一刻的缓存快照取补读回来的那一份）。一次性。 */
function markJustReconciled(sessionId: string): void {
  justReconciled.add(sessionId);
}

/**
 * 发话前对账（批次07（c））：这条会话的缓存旧了（上次读盘之后有过代送回合、页面没接着流）就先补读再发——
 * 别让这句话排在旧消息后面（2026-12-26 08:41 那一句就是发在 07:38 的旧缓存上：简报和回复都不在列表里）。
 * 补读的办法由页面给（按自己的项目读盘）；补读失败照发（读盘毛刺不该拦住发话），补读过记一笔「刚补读」——
 * 发送成功那一刻的缓存快照要取补读回来的那一份（界面状态慢一拍）。输入框的每个出口与 Route 2 自动送都经这里。
 */
export async function reconcileBeforeHubTurn(
  sessionId: string | null | undefined,
  // 读盘的办法可能同步返回已到手的一份（缓存命中），也可能是异步读——一律按异步等。
  reload: (sessionId: string) => unknown,
): Promise<void> {
  if (!sessionId || sessionId === "new" || !isStaleAfterHubTurn(sessionId)) return;
  devLog("session", "发话前对账：这条会话上有过机枢代送的回合、缓存旧了，先补读再发", { session: sessionId });
  try {
    await Promise.resolve(reload(sessionId));
    markJustReconciled(sessionId);
  } catch (error) {
    devLog("session", "发话前补读失败，照发", { session: sessionId, error: String(error) });
  }
}

/** 取走「刚补读过」记号（取过就没有了）。 */
export function takeJustReconciled(sessionId: string): boolean {
  if (!justReconciled.has(sessionId)) return false;
  justReconciled.delete(sessionId);
  return true;
}

/** 会话页登记「这条会话要补读」的办法：页面自己判可见会话是不是它、再就地重读（同 `onRegisterReload` 的挂法）。 */
export function onRequestSessionReload(handler: (sessionId: string) => void): () => void {
  reloadHandlers.add(handler);
  return () => {
    reloadHandlers.delete(handler);
  };
}

function kindLabel(kind: HubTurnKind): string {
  switch (kind) {
    case "completion_report":
      return "完成汇报";
    case "stop_report":
      return "停下转告";
    case "queued_message":
      return "排队话";
    case "replan_retry":
      return "交回重试";
    default:
      return String(kind);
  }
}

/** 测试复位（模块级单例不随用例自动清）。 */
export function __resetHubTurnsForTest(): void {
  stale.clear();
  active.clear();
  committed.clear();
  reloadHandlers.clear();
  justReconciled.clear();
}
