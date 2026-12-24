import { describe, expect, it } from "vitest";
import {
  clampFloatRect,
  defaultLayout,
  FLOAT_MIN_H,
  FLOAT_MIN_W,
  loadLayout,
  panelLayoutOf,
  railWidgetSideOf,
  sanitizeLayout,
  saveLayout,
} from "./dock-layout";

describe("dock-layout（v0.9.2 需求1 P2 布局状态机）", () => {
  it("损坏输入静默回默认（显示层缓存不拖垮会话）", () => {
    expect(sanitizeLayout(null)).toEqual(defaultLayout());
    expect(sanitizeLayout("junk")).toEqual(defaultLayout());
    expect(sanitizeLayout({ panels: "junk" }).panels).toEqual({});
    expect(sanitizeLayout({ panels: { p1: { slot: "diagonal" } } }).panels).toEqual({});
  });

  it("合法条目保留（含未知插件——禁用重启用恢复原位）", () => {
    const layout = sanitizeLayout({
      panels: {
        "session.flow": { slot: "right", hidden: true },
        "session.search": { slot: "float", hidden: false, floatRect: { x: -5, y: 10, w: 10, h: 100 } },
      },
      railWidgets: { "session.navigation": { side: "right" } },
    });
    expect(layout.panels["session.flow"]).toEqual({ slot: "right", hidden: true });
    expect(layout.panels["session.search"].slot).toBe("float");
    // 负坐标回拉、尺寸钳制
    expect(layout.panels["session.search"].floatRect?.x).toBe(0);
    expect(layout.panels["session.search"].floatRect?.w).toBe(FLOAT_MIN_W);
    expect(layout.railWidgets["session.navigation"].side).toBe("right");
  });

  it("无记录时按默认槽位落位且默认收起（v0.9.2 用户裁决：全新安装不自动展开）、挂件默认左缘", () => {
    const layout = defaultLayout();
    expect(panelLayoutOf(layout, "session.flow", "right")).toEqual({ slot: "right", hidden: true });
    expect(railWidgetSideOf(layout, "session.navigation")).toBe("left");
  });

  it("浮动矩形拖出屏幕回拉且不小于最小尺寸", () => {
    const clamped = clampFloatRect({ x: -999, y: -999, w: 10, h: 10 }, { w: 1200, h: 800 });
    expect(clamped.x).toBe(0);
    expect(clamped.y).toBe(0);
    expect(clamped.w).toBe(FLOAT_MIN_W);
    expect(clamped.h).toBe(FLOAT_MIN_H);
    const pinned = clampFloatRect({ x: 5000, y: 5000, w: 400, h: 500 }, { w: 1200, h: 800 });
    expect(pinned.x).toBeLessThanOrEqual(1200 - 40);
    expect(pinned.y).toBeLessThanOrEqual(800 - 40);
  });

  it("v3 及更早的布局记录不再读取（v4：任务步骤面板改为悬浮窗，旧记录里的贴边停靠会把它拉回去挤走会话）；v4 的记录照常读", () => {
    window.localStorage.clear();
    window.localStorage.setItem(
      "jishu-hub.session-layout.v3",
      JSON.stringify({ panels: { "session.command-center-step": { slot: "right", hidden: false } } }),
    );
    expect(loadLayout()).toEqual(defaultLayout());
    saveLayout({ ...defaultLayout(), panels: { "session.command-center-step": { slot: "float", hidden: false } } });
    expect(loadLayout().panels["session.command-center-step"]).toEqual({ slot: "float", hidden: false });
  });

  it("v5 及更早的布局记录不再读取（v6：需求13 批次04 待办面板改回纯悬浮、停靠退役——v5 时期写入的 slot:right 记录不升版会一直把会话区挤窄）；v6 的记录照常读写", () => {
    window.localStorage.clear();
    window.localStorage.setItem(
      "jishu-hub.session-layout.v5",
      JSON.stringify({ panels: { "session.todo-board": { slot: "right", hidden: false } } }),
    );
    expect(loadLayout(), "v5 旧记录不读（停靠记忆清零）").toEqual(defaultLayout());
    saveLayout({ ...defaultLayout(), panels: { "session.todo-board": { slot: "float", hidden: false } } });
    expect(loadLayout().panels["session.todo-board"]).toEqual({ slot: "float", hidden: false });
  });
});
