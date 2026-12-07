/**
 * v0.10.1 需求1 B4-2（插件中心页面文件拆分）：拆之前先给「动作」这一层留一组页面级用例。
 * 开关那几条已有用例（plugins-page-toggle.test.tsx 的 CU-11 系列）；卸载 / 安装 /
 * 重新加载 / 导入扩展 / 动作出错原来没有。每条都走用户在页面上的真实点击路径，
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

/** 导入扩展用到的系统文件选择框。 */
const pickFile = vi.hoisted(() => vi.fn<(opts?: unknown) => Promise<string | string[] | null>>());
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: (opts?: unknown) => pickFile(opts) }));

/**
 * 智能体那一份状态。真实的 AgentProvider 在非 Tauri 环境下一个调用都不发（清单恒空），
 * 「安装」那组用例要一份「没装、带安装命令」的状态，所以这一层在这里给：
 * agents 由用例按需填，refreshHealth 记下调用（安装完要重读健康度）。
 */
const agentsMock = vi.hoisted(() => ({
  agents: [] as unknown[],
  refreshHealth: vi.fn(async () => {}),
}));
vi.mock("@/agents", () => ({
  AgentProvider: ({ children }: { children?: unknown }) => children,
  useAgent: () => agentsMock,
}));

import { PluginsPage } from "./plugins-page";

/** 清单里一件普通的件（形状照后端 plugin_list 的描述符）。 */
const BASE = {
  id: "x",
  display_name: "x",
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
/** 用户自己装的工具插件：卡上有「卸载」。 */
const MINE = { ...BASE, id: "my-tool", display_name: "我的工具", description: "自己装的工具" };
/** 清单里的一个智能体（没装、带安装命令）。 */
const AGENT = { ...BASE, id: "fake-agent", display_name: "假智能体", kind: "agent", description: "还没装的智能体" };
const AGENT_STATUS = {
  id: "fake-agent",
  display_name: "假智能体",
  icon: "terminal",
  logo_path: null,
  capabilities: "",
  health: { installed: false, version: null, error: null, binary_path: null, last_checked_at: 0 },
  install_hint: null,
  native_install_command: "npm install -g fake-agent",
  available_version: null,
  install_package_manager: null,
  auto_installed: false,
};
const INSTALL_CMD = "npm install -g fake-agent";

/** 后端替身：onCommand 优先（可以返回挂起的 Promise 或抛错），其余给一份什么都不缺的空环境。 */
function setup(opts: {
  plugins?: unknown[];
  deps?: Array<{ plugin_id: string; deps: unknown[] }>;
  onCommand?: (cmd: string, args: Record<string, unknown>) => unknown;
} = {}) {
  invokeCommand.mockReset();
  pickFile.mockReset();
  invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
    const custom = opts.onCommand?.(cmd, args);
    if (custom !== undefined) return custom instanceof Promise ? custom : Promise.resolve(custom);
    switch (cmd) {
      case "plugin_list":
        return Promise.resolve({ plugins: opts.plugins ?? [MINE], manifest_errors: [] });
      case "mcp_plugin_health":
        return Promise.resolve({ available: false, plugins: [] });
      case "pi_package_installed_versions":
      case "skillhub_installed":
        return Promise.resolve({});
      case "piindex_search":
      case "extension_registry_list":
      case "pi_package_builtin_pins":
      case "pi_package_installed_sources":
      case "plugin_confirm_pending":
        return Promise.resolve([]);
      case "plugin_extension_deps":
        return Promise.resolve(opts.deps ?? []);
      default:
        return Promise.resolve({});
    }
  });
}

const callsOf = (cmd: string) => invokeCommand.mock.calls.filter(([c]) => c === cmd);

const cardOf = (name: string) => screen.getByText(name).closest("[class*='rounded']") as HTMLElement;

/** 含这句字的那个弹窗（确认卡 / 提示卡）；也可以直接给已经找到的那个元素。 */
const dialogOf = (anchor: string | RegExp | HTMLElement) =>
  (typeof anchor === "string" || anchor instanceof RegExp
    ? screen.getByText(anchor)
    : anchor
  ).closest('[role="dialog"], [role="alertdialog"]') as HTMLElement;

const openPage = async (name: string) => {
  render(<PluginsPage />);
  await screen.findAllByText(name);
  // 开页时清单读一遍、健康度读一遍；后面的条数断言从这里起算
  await waitFor(() => expect(screen.getByRole("button", { name: "重新加载" })).toBeEnabled());
};

const click = async (el: HTMLElement) => {
  await act(async () => {
    fireEvent.click(el);
  });
};

beforeEach(() => {
  listenMock.mockReset();
  listenMock.mockResolvedValue(() => () => {});
  window.localStorage.removeItem("plugins-center-tab");
  agentsMock.agents = [];
  agentsMock.refreshHealth.mockClear();
});

