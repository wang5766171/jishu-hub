/**
 * v0.10.1 需求1 B4-2（插件中心页面文件拆分）：拆之前先给插件中心的两个弹窗留一组页面级用例。
 * ① 扩展包详情弹窗（已装扩展卡上的「详情」）：名称 / 说明 / 分类 / 「查看来源」。
 * ② 声明式面板弹窗（带面板的插件卡上的「面板」）：逐条执行声明的命令、看输出。
 * 后端命令只在边界上替身。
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
const BASE = {
  description: "说明",
  kind: "tool",
  version: "1.0.0",
  source_path: null,
  core: false,
  enabled: true,
  has_mcp: false,
  has_panel: false,
  has_skill: false,
  has_pi_extension: false,
  panel: null,
  system: false,
  icon: "terminal",
  composed: false,
  has_pipeline: false,
  category: "core",
  form: null,
};
/** 带声明式面板的件：两条只读命令。 */
const PANEL_PLUGIN = {
  ...BASE,
  id: "p-panel",
  display_name: "面板件",
  has_panel: true,
  panel: {
    title: "面板件的状态",
    items: [
      { label: "看状态", command: "jishu status" },
      { label: "看版本", command: "jishu -v" },
    ],
  },
};
/** piindex 目录里包甲的一条（带详情地址和分类）。 */
const META = {
  name: "包甲",
  description: "联网搜索的包",
  npm_package: "pkg-x",
  install_command: "npm i pkg-x",
  detail_url: "https://example.test/pkg-x",
  category: "搜索",
};

