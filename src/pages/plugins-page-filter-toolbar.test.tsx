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

/**
 * v0.10.1 需求1 D9 丙（第 2 条）：已装扩展清单还没读到的那一会儿，扩展包页签不像「一个扩展包都没装」。
 * 清单那一轮读取里最慢的是「读实装版本」（要跑 npm），读到之前页签计数是 0、卡片区落「暂无插件」。
 */
describe("插件中心 · 已装扩展清单还没读到（D9 丙）", () => {
  // 需求27 批次03：读取期画卡片骨架（data-ext-list-loading），不再写「正在读取已安装的扩展…」文字
  const extLoadingSkeleton = () => document.querySelectorAll("[data-ext-list-loading] [data-skeleton-cards]").length;

  /** 让「读实装版本」先不回来（清单那一轮要等它）；放行之后再来的一轮直接回来。 */
  function holdVersions(sources: string[]) {
    const base = invokeCommand.getMockImplementation()!;
    let open = false;
    let gates: Array<(v: Record<string, string>) => void> = [];
    invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
      if (cmd === "pi_package_installed_versions") {
        return open ? Promise.resolve({}) : new Promise<Record<string, string>>((resolve) => gates.push(resolve));
      }
      if (cmd === "pi_package_installed_sources") return Promise.resolve(sources);
      return base(cmd, args);
    });
    return {
      /** 下一轮重新挡住（模拟「之前读到过、这一轮还在读」）。 */
      arm: () => { open = false; gates = []; },
      release: async () => {
        open = true;
        await act(async () => { gates.splice(0).forEach((resolve) => resolve({})); });
      },
    };
  }
  /** 渲染插件中心，等插件清单那一轮到了（核心引擎页签的卡画出来）；这时已装扩展清单那一轮还挡着。 */
  const openPageWhileHeld = async () => {
    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    await waitFor(() => expect(cardIds()).toEqual(["p-core"]));
  };

  it("FT-12 清单还没读到：扩展包页签的计数写「–」不写 0；卡片区画骨架不下「暂无插件」的结论；读到之后是数量和卡片", async () => {
    setup();
    const held = holdVersions(["npm:pkg-x@1.0.0", "npm:pkg-y@2.0.0"]);
    await openPageWhileHeld();
    // 修前：计数是 0，像是在说「一个扩展包都没装」
    expect(tabButton(/^扩展包/).textContent).toBe("扩展包–");
    expect(tabButton(/^核心引擎/).textContent).toBe("核心引擎1");
    await click(tabButton(/^扩展包/));
    // 修前：卡片区落「暂无插件」
    expect(screen.queryByText("暂无插件")).toBeNull();
    expect(extLoadingSkeleton()).toBeGreaterThan(0);
    await held.release();
    await waitFor(() => expect(tabButton(/^扩展包/).textContent).toBe("扩展包2"));
    expect(document.querySelector("[data-ext-list-loading]")).toBeNull();
    await screen.findByText("pkg-x");
    expect(screen.getByText("pkg-y")).toBeTruthy();
  });

  it("FT-13 读完了、确实一个都没装：计数是 0，卡片区写「暂无插件」——「还没读到（骨架）」和「确实没有」分得开", async () => {
    setup();
    const held = holdVersions([]);
    await openPageWhileHeld();
    expect(tabButton(/^扩展包/).textContent).toBe("扩展包–");
    await click(tabButton(/^扩展包/));
    expect(extLoadingSkeleton()).toBeGreaterThan(0);
    // 骨架在的时候不下「暂无插件」的结论（变异对照查出来漏了这一句）
    expect(screen.queryByText("暂无插件")).toBeNull();
    await held.release();
    await waitFor(() => expect(tabButton(/^扩展包/).textContent).toBe("扩展包0"));
    expect(document.querySelector("[data-ext-list-loading]")).toBeNull();
    expect(screen.getByText("暂无插件")).toBeTruthy();
  });

  it("FT-14 之前读到过、这一轮重读还没回来：页签计数和卡片都是上一次的，不闪回「–」和骨架", async () => {
    setup();
    const held = holdVersions(["npm:pkg-x@1.0.0", "npm:pkg-y@2.0.0"]);
    await openPageWhileHeld();
    await held.release();
    await waitFor(() => expect(tabButton(/^扩展包/).textContent).toBe("扩展包2"));
    await click(tabButton(/^扩展包/));
    await screen.findByText("pkg-x");
    // 插件变更事件触发重读，这一轮先不回来
    held.arm();
    await waitFor(() => expect(listenMock.mock.calls.some(([event]) => event === "plugins-changed")).toBe(true));
    const onChanged = listenMock.mock.calls.find(([event]) => event === "plugins-changed")![1];
    await act(async () => {
      onChanged({});
    });
    expect(tabButton(/^扩展包/).textContent).toBe("扩展包2");
    expect(document.querySelector("[data-ext-list-loading]")).toBeNull();
    expect(screen.getByText("pkg-x")).toBeTruthy();
    await held.release();
    await waitFor(() => expect(tabButton(/^扩展包/).textContent).toBe("扩展包2"));
  });

  it("FT-15 插件清单本身还没读到（进页面那一下）：卡片区写「正在读取插件清单…」，不写「暂无插件」", async () => {
    setup();
    const base = invokeCommand.getMockImplementation()!;
    let release!: () => void;
    invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) =>
      cmd === "plugin_list"
        ? new Promise((resolve) => {
            release = () => resolve({ plugins: ALL, manifest_errors: [] });
          })
        : base(cmd, args),
    );
    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    // 修前：清单没到的时候卡片区落「暂无插件」；需求27 批次03 起画卡片骨架（data-plugin-list-loading）
    await waitFor(() => expect(document.querySelectorAll("[data-plugin-list-loading] [data-skeleton-cards]").length).toBeGreaterThan(0));
    expect(screen.queryByText("暂无插件")).toBeNull();
    // 别的页签也一样：清单没到，计数是「–」不是 0（扩展包页签也还没读到，同样「–」）
    for (const re of [/^核心引擎/, /^技能/, /^MCP/, /^扩展包/, /^自定义与外观/]) expect(tabButton(re).textContent).toMatch(/–$/);
    // 停到「扩展包」页签时（这一页自己那份「还没读到」的出场条件是成立的）只有清单骨架这一份：
    // 不叠扩展清单骨架，也不下「暂无插件」的结论（变异对照查出来：只停在核心引擎页签量不到这一条）
    await click(tabButton(/^扩展包/));
    expect(document.querySelectorAll("[data-plugin-list-loading] [data-skeleton-cards]").length).toBeGreaterThan(0);
    expect(document.querySelectorAll("[data-ext-list-loading]")).toHaveLength(0);
    expect(screen.queryByText("暂无插件")).toBeNull();
    await act(async () => {
      release();
    });
    await waitFor(() => expect(document.querySelector("[data-plugin-list-loading]")).toBeNull());
  });
});

