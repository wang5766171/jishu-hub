/**
 * v0.10.1 需求1 D11 甲：四类提示的一行字（纯函数）——照引擎终端界面的口径，只写可观察的事实：
 * 重新计费了多少 token、多花多少钱、是换了模型还是空闲了很久；原因照引擎给的原文。
 * 数字用的是真引擎录下来的那几次（探针 notices / notices-idle 场景）。
 */
import { beforeAll, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import type { SessionNotice } from "@/types";
import { formatNoticeTokens, noticeLine } from "./session-notice-text";

const line = (notice: SessionNotice) => noticeLine(notice, i18n.t);

describe("noticeLine · 中文", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  it("缓存未命中：重新计费了多少 token、多花了多少钱；不到 1 分钱不写钱", () => {
    expect(line({ kind: "cache_miss", tokens: 50_000, cost: 4.95, idle_ms: 1_215, model_changed: false })).toBe(
      "缓存未命中：50.0k 个 token 重新计费（约 $4.95）",
    );
    expect(line({ kind: "cache_miss", tokens: 50_000, cost: 0, idle_ms: 1_215, model_changed: false })).toBe(
      "缓存未命中：50.0k 个 token 重新计费",
    );
  });

  it("换了模型写在最前；没换模型、隔了 5 分钟以上写空闲几分钟；不到 5 分钟什么都不加", () => {
    expect(line({ kind: "cache_miss", tokens: 50_000, cost: 5, idle_ms: 360_237, model_changed: true })).toBe(
      "切换模型后缓存未命中：50.0k 个 token 重新计费（约 $5.00）",
    );
    expect(line({ kind: "cache_miss", tokens: 50_000, cost: 4.95, idle_ms: 360_237, model_changed: false })).toBe(
      "空闲 6 分钟后缓存未命中：50.0k 个 token 重新计费（约 $4.95）",
    );
    expect(line({ kind: "cache_miss", tokens: 50_000, cost: 4.95, idle_ms: 299_999, model_changed: false })).toBe(
      "缓存未命中：50.0k 个 token 重新计费（约 $4.95）",
    );
    // 5 分半：四舍五入写成 6 分钟
    expect(line({ kind: "cache_miss", tokens: 50_000, cost: 4.95, idle_ms: 330_000, model_changed: false })).toBe(
      "空闲 6 分钟后缓存未命中：50.0k 个 token 重新计费（约 $4.95）",
    );
  });

  it("保温花费：引擎报多少钱写多少（至少三位小数），引擎给了注解就跟着写", () => {
    expect(line({ kind: "cache_warming", cost: 0.05 })).toBe("缓存已保温：$0.050");
    expect(line({ kind: "cache_warming", cost: 0.1002, note: "context above threshold" })).toBe(
      "缓存已保温（context above threshold）：$0.1002",
    );
  });

  it("压缩花费：计费的 token 数和钱；不到 1 分钱不写钱", () => {
    expect(line({ kind: "compaction_cost", tokens: 40_024, cost: 4.0024 })).toBe("压缩：计费 40.0k 个 token（约 $4.00）");
    expect(line({ kind: "compaction_cost", tokens: 15, cost: 0 })).toBe("压缩：计费 15 个 token");
  });

  it("推理丢失：提供商、几段、原因照引擎原文；引擎没写原因就不编", () => {
    expect(
      line({
        kind: "reasoning_drop",
        tokens: 3,
        provider: "OpenAI",
        noun: ["reasoning item", "reasoning items"],
        reasons: ["prefix_mismatch", "organization_mismatch"],
      }),
    ).toBe("OpenAI 没把 3 段推理送回模型（原因：prefix_mismatch、organization_mismatch）");
    expect(line({ kind: "reasoning_drop", tokens: 1, provider: "Anthropic", noun: ["thinking block", "thinking blocks"] })).toBe(
      "Anthropic 没把 1 段思考送回模型",
    );
  });
});

describe("noticeLine · English", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("en");
  });

  it("says the same facts in English", () => {
    expect(line({ kind: "cache_miss", tokens: 50_000, cost: 4.95, idle_ms: 360_237, model_changed: false })).toBe(
      "Cache miss after 6m idle: 50.0k tokens re-billed (~$4.95)",
    );
    expect(line({ kind: "cache_miss", tokens: 50_000, cost: 5, model_changed: true })).toBe(
      "Cache miss after model switch: 50.0k tokens re-billed (~$5.00)",
    );
    expect(line({ kind: "cache_warming", cost: 0.05 })).toBe("Cache warmed: $0.050");
    expect(line({ kind: "cache_warming", cost: 0.0501, note: "context above threshold" })).toBe(
      "Cache warmed (context above threshold): $0.0501",
    );
    expect(line({ kind: "compaction_cost", tokens: 40_024, cost: 4.0024 })).toBe("Compaction: 40.0k tokens billed (~$4.00)");
    expect(
      line({
        kind: "reasoning_drop",
        tokens: 3,
        provider: "OpenAI",
        noun: ["reasoning item", "reasoning items"],
        reasons: ["prefix_mismatch", "organization_mismatch"],
      }),
    ).toBe("OpenAI dropped 3 reasoning items: prefix_mismatch, organization_mismatch");
    expect(line({ kind: "reasoning_drop", tokens: 1, provider: "OpenAI", noun: ["reasoning item", "reasoning items"] })).toBe(
      "OpenAI dropped 1 reasoning item",
    );
    // Anthropic 的叫 thinking block——不跟着 OpenAI 的词走
    expect(line({ kind: "reasoning_drop", tokens: 1, provider: "Anthropic", noun: ["thinking block", "thinking blocks"] })).toBe(
      "Anthropic dropped 1 thinking block",
    );
  });
});

describe("formatNoticeTokens", () => {
  it("千以下照原数；千留一位小数、百万留两位——和水位环同一个写法", () => {
    expect([15, 1_025, 50_000, 1_500_000].map(formatNoticeTokens)).toEqual(["15", "1.0k", "50.0k", "1.50M"]);
  });
});
