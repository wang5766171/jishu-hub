/**
 * v0.10.1 需求1 C-7：命令输出太长被截断、完整输出又没能存下来时的原因。
 * 引擎把它放在工具结果的 `details.fullOutputError` 里（一段系统报错原文）。
 * 没有这个字段（输出没被截断、完整输出存下来了、或者老引擎不带这个字段）就返回
 * null——命令卡上什么都不画。
 */
export function fullOutputUnsavedReason(details: unknown): string | null {
  if (!details || typeof details !== "object") return null;
  const reason = (details as { fullOutputError?: unknown }).fullOutputError;
  return typeof reason === "string" && reason.trim() !== "" ? reason.trim() : null;
}
