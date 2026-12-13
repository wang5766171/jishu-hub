/** 金额写法（v0.10.1 需求1 C-2 / C-3）：和引擎自己的提示一致；界面用例用的那份（scripts/lib/money.mjs）规则相同。 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatMoney, turnCostSymbol } from "./money";

describe("金额写法", () => {
  it("MN-1 美元、去掉末尾的 0、至少留三位（照引擎的「Cache warmed: $0.0201」）", () => {
    expect(formatMoney("$", 0.0201)).toBe("$0.0201");
    expect(formatMoney("$", 0.02)).toBe("$0.020");
    expect(formatMoney("$", 0.0402)).toBe("$0.0402");
    expect(formatMoney("$", 0.000003)).toBe("$0.000003");
    expect(formatMoney("$", 0)).toBe("$0.000");
    expect(formatMoney("$", 1.5)).toBe("$1.500");
  });

  it("MN-2 符号由调用方给：两位小数、0 都照写", () => {
    expect(formatMoney("¥", 0.012)).toBe("¥0.012");
    expect(formatMoney("¥", 0)).toBe("¥0.000");
  });

  // 回合金额是哪种钱看后端有没有套套餐价格：套了是元（¥），没套是引擎按模型价目记的美元（$）。
  it("MN-4 回合金额的符号跟着实际币种走：套了套餐价格是 ¥，没套是 $（老后端没这个字段也当没套）", () => {
    expect(turnCostSymbol(true)).toBe("¥");
    expect(turnCostSymbol(false)).toBe("$");
    expect(turnCostSymbol(undefined)).toBe("$");
  });

  it("MN-3 界面用例用的那份（scripts/lib/money.mjs）规则和这里一字不差", () => {
    const here = readFileSync(join(__dirname, "money.ts"), "utf-8");
    const e2e = readFileSync(join(__dirname, "..", "..", "scripts", "lib", "money.mjs"), "utf-8");
    const rule = /\.toFixed\(6\)\.replace\(\/\(\\\.\\d\{3\}\\d\*\?\)0\+\$\/, "\$1"\)/;
    expect(here).toMatch(rule);
    expect(e2e).toMatch(rule);
  });
});