/**
 * v0.10.1 评审 P2-1：`plugin_list` 读失败时页面一直写「正在读取插件清单…」——失败只打了日志，页面永远像在读。
 * 读不到就是不知道：说出来、给重试（和已装扩展清单读不到的那条提示同一个做法）；页签计数不写 0、也不下「暂无插件」的结论。
 */
describe("插件中心 · 插件清单读失败", () => {
  const UNREADABLE = "插件清单读取失败";

  /** 让 plugin_list 失败；之后把它换回正常（模拟点了重试以后这一轮读成功了）。 */
  function failList() {
    const base = invokeCommand.getMockImplementation()!;
    let failing = true;
    invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
      if (cmd === "plugin_list") return failing ? Promise.reject("后端没起来") : base(cmd, args);
      return base(cmd, args);
    });
    return () => {
      failing = false;
    };
  }

  it("FL-1 读失败：不再一直写「正在读取」；说出来并给「重试」；页签计数是「–」，不写「暂无插件」", async () => {
    setup();
    failList();
    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    // 修前：卡片区一直是「正在读取插件清单…」
    const retry = await screen.findByRole("button", { name: "重试" });
    expect(screen.getByRole("alert")).toHaveTextContent(UNREADABLE);
    expect(screen.queryByText("正在读取插件清单…")).toBeNull();
    expect(screen.queryByText("暂无插件")).toBeNull();
    for (const re of [/^核心引擎/, /^技能/, /^MCP/, /^自定义与外观/]) expect(tabButton(re).textContent).toMatch(/–$/);
    expect(cardIds()).toHaveLength(0);
    expect(retry).toBeInTheDocument();
  });

  it("FL-2 点「重试」重新读：读着的那一会儿回到「正在读取」，读到以后是卡片，提示消失", async () => {
    setup();
    const recover = failList();
    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    await screen.findByRole("button", { name: "重试" });
    recover();
    const callsBefore = invokeCommand.mock.calls.filter(([cmd]) => cmd === "plugin_list").length;
    await click(screen.getByRole("button", { name: "重试" }));
    expect(invokeCommand.mock.calls.filter(([cmd]) => cmd === "plugin_list").length).toBe(callsBefore + 1);
    await waitFor(() => expect(cardIds()).toEqual(["p-core"]));
    expect(screen.queryByText(UNREADABLE)).toBeNull();
    expect(screen.queryByText("正在读取插件清单…")).toBeNull();
  });

  it("FL-3 之前读到过、这一轮重读失败：卡片留着上一次读到的，同时说出这一轮没读到", async () => {
    setup();
    await openPage();
    failList();
    // 插件变更事件触发重读，这一轮失败
    await waitFor(() => expect(listenMock.mock.calls.some(([event]) => event === "plugins-changed")).toBe(true));
    const onChanged = listenMock.mock.calls.find(([event]) => event === "plugins-changed")![1];
    await act(async () => {
      onChanged({});
    });
    await screen.findByRole("alert");
    expect(screen.getByRole("alert")).toHaveTextContent(UNREADABLE);
    expect(cardIds()).toEqual(["p-core"]);
    expect(screen.queryByText("正在读取插件清单…")).toBeNull();
  });
});

