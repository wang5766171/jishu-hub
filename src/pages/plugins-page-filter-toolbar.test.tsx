/**
 * v0.10.1 需求1 B4-2（插件中心页面文件拆分）：拆之前先给「筛选工具行」留一组页面级用例。
 * 分类页签（切换 / 计数 / 记住上次）、三组筛选（实现 / 来源 / 形态，单独点和叠加）、
 * 跨分类搜索（单独搜、和筛选叠加、没命中）。后端命令只在边界上替身。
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
  category: "custom",
  form: "none",
};
/** 「自定义与外观」页签里的四件：实现 / 来源 / 形态各不相同。 */
const P = {
  configBuiltin: { ...BASE, id: "p-config-builtin", display_name: "配置内置件", system: true },
  comboCustom: { ...BASE, id: "p-combo-custom", display_name: "混合自建件", has_pi_extension: true, form: "block-renderer" },
  configCustom: { ...BASE, id: "p-config-custom", display_name: "配置自建件", description: "住在侧边栏的面板", form: "sidebar-panel" },
  comboBuiltin: { ...BASE, id: "p-combo-builtin", display_name: "混合内置件", description: "住在侧边栏的面板", has_pi_extension: true, system: true, form: "sidebar-panel" },
};
/** 别的页签里的件。 */
const CORE = { ...BASE, id: "p-core", display_name: "核心件", category: "core", system: true };
const SKILL_BUILTIN = { ...BASE, id: "p-skill-builtin", display_name: "内置技能", category: "skill", has_skill: true, system: true };
const SKILL_CUSTOM = { ...BASE, id: "p-skill-custom", display_name: "自建技能", category: "skill", has_skill: true };
const ALL = [CORE, SKILL_BUILTIN, SKILL_CUSTOM, P.configBuiltin, P.comboCustom, P.configCustom, P.comboBuiltin];

function setup(plugins: unknown[] = ALL) {
  invokeCommand.mockReset();
  invokeCommand.mockImplementation((cmd: string) => {
    switch (cmd) {
      case "plugin_list":
        return Promise.resolve({ plugins, manifest_errors: [] });
      case "mcp_plugin_health":
        return Promise.resolve({ available: false, plugins: [] });
      case "pi_package_installed_versions":
      case "skillhub_installed":
        return Promise.resolve({});
      case "piindex_search":
      case "extension_registry_list":
      case "pi_package_builtin_pins":
      case "pi_package_installed_sources":
      case "plugin_extension_deps":
      case "plugin_confirm_pending":
      case "native_mcp_list":
        return Promise.resolve([]);
      default:
        return Promise.resolve({});
    }
  });
}

const click = async (el: HTMLElement) => {
  await act(async () => {
    fireEvent.click(el);
  });
};
/** 现在页面上画着的插件卡（按 id）。 */
const cardIds = () => [...document.querySelectorAll("[data-plugin-card]")].map((el) => el.getAttribute("data-plugin-card"));
/** 筛选组（按组名找）：「实现」「来源」「形态」。 */
const chipGroup = (label: string) => within(screen.getByText(label, { exact: true }).parentElement as HTMLElement);
/** 分类页签按钮（按角色找：页面上还有别的文字也以「MCP」开头）。 */
const tabButton = (name: RegExp) => screen.getAllByRole("button", { name })[0] as HTMLElement;
const searchBox = () => screen.getByPlaceholderText(/搜索 id/) as HTMLInputElement;
const typeSearch = async (text: string) => {
  await act(async () => {
    fireEvent.change(searchBox(), { target: { value: text } });
  });
};

/** 渲染插件中心，等清单到了（默认停在「核心引擎」页签，那里只有核心件）。 */
const openPage = async () => {
  render(
    <AgentProvider>
      <PluginsPage />
    </AgentProvider>,
  );
  await waitFor(() => expect(cardIds()).toEqual(["p-core"]));
};

beforeEach(() => {
  listenMock.mockReset();
  listenMock.mockResolvedValue(() => () => {});
  window.localStorage.removeItem("plugins-center-tab");
});

