/** v0.9.1 需求14 测试期补充：自动重试失败原因分类（用户裁决——横幅前缀
 * 友好分类如「网络无法连接，第 x/10 次自动重试中」，原始报错降级为悬停
 * 提示）。按常见瞬时性错误特征归类，返回 i18n key；未命中回通用档。
 * 纯函数可单测；大小写不敏感，兼容中英文报错片段。 */

/**
 * v0.10.1 需求1 C-6：这次重试要等多久（整秒）。引擎每报一次 auto_retry_start 都带着它这次要等的
 * delayMs（自己的退避：基础间隔 × 2 的「第几次减一」次方，有上限），不是服务商 Retry-After 里要的数。
 * 向上取整——宁可多说一秒，也不说比实际少的数；没有等待时间（0 / 负数 / 不是数字）→ null，
 * 界面退回原来的说法。
 */
export function retryWaitSeconds(delayMs: number | null | undefined): number | null {
  if (typeof delayMs !== "number" || !Number.isFinite(delayMs) || delayMs <= 0) return null;
  return Math.ceil(delayMs / 1000);
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

/**
 * 重试横幅 / 提示里的那一句话：原因分类 + 分隔 + 这次要干什么（等多久以后自动重试、第几次）。
 * 没有等待时间就退回原来的说法；分隔符走翻译（中文是逗号，英文是破折号——此前英文这里跟着用了全角逗号）。
 */
export function retryLine(
  retry: { errorMessage: string; attempt: number; maxAttempts: number; delayMs: number | null | undefined },
  t: Translate,
): string {
  const seconds = retryWaitSeconds(retry.delayMs);
  const action =
    seconds === null
      ? t("sessions.autoRetryInProgress", { attempt: retry.attempt, max: retry.maxAttempts })
      : t("sessions.autoRetryScheduled", { attempt: retry.attempt, max: retry.maxAttempts, seconds });
  if (!retry.errorMessage) return action;
  return `${t(classifyRetryError(retry.errorMessage))}${t("sessions.autoRetrySeparator")}${action}`;
}

/**
 * 输入区那颗状态点拿到的「重试中」那一份：第几次、原因（和横幅同一个说法——是分类，不是一长串原始报错）、
 * 引擎这次要等多久（毫秒；没有就是 0）。
 */
export function retryDotState(
  retry: { errorMessage: string; attempt: number; maxAttempts: number; delayMs: number | null | undefined },
  t: Translate,
): { attempt: number; max: number; reason: string; delayMs: number } {
  return {
    attempt: retry.attempt,
    max: retry.maxAttempts,
    reason: retry.errorMessage ? t(classifyRetryError(retry.errorMessage)) : "",
    delayMs: typeof retry.delayMs === "number" ? retry.delayMs : 0,
  };
}

export function classifyRetryError(raw: string): string {
  const s = raw.toLowerCase();
  if (/econnrefused|connect refused|connection refused|无法连接/.test(s)) {
    return "sessions.retryReasonNetwork";
  }
  if (/enotfound|getaddrinfo|dns|域名解析/.test(s)) {
    return "sessions.retryReasonDns";
  }
  if (/etimedout|timeout|timed out|超时/.test(s)) {
    return "sessions.retryReasonTimeout";
  }
  if (/econnreset|socket hang up|connection reset|连接中断|aborted/.test(s)) {
    return "sessions.retryReasonReset";
  }
  if (/\b429\b|rate limit|too many requests|请求过于频繁/.test(s)) {
    return "sessions.retryReasonRateLimit";
  }
  if (/\b5\d\d\b|service unavailable|bad gateway|overloaded|internal server|服务不可用/.test(s)) {
    return "sessions.retryReasonServer";
  }
  if (/\b401\b|\b403\b|unauthorized|forbidden|api key|认证/.test(s)) {
    return "sessions.retryReasonAuth";
  }
  return "sessions.retryReasonGeneric";
}
