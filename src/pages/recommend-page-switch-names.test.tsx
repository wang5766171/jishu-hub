/**
 * 插件推荐页的五个开关有读屏名字（v0.10.1 需求1 A2-3）：名字就是同一行左边那个标题。
 * 走查后记下的观察：两处页面上 6 颗开关只画了滑块，读屏只读得出「开关，已打开」。这里是其中 5 颗。
 */
import { render, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/features/equipment/api", () => ({
  fetchEquipConfig: async () => ({ enabled: true, session_card: true, input_bar: false, market_zone: true, third_party: false, session_limit: 2 }),
  setEquipConfig: vi.fn(async () => ({})),
}));
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: vi.fn(async () => null) }));

import { RecommendPage } from "./recommend-page";

describe("插件推荐页：开关有名字", () => {
  it("五个开关，每个的名字是同一行的标题", async () => {
    render(<RecommendPage />);
    await waitFor(() => expect(document.querySelector("[data-recommend-page]")).not.toBeNull());
    const page = document.querySelector("[data-recommend-page]") as HTMLElement;
    const switches = within(page).getAllByRole("switch");
    expect(switches).toHaveLength(5);
    for (const control of switches) {
      const label = control.closest(".justify-between")?.querySelector(".font-medium")?.textContent ?? "";
      expect(label).not.toBe("");
      expect(control).toHaveAccessibleName(label);
    }
  });
});
