/**
 * 直达插件中心某张卡的请求（v0.10.0 一页纸批注第 5 条：看板的设置按钮 → 插件中心「任务指挥台」卡）。
 * 请求有两条路：页面已经挂着 → 事件当场送到；没挂着 → 留存到页面挂载时取走。两条路只能走一条：
 * 当场送到了就把留存的清掉，不然下次页面重新挂载会把办过的事再办一遍。
 */
import { describe, expect, it, vi } from "vitest";
import { onPluginCenterOpen, openPluginCenter, takePendingPluginCenterTarget } from "./plugin-center-nav";

vi.mock("./app-nav", () => ({ openManagePage: vi.fn() }));

describe("plugin-center-nav", () => {
  it("页面没挂着（事件没人接）：留存到页面挂载时取走，只取一次", () => {
    openPluginCenter({ id: "session.command-center", open: "settings" });
    expect(takePendingPluginCenterTarget()).toEqual({ id: "session.command-center", open: "settings" });
    expect(takePendingPluginCenterTarget()).toBeNull();
  });

  it("页面已经挂着（事件当场送到）：办了这一次，留存的那份清掉——下次页面重新挂载不会再办一遍", () => {
    const got: unknown[] = [];
    const off = onPluginCenterOpen((target) => got.push(target));
    openPluginCenter({ id: "session.command-center", open: "settings" });
    expect(got).toEqual([{ id: "session.command-center", open: "settings" }]);
    expect(takePendingPluginCenterTarget()).toBeNull();
    off();
    openPluginCenter({ id: "x" });
    expect(takePendingPluginCenterTarget()).toEqual({ id: "x" });
  });
});
