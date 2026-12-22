/**
 * 插件中心「扩展包」页签的卡（页面级）。
 *
 * 用户装包反馈「在扩展包里如图所示，没有关闭按钮」——卡上加开关，关掉的包留在清单里。
 * 用户装包反馈「更新完了页面还显示可更新，重新进入插件中心才显示正确」——动作做完
 *           先清掉这张卡的旧更新态再复查。
 *
 * 用例编号：界面开关 EF-*、扩展更新后仍显示可更新 UF-*。
 * 页面用真实的 AgentProvider 渲染（非 Tauri 环境下它不发起任何调用），后端命令走替身。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

/** 登记簿里的一个扩展条目（extension_registry_list 元素的形状）。 */
const ledgerEntry = (pkg: string, state: string, extra: Record<string, unknown> = {}) => ({
  source: `npm:${pkg}@1.0.0`,
  pkg_key: `npm:${pkg}`,
  display: pkg,
  builtin: false,
  state,
  replaced_by: null,
  gui_verdict: "noneeded",
  verdict_note: null,
  adapters: [],
  ...extra,
});

/** 依赖某个扩展的界面插件（plugin_list 元素的最小形状）。 */
const UI_PLUGIN = {
  id: "usage-ring",
  display_name: "用量环",
  description: "界面",
  kind: "tool",
  core: false,
  enabled: true,
  system: false,
  has_mcp: false,
  has_skill: false,
  category: "custom",
};

/** 后端检出工具撞名时的返回：已回滚、实际没装，等用户决断。 */
const CONFLICT = {
  status: "conflict",
  conflicts: [
    { tool: "web_search", opponent_source: "npm:pi-web-access@0.32.0", opponent_display: "联网搜索", opponent_builtin: true },
  ],
};
/** 内置件的钉版快照：装的是 2.0.0，要还原到 1.0.0。 */
const PINS = [{ source: "npm:pkg-x@1.0.0", package: "pkg-x", version: "1.0.0" }];

/** 后端替身：onCommand 优先；sources / registry 可以给一个函数，每次调用重新取（动作之后会变）。 */
function setup(opts: {
  sources?: unknown[] | (() => unknown[]);
  pins?: unknown[];
  registry?: unknown[] | (() => unknown[]);
  plugins?: unknown[];
  onCommand?: (cmd: string, args: Record<string, unknown>) => unknown;
}) {
  const now = (v: unknown[] | (() => unknown[])) => (typeof v === "function" ? (v as () => unknown[])() : v);
  invokeCommand.mockReset();
  invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
    const custom = opts.onCommand?.(cmd, args);
    if (custom !== undefined) return custom instanceof Promise ? custom : Promise.resolve(custom);
    switch (cmd) {
      case "plugin_list":
        return Promise.resolve({ plugins: opts.plugins ?? [], manifest_errors: [] });
      case "mcp_plugin_health":
        return Promise.resolve({ available: false, plugins: [] });
      case "pi_package_installed_sources":
        return Promise.resolve(now(opts.sources ?? []));
      case "pi_package_installed_versions":
        return Promise.resolve({});
      case "pi_package_builtin_pins":
        return Promise.resolve(opts.pins ?? []);
      case "skillhub_installed":
        return Promise.resolve({});
      case "piindex_search":
        return Promise.resolve([]);
      case "extension_registry_list":
        return Promise.resolve(now(opts.registry ?? []));
      case "plugin_extension_deps":
      case "plugin_confirm_pending":
        return Promise.resolve([]);
      default:
        return Promise.resolve({});
    }
  });
}

const callsOf = (cmd: string) => invokeCommand.mock.calls.filter(([c]) => c === cmd);
/** 这张扩展卡（卡名那一格带 title=包名）。 */
const cardOf = (pkg: string) => screen.getByTitle(pkg).closest("[class*='rounded']") as HTMLElement;
const toggleOf = (pkg: string) => within(cardOf(pkg)).getByRole("switch") as HTMLElement;
const click = async (el: HTMLElement) => {
  await act(async () => {
    fireEvent.click(el);
  });
};

/** 渲染插件中心并切到「扩展包」页签；返回页签按钮（计数跟着变）。 */
const openExtensionTab = async () => {
  render(
    <AgentProvider>
      <PluginsPage />
    </AgentProvider>,
  );
  const tab = (await screen.findAllByText(/^扩展包/))[0] as HTMLElement;
  await click(tab);
  return tab;
};

