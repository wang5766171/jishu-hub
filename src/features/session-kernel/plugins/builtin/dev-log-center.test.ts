/**
 * 日志中心作为会话插件（v0.10.0 装包后第三轮反馈，用户：「产物的看板也支持接入插件入口，会话已经有
 * 插件了，看板也可以有插件，比如首当其冲的将日志中心加过来，这需要在声明插件的时候增加一项是否支持
 * 任务看板使用」）。
 * 对应用例 tests/06-测试清单.md §十八 CU-Q14。
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/dev-log", () => ({ devLog: vi.fn() }));
vi.mock("@/i18n", () => ({ default: { t: (_key: string, fallback: string) => fallback } }));

import { DEV_LOG_CENTER_PLUGIN_ID, devLogCenterPlugin } from "./dev-log-center";
import { sidebarPanelsOf } from "../types";
import { enabledSessionPluginIds, findSessionPlugin, listSessionPlugins } from "../registry";
import { boardPluginsOf } from "@/features/command-center/components/right-sidebar";

describe("日志中心插件", () => {
  it("声明：侧栏面板挂载 + 支持任务看板；没有别的挂载（不再是写死在页面里的悬浮窗 / 会话头按钮）", () => {
    expect(DEV_LOG_CENTER_PLUGIN_ID).toBe("session.dev-log");
    expect(devLogCenterPlugin.taskBoard).toBe(true);
    expect(devLogCenterPlugin.icon).toBe("bug");
    const panels = sidebarPanelsOf(devLogCenterPlugin);
    expect(panels).toHaveLength(1);
    expect(panels[0]).toMatchObject({ kind: "sidebar-panel" });
    expect(devLogCenterPlugin.mounts).toHaveLength(1);
  });

  it("在内置插件清单里（能力中心列得出它）", () => {
    expect(findSessionPlugin(DEV_LOG_CENTER_PLUGIN_ID)).toBe(devLogCenterPlugin);
    expect(listSessionPlugins().some((p) => p.id === DEV_LOG_CENTER_PLUGIN_ID)).toBe(true);
  });

  it("启用口径：开发日志没开 → 不进启用集；开了 → 进（后端清单为空照样进：它的开关是开发日志，不走后端启停条目）", () => {
    expect(enabledSessionPluginIds(new Set(), false).has(DEV_LOG_CENTER_PLUGIN_ID)).toBe(false);
    expect(enabledSessionPluginIds(null, false).has(DEV_LOG_CENTER_PLUGIN_ID)).toBe(false);
    expect(enabledSessionPluginIds(new Set(), true).has(DEV_LOG_CENTER_PLUGIN_ID)).toBe(true);
    expect(enabledSessionPluginIds(null, true).has(DEV_LOG_CENTER_PLUGIN_ID)).toBe(true);
  });

  it("看板能力中心能列出它（声明了支持任务看板 + 已启用）", () => {
    const on = enabledSessionPluginIds(new Set(), true);
    expect(boardPluginsOf(on).map((p) => p.id)).toContain(DEV_LOG_CENTER_PLUGIN_ID);
    expect(boardPluginsOf(enabledSessionPluginIds(new Set(), false)).map((p) => p.id)).not.toContain(DEV_LOG_CENTER_PLUGIN_ID);
  });
});
