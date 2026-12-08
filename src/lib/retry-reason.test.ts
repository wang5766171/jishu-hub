import i18n from "@/i18n";
import { beforeAll, describe, expect, it } from "vitest";
import { classifyRetryError, retryDotState, retryLine, retryWaitSeconds } from "./retry-reason";

/** v0.10.1 需求1 C-6：限流 / 重试可见——这次要等多久。样本是引擎探针 `rate-limit` 场景录下来的真的 429
 * （`scripts/e2e/blocks/engine-probe.mjs`：假服务回两次 429 再正常答，引擎报 auto_retry_start 两次，等 2 秒、4 秒）。 */
const RATE_LIMITED = '429: {"code":"1302","message":"您的API请求并发数过高，请降低并发，或联系客服增加限额。"}';

describe("retryWaitSeconds：这次重试要等多久（整秒）", () => {
  it("向上取整到整秒——宁可多说一秒，也不说比实际少的数", () => {
    expect(retryWaitSeconds(2000)).toBe(2);
    expect(retryWaitSeconds(4000)).toBe(4);
    expect(retryWaitSeconds(2500)).toBe(3);
    expect(retryWaitSeconds(40_000)).toBe(40);
    expect(retryWaitSeconds(1)).toBe(1);
  });

  it("没有等待时间、0、负数、不是数字 → null（界面退回原来的说法）", () => {
    expect(retryWaitSeconds(0)).toBeNull();
    expect(retryWaitSeconds(-100)).toBeNull();
    expect(retryWaitSeconds(null)).toBeNull();
    expect(retryWaitSeconds(undefined)).toBeNull();
    expect(retryWaitSeconds(Number.NaN)).toBeNull();
  });

  it("引擎报 429 时给的原话归到「请求过于频繁」", () => {
    expect(classifyRetryError(RATE_LIMITED)).toBe("sessions.retryReasonRateLimit");
  });
});

describe("重试的那一句话和状态点的那一份（v0.10.1 需求1 C-6）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  const retry = { attempt: 1, maxAttempts: 10, delayMs: 2000, errorMessage: RATE_LIMITED };

  it("retryLine：原因分类 + 逗号 + 多少秒后自动重试 + 第几次", () => {
    expect(retryLine(retry, i18n.t)).toBe("请求过于频繁，2 秒后自动重试（第 1/10 次）");
  });

  it("retryLine：没有等待时间退回原来的说法；没有原因就只说后半句", () => {
    expect(retryLine({ ...retry, delayMs: 0 }, i18n.t)).toBe("请求过于频繁，第 1/10 次自动重试中");
    expect(retryLine({ ...retry, errorMessage: "" }, i18n.t)).toBe("2 秒后自动重试（第 1/10 次）");
  });

  it("retryDotState：状态点拿到的也是分类和要等多久（和横幅同一种说法），不是一长串原始报错", () => {
    expect(retryDotState(retry, i18n.t)).toEqual({ attempt: 1, max: 10, reason: "请求过于频繁", delayMs: 2000 });
    expect(retryDotState({ ...retry, errorMessage: "", delayMs: 0 }, i18n.t)).toEqual({
      attempt: 1,
      max: 10,
      reason: "",
      delayMs: 0,
    });
  });
});

/** v0.9.1 需求14 测试期：重试原因分类——常见瞬时性错误特征归档，
 * 未命中回通用档（横幅前缀友好文案的数据源）。 */
describe("classifyRetryError", () => {
  it("maps common transient error patterns to categories", () => {
    expect(classifyRetryError("connect ECONNREFUSED 127.0.0.1:1")).toBe("sessions.retryReasonNetwork");
    expect(classifyRetryError("fetch failed: Connection refused")).toBe("sessions.retryReasonNetwork");
    expect(classifyRetryError("getaddrinfo ENOTFOUND api.invalid")).toBe("sessions.retryReasonDns");
    expect(classifyRetryError("Request timed out after 30000ms")).toBe("sessions.retryReasonTimeout");
    expect(classifyRetryError("read ETIMEDOUT")).toBe("sessions.retryReasonTimeout");
    expect(classifyRetryError("socket hang up")).toBe("sessions.retryReasonReset");
    expect(classifyRetryError("HTTP 429: rate limit exceeded")).toBe("sessions.retryReasonRateLimit");
    expect(classifyRetryError("503 Service Unavailable")).toBe("sessions.retryReasonServer");
    expect(classifyRetryError("Bad Gateway (502)")).toBe("sessions.retryReasonServer");
    expect(classifyRetryError("401 Unauthorized")).toBe("sessions.retryReasonAuth");
  });

  it("falls back to the generic category", () => {
    expect(classifyRetryError("some unexpected provider error")).toBe("sessions.retryReasonGeneric");
    expect(classifyRetryError("")).toBe("sessions.retryReasonGeneric");
  });
});
