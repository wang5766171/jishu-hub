/**
 * v0.10.1 需求1 B4-2（插件中心页面文件拆分）：拆之前先给「更新检查条」留一组页面级用例。
 * 技能 / 扩展包页签顶上的「检查更新」「全部更新」：哪些页签出、检查中和更新中什么样、
 * 做完重读什么、有失败项怎么提示。批量更新走真实的 plugin-market-updates（它也是要搬的这块
 * 界面的依赖），后端命令只在边界上替身。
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
const SKILL_A = { ...BASE, id: "skill-a", display_name: "技能甲", has_skill: true, category: "skill" };
const SKILL_B = { ...BASE, id: "skill-b", display_name: "技能乙", has_skill: true, category: "skill" };
/** 登记簿里的一个扩展条目（extension_registry_list 元素的形状）。 */
const ledgerEntry = (pkg: string, state: string) => ({
  source: `npm:${pkg}@1.0.0`,
  pkg_key: `npm:${pkg}`,
  display: pkg,
  builtin: false,
  state,
  replaced_by: null,
  gui_verdict: "noneeded",
  verdict_note: null,
  adapters: [],
});
/** 检查结果：技能甲有新版 / 都已是最新。 */
const SKILL_UPDATES = [
  { slug: "skill-a", installed: "1.0.0", latest: "1.1.0", has_update: true },
  { slug: "skill-b", installed: "1.0.0", latest: "1.0.0", has_update: false },
];
const SKILL_LATEST = [{ slug: "skill-a", installed: "1.1.0", latest: "1.1.0", has_update: false }];
const EXT_UPDATES = [{ package: "pkg-a", installed: "1.0.0", latest: "2.0.0", has_update: true }];
const LEDGER = { "skill-a": "1.0.0", "skill-b": "1.0.0" };

/** 后端替身：onCommand 优先（可以返回挂起的 Promise 或抛错），其余给一份什么都不缺的空环境。 */
function setup(opts: {
  plugins?: unknown[];
  ledger?: Record<string, string>;
  sources?: string[];
  registry?: unknown[];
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
      case "skillhub_installed":
        return Promise.resolve(opts.ledger ?? {});
      case "pi_package_installed_sources":
        return Promise.resolve(opts.sources ?? []);
      case "pi_package_installed_versions":
        return Promise.resolve({});
      case "pi_package_builtin_pins":
      case "piindex_search":
      case "plugin_extension_deps":
      case "plugin_confirm_pending":
        return Promise.resolve([]);
      case "extension_registry_list":
        return Promise.resolve(opts.registry ?? []);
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

/** 渲染插件中心并切到某个页签。 */
const openTab = async (tabName: RegExp) => {
  render(
    <AgentProvider>
      <PluginsPage />
    </AgentProvider>,
  );
  const tab = (await screen.findAllByText(tabName))[0] as HTMLElement;
  await click(tab);
};

/** 顶上那条的「检查更新」（扩展包页签里每张卡也有同名按钮，顶上这条排在最前面）。 */
const barCheck = () => screen.getAllByRole("button", { name: "检查更新" })[0] as HTMLElement;

beforeEach(() => {
  listenMock.mockReset();
  listenMock.mockResolvedValue(() => () => {});
  window.localStorage.removeItem("plugins-center-tab");
});

describe("插件中心 · 更新检查条：哪些页签出", () => {
  it("UB-1 技能页签装了技能、扩展包页签有包 → 顶上出「检查更新」；核心引擎 / MCP / 自定义页签不出", async () => {
    setup({
      plugins: [
        { ...BASE, id: "core-x", display_name: "核心件" },
        { ...BASE, id: "mcp-x", display_name: "MCP 件", has_mcp: true, category: "mcp" },
        { ...BASE, id: "custom-x", display_name: "自定义件", category: "custom" },
          SKILL_A,
        ],
        ledger: LEDGER,
        sources: ["npm:pkg-a@1.0.0"],
      registry: [ledgerEntry("pkg-a", "active")],
    });
    await openTab(/^核心引擎/);
    await screen.findAllByText("核心件");
    expect(screen.queryByRole("button", { name: "检查更新" })).toBeNull();
    for (const name of [/^MCP/, /^自定义与外观/]) {
      await click((await screen.findAllByText(name))[0] as HTMLElement);
      expect(screen.queryByRole("button", { name: "检查更新" })).toBeNull();
    }
    await click((await screen.findAllByText(/^技能/))[0] as HTMLElement);
    // 技能卡上也有自己的「检查更新」（那是单查）；顶上这条排在最前面
    expect(barCheck()).toBeTruthy();
    await click((await screen.findAllByText(/^扩展包/))[0] as HTMLElement);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "检查更新" }).length).toBeGreaterThan(0));
    expect(callsOf("skillhub_check_updates")).toHaveLength(0);
  });

  it("UB-2 技能页签一个技能都没装、扩展包页签没有包 → 不出「检查更新」", async () => {
    setup();
    await openTab(/^技能/);
    await waitFor(() => expect(callsOf("skillhub_installed").length).toBeGreaterThan(0));
    expect(screen.queryByRole("button", { name: "检查更新" })).toBeNull();
    await click((await screen.findAllByText(/^扩展包/))[0] as HTMLElement);
    expect(screen.queryByRole("button", { name: "检查更新" })).toBeNull();
  });
});

