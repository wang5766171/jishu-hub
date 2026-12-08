/**
 * 金额怎么写（v0.10.1 需求1 C-2 / C-3）：和引擎自己的提示一致（「Cache warmed: $0.0201」）——
 * 最多六位小数、去掉末尾的 0、至少留三位。用量上的金额常常只有几厘钱，两位小数会看成 0。
 *
 * 货币符号由调用方给：回合 / 累计金额跟用量看板走（¥）；保温是引擎按模型价目报的数（$），
 * 用户定了不统一口径（决策清单 E158）。
 */
export function formatMoney(symbol: string, value: number): string {
  return `${symbol}${value.toFixed(6).replace(/(\.\d{3}\d*?)0+$/, "$1")}`;
}
