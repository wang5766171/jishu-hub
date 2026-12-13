/**
 * 回合花销挂件（v0.10.1 需求1 C-3）：输入区尾部常驻「本轮花了多少钱」，保温另起一段。
 *
 * 数字从后端的用量账本来（session-usage 缓存层，回合结束和打开会话时刷新）。
 * 一点价格信息都没有（本轮 0、累计 0、没保温）就不画，不冒充 0——和用量看板不显示无意义的 0 是同一条规矩。
 * 窄宽（容器不足 560px）时文字收起、只剩图标，金额进悬浮提示——和模型名、思考档是同一个断点；
 * jsdom 量不了容器查询，这一条守的是类名，真机上由场景包 v0101-ui 的 UL-26 量。
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetAllSessionUsageForTest, setSessionUsage, type SessionUsage } from "@/lib/session-usage";
import { TurnCostLabel } from "./turn-cost-label";

const usage = (over: Partial<SessionUsage>): SessionUsage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalCost: 0,
  turnCost: 0,
  contextRemaining: null,
  contextWindowTotal: null,
  estThinking: 0,
  estText: 0,
  estBuiltinTool: 0,
  estMcpTool: 0,
  estToolResults: 0,
  toolCalls: 0,
  segments: 0,
  compactions: 0,
  updatedAt: 1,
  warmCost: 0,
  warmCount: 0,
  // 这些用例里的金额是套了套餐价格的（元，写 ¥）；没套的那种（美元，写 $）见 TC-9
  pricingApplied: true,
  ...over,
});
/** 挂件的外壳；按标记和按长相（图标 + 「本轮」字样）都能找到。 */
const shell = () => document.querySelector("[data-turn-cost]") as HTMLElement | null;
/** 挂件上看得见的几段文字。 */
const parts = () =>
  Array.from(shell()?.querySelectorAll("[data-turn-cost-part]") ?? []).map((el) => el.textContent ?? "");

describe("回合花销挂件", () => {
  beforeEach(() => resetAllSessionUsageForTest());
  afterEach(cleanup);

  it("TC-1 本轮有花费：写本轮金额；保温另起一段；提示里有本场对话累计和保温次数", () => {
    setSessionUsage(
      "s1",
      usage({ totalCost: 0.05, turnCost: 0.012, segments: 3, warmCost: 0.0201, warmCount: 2 }),
    );
    render(<TurnCostLabel sessionId="s1" />);
    expect(shell()).toBeTruthy();
    expect(parts()).toEqual(["本轮 ¥0.012", "保温 $0.0201"]);
    const title = shell()!.getAttribute("title") ?? "";
    expect(title).toContain("本轮花费 ¥0.012");
    expect(title).toContain("本场对话累计 ¥0.050");
    expect(title).toContain("保温 $0.0201");
    expect(title).toContain("2 次");
    // 累计没有被并到本轮上
    expect(parts().join("")).not.toContain("¥0.050");
  });

  it("TC-2 本轮没花钱、但这场对话里花过（比如这一轮一开始就被打断）：本轮照实写 0", () => {
    setSessionUsage("s1", usage({ totalCost: 0.05, turnCost: 0, segments: 2 }));
    render(<TurnCostLabel sessionId="s1" />);
    expect(parts()).toEqual(["本轮 ¥0.000"]);
  });

  it("TC-3 一点价格信息都没有（本轮 0、累计 0、没保温）：不画，不冒充 0", () => {
    setSessionUsage("s1", usage({ inputTokens: 18983, outputTokens: 3, segments: 1 }));
    render(<TurnCostLabel sessionId="s1" />);
    expect(shell()).toBeNull();
  });

  it("TC-4 没有用量（没对话过、没选会话）：不画", () => {
    const { unmount } = render(<TurnCostLabel sessionId="s1" />);
    expect(shell()).toBeNull();
    unmount();
    setSessionUsage("s2", usage({ turnCost: 0.012 }));
    render(<TurnCostLabel sessionId={null} />);
    expect(shell()).toBeNull();
  });

  it("TC-5 只有保温（这场对话没记到回合花费）：只写保温那一段，提示里说明没记到回合花费", () => {
    setSessionUsage("s1", usage({ turnCost: 0, totalCost: 0, warmCost: 0.0201, warmCount: 1 }));
    render(<TurnCostLabel sessionId="s1" />);
    expect(parts()).toEqual(["保温 $0.0201"]);
    expect(shell()!.getAttribute("title")).toContain("没有记到回合花费");
    expect(shell()!.getAttribute("title")).toContain("保温 $0.0201");
  });

  it("TC-6 窄宽收成图标：图标平时不显示、容器不足 560px 时显示；文字反过来（和模型名同一个断点）", () => {
    setSessionUsage("s1", usage({ turnCost: 0.012, totalCost: 0.03 }));
    render(<TurnCostLabel sessionId="s1" />);
    const icon = shell()!.querySelector("[data-turn-cost-icon]") as HTMLElement;
    const text = shell()!.querySelector("[data-turn-cost-part]") as HTMLElement;
    // 图标是 svg：className 在它身上是个对象，读 class 属性
    const iconClass = icon.getAttribute("class") ?? "";
    expect(iconClass).toMatch(/(^|\s)hidden(\s|$)/);
    expect(iconClass).toContain("@max-[559px]:inline-flex");
    expect(text.getAttribute("class")).toContain("@max-[559px]:hidden");
    // 外面不让挤：和水位环一样是 shrink-0
    expect(shell()!.className).toMatch(/\bshrink-0\b/);
  });

  // v0.10.1 评审 P2-17：E161 的同一条规矩——不知道价格就不冒充 0。保温只记了次数、
  // 引擎没报价（记下来是 0）时，保温段不出现，也不写 $0.000。
  it("TC-7 保温有次数、没价格（引擎没报保温的价）：不画保温段、不写 $0.000，回合段照旧", () => {
    setSessionUsage("s1", usage({ totalCost: 0.05, turnCost: 0.012, segments: 1, warmCost: 0, warmCount: 2 }));
    render(<TurnCostLabel sessionId="s1" />);
    expect(parts()).toEqual(["本轮 ¥0.012"]);
    const title = shell()!.getAttribute("title") ?? "";
    expect(title).not.toContain("$0.000");
    // 提示里也没有保温段（「不含保温」那半句是标题本来就有的，不算）
    expect(title).not.toContain("保温 $");
    expect(title).not.toContain("没有保温花费");
  });

  it("TC-8 只有保温、还没记到价：整件不画（没有一句能如实写的话，写「没有保温」也是假话）", () => {
    setSessionUsage("s1", usage({ turnCost: 0, totalCost: 0, warmCost: 0, warmCount: 3 }));
    render(<TurnCostLabel sessionId="s1" />);
    expect(shell()).toBeNull();
  });

  // 回合金额是哪种钱看后端有没有套套餐价格：没套时账里的成本是引擎按模型价目记的美元。
  it("TC-9 没配套餐价格：本轮、累计是引擎记的美元，写 $（保温本来就是 $）", () => {
    setSessionUsage(
      "s1",
      usage({ totalCost: 0.05, turnCost: 0.012, segments: 3, warmCost: 0.0201, warmCount: 2, pricingApplied: false }),
    );
    render(<TurnCostLabel sessionId="s1" />);
    expect(parts()).toEqual(["本轮 $0.012", "保温 $0.0201"]);
    const title = shell()!.getAttribute("title") ?? "";
    expect(title).toContain("本轮花费 $0.012");
    expect(title).toContain("本场对话累计 $0.050");
    expect(title).not.toContain("¥");
  });
});
