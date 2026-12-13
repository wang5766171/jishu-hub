/**
 * 用量成本面板（v0.10.1 需求1 C-2）：保温花费单列。
 *
 * 有保温数据才出现这一行；金额和「累计成本」各是各的（保温不算进去）；
 * 近 7 日成本、会话排行两处的悬停明细里保温也单列。
 * 数字照真引擎的样本写（`scripts/e2e/blocks/engine-probe.mjs --scenario warm` 录到的：一笔保温
 * 输入 0、输出 1、缓存读取 20000、$0.0201）。界面上的真机走查见场景包 v0101-ui 的 UL-25。
 */
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentType } from "react";
import { formatWarmCost, usagePanelPlugin } from "./usage-panel";
import type { SessionKernelContext } from "../types";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }));

const Panel = (usagePanelPlugin.mounts[0] as unknown as { Component: ComponentType<{ ctx: SessionKernelContext }> })
  .Component;

type Overview = {
  totals: Record<string, number>;
  top_sessions: Array<Record<string, number | string>>;
  daily: Array<Record<string, number | string>>;
  pricing_applied: boolean;
};
const totals = (over: Record<string, unknown> = {}) => ({
  sessions: 1,
  input_tokens: 20000,
  output_tokens: 12,
  total_cost: 0.02,
  tool_calls: 0,
  warm_cost: 0,
  warm_count: 0,
  ...over,
});
const overview = (over: Partial<Overview> = {}): Overview => ({
  totals: totals() as Overview["totals"],
  top_sessions: [],
  daily: [],
  pricing_applied: true,
  ...over,
});
const ctx = {
  resolveSessionInfo: () => ({ kind: "session", title: "会话甲" }),
} as unknown as SessionKernelContext;

/** 挂上面板并等第一份总览读到（「累计成本」那格出现）。 */
async function mountPanel(data: Overview) {
  invokeMock.mockResolvedValue(data);
  const view = render(<Panel ctx={ctx} />);
  await waitFor(() => expect(view.getByText("累计成本")).toBeTruthy());
  return view;
}
/** 页面上所有悬停明细（title）里带某几个字的那些。 */
const titlesWith = (view: ReturnType<typeof render>, needle: string) =>
  Array.from(view.container.querySelectorAll<HTMLElement>("[title]"))
    .map((el) => el.getAttribute("title") ?? "")
    .filter((title) => title.includes(needle));
/** 写着某个标签的那一格（总览里的方格）。 */
const tileOf = (view: ReturnType<typeof render>, label: string) =>
  view.getByText(label).closest("div.rounded-md") as HTMLElement;