describe("插件中心 · 更新检查条：检查更新", () => {
  it("UB-3 技能页签点「检查更新」：发检查命令；检查中按钮不可点；都是最新 → 不出「全部更新」", async () => {
    let finishCheck: (v: unknown) => void = () => {};
    setup({
      plugins: [SKILL_A, SKILL_B],
      ledger: LEDGER,
      onCommand: (cmd) => (cmd === "skillhub_check_updates" ? new Promise((r) => { finishCheck = r; }) : undefined),
    });
    await openTab(/^技能/);
    const check = barCheck();
    // 没点之前不发（卡上自己那颗是另一条命令）
    expect(callsOf("skillhub_check_updates")).toHaveLength(0);
    await click(check);
    await waitFor(() => expect(callsOf("skillhub_check_updates")).toHaveLength(1));
    expect(check).toBeDisabled();
    expect(check.querySelector(".animate-spin")).toBeTruthy();
    await act(async () => {
      finishCheck(SKILL_LATEST);
    });
    await waitFor(() => expect(check).toBeEnabled());
    expect(screen.queryByRole("button", { name: "全部更新" })).toBeNull();
  });

  it("UB-4 检查出有新版 → 出「全部更新」；检查命令报错 → 不弹窗、按钮恢复可点、不出「全部更新」", async () => {
    let fail = false;
    setup({
      plugins: [SKILL_A, SKILL_B],
      ledger: LEDGER,
      onCommand: (cmd) => {
        if (cmd !== "skillhub_check_updates") return undefined;
        return fail ? Promise.reject("skillhub 离线") : Promise.resolve(SKILL_UPDATES);
      },
    });
    await openTab(/^技能/);
    await click(barCheck());
    expect(await screen.findByRole("button", { name: "全部更新" })).toBeTruthy();
    fail = true;
    await click(barCheck());
    await waitFor(() => expect(barCheck()).toBeEnabled());
    expect(screen.queryByRole("button", { name: "全部更新" })).toBeNull();
    expect(document.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull();
  });
});

describe("插件中心 · 更新检查条：全部更新（技能）", () => {
  /** 技能页签：技能甲有新版；点更新后命令挂起，用 finish 放行。 */
  const skillTabWithUpdate = async (updateResult: () => unknown) => {
    let updated = false;
    let finishUpdate: () => void = () => {};
    setup({
      plugins: [SKILL_A, SKILL_B],
      ledger: LEDGER,
      onCommand: (cmd) => {
        if (cmd === "skillhub_check_updates") return Promise.resolve(updated ? SKILL_LATEST : SKILL_UPDATES);
        if (cmd === "skillhub_update") {
          updated = true;
          return new Promise((r) => {
            finishUpdate = () => r(updateResult());
          });
        }
        return undefined;
      },
    });
    await openTab(/^技能/);
    await click(barCheck());
    const all = await screen.findByRole("button", { name: "全部更新" });
    return { all, finish: () => finishUpdate() };
  };

  it("UB-5 点「全部更新」→ 只更新有新版的那个；更新中显示进度、按钮不可点；做完重读技能台账和清单；已是最新 → 「全部更新」收起", async () => {
    const { all, finish } = await skillTabWithUpdate(() => ({ updated: ["skill-a"] }));
    const ledgerBefore = callsOf("skillhub_installed").length;
    const listsBefore = callsOf("plugin_list").length;
    await click(all);
    await waitFor(() => expect(callsOf("skillhub_update")).toHaveLength(1));
    expect(callsOf("skillhub_update")[0][1]).toEqual({ slugs: ["skill-a"] });
    const running = screen.getByRole("button", { name: /更新中/ });
    expect(running.textContent).toContain("更新中 0/1");
    expect(running).toBeDisabled();
    expect(callsOf("skillhub_installed")).toHaveLength(ledgerBefore);
    await act(async () => {
      finish();
    });
    // 页面每 0.8 秒问一次「批量跑完没有」，跑完才重读
    await waitFor(() => expect(callsOf("skillhub_installed").length).toBeGreaterThan(ledgerBefore), { timeout: 5000 });
    await waitFor(() => expect(callsOf("plugin_list").length).toBeGreaterThan(listsBefore));
    await waitFor(() => expect(screen.queryByRole("button", { name: /更新中|全部更新/ })).toBeNull());
  });

  it("UB-6 批量里有失败的：做完弹「更新失败」，列出是哪几项", async () => {
    const { all, finish } = await skillTabWithUpdate(() => ({ failed: [{ name: "skill-a", error: "网络断了" }] }));
    await click(all);
    await waitFor(() => expect(callsOf("skillhub_update")).toHaveLength(1));
    await act(async () => {
      finish();
    });
    const dialog = dialogOf(await screen.findByText("更新失败", {}, { timeout: 5000 }));
    expect(dialog.textContent).toContain("以下项更新失败：skill-a");
  });
});

describe("插件中心 · 更新检查条：全部更新（扩展包）", () => {
  it("UB-7 扩展包页签点「检查更新」发扩展的检查命令；有新版 → 「全部更新」→ 发扩展的更新命令；做完重读实装版本和清单", async () => {
    let updated = false;
    let finishUpdate: () => void = () => {};
    setup({
      sources: ["npm:pkg-a@1.0.0"],
      registry: [ledgerEntry("pkg-a", "active")],
      onCommand: (cmd) => {
        if (cmd === "extension_check_updates") return Promise.resolve(updated ? [] : EXT_UPDATES);
        if (cmd === "extension_update") {
          return new Promise((r) => {
            finishUpdate = () => {
              updated = true;
              r({ updated: ["pkg-a"] });
            };
          });
        }
        return undefined;
      },
    });
    await openTab(/^扩展包/);
    await screen.findByText("pkg-a");
    expect(callsOf("extension_check_updates")).toHaveLength(0);
    const versionsBefore = callsOf("pi_package_installed_versions").length;
    const listsBefore = callsOf("plugin_list").length;
    await click(barCheck());
    await waitFor(() => expect(callsOf("extension_check_updates")).toHaveLength(1));
    expect(callsOf("skillhub_check_updates")).toHaveLength(0);
    const all = await screen.findByRole("button", { name: "全部更新" });
    await click(all);
    await waitFor(() => expect(callsOf("extension_update")).toHaveLength(1));
    expect(callsOf("extension_update")[0][1]).toEqual({ packages: ["pkg-a"] });
    expect(within(screen.getByRole("button", { name: /更新中/ })).getByText(/更新中 0\/1/)).toBeTruthy();
    expect(callsOf("skillhub_update")).toHaveLength(0);
    await act(async () => {
      finishUpdate();
    });
    await waitFor(() => expect(callsOf("pi_package_installed_versions").length).toBeGreaterThan(versionsBefore), { timeout: 5000 });
    await waitFor(() => expect(callsOf("plugin_list").length).toBeGreaterThan(listsBefore));
    await waitFor(() => expect(screen.queryByRole("button", { name: /更新中|全部更新/ })).toBeNull());
  });
});
