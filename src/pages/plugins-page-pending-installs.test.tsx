/**
 * v0.10.1 需求1 B4-2（插件中心页面文件拆分）：拆之前先给「待确认安装」分区留一组页面级用例。
 * 需求14 M4（R7）：后端报上来有装好了还没确认的件时，插件中心上方出一个分区，写清是哪件、
 * 挂在哪、带了几个文件，给「启用」「暂不」两个动作。后端命令只在边界上替身。
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

const listenMock = vi.hoisted(() => vi.fn<(event: string, handler: (e: unknown) => void) => Promise<() => void>>());
listenMock.mockResolvedValue(() => () => {});
vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: Parameters<typeof listenMock>) => listenMock(...args),
}));

import { AgentProvider } from "@/agents";
import { PluginsPage } from "./plugins-page";

/** 清单里一件普通的件（形状照后端 plugin_list 的描述符）。 */
const CORE = {
  id: "core-x",
  display_name: "核心件",
  description: "说明",
  kind: "tool",
  version: "1.0.0",
  source_path: null,
  core: true,
  enabled: true,
  has_mcp: false,
  has_panel: false,
  has_skill: false,
  has_pi_extension: false,
  panel: null,
  system: true,
  icon: "terminal",
  composed: false,
  has_pipeline: false,
  category: "core",
  form: null,
};
/** 后端报上来的两件待确认：一件带两个文件，一件只有清单、接管了旧入口。 */
const PENDING = [
  {
    id: "demo-tool",
    name: "演示工具",
    mount: "工具",
    dir: "D:/plugins/demo-tool",
    assets: [
      { name: "plugin.json", size: 120, sha8: "ab12cd34" },
      { name: "index.ts", size: 900, sha8: "00ff00ff" },
    ],
  },
  { id: "plain-tool", name: "纯清单件", mount: "工具", dir: "D:/plugins/plain-tool", takeover: "接管了旧的工具入口" },
];

/** 后端替身：onCommand 优先（可以抛错），其余给一份什么都不缺的空环境。 */
function setup(opts: { pending?: unknown[]; onCommand?: (cmd: string, args: Record<string, unknown>) => unknown } = {}) {
  invokeCommand.mockReset();
  invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
    const custom = opts.onCommand?.(cmd, args);
    if (custom !== undefined) return custom instanceof Promise ? custom : Promise.resolve(custom);
    switch (cmd) {
      case "plugin_list":
        return Promise.resolve({ plugins: [CORE], manifest_errors: [] });
      case "mcp_plugin_health":
        return Promise.resolve({ available: false, plugins: [] });
      case "pi_package_installed_versions":
      case "skillhub_installed":
        return Promise.resolve({});
      case "plugin_confirm_pending":
        return Promise.resolve(opts.pending ?? []);
      case "piindex_search":
      case "extension_registry_list":
      case "pi_package_builtin_pins":
      case "pi_package_installed_sources":
      case "plugin_extension_deps":
        return Promise.resolve([]);
      default:
        return Promise.resolve({});
    }
  });
}

const callsOf = (cmd: string) => invokeCommand.mock.calls.filter(([c]) => c === cmd);
const click = async (el: HTMLElement) => {
  await act(async () => {
    fireEvent.click(el);
  });
};
/** 含这句字的那个弹窗（确认卡 / 提示卡）；也可以直接给已经找到的那个元素。 */
const dialogOf = (anchor: string | RegExp | HTMLElement) =>
  (typeof anchor === "string" || anchor instanceof RegExp ? screen.getByText(anchor) : anchor).closest(
    '[role="dialog"], [role="alertdialog"]',
  ) as HTMLElement;
/** 分区里某一件的那一行。 */
const rowOf = (name: string) => screen.getByText(name).closest("li") as HTMLElement;

/** 渲染插件中心，等清单到了（默认停在「核心引擎」页签）。 */
const openPage = async () => {
  render(
    <AgentProvider>
      <PluginsPage />
    </AgentProvider>,
  );
  await screen.findAllByText("核心件");
  await waitFor(() => expect(callsOf("plugin_confirm_pending").length).toBeGreaterThan(0));
};

beforeEach(() => {
  listenMock.mockReset();
  listenMock.mockResolvedValue(() => () => {});
  window.localStorage.removeItem("plugins-center-tab");
});

describe("插件中心 · 待确认安装分区（需求14 M4）", () => {
  it("PI-1 有待确认的件：上方出「待确认安装」，写清是哪件、挂在哪、带了几个文件、接管了什么；角标是数量", async () => {
    setup({ pending: PENDING });
    await openPage();
    const section = screen.getByText("待确认安装").closest("div.rounded-md") as HTMLElement;
    expect(within(section).getByText("2")).toBeTruthy();
    const first = rowOf("演示工具");
    expect(within(first).getByText("demo-tool")).toBeTruthy();
    expect(within(first).getByText("工具 · 2 个文件")).toBeTruthy();
    const second = rowOf("纯清单件");
    expect(within(second).getByText("工具 · 纯清单")).toBeTruthy();
    expect(within(second).getByText("接管了旧的工具入口")).toBeTruthy();
    for (const row of [first, second]) {
      expect(within(row).getByRole("button", { name: "启用" })).toBeTruthy();
      expect(within(row).getByRole("button", { name: "暂不" })).toBeTruthy();
    }
  });

  it("PI-2 没有待确认的件：不出这个分区", async () => {
    setup();
    await openPage();
    expect(screen.queryByText("待确认安装")).toBeNull();
  });

  it("PI-3 点「启用」→ 发启用命令（带那件的编号）→ 重读插件清单", async () => {
    setup({ pending: PENDING });
    await openPage();
    const listsBefore = callsOf("plugin_list").length;
    await click(within(rowOf("演示工具")).getByRole("button", { name: "启用" }));
    await waitFor(() => expect(callsOf("plugin_set_enabled")).toHaveLength(1));
    expect(callsOf("plugin_set_enabled")[0][1]).toEqual({ pluginId: "demo-tool", enabled: true });
    await waitFor(() => expect(callsOf("plugin_list").length).toBeGreaterThan(listsBefore));
  });

  it("PI-4 点「暂不」→ 发停用命令（带那件的编号）→ 重读插件清单", async () => {
    setup({ pending: PENDING });
    await openPage();
    const listsBefore = callsOf("plugin_list").length;
    await click(within(rowOf("纯清单件")).getByRole("button", { name: "暂不" }));
    await waitFor(() => expect(callsOf("plugin_set_enabled")).toHaveLength(1));
    expect(callsOf("plugin_set_enabled")[0][1]).toEqual({ pluginId: "plain-tool", enabled: false });
    await waitFor(() => expect(callsOf("plugin_list").length).toBeGreaterThan(listsBefore));
  });

  it("PI-5 命令失败：弹「操作失败」带原因", async () => {
    setup({
      pending: PENDING,
      onCommand: (cmd) => (cmd === "plugin_set_enabled" ? Promise.reject("登记簿写不进去") : undefined),
    });
    await openPage();
    await click(within(rowOf("演示工具")).getByRole("button", { name: "启用" }));
    const dialog = dialogOf(await screen.findByText("操作失败"));
    expect(dialog.textContent).toContain("登记簿写不进去");
  });
});
