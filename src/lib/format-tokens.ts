/**
 * token 数怎么写（v0.10.1 需求1 D11 甲抽出来共用：水位环、会话里的提示行）：
 * 千以下照原数，千留一位小数（1.0k / 50.0k），百万留两位（1.50M）。
 */
export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
}