/**
 * v0.10.1 评审 P2-17（E53 → E96 / E106）：选中态统一成中性的——A1 第二步有意留下的主色选中态，留给各个面重刷时处理，
 * 插件中心这一面没处理。页签（单选）用中性的选中底；筛选片（单选、带描边）用「选中底 + 最强一档描边」。
 */
describe("插件中心 · 选中态", () => {
  it("FT-16 当前页签是中性的选中底，不是主色实底；没选中的页签没有选中底", async () => {
    setup();
    await openPage();
    const active = tabButton(/^核心引擎/);
    expect(active).toHaveClass("bg-active");
    expect(active.className).not.toMatch(/\bbg-primary\b/);
    const inactive = tabButton(/^技能/);
    expect(inactive).not.toHaveClass("bg-active");
  });

  it("FT-17 选中的筛选片是中性选中底 + 最强一档描边，不是主色淡底 + 主色描边", async () => {
    setup();
    await openPage();
    await click(tabButton(/^自定义与外观/));
    const builtin = chipGroup("来源").getByRole("button", { name: "内置" });
    await click(builtin);
    expect(builtin).toHaveClass("bg-active", "border-l4", "text-foreground");
    expect(builtin.className).not.toMatch(/\bbg-primary\/10\b|\bborder-primary\/60\b/);
    // 没选中的那一片
    const custom = chipGroup("来源").getByRole("button", { name: "自建" });
    expect(custom).not.toHaveClass("bg-active");
    expect(custom.className).not.toMatch(/\bbg-primary\/10\b/);
  });
});
