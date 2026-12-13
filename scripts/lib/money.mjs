/**
 * 金额怎么写——和产品里 `src/lib/money.ts` 是同一条规则（照引擎自己的提示）：最多六位小数、
 * 去掉末尾的 0、至少留三位。界面用例拿它算「页面上该显示成什么样」，再和读到的文字比。
 * 两边各有一份（这里是给不经构建的 .mjs 用的）：`src/lib/money.test.ts` 守着两处的规则一字不差。
 *
 * @param symbol 货币符号。回合 / 累计金额用下面的 turnCostSymbol（按实际币种）；保温是引擎按模型价目报的数（$）。
 */
export function formatMoney(symbol, value) {
  return `${symbol}${value.toFixed(6).replace(/(\.\d{3}\d*?)0+$/, "$1")}`;
}

/**
 * 回合 / 累计金额的货币符号，按实际币种走：后端套了套餐价格（`pricing_applied`）时金额是元，写 ¥；
 * 没套时是引擎按模型价目记的美元，写 $。后端没说（老版本）当没套。
 */
export function turnCostSymbol(pricingApplied) {
  return pricingApplied ? "¥" : "$";
}
