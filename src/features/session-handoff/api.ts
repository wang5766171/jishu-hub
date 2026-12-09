/**
 * 跨智能体会话共享（v0.10.1 需求6）——IPC 封装层。
 *
 * 前端不直接 invoke：这里统一经 `invokeCommand`。命令名是后端约定（`src-tauri/src/commands/session_handoff.rs`，
 * 名字都叫 `session_handoff_*`），入参 camelCase、返回值 snake_case（见 types.ts）。
 * 后端需要前端分支判断的错误带稳定前缀（`HANDOFF_BUSY:` 等）：这里认前缀、换成界面上自己的说法
 * （走 i18n），其余错误原样向上抛，由界面经 userFacingError 转成给用户看的话。
 */
import { invokeCommand } from "@/hooks/use-invoke";
import { userFacingError } from "@/lib/user-facing-error";
import type { HandoffSession, SegmentMessages } from "./types";

/** 这条会话是不是某个聚合会话的当前一段；不是 → null。临时键也认。 */
export function lookupHandoff(agentId: string, sessionId: string): Promise<HandoffSession | null> {
  return invokeCommand<HandoffSession | null>("session_handoff_lookup", { agentId, sessionId });
}

/** 读一个聚合会话（编号、项目、标题、当前智能体、分段、来源；分段带着轮数和说明卡的位置）。 */
export function getHandoff(handoffId: string): Promise<HandoffSession> {
  return invokeCommand<HandoffSession>("session_handoff_get", { handoffId });
}

/** 聚合会话里已经结束的分段各自的消息。 */
export function getEarlierSegments(handoffId: string): Promise<SegmentMessages[]> {
  return invokeCommand<SegmentMessages[]>("session_handoff_earlier_messages", { handoffId });
}

export interface SwitchHandoffInput {
  /** 这条会话已经是聚合会话时给它的编号；第一次切换不给。 */
  handoffId?: string | null;
  agentId: string;
  sessionId: string;
  targetAgentId: string;
  projectPath: string;
  projectEncoded: string;
  /** 聚合会话的标题（会话此刻显示的那个）。 */
  title?: string | null;
  reason?: string | null;
}

/** 切换智能体：在原会话上切，不新增会话，**不自动发任何消息**。 */
export function switchHandoff(input: SwitchHandoffInput): Promise<HandoffSession> {
  return invokeCommand<HandoffSession>("session_handoff_switch", {
    handoffId: input.handoffId ?? null,
    agentId: input.agentId,
    sessionId: input.sessionId,
    targetAgentId: input.targetAgentId,
    projectPath: input.projectPath,
    projectEncoded: input.projectEncoded,
    title: input.title ?? null,
    reason: input.reason ?? null,
  });
}

/** 某一步的聚合会话（换人重做过才有）：它的分段就是这一步的执行历史。 */
export function getStepHandoff(stepId: string): Promise<HandoffSession | null> {
  return invokeCommand<HandoffSession | null>("session_handoff_for_step", { stepId });
}

/** 看板上「换执行者重做」：在步骤会话上切到另一个执行者，引擎接着发出重做指令。 */
export function redoStepWith(stepId: string, agentId: string, reason: string): Promise<void> {
  return invokeCommand<void>("session_handoff_redo_step", { stepId, agentId, reason: reason || null });
}

/** 后端错误的前缀（见 `session_handoff/model.rs`）：前端按它分支。 */
export const HANDOFF_ERROR_PREFIXES = [
  "HANDOFF_BUSY:",
  "HANDOFF_UNUSABLE:",
  "STEP_NOT_SETTLED:",
  "SAME_EXECUTOR:",
] as const;

export type HandoffErrorKind = "busy" | "unusable" | "step_not_settled" | "same_executor" | "other";

/** 一条后端错误是什么事：认前缀，后面的那句留作原因。 */
export function classifyHandoffError(error: unknown): { kind: HandoffErrorKind; reason: string } {
  const text = String(error);
  for (const prefix of HANDOFF_ERROR_PREFIXES) {
    if (text.startsWith(prefix)) {
      const kind: HandoffErrorKind =
        prefix === "HANDOFF_BUSY:"
          ? "busy"
          : prefix === "HANDOFF_UNUSABLE:"
            ? "unusable"
            : prefix === "STEP_NOT_SETTLED:"
              ? "step_not_settled"
              : "same_executor";
      return { kind, reason: text.slice(prefix.length).trim() };
    }
  }
  return { kind: "other", reason: text };
}

/** 后端的错误换成界面上自己的说法（走 i18n）；别的不认识的原样转成给用户看的话。 */
export function describeHandoffError(error: unknown, t: (key: string) => string): string {
  switch (classifyHandoffError(error).kind) {
    case "busy":
      return t("sessionHandoff.error.busy");
    case "unusable":
      return t("sessionHandoff.error.unusable");
    case "step_not_settled":
      return t("sessionHandoff.error.stepRunning");
    case "same_executor":
      return t("sessionHandoff.error.sameExecutor");
    default:
      return userFacingError(error);
  }
}