beforeEach(() => {
  listenMock.mockReset();
  listenMock.mockResolvedValue(() => () => {});
  window.localStorage.removeItem("plugins-center-tab");
});

describe("插件中心 · 扩展包卡有开关（EF-1：关掉的包留在清单里）", () => {
  it("EF-1 注册着的包开关是开；登记簿里停用的包也留在清单里：开关是关、带「已禁用」，页签计数含它", async () => {
    setup({
      sources: ["npm:pkg-a@1.0.0"],
      registry: [ledgerEntry("pkg-a", "active"), ledgerEntry("pkg-b", "disabled")],
    });
    const tab = await openExtensionTab();
    await screen.findByText("pkg-b");
    // 修前：扩展包卡没有开关；停用的包不在引擎配置的注册清单里，整张卡都不出现
    expect(toggleOf("pkg-a")).toHaveAttribute("aria-checked", "true");
    expect(toggleOf("pkg-b")).toHaveAttribute("aria-checked", "false");
    expect(within(cardOf("pkg-b")).getByText("已禁用")).toBeTruthy();
    expect(within(cardOf("pkg-a")).queryByText("已禁用")).toBeNull();
    expect(tab.textContent).toBe("扩展包2");
  });

  it("EF-1b 同一个包两边都有（引擎配置里注册着、登记簿记着停用）：只出一张卡，按停用显示", async () => {
    setup({
      sources: ["npm:pkg-a@1.0.0"],
      registry: [ledgerEntry("pkg-a", "disabled")],
    });
    await openExtensionTab();
    await screen.findByText("pkg-a");
    expect(screen.getAllByTitle("pkg-a")).toHaveLength(1);
    expect(toggleOf("pkg-a")).toHaveAttribute("aria-checked", "false");
  });

  it("EF-2 点开关：发 pi_package_set_enabled（包名 + 要不要启用），做完重读插件清单与登记簿", async () => {
    setup({
      sources: ["npm:pkg-a@1.0.0"],
      registry: [ledgerEntry("pkg-a", "active")],
    });
    await openExtensionTab();
    await screen.findByText("pkg-a");
    const listsBefore = callsOf("plugin_list").length;
    const ledgerBefore = callsOf("extension_registry_list").length;
    await click(toggleOf("pkg-a"));
    await waitFor(() => expect(callsOf("pi_package_set_enabled")).toHaveLength(1));
    expect(callsOf("pi_package_set_enabled")[0][1]).toEqual({ package: "pkg-a", enabled: false });
    // 开关先不翻面：登记簿还没变，它显示的还是开
    expect(toggleOf("pkg-a")).toHaveAttribute("aria-checked", "true");
    // 做完重读：闸门卡（插件清单）和依赖它的界面（登记簿）跟着变
    await waitFor(() => expect(callsOf("plugin_list").length).toBeGreaterThan(listsBefore));
    await waitFor(() => expect(callsOf("extension_registry_list").length).toBeGreaterThan(ledgerBefore));
  });

  it("EF-3 有界面插件依赖它：先弹确认说清后果；取消 → 不发命令、开关不动", async () => {
    setup({
      sources: ["npm:pkg-a@1.0.0"],
      registry: [
        ledgerEntry("pkg-a", "active", {
          adapters: [{ plugin_id: "usage-ring", enabled: true, cascade_disabled: false }],
        }),
      ],
      plugins: [UI_PLUGIN],
    });
    await openExtensionTab();
    await click(toggleOf("pkg-a"));
    await screen.findByText("关闭「pkg-a」？");
    const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("用量环");
    expect(dialog.textContent).toContain("1 个界面插件");
    expect(callsOf("pi_package_set_enabled")).toHaveLength(0);
    await click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByText("关闭「pkg-a」？")).toBeNull());
    expect(callsOf("pi_package_set_enabled")).toHaveLength(0);
    expect(toggleOf("pkg-a")).toHaveAttribute("aria-checked", "true");
  });

  it("EF-3b 有界面插件依赖它：确认「仍然关闭」→ 发命令", async () => {
    setup({
      sources: ["npm:pkg-a@1.0.0"],
      registry: [
        ledgerEntry("pkg-a", "active", {
          adapters: [{ plugin_id: "usage-ring", enabled: true, cascade_disabled: false }],
        }),
      ],
      plugins: [UI_PLUGIN],
    });
    await openExtensionTab();
    await click(toggleOf("pkg-a"));
    await screen.findByText("关闭「pkg-a」？");
    await click(screen.getByRole("button", { name: "仍然关闭" }));
    await waitFor(() => expect(callsOf("pi_package_set_enabled")).toHaveLength(1));
    expect(callsOf("pi_package_set_enabled")[0][1]).toEqual({ package: "pkg-a", enabled: false });
  });

  it("EF-4 没有界面插件依赖它：不弹确认，直接发命令（打开同理，不带确认）", async () => {
    let stopped = false;
    setup({
      sources: () => (stopped ? [] : ["npm:pkg-a@1.0.0"]),
      registry: () => [ledgerEntry("pkg-a", stopped ? "disabled" : "active")],
      onCommand: (cmd) => {
        if (cmd === "pi_package_set_enabled") stopped = true;
        return undefined;
      },
    });
    await openExtensionTab();
    await click(toggleOf("pkg-a"));
    await waitFor(() => expect(callsOf("pi_package_set_enabled")).toHaveLength(1));
    expect(screen.queryByText(/关闭「/)).toBeNull();

    // 关掉之后：卡还在，开关显示关；再点一下是打开
    await waitFor(() => expect(toggleOf("pkg-a")).toHaveAttribute("aria-checked", "false"));
    expect(within(cardOf("pkg-a")).getByText("已禁用")).toBeTruthy();
    await click(toggleOf("pkg-a"));
    await waitFor(() => expect(callsOf("pi_package_set_enabled")).toHaveLength(2));
    expect(callsOf("pi_package_set_enabled")[1][1]).toEqual({ package: "pkg-a", enabled: true });
    expect(screen.queryByText(/关闭「/)).toBeNull();
  });

  it("EF-5 被别的扩展替代而停用的卡：开关是关、不可点，提示先卸载替代者", async () => {
    setup({
      sources: [],
      registry: [ledgerEntry("pkg-b", "disabled", { replaced_by: "npm:replacer-x@1.0.0" })],
    });
    await openExtensionTab();
    await screen.findByText("pkg-b");
    const toggle = toggleOf("pkg-b");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).toBeDisabled();
    expect(toggle.getAttribute("title")).toContain("replacer-x");
    expect(toggle.getAttribute("title")).toContain("替代");
    await click(toggle);
    expect(callsOf("pi_package_set_enabled")).toHaveLength(0);
  });

  it("EF-6 命令失败：弹「操作失败」带原因；清单重读成真实状态", async () => {
    let stopped = false;
    setup({
      sources: () => (stopped ? [] : ["npm:pkg-a@1.0.0"]),
      registry: () => [ledgerEntry("pkg-a", stopped ? "disabled" : "active")],
      onCommand: (cmd) => {
        // 账已经记了（登记簿是停用），错出在后面——用这个命令真能报出来的错（写 pi 设置失败）
        if (cmd === "pi_package_set_enabled") {
          stopped = true;
          return Promise.reject("[x] pi settings 损坏: expected value at line 1（EACCES）");
        }
        return undefined;
      },
    });
    await openExtensionTab();
    await click(toggleOf("pkg-a"));
    const title = await screen.findByText("操作失败");
    const dialog = title.closest('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("损坏");
    expect(dialog.textContent).not.toContain("EACCES");
    expect(dialog.textContent).not.toContain("[x]");
    // 失败弹窗还开着：它外面的内容对按角色的查询是隐藏的，这里连隐藏的一起查
    await waitFor(() =>
      expect(within(cardOf("pkg-a")).getByRole("switch", { hidden: true })).toHaveAttribute("aria-checked", "false"),
    );
  });

  it("R9-E6b 对齐失败（随包扩展没对齐）：报错写明原因（D1-c，与插件开关同口径）", async () => {
    // v0.10.3 需求9 (c)：pi_package_set_enabled 对齐结果不再丢弃——没对齐清单非空
    // 时命令报 Err（后端单测锁行为），前端弹「操作失败」把原因原样给人。
    let stopped = false;
    setup({
      sources: () => (stopped ? [] : ["npm:pkg-a@1.0.0"]),
      registry: () => [ledgerEntry("pkg-a", stopped ? "disabled" : "active")],
      onCommand: (cmd) => {
        if (cmd === "pi_package_set_enabled") {
          stopped = true;
          return Promise.reject("「pkg-a」已记录关闭，但部署到智能体扩展目录的文件没删掉——下次启动会重试；在这之前新开的会话里用不了它");
        }
        return undefined;
      },
    });
    await openExtensionTab();
    await click(toggleOf("pkg-a"));
    const title = await screen.findByText("操作失败");
    const dialog = title.closest('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("没删掉");
    expect(dialog.textContent).toContain("下次启动会重试");
  });

  it("EF-9 关着的卡不出「检查更新」「更新」「卸载更新」：开关和卡都在", async () => {
    setup({
      pins: PINS,
      sources: [],
      registry: [ledgerEntry("pkg-x", "disabled")],
    });
    await openExtensionTab();
    await screen.findByText("pkg-x");
    const card = cardOf("pkg-x");
    // 修前这些钮都在：关着的包没有注册，「更新」点了后端什么都不做；
    // 「卸载更新」会把它按内置版本重新装回去并重新注册——卡上写着关着，引擎却在装载
    expect(within(card).queryByRole("button", { name: "检查更新" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "更新" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "卸载更新" })).toBeNull();
    expect(within(card).getByRole("switch")).toHaveAttribute("aria-checked", "false");
    expect(within(card).getByText("已禁用")).toBeTruthy();
    expect(callsOf("extension_check_update")).toHaveLength(0);
  });

  it("EF-9b 检查过更新（卡上显示可更新）之后把包关掉：箭头和更新类按钮跟着收起", async () => {
    let stopped = false;
    setup({
      onCommand: (cmd) => {
        if (cmd === "pi_package_set_enabled") {
          stopped = true;
          return undefined;
        }
        if (cmd === "extension_check_update") return { package: "pkg-x", installed: "1.0.0", latest: "2.0.0", has_update: true };
        return undefined;
      },
      sources: () => (stopped ? [] : ["npm:pkg-x@1.0.0"]),
      registry: () => [ledgerEntry("pkg-x", stopped ? "disabled" : "active")],
    });
    await openExtensionTab();
    await screen.findByText("pkg-x");
    await click(within(cardOf("pkg-x")).getByRole("button", { name: "检查更新" }));
    await screen.findByText("→ v2.0.0");
    await click(toggleOf("pkg-x"));
    await waitFor(() => expect(toggleOf("pkg-x")).toHaveAttribute("aria-checked", "false"));
    expect(within(cardOf("pkg-x")).queryByText("→ v2.0.0")).toBeNull();
    expect(within(cardOf("pkg-x")).queryByRole("button", { name: "更新" })).toBeNull();
    expect(within(cardOf("pkg-x")).queryByRole("button", { name: "检查更新" })).toBeNull();
    expect(within(cardOf("pkg-x")).getByText("v1.0.0")).toBeTruthy();
    // 顶上的「全部更新」也不为关着的卡出现（修前：卡上的箭头没了，顶上还挂着「全部更新」）
    expect(screen.queryByRole("button", { name: "全部更新" })).toBeNull();
  });

  it("EF-9c 关着的包哪怕留着旧的更新态：卡上不显示，顶上也不出「全部更新」", async () => {
    setup({
      sources: [],
      registry: [ledgerEntry("pkg-x", "disabled")],
      onCommand: (cmd) =>
        cmd === "extension_check_updates" ? [{ package: "pkg-x", installed: "1.0.0", latest: "2.0.0", has_update: true }] : undefined,
    });
    await openExtensionTab();
    await screen.findByText("pkg-x");
    // 顶上的「检查更新」是批量检查，替身给它一个含关着的包的结果
    await click(screen.getAllByRole("button", { name: "检查更新" })[0]);
    await waitFor(() => expect(callsOf("extension_check_updates")).toHaveLength(1));
    expect(within(cardOf("pkg-x")).queryByText("→ v2.0.0")).toBeNull();
    expect(screen.queryByRole("button", { name: "全部更新" })).toBeNull();
  });

  it("R9-F1 源串拆不出包名的关着的卡：名字从登记簿关系键补，状态不丢（需求9 验收5）", async () => {
    // 登记簿停用记录的源串拆不出包名（历史坏登记，公司电脑现象的两类成因之一）；
    // pkg_key 恒为 npm:<目录名>（关的那一下落账时算好）——名字/徽章/状态从这里补。
    // 修前卡上名字一格是空的。钉版在 → 徽章「内置」与版本也能对上号（截图形态）。
    setup({
      pins: [{ source: "npm:pi-lens@4.3.0", package: "pi-lens", version: "4.3.0" }],
      sources: [],
      registry: [ledgerEntry("pi-lens", "disabled", { source: "npm:", display: "写后诊断" })],
    });
    await openExtensionTab();
    await screen.findByText("pi-lens");
    const card = screen.getByText("pi-lens").closest("[class*='rounded']") as HTMLElement;
    expect(within(card).getByText("内置")).toBeTruthy();
    expect(within(card).getByText("v4.3.0")).toBeTruthy();
    expect(within(card).getByText("已禁用")).toBeTruthy();
  });

  it("R9-F2 源串拆不出包名、钉版清单按整条源串对得上：用钉版的包名（需求9 验收5）", async () => {
    setup({
      pins: [{ source: "npm:legacy-pkg@1.2.3", package: "legacy-pkg", version: "1.2.3" }],
      sources: [],
      registry: [ledgerEntry("legacy-pkg", "disabled", { source: "npm:", display: "旧件" })],
    });
    await openExtensionTab();
    expect(await screen.findByText("legacy-pkg")).toBeTruthy();
  });

  it("R9-F3 开关成功后卡上提示「下一句生效」：正在跑的会话不打断（确认40）", async () => {
    let stopped = false;
    setup({
      sources: () => (stopped ? [] : ["npm:pkg-a@1.0.0"]),
      registry: () => [ledgerEntry("pkg-a", stopped ? "disabled" : "active")],
      onCommand: (cmd) => {
        if (cmd === "pi_package_set_enabled") {
          stopped = true;
          return undefined;
        }
        return undefined;
      },
    });
    await openExtensionTab();
    await screen.findByText("pkg-a");
    await click(toggleOf("pkg-a"));
    await waitFor(() => expect(toggleOf("pkg-a")).toHaveAttribute("aria-checked", "false"));
    // 修前：关完什么都不说——用户不知道正在跑的会话什么时候停用。
    const notice = await screen.findByText(/下一句生效/);
    expect(
      (notice.closest("[class*='rounded']") as HTMLElement).textContent
    ).toContain("pkg-a");
  });

  it("EF-10 git 源的卡没有开关（启停只支持 npm 包，别给一个点了没反应的开关）", async () => {
    setup({ sources: ["git:github.com/owner/repo"] });
    await openExtensionTab();
    await screen.findByText("git:github.com/owner/repo");
    expect(within(cardOf("git:github.com/owner/repo")).queryByRole("switch")).toBeNull();
    // 市场卸载的入口照旧在（git 源走的卸载，不是卸载更新）
    expect(within(cardOf("git:github.com/owner/repo")).getByRole("button", { name: "卸载" })).toBeTruthy();
  });
});