describe("插件中心 · 分类页签", () => {
  it("FT-1 每个页签带计数；点「自定义与外观」只剩自定义的件，点「技能」只剩技能", async () => {
    setup();
    await openPage();
    expect(tabButton(/^核心引擎/).textContent).toBe("核心引擎1");
    expect(tabButton(/^技能/).textContent).toBe("技能2");
    expect(tabButton(/^MCP/).textContent).toBe("MCP0");
    expect(tabButton(/^自定义与外观/).textContent).toBe("自定义与外观4");
    await click(tabButton(/^自定义与外观/));
    expect(cardIds().sort()).toEqual(["p-combo-builtin", "p-combo-custom", "p-config-builtin", "p-config-custom"]);
    await click(tabButton(/^技能/));
    expect(cardIds().sort()).toEqual(["p-skill-builtin", "p-skill-custom"]);
  });

  it("FT-2 上次停在哪个页签，重新进来还在那个页签", async () => {
    setup();
    await openPage();
    await click(tabButton(/^技能/));
    cleanup();
    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    await waitFor(() => expect(cardIds().sort()).toEqual(["p-skill-builtin", "p-skill-custom"]));
  });

  it("FT-3 页签里一件都没有：写「暂无插件」（不是搜索没命中的那句话）", async () => {
    setup();
    await openPage();
    await click(tabButton(/^MCP/));
    expect(screen.getByText("暂无插件")).toBeTruthy();
    expect(screen.queryByText("无匹配插件")).toBeNull();
  });
});

describe("插件中心 · 筛选", () => {
  beforeEach(async () => {
    setup();
    await openPage();
    await click(tabButton(/^自定义与外观/));
  });

  it("FT-4 实现筛选：点「配置实现」只剩配置实现的两件；点「全部」四件都回来", async () => {
    await click(chipGroup("实现").getByRole("button", { name: "配置实现" }));
    expect(cardIds().sort()).toEqual(["p-config-builtin", "p-config-custom"]);
    await click(chipGroup("实现").getByRole("button", { name: "全部" }));
    expect(cardIds()).toHaveLength(4);
  });

  it("FT-5 来源筛选：点「内置」只剩系统自带的件", async () => {
    await click(chipGroup("来源").getByRole("button", { name: "内置" }));
    expect(cardIds().sort()).toEqual(["p-combo-builtin", "p-config-builtin"]);
  });

  it("FT-6 形态筛选：点「侧边栏面板」只剩这一形态的件", async () => {
    await click(chipGroup("形态").getByRole("button", { name: "侧边栏面板" }));
    expect(cardIds().sort()).toEqual(["p-combo-builtin", "p-config-custom"]);
  });

  it("FT-7 两组筛选叠加：来源「内置」+ 形态「侧边栏面板」→ 只剩同时满足的那一件", async () => {
    await click(chipGroup("来源").getByRole("button", { name: "内置" }));
    await click(chipGroup("形态").getByRole("button", { name: "侧边栏面板" }));
    expect(cardIds()).toEqual(["p-combo-builtin"]);
  });

  it("FT-8 页签和筛选叠加：技能页签里点来源「内置」→ 只剩内置的技能", async () => {
    await click(chipGroup("来源").getByRole("button", { name: "内置" }));
    await click(tabButton(/^技能/));
    expect(cardIds()).toEqual(["p-skill-builtin"]);
  });
});

describe("插件中心 · 搜索", () => {
  beforeEach(async () => {
    setup();
    await openPage();
  });

  it("FT-9 搜索是跨分类的：在核心引擎页签搜别的页签里的件也出得来；清空后回到当前页签的件", async () => {
    await typeSearch("侧边");
    expect(cardIds().sort()).toEqual(["p-combo-builtin", "p-config-custom"]);
    await typeSearch("");
    expect(cardIds()).toEqual(["p-core"]);
  });

  it("FT-10 按编号也搜得到；搜索和筛选叠加：只剩同时满足的", async () => {
    await typeSearch("p-combo");
    expect(cardIds().sort()).toEqual(["p-combo-builtin", "p-combo-custom"]);
    await click(chipGroup("来源").getByRole("button", { name: "内置" }));
    expect(cardIds()).toEqual(["p-combo-builtin"]);
  });

  it("FT-11 没搜到：写「无匹配插件」", async () => {
    await typeSearch("根本不存在的词");
    expect(screen.getByText("无匹配插件")).toBeTruthy();
    expect(cardIds()).toHaveLength(0);
  });
});