describe("用量成本面板：保温花费单列", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });
  afterEach(cleanup);

  it("UP-0 保温花费的写法和引擎自己的提示一致：美元、去掉末尾的 0、至少留三位", () => {
    expect(formatWarmCost(0.0201)).toBe("$0.0201");
    expect(formatWarmCost(0.02)).toBe("$0.020");
    expect(formatWarmCost(0.0402)).toBe("$0.0402");
    expect(formatWarmCost(0.000003)).toBe("$0.000003");
    expect(formatWarmCost(0)).toBe("$0.000");
  });

  // v0.10.1 评审 P2-7：token 数的写法有两份，百万位不一样（面板自己那份留一位，共用的那份留两位）。
  it("UP-0b token 数用共用的那份写法（lib/format-tokens）：百万留两位，和水位环、会话里的提示行一个样", async () => {
    const view = await mountPanel(
      overview({ totals: totals({ input_tokens: 1_000_000, output_tokens: 500_000, tool_calls: 20_000 }) }),
    );
    expect(tileOf(view, "累计 Token").textContent).toContain("1.50M");
    // 千这一档不变（留一位）
    expect(tileOf(view, "工具调用").textContent).toContain("20.0k");
  });

  it("UP-1 有保温数据：保温花费单列成行，金额和累计成本各是各的", async () => {
    const view = await mountPanel(overview({ totals: totals({ warm_cost: 0.0402, warm_count: 2 }) }));
    const label = view.getByText("保温花费");
    const warmRow = label.closest("[data-usage-warm]") as HTMLElement | null;
    expect(warmRow).toBeTruthy();
    expect(warmRow).toBe(tileOf(view, "保温花费"));
    // 按可见文字也找得到（不只靠标记）
    expect(view.getByText("$0.0402")).toBeTruthy();
    expect(warmRow!.textContent).toContain("保温 2 次");
    // 累计成本还是回合的 0.02——保温没有并进去，也套不上套餐价（套了这一格就成了 0）
    expect(tileOf(view, "累计成本").textContent).toContain("¥0.02");
  });

  it("UP-2 没有保温数据：不出现保温那一行（不显示无意义的 0）", async () => {
    const view = await mountPanel(overview());
    expect(view.queryByText("保温花费")).toBeNull();
    expect(view.container.querySelector("[data-usage-warm]")).toBeNull();
    expect(view.queryByText(/^\$\d/)).toBeNull();
  });

  // v0.10.1 评审 P2-17：不知道价格就不冒充 0——保温只记了次数、引擎没报价（记下来是 0）时，
  // 那一格只写次数，不写 $0.000。
  it("UP-5 保温有次数、没价格：那一格只写次数，不冒充 $0.000", async () => {
    const view = await mountPanel(
      overview({ totals: totals({ warm_cost: 0, warm_count: 3 }), pricing_applied: false }),
    );
    const warmRow = view.getByText("保温花费").closest("[data-usage-warm]") as HTMLElement;
    expect(warmRow).toBeTruthy();
    expect(warmRow.textContent).toContain("保温 3 次");
    expect(warmRow.textContent).not.toContain("$0.000");
  });

  it("UP-3 近 7 日成本的悬停明细：保温单列，不计进当日的回合成本", async () => {
    const view = await mountPanel(
      overview({
        daily: [{ day: "2026-12-08", input_tokens: 20000, output_tokens: 12, cost: 0.02, warm_cost: 0.0201 }],
      }),
    );
    const [title] = titlesWith(view, "保温");
    expect(title).toContain("2026-12-08");
    expect(title).toContain("¥0.0200");
    expect(title).toContain("保温 $0.0201");
  });

  it("UP-4 会话排行的悬停明细：保温单列", async () => {
    const view = await mountPanel(
      overview({
        top_sessions: [
          {
            session_id: "s1",
            agent_id: "jishu-self",
            input_tokens: 20000,
            output_tokens: 12,
            total_cost: 0.012,
            updated_at: 0,
            warm_cost: 0.02,
          },
        ],
      }),
    );
    const [title] = titlesWith(view, "保温");
    expect(title).toContain("会话甲");
    expect(title).toContain("保温 $0.020");
    // 那一行可见的金额还是回合的
    expect(view.getByText("¥0.012")).toBeTruthy();
    expect(view.queryByText("$0.020")).toBeNull();
  });

  // 回合金额是哪种钱看后端有没有套套餐价格。没套时账里的成本是引擎按模型价目记的美元——
  // 以前三处都写死 ¥，等于把美元的数写成人民币。
  it("UP-6 没配套餐价格：累计成本、近 7 日成本、会话排行三处的回合金额都写 $，不写 ¥；保温照旧是 $", async () => {
    const view = await mountPanel(
      overview({
        pricing_applied: false,
        daily: [{ day: "2026-12-08", input_tokens: 20000, output_tokens: 12, cost: 0.02, warm_cost: 0.0201 }],
        top_sessions: [
          { session_id: "s1", agent_id: "jishu-self", input_tokens: 20000, output_tokens: 12, total_cost: 0.012, updated_at: 0, warm_cost: 0 },
        ],
      }),
    );
    const total = tileOf(view, "累计成本").textContent ?? "";
    expect(total).toContain("$0.02");
    expect(total).not.toContain("¥");
    // 近 7 日有两排柱子（Token、成本），按「日期: 符号」认成本那一排的悬停明细
    const [dayTitle] = titlesWith(view, "2026-12-08: $");
    expect(dayTitle).toContain("2026-12-08: $0.0200");
    expect(view.getByText("$0.012")).toBeTruthy();
    expect(view.queryByText("¥0.012")).toBeNull();
    expect(view.queryByText("¥0.0200")).toBeNull();
  });

  it("UP-7 配了套餐价格（金额是元）：三处的回合金额都写 ¥；保温还是引擎报的 $", async () => {
    const view = await mountPanel(
      overview({
        pricing_applied: true,
        daily: [{ day: "2026-12-08", input_tokens: 20000, output_tokens: 12, cost: 0.09, warm_cost: 0.0201 }],
        top_sessions: [
          { session_id: "s1", agent_id: "jishu-self", input_tokens: 20000, output_tokens: 12, total_cost: 0.012, updated_at: 0, warm_cost: 0 },
        ],
      }),
    );
    const total = tileOf(view, "累计成本").textContent ?? "";
    expect(total).toContain("¥0.02");
    expect(total).not.toContain("$");
    expect(titlesWith(view, "2026-12-08: ¥")[0]).toContain("2026-12-08: ¥0.0900");
    expect(view.getByText("¥0.012")).toBeTruthy();
    expect(view.queryByText("$0.012")).toBeNull();
  });
});