describe("插件中心 · 扩展包更新 / 卸载更新后的状态（需求13）", () => {
  const STATUS_OLD = { package: "pkg-x", installed: "1.0.0", latest: "2.0.0", has_update: true };

  /** 打开页签并点卡上的「检查更新」，让卡先显示「可更新」。 */
  const showUpdatable = async () => {
    await openExtensionTab();
    await screen.findByText("pkg-x");
    await click(within(cardOf("pkg-x")).getByRole("button", { name: "检查更新" }));
    await screen.findByText("→ v2.0.0");
  };

  it("UF-1 手动更新完成：卡上显示新版本，不自动检查更新，不残留「可更新」", async () => {
    let updated = false;
    setup({
      sources: () => [`npm:pkg-x@${updated ? "2.0.0" : "1.0.0"}`],
      onCommand: (cmd) => {
        // 更新之后再收到检查请求就是产品自动查了（用户裁决：动作做完不自动检查）——直接报错，让断言抓到
        if (cmd === "extension_check_update") {
          if (updated) return Promise.reject("不该自动检查更新");
          return STATUS_OLD;
        }
        if (cmd === "extension_update") {
          updated = true;
          return { updated: ["pkg-x"], failed: [] };
        }
        if (cmd === "pi_package_installed_versions") return updated ? { "pkg-x": "2.0.0" } : { "pkg-x": "1.0.0" };
        return undefined;
      },
    });
    await showUpdatable();
    expect(within(cardOf("pkg-x")).getByText("v1.0.0")).toBeTruthy();
    await click(within(cardOf("pkg-x")).getByRole("button", { name: "更新" }));
    await waitFor(() => expect(within(cardOf("pkg-x")).getByText("v2.0.0")).toBeTruthy());
    // 修前：更新做完自动复查一次，拿回旧结果就一直挂着「可更新」
    expect(within(cardOf("pkg-x")).queryByText("→ v2.0.0")).toBeNull();
    expect(within(cardOf("pkg-x")).queryByRole("button", { name: "更新" })).toBeNull();
    // 全程只有我自己点的那一次「检查更新」；不自动检查也就不会有「最新」
    expect(callsOf("extension_check_update")).toHaveLength(1);
    expect(screen.queryByText("最新")).toBeNull();
    expect(screen.queryByText("操作失败")).toBeNull();
  });

  it("UF-2 卸载更新完成：版本回到内置版本，不自动检查更新，「卸载更新」按钮不再显示", async () => {
    let reverted = false;
    setup({
      pins: PINS,
      sources: () => [`npm:pkg-x@${reverted ? "1.0.0" : "2.0.0"}`],
      onCommand: (cmd) => {
        if (cmd === "extension_check_update") return Promise.reject("不该自动检查更新");
        if (cmd === "pi_package_install_online") {
          reverted = true;
          return { status: "installed" };
        }
        if (cmd === "pi_package_installed_versions") return reverted ? { "pkg-x": "1.0.0" } : { "pkg-x": "2.0.0" };
        return undefined;
      },
    });
    await openExtensionTab();
    await screen.findByText("pkg-x");
    expect(within(cardOf("pkg-x")).getByRole("button", { name: "卸载更新" })).toBeTruthy();
    await click(within(cardOf("pkg-x")).getByRole("button", { name: "卸载更新" }));
    // 修前：做完自动复查，卡上挂着「→ v2.0.0」和「更新」钮；「卸载更新」也一直显示
    await waitFor(() => expect(within(cardOf("pkg-x")).getByText("v1.0.0")).toBeTruthy());
    expect(callsOf("extension_check_update")).toHaveLength(0);
    expect(within(cardOf("pkg-x")).queryByText(/→ v|最新/)).toBeNull();
    expect(within(cardOf("pkg-x")).queryByRole("button", { name: "更新" })).toBeNull();
    // 用户裁决：已经卸载了更新，这个按钮就不应该显示
    await waitFor(() => expect(within(cardOf("pkg-x")).queryByRole("button", { name: "卸载更新" })).toBeNull());
  });

  it("UF-3 实装就是内置版本时一开始就不显示「卸载更新」；实装 ≠ 内置版本时显示", async () => {
    setup({ pins: PINS, sources: ["npm:pkg-x@1.0.0"] });
    await openExtensionTab();
    await screen.findByText("pkg-x");
    expect(within(cardOf("pkg-x")).queryByRole("button", { name: "卸载更新" })).toBeNull();
    setup({ pins: PINS, sources: ["npm:pkg-x@2.0.0"] });
    // 同一渲染里换成装着新版本的清单（重新 setup + 重新打开页签）
    cleanup();
    await openExtensionTab();
    await screen.findByText("pkg-x");
    expect(within(cardOf("pkg-x")).getByRole("button", { name: "卸载更新" })).toBeTruthy();
  });

  it("UF-4 卸载更新被取消：不重读、不复查", async () => {
    setup({
      pins: PINS,
      sources: ["npm:pkg-x@2.0.0"],
      onCommand: (cmd) => (cmd === "pi_package_install_online" ? CONFLICT : undefined),
    });
    await openExtensionTab();
    await screen.findByText("pkg-x");
    const readsBefore = callsOf("pi_package_installed_sources").length;
    await click(within(cardOf("pkg-x")).getByRole("button", { name: "卸载更新" }));
    const title = await screen.findByText("能力重叠：pkg-x");
    await click(within(title.closest('[role="dialog"]') as HTMLElement).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByText("能力重叠：pkg-x")).toBeNull());
    expect(callsOf("pi_package_installed_sources")).toHaveLength(readsBefore);
    expect(callsOf("extension_check_update")).toHaveLength(0);
    expect(within(cardOf("pkg-x")).getByText("v2.0.0")).toBeTruthy();
  });
});
