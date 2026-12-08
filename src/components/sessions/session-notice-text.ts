/**
 * 四类提示的一行字（v0.10.1 需求1 D11 甲）：纯函数，三个渲染点共用（流式气泡 / 回放 / 任务面板）。
 *
 * 口径照引擎自己的终端界面——只写可观察的事实：重新计费了多少 token、多花了多少钱、是换了模型还是
 * 空闲了很久（够 5 分钟才写）；原因、注解照引擎给的原文。钱是引擎按模型价目报的美元数，和「回合花销」
 * 里保温那一段同一个口径（决策清单 E158、E194）。不到 1 分钱不写钱（引擎也是）。
 */
import type { TFunction } from "i18next";
import type { SessionNotice } from "@/types";
import { formatTokens } from "@/lib/format-tokens";
import { formatMoney } from "@/lib/money";

/** 引擎的缓存寿命：隔了这么久没命中，才值得说「空闲」。 */
const CACHE_TTL_MS = 5 * 60_000;

export const formatNoticeTokens = formatTokens;

/** 「约 $4.95」；不到 1 分钱是空串。 */
function costPart(t: TFunction, cost: number | undefined): string {
  return cost !== undefined && cost >= 0.01 ? t("sessions.noticeCostAbout", { cost: `$${cost.toFixed(2)}` }) : "";
}

/** 推理丢失：丢的是什么。中文按提供商用产品里既有的叫法（思考 / 推理）；英文用引擎给的单数 / 复数。
 *  引擎以后添了别的提供商：照它给的英文词写。 */
function droppedNoun(t: TFunction, notice: SessionNotice): string {
  const count = notice.tokens ?? 0;
  const singular = notice.provider === "Anthropic"
    ? "sessions.noticeNounAnthropic"
    : notice.provider === "OpenAI"
      ? "sessions.noticeNounOpenai"
      : null;
  if (singular) return t(count === 1 ? singular : `${singular}Plural`);
  return notice.noun ? notice.noun[count === 1 ? 0 : 1] : "";
}

export function noticeLine(notice: SessionNotice, t: TFunction): string {
  switch (notice.kind) {
    case "cache_miss": {
      const idleMs = notice.idle_ms ?? 0;
      // 换了模型和空闲了很久都成立时，引擎先说换模型
      const label = notice.model_changed
        ? t("sessions.noticeCacheMissAfterModelSwitch")
        : idleMs >= CACHE_TTL_MS
          ? t("sessions.noticeCacheMissAfterIdle", { minutes: Math.round(idleMs / 60_000) })
          : t("sessions.noticeCacheMiss");
      return t("sessions.noticeReBilled", {
        label,
        tokens: formatTokens(notice.tokens ?? 0),
        cost: costPart(t, notice.cost),
      });
    }
    case "cache_warming":
      return t("sessions.noticeCacheWarming", {
        note: notice.note ? t("sessions.noticeNote", { note: notice.note }) : "",
        cost: formatMoney("$", notice.cost ?? 0),
      });
    case "compaction_cost":
      return t("sessions.noticeCompactionCost", {
        tokens: formatTokens(notice.tokens ?? 0),
        cost: costPart(t, notice.cost),
      });
    case "reasoning_drop": {
      const reasons = notice.reasons ?? [];
      return t("sessions.noticeReasoningDrop", {
        provider: notice.provider ?? "",
        count: notice.tokens ?? 0,
        unit: droppedNoun(t, notice),
        reasons: reasons.length > 0
          ? t("sessions.noticeReasons", { reasons: reasons.join(t("sessions.noticeListSeparator")) })
          : "",
      });
    }
  }
}