/** 后端替身：onCommand 优先（可以返回挂起的 Promise 或抛错），其余给一份什么都不缺的空环境。 */
function setup(opts: {
  plugins?: unknown[];
  sources?: string[];
  meta?: unknown[] | null;
  onCommand?: (cmd: string, args: Record<string, unknown>) => unknown;
} = {}) {
  invokeCommand.mockReset();
  invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
    const custom = opts.onCommand?.(cmd, args);
    if (custom !== undefined) return custom instanceof Promise ? custom : Promise.resolve(custom);
    switch (cmd) {
      case "plugin_list":
        return Promise.resolve({ plugins: opts.plugins ?? [], manifest_errors: [] });
      case "mcp_plugin_health":
        return Promise.resolve({ available: false, plugins: [] });
      case "pi_package_installed_versions":
      case "skillhub_installed":
        return Promise.resolve({});
      case "piindex_search":
        return Promise.resolve(opts.meta ?? []);
      case "pi_package_installed_sources":
        return Promise.resolve(opts.sources ?? []);
      case "pi_package_builtin_pins":
      case "extension_registry_list":
      case "plugin_extension_deps":
      case "plugin_confirm_pending":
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
const dialog = () => document.querySelector('[role="dialog"], [role="alertdialog"]') as HTMLElement;
const cardOf = (name: string) => screen.getByText(name).closest("[class*='rounded']") as HTMLElement;

/** 渲染插件中心，等清单到了（默认停在「核心引擎」页签）。 */
const openPage = async (name: string) => {
  render(
    <AgentProvider>
      <PluginsPage />
    </AgentProvider>,
  );
  await screen.findAllByText(name);
};

beforeEach(() => {
  listenMock.mockReset();
  listenMock.mockResolvedValue(() => () => {});
  window.localStorage.removeItem("plugins-center-tab");
});

describe("插件中心 · 扩展包详情弹窗", () => {
  it("DL-1 点扩展卡上的「详情」：弹窗写明名称、说明、分类；点「查看来源」用系统浏览器打开详情地址", async () => {
    setup({ sources: ["npm:pkg-x@1.0.0"], meta: [META] });
    await openExtension();
    await click(screen.getByRole("button", { name: "详情" }));
    const d = dialog();
    expect(d.textContent).toContain("包甲");
    expect(d.textContent).toContain("联网搜索的包");
    expect(d.textContent).toContain("搜索");
    expect(callsOf("open_url")).toHaveLength(0);
    await click(within(d).getByRole("button", { name: "查看来源" }));
    expect(callsOf("open_url")[0][1]).toEqual({ url: "https://example.test/pkg-x" });
  });

  it("DL-2 目录里没有详情地址：弹窗里不出「查看来源」；关掉后再点开还是对的", async () => {
    setup({ sources: ["npm:pkg-x@1.0.0"], meta: [{ ...META, detail_url: null, category: "" }] });
    await openExtension();
    await click(screen.getByRole("button", { name: "详情" }));
    expect(within(dialog()).queryByRole("button", { name: "查看来源" })).toBeNull();
    await click(within(dialog()).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(dialog()).toBeNull());
    await click(screen.getByRole("button", { name: "详情" }));
    expect(dialog().textContent).toContain("包甲");
  });
});

describe("插件中心 · 声明式面板弹窗", () => {
  /** 渲染并打开面板件的面板。 */
  const openPanel = async (onCommand?: (cmd: string, args: Record<string, unknown>) => unknown) => {
    setup({ plugins: [PANEL_PLUGIN], onCommand });
    await openPage("面板件");
    await click(within(cardOf("面板件")).getByRole("button", { name: "面板" }));
    await waitFor(() => expect(dialog()).toBeTruthy());
    return dialog();
  };

  it("DL-3 点卡上的「面板」：弹窗列出声明的每条命令；点「执行」发面板命令；执行中自己转圈、别的条目不可点；输出显示在下面", async () => {
    let finish: (v: unknown) => void = () => {};
    const d = await openPanel((cmd) =>
      cmd === "plugin_panel_run" ? new Promise((r) => { finish = r; }) : undefined,
    );
    expect(d.textContent).toContain("面板件的状态");
    expect(within(d).getByText("看状态")).toBeTruthy();
    expect(within(d).getByText("看版本")).toBeTruthy();
    expect(within(d).getByText("jishu status")).toBeTruthy();
    const rows = d.querySelectorAll("li, .rounded-md");
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const runButtons = within(d).getAllByRole("button", { name: "执行" });
    expect(runButtons).toHaveLength(2);
    await click(runButtons[0]);
    await waitFor(() => expect(callsOf("plugin_panel_run")).toHaveLength(1));
    expect(callsOf("plugin_panel_run")[0][1]).toEqual({ pluginId: "p-panel", itemIndex: 0 });
    // 执行中：这一条写「执行中…」，另一条的「执行」不可点
    expect(within(d).getByRole("button", { name: "执行中…" })).toBeDisabled();
    expect(within(d).getByRole("button", { name: "执行" })).toBeDisabled();
    expect(d.textContent).not.toContain("一切正常");
    await act(async () => {
      finish({ label: "看状态", output: "一切正常\n", ok: true });
    });
    await waitFor(() => expect(d.textContent).toContain("一切正常"));
    expect(within(d).getAllByRole("button", { name: "执行" })).toHaveLength(2);
  });

  it("DL-4 命令没有输出、退出码非零：写「(无输出)」并标出「退出码非零」", async () => {
    const d = await openPanel((cmd) => (cmd === "plugin_panel_run" ? { label: "看版本", output: "  ", ok: false } : undefined));
    await click(within(d).getAllByRole("button", { name: "执行" })[1]);
    await waitFor(() => expect(callsOf("plugin_panel_run")[0][1]).toEqual({ pluginId: "p-panel", itemIndex: 1 }));
    await waitFor(() => expect(d.textContent).toContain("(无输出)"));
    expect(d.textContent).toContain("[退出码非零]");
  });

  it("DL-5 命令执行失败：这一条下面写「执行失败」和原因", async () => {
    const d = await openPanel((cmd) => (cmd === "plugin_panel_run" ? Promise.reject("系统找不到指定的程序") : undefined));
    await click(within(d).getAllByRole("button", { name: "执行" })[0]);
    await waitFor(() => expect(d.textContent).toContain("执行失败：系统找不到指定的程序"));
    expect(within(d).getAllByRole("button", { name: "执行" })).toHaveLength(2);
  });
});

/** 渲染插件中心并切到「扩展包」页签，等包卡出来。 */
async function openExtension() {
  await openPage("插件中心");
  await click(screen.getAllByRole("button", { name: /^扩展包/ })[0]);
  await screen.findAllByText("pkg-x");
}
