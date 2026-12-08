/** 金额写法（v0.10.1 需求1 C-2 / C-3）：和引擎自己的提示一致；界面用例用的那份（scripts/lib/money.mjs）规则相同。 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatMoney } from "./money";

describe("金额写法", () => {
  it("MN-1 美元、去掉末尾的 0、至少留三位（照引擎的「Cache warmed: $0.0201」）", () => {
    expect(formatMoney("$", 0.0201)).toBe("$0.0201");
    expect(formatMoney("$", 0.02)).toBe("$0.020");
    expect(formatMoney("$", 0.0402)).toBe("$0.0402");
    expect(formatMoney("$", 0.000003)).toBe("$0.000003");
    expect(formatMoney("$", 0)).toBe("$0.000");
    expect(formatMoney("$", 1.5)).toBe("$1.500");
  });

  it("MN-2 符号由调用方给：回合 / 累计是 ¥，保温是 $", () => {
    expect(formatMoney("¥", 0.012)).toBe("¥0.012");
    expect(formatMoney("¥", 0)).toBe("¥0.000");
  });

  it("MN-3 界面用例用的那份（scripts/lib/money.mjs）规则和这里一字不差", () => {
    const here = readFileSync(join(__dirname, "money.ts"), "utf-8");
    const e2e = readFileSync(join(__dirname, "..", "..", "scripts", "lib", "money.mjs"), "utf-8");
    const rule = /\.toFixed\(6\)\.replace\(\/\(\\\.\\d\{3\}\\d\*\?\)0\+\$\/, "\$1"\)/;
    expect(here).toMatch(rule);
    expect(e2e).toMatch(rule);
  });
});
