import { memo } from "react";
import { useTranslation } from "react-i18next";
import { Coins } from "lucide-react";
import { useSessionUsage } from "@/lib/session-usage";
import { formatMoney, turnCostSymbol } from "@/lib/money";

/**
 * 回合花销（v0.10.1 需求1 C-3）：输入区尾部的常驻挂件——本轮花了多少钱，保温另起一段。
 *
 * 数字来自用量账本（session-usage 缓存层，回合结束和打开会话时刷新）：本轮 = 你发一句到它答完，
 * 中间的工具循环都算这一轮。保温是另一类请求，另起一段、按模型价目（美元），不并进本轮。
 *
 * 一点价格信息都没有（本轮 0、累计 0、没保温）就不画，不冒充 0——和用量看板不显示无意义的 0
 * 是同一条规矩：引擎没报价格的模型，记下来就是 0，那是「不知道价格」不是「免费」。
 *
 * 窄的时候（容器不足 560px）文字收起、只剩图标，金额进悬浮提示——和模型名、思考档是同一个断点。
 * 外面 shrink-0：被右侧栏挤窄时不跟着压缩（和水位环同一条规矩）。
 */
export const TurnCostLabel = memo(function TurnCostLabel({
  sessionId,
}: {
  sessionId: string | null;
}) {
  const { t } = useTranslation();
  const usage = useSessionUsage(sessionId);
  if (!sessionId || !usage) return null;

  const turnCost = usage.turnCost ?? 0;
  const totalCost = usage.totalCost ?? 0;
  const warmCount = usage.warmCount ?? 0;
  const warmCost = usage.warmCost ?? 0;
  // 保温那一段只在「记过次数、也知道价格」时出现：引擎没报价的保温记下来就是 0，那是「不知道
  // 价格」不是「免费」，写成 $0.000 就是冒充（v0.10.1 评审 P2-17，和回合段是同一条规矩）。
  const hasWarm = warmCount > 0 && warmCost > 0;
  // 这场对话里从来没有过回合花费（引擎没报价格）：本轮那一段不画——0 是「不知道价格」不是「免费」；
  // 花过的话本轮照实写（哪怕这一轮是 0）
  const showTurn = totalCost > 0;
  if (!(showTurn || hasWarm)) return null;
  // 本轮、累计是哪种钱看后端有没有套套餐价格：套了是元（¥），没套是引擎按模型价目记的美元（$）
  const symbol = turnCostSymbol(usage.pricingApplied);

  const warmSentence = hasWarm
    ? t("sessions.turnCostWarmSummary", {
        cost: formatMoney("$", warmCost),
        count: warmCount,
      })
    : warmCount > 0
      ? // 有次数、没价格：宁缺毋假——写金额是冒充 0，写「没有保温花费」也是假话
        ""
      : t("sessions.turnCostNoWarm");
  const title = showTurn
    ? t("sessions.turnCostTitle", {
        turn: formatMoney(symbol, turnCost),
        total: formatMoney(symbol, totalCost),
      }) + warmSentence
    : t("sessions.turnCostNoTurnCost") + warmSentence;

  return (
    <span
      data-turn-cost=""
      className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap text-2xs tabular-nums text-muted-foreground"
      title={title}
    >
      {/* 窄的时候只剩它；金额在悬浮提示里 */}
      <Coins
        data-turn-cost-icon=""
        aria-hidden
        className="hidden h-3.5 w-3.5 @max-[559px]:inline-flex"
      />
      {showTurn && (
        <span data-turn-cost-part="" className="@max-[559px]:hidden">
          {t("sessions.turnCostThisTurn", { cost: formatMoney(symbol, turnCost) })}
        </span>
      )}
      {hasWarm && (
        <span data-turn-cost-part="" className="@max-[559px]:hidden">
          {t("sessions.turnCostWarm", { cost: formatMoney("$", warmCost) })}
        </span>
      )}
    </span>
  );
});
