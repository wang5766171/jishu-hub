/**
 * 会话清单命令（`list_sessions`）的入参。
 *
 * v0.10.0 需求2 装包后反馈：主智能体（分派者）的会话按**会话号**在档案库里打着标，常规会话区不列它。
 * 只有点名要看它的那一页（任务指挥台里看主智能体会话的会话页，`includeLeadSessions`）才带 `includeLead`；
 * 常规会话页、发起页的入参里没有这个键。
 */
export function sessionListArgs(agentId: string, projectId: string, includeLeadSessions: boolean): Record<string, unknown> {
  return includeLeadSessions
    ? { agentId, encodedName: projectId, includeLead: true }
    : { agentId, encodedName: projectId };
}
