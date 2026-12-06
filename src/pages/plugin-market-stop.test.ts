/**
 * v0.10.0 需求6 §九（EF-7）：市场已装卡上「已停用」的说明按原因分流。
 * 用户在插件中心关掉的扩展包（登记簿里没有替代者）不能显示成「被某某替代」。
 * 对应 docs/v0.10.0/需求6-开关与设置作用域/tests/06-测试清单.md §六。
 */
import { describe, expect, it } from "vitest";

import { stopKindOf } from "./plugin-market-updates";

describe("市场已装卡 · 停用原因的判定", () => {
  it("EF-7 没有替代者 = 用户在插件中心关掉的", () => {
    // 修前：这种情况会被当成「被某个扩展替代」，卡上显示「被  替代」
    expect(stopKindOf("")).toBe("manual");
    expect(stopKindOf("  ")).toBe("manual");
    expect(stopKindOf(null)).toBe("manual");
    expect(stopKindOf(undefined)).toBe("manual");
  });

  it("EF-7b runtime: 开头 = 装载失败自动停用；其余 = 被那个扩展替代", () => {
    expect(stopKindOf("runtime:extension-load-failure")).toBe("runtime");
    expect(stopKindOf("npm:@juicesharp/rpiv-web-tools@1.0.0")).toBe("replaced");
    expect(stopKindOf(" npm:x@1.0.0 ")).toBe("replaced");
  });
});