describe("插件中心 · 卸载插件", () => {
  it("AC-1 点「卸载」先弹确认（标题带插件名）；点取消 → 不发卸载命令", async () => {
    setup();
    await openPage("我的工具");
    await click(within(cardOf("我的工具")).getByRole("button", { name: "卸载" }));
    const dialog = dialogOf("卸载「我的工具」？");
    expect(dialog.textContent).toContain("卸载后插件不再可用，可重新安装恢复。");
    expect(callsOf("plugin_remove")).toHaveLength(0);
    await click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByText("卸载「我的工具」？")).toBeNull());
    expect(callsOf("plugin_remove")).toHaveLength(0);
  });

  it("AC-2 确认「卸载」→ 发卸载命令；完成后重读插件清单", async () => {
    setup();
    await openPage("我的工具");
    const before = callsOf("plugin_list").length;
    await click(within(cardOf("我的工具")).getByRole("button", { name: "卸载" }));
    await click(within(dialogOf("卸载「我的工具」？")).getByRole("button", { name: "卸载" }));
    await waitFor(() => expect(callsOf("plugin_remove")).toHaveLength(1));
    expect(callsOf("plugin_remove")[0][1]).toEqual({ pluginId: "my-tool" });
    await waitFor(() => expect(callsOf("plugin_list").length).toBeGreaterThan(before));
  });

  it("AC-3 这个插件给某个扩展提供界面：确认框的说明里提醒「卸载后该扩展失去此界面」", async () => {
    setup({ deps: [{ plugin_id: "my-tool", deps: [{ pkg_key: "npm:pi-x", display: "联网搜索", state: "enabled" }] }] });
    await openPage("我的工具");
    await waitFor(() => expect(callsOf("plugin_extension_deps").length).toBeGreaterThan(0));
    await click(within(cardOf("我的工具")).getByRole("button", { name: "卸载" }));
    const dialog = dialogOf("卸载「我的工具」？");
    expect(dialog.textContent).toContain("该插件为「联网搜索」提供界面——卸载后该扩展失去此界面（扩展本体不受影响）");
  });
});

describe("插件中心 · 安装智能体", () => {
  /** 清单里那个智能体在健康度里的状态：没装、有安装命令；命令不需要提权、装完没有输出。 */
  const notInstalled = {
    plugins: [AGENT],
    onCommand: (cmd: string) => {
      if (cmd === "install_command_needs_elevation") return false;
      if (cmd === "install_agent_command") return Promise.resolve("");
      return undefined;
    },
  };
  /** 这一组的用例都用同一个没装的智能体。 */
  const setupInstall = (onCommand?: (cmd: string, args: Record<string, unknown>) => unknown) => {
    setup({ ...notInstalled, onCommand: onCommand ?? notInstalled.onCommand });
    agentsMock.agents = [AGENT_STATUS];
  };
  const installButton = () => within(cardOf("假智能体")).getByRole("button", { name: "安装" });

  it("AC-4 没装的智能体点「安装」：先问这条命令要不要提权（不用）→ 发安装命令 → 装完重读健康度和清单", async () => {
    setupInstall();
    await openPage("假智能体");
    const lists = callsOf("plugin_list").length;
    expect(agentsMock.refreshHealth).not.toHaveBeenCalled();
    await click(installButton());
    await waitFor(() => expect(callsOf("install_agent_command")).toHaveLength(1));
    expect(callsOf("install_agent_command")[0][1]).toEqual({ command: INSTALL_CMD });
    expect(callsOf("install_command_needs_elevation")[0][1]).toEqual({ command: INSTALL_CMD });
    await waitFor(() => expect(agentsMock.refreshHealth).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(callsOf("plugin_list").length).toBeGreaterThan(lists));
    // 提权确认只在需要时才弹
    expect(screen.queryByText("需要管理员权限")).toBeNull();
  });

  it("AC-5 安装命令需要管理员权限：弹确认说清后果；点取消 → 不发安装命令", async () => {
    setupInstall((cmd) => (cmd === "install_command_needs_elevation" ? true : undefined));
    await openPage("假智能体");
    await click(installButton());
    const dialog = dialogOf("需要管理员权限");
    expect(dialog.textContent).toContain("安装「假智能体」需要写入系统目录");
    expect(callsOf("install_agent_command")).toHaveLength(0);
    await click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByText("需要管理员权限")).toBeNull());
    expect(callsOf("install_agent_command")).toHaveLength(0);
    // 没装成：卡上还是「安装」，而且能再点
    expect(installButton()).toBeEnabled();
  });

  it("AC-6 安装成功：弹「安装成功」带安装输出", async () => {
    setupInstall((cmd) => {
      if (cmd === "install_command_needs_elevation") return false;
      if (cmd === "install_agent_command") return "已安装 fake-agent 1.2.3";
      return undefined;
    });
    await openPage("假智能体");
    await click(installButton());
    const dialog = dialogOf("安装成功");
    expect(dialog.textContent).toContain("已安装 fake-agent 1.2.3");
  });

  it("AC-7 安装失败：弹「安装失败」带原因；「安装」按钮恢复可点", async () => {
    setupInstall((cmd) => {
      if (cmd === "install_command_needs_elevation") return false;
      if (cmd === "install_agent_command") return Promise.reject("npm: ECONNREFUSED");
      return undefined;
    });
    await openPage("假智能体");
    const install = installButton();
    await click(install);
    const dialog = dialogOf("安装失败");
    expect(dialog.textContent).toContain("ECONNREFUSED");
    await waitFor(() => expect(install).toBeEnabled());
  });
});

