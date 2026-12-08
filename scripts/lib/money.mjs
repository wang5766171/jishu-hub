/**
 * 金额怎么写——和产品里 `src/lib/money.ts` 是同一条规则（照引擎自己的提示）：最多六位小数、
 * 去掉末尾的 0、至少留三位。界面用例拿它算「页面上该显示成什么样」，再和读到的文字比。
 * 两边各有一份（这里是给不经构建的 .mjs 用的）：`src/lib/money.test.ts` 守着两处的规则一字不差。
 *
 * @param symbol 货币符号。回合 / 累计金额跟用量看板走（¥）；保温是引擎按模型价目报的数（$）。
 */
export function formatMoney(symbol, value) {
  return `${symbol}${value.toFixed(6).replace(/(\.\d{3}\d*?)0+$/, "$1")}`;
}