describe("插件中心 · 重新加载", () => {
  it("AC-8 点「重新加载」→ 发重新加载命令 → 重读清单；读着的时候按钮不可点", async () => {
    let finish: (() => void) | null = null;
    setup({
      onCommand: (cmd: string) =>
        cmd === "plugin_reload" ? new Promise<void>((resolve) => { finish = resolve; }) : undefined,
    });
    await openPage("我的工具");
    const reload = screen.getByRole("button", { name: "重新加载" });
    const before = callsOf("plugin_list").length;
    await click(reload);
    await waitFor(() => expect(callsOf("plugin_reload")).toHaveLength(1));
    expect(reload).toBeDisabled();
    expect(callsOf("plugin_list")).toHaveLength(before);
    await act(async () => {
      finish!();
    });
    await waitFor(() => expect(callsOf("plugin_list").length).toBe(before + 1));
    await waitFor(() => expect(reload).toBeEnabled());
  });
});

describe("插件中心 · 导入扩展", () => {
  it("AC-9 选了一个 .ts 文件 → 发导入命令（带文件路径）→ 弹「扩展已导入（默认不启用）」", async () => {
    // 文件选择框的返回值要在 setup() 之后给（setup 会把它重置掉）
    setup({ onCommand: (cmd: string) => (cmd === "pi_extension_import" ? "extensions/my-ext.ts" : undefined) });
    pickFile.mockResolvedValue("D:\\下载\\my-ext.ts");
    await openPage("我的工具");
    await click(screen.getByRole("button", { name: "导入扩展" }));
    const dialog = dialogOf(await screen.findByText("扩展已导入（默认不启用）"));
    expect(dialog.textContent).toContain("extensions/my-ext.ts");
    await waitFor(() => expect(callsOf("pi_extension_import")).toHaveLength(1));
    expect(callsOf("pi_extension_import")[0][1]).toEqual({ path: "D:\\下载\\my-ext.ts" });
    expect(pickFile).toHaveBeenCalledTimes(1);
    expect(pickFile.mock.calls[0][0]).toMatchObject({ multiple: false, filters: [{ name: "智能体扩展", extensions: ["ts"] }] });
  });

  it("AC-10 文件选择框里点了取消：不发命令、不弹窗", async () => {
    setup();
    pickFile.mockResolvedValue(null);
    await openPage("我的工具");
    await click(screen.getByRole("button", { name: "导入扩展" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(callsOf("pi_extension_import")).toHaveLength(0);
    expect(document.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull();
  });

  it("AC-11 导入失败：弹「导入失败」带原因", async () => {
    setup({
      onCommand: (cmd: string) => (cmd === "pi_extension_import" ? Promise.reject("文件里没有导出 default") : undefined),
    });
    pickFile.mockResolvedValue("D:\\下载\\bad.ts");
    await openPage("我的工具");
    await click(screen.getByRole("button", { name: "导入扩展" }));
    const dialog = dialogOf(await screen.findByText("导入失败"));
    expect(dialog.textContent).toContain("文件里没有导出 default");
  });
});

describe("插件中心 · 动作出错", () => {
  it("AC-12 开关命令失败：弹「操作失败」带原因，清单重读成真实状态（开关不停在点下去的那一侧）", async () => {
    const GUIDE = { ...BASE, id: "jishu-cli-guide", display_name: "CLI 指南", description: "内置指南", system: true, has_pi_extension: true };
    setup({
      plugins: [GUIDE],
      onCommand: (cmd: string) => (cmd === "plugin_set_enabled" ? Promise.reject("pi settings 损坏: expected value at line 1") : undefined),
    });
    await openPage("CLI 指南");
    const before = callsOf("plugin_list").length;
    await click(within(cardOf("CLI 指南")).getByRole("switch"));
    const dialog = dialogOf("操作失败");
    expect(dialog.textContent).toContain("pi settings 损坏: expected value at line 1");
    // 清单重读成后端的真实状态：这里后端一直说它是开着的，开关就该还是开
    await waitFor(() => expect(callsOf("plugin_list").length).toBeGreaterThan(before));
    // 提示卡开着的时候页面在无障碍树里是隐藏的（弹窗以外的内容被标成 aria-hidden）——先点「知道了」关掉再看
    await click(within(dialog).getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(screen.queryByText("操作失败")).toBeNull());
    const card = cardOf("CLI 指南");
    await waitFor(() => expect(within(card).getByRole("switch")).toHaveAttribute("aria-checked", "true"));
    expect(within(card).queryByText("已禁用")).toBeNull();
  });
});
