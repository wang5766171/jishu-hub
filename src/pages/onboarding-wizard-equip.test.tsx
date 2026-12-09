/**
 * v0.10.1 需求5 N1 / G2：安装引导步骤③的「开启插件推荐」开关与三组推荐；
 * 步骤④每行的「怎么用」「去配置」。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

import { OnboardingWizard } from "./onboarding-wizard";

interface Curated {
  id: string;
  kind: string;
  title: string;
  description: string;
  scenes: string[];
  required: boolean;
  usage_hint?: string;
}

const CURATED: Curated[] = [
  { id: "scene-plugin", kind: "composed", title: "场景件", description: "d", scenes: ["programming"], required: false, usage_hint: "在会话里说：用场景件做一次" },
  { id: "general-plugin", kind: "composed", title: "通用件", description: "d", scenes: [], required: false, usage_hint: "通用件的用法" },
  // 主题：没指定场景的非必需件，但不算通用件、不进任何推荐面。
  { id: "session.theme-midnight", kind: "composed-theme", title: "午夜蓝主题", description: "d", scenes: [], required: false },
];

const setup = (opts: { config?: Record<string, unknown>; scenes?: string[] | null } = {}) => {
  invokeCommand.mockReset();
  invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
    switch (cmd) {
      case "agent_runtime_status":
        return Promise.resolve({ state: "ready", recorded: "v1", expected: "v1" });
      case "check_environment":
        return Promise.resolve({
          node_installed: true, node_version: "22.19.0", npm_installed: true, npm_version: "10.9.0",
          git_installed: true, git_version: "2.47.0", python_installed: false, python_version: null, runtimes: [],
        });
      case "market_list_curated": {
        // 与真实后端同口径：指定场景时 = 该场景的件 + 通用件（没指定场景的非必需件，主题不算）。
        const scene = args.scene as string | null;
        const generic = (p: Curated) => !p.required && p.scenes.length === 0 && p.kind !== "composed-theme";
        return Promise.resolve(CURATED.filter((p) => !scene || p.scenes.includes(scene) || generic(p)));
      }
      case "market_list_bundles":
        return Promise.resolve([]);
      case "plugin_list":
        return Promise.resolve({ plugins: [] });
      case "skillhub_installed":
        return Promise.resolve({});
      case "pi_package_installed_sources":
        return Promise.resolve([]);
      case "skillhub_list":
        return Promise.resolve({
          entries: [
            { slug: "sk-key", name: "要密钥的技能", description: "需要 API Key 的技能。第二句", version: "1.0.0", requires_api_key: true, publisher_verified: false },
            { slug: "sk-plain", name: "普通技能", description: "普通技能的说明", version: "1.0.0", requires_api_key: false, publisher_verified: false },
          ],
          total: 2, page: 1, page_size: 4,
        });
      case "market_install":
      case "skillhub_install":
        return Promise.resolve("installed");
      case "equip_config_get":
        return Promise.resolve(
          opts.config ?? { enabled: false, session_card: true, session_limit: 1, input_bar: true, market_zone: true, third_party: true },
        );
      case "get_onboarding_scenes":
        return Promise.resolve(opts.scenes === undefined ? null : opts.scenes);
      default:
        return Promise.resolve({});
    }
  });
};

const click = async (el: Element) => {
  await act(async () => {
    fireEvent.click(el);
  });
};
const next = () => click(screen.getByText("下一步"));

/** 选中「编程」场景（卡上可能回填着上一条用例选的：点一下看「下一步」可不可点）。 */
const pickScene = async () => {
  const card = await screen.findByText("编程");
  await click(card);
  if ((screen.getByText("下一步") as HTMLButtonElement).disabled) await click(card);
};

const toRecommendStep = async () => {
  cleanup();
  render(<OnboardingWizard onComplete={() => {}} />);
  const proceed = await screen.findByRole("button", { name: "下一步" });
  await waitFor(() => expect(proceed).toBeEnabled());
  await click(proceed);
  await pickScene();
  await next();
  await screen.findByText("按需配齐插件");
};

const row = (title: string) => screen.getByText(title).closest("label") as HTMLElement;
const boxOf = (title: string) => row(title).querySelector("input[type=checkbox]") as HTMLInputElement;
const callsOf = (cmd: string) => invokeCommand.mock.calls.filter(([c]) => c === cmd);

describe("安装引导 · 插件推荐开关与三组推荐（v0.10.1 需求5）", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("N1/G2-1 步骤③：开关默认关并带一句说明；三组都在；场景件默认勾、通用件可选不勾、主题不进推荐", async () => {
    setup();
    await toRecommendStep();
    // 开关：默认关（插件推荐默认关闭），旁边写明打开后会发生什么。
    const sw = await screen.findByRole("switch", { name: "开启插件推荐" });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(document.querySelector("[data-onboarding-equip-switch]")?.textContent).toContain("按当前项目的类型推荐相关插件");
    // 三组。
    expect(document.querySelector('[data-onboarding-group="scene"]')?.textContent).toContain("场景件");
    expect(document.querySelector('[data-onboarding-group="general"]')?.textContent).toContain("通用插件（可选）");
    expect(document.querySelector('[data-onboarding-group="general"]')?.textContent).toContain("通用件");
    expect(screen.getByText("技能")).toBeInTheDocument();
    // 场景件默认勾；通用件默认不勾；主题哪一组都不在。
    expect(boxOf("场景件").checked).toBe(true);
    expect(boxOf("通用件").checked).toBe(false);
    expect(screen.queryByText("午夜蓝主题")).toBeNull();
  });

  it("N1 打开开关：写进同一份配置；读不到配置按关显示", async () => {
    setup();
    await toRecommendStep();
    const sw = await screen.findByRole("switch", { name: "开启插件推荐" });
    await click(sw);
    await waitFor(() =>
      expect(callsOf("equip_config_set")).toEqual([["equip_config_set", { enabled: true, sessionCard: null, sessionLimit: null, inputBar: null, marketZone: null, thirdParty: null }]]),
    );
    expect(sw.getAttribute("aria-checked")).toBe("true");
    cleanup();

    // 配置读不到：按关显示，开关仍可点（读失败不挡打开）。
    invokeCommand.mockReset();
    setup();
    const base = invokeCommand.getMockImplementation()!;
    invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) =>
      cmd === "equip_config_get" ? Promise.reject(new Error("读不到")) : base(cmd, args),
    );
    await toRecommendStep();
    const sw2 = await screen.findByRole("switch", { name: "开启插件推荐" });
    expect(sw2.getAttribute("aria-checked")).toBe("false");
  });

  it("G1 重开向导时场景卡回填上次选的场景", async () => {
    setup({ scenes: ["office", "video"] });
    cleanup();
    render(<OnboardingWizard onComplete={() => {}} />);
    const proceed = await screen.findByRole("button", { name: "下一步" });
    await waitFor(() => expect(proceed).toBeEnabled());
    await click(proceed);
    // 不点任何卡：上次的两个场景已经回填，「下一步」可点。
    await waitFor(() => expect((screen.getByText("下一步") as HTMLButtonElement).disabled).toBe(false));
  });

  it("G2-2 步骤④：装完的行有「怎么用」；要 API Key 的行有「去配置」；来源记 onboarding；装完出汇总卡", async () => {
    setup();
    await toRecommendStep();
    // 默认勾着场景件与两个技能 → 下一步进安装步。
    await next();
    const start = screen.getByRole("button", { name: "开始使用" });
    await waitFor(() => expect(start).toBeEnabled());
    // 安装来源：onboarding（此前缺省记成手动）。
    expect(callsOf("market_install")).toEqual([["market_install", { pluginId: "scene-plugin", meta: { via: "onboarding", title: "场景件" } }]]);
    expect(callsOf("skillhub_install").some(([, args]) => (args as { slug: string }).slug === "sk-key")).toBe(true);
    expect(callsOf("skillhub_install").every(([, args]) => (args as { meta: { via: string } }).meta.via === "onboarding")).toBe(true);
    // 每行「怎么用」。
    expect(row("场景件").querySelector("[data-row-usage]")?.textContent).toContain("用场景件做一次");
    expect(row("要密钥的技能").querySelector("[data-row-usage]")?.textContent).toContain("使用「需要 API Key 的技能」完成对应任务");
    // 只有要密钥的那一行有「去配置」。
    const goConfig = document.querySelectorAll("[data-row-go-config]");
    expect(goConfig).toHaveLength(1);
    expect(row("要密钥的技能").contains(goConfig[0])).toBe(true);
    // 汇总引导卡交给了全局出口（宿主在应用层）。
    const { peekInstallGuide, dismissInstallGuide, takePendingNavigateConfig } = await import("@/features/equipment/guide-card");
    expect(peekInstallGuide().map((info) => info.title).sort()).toEqual(["场景件", "普通技能", "要密钥的技能"].sort());
    // 点「去配置」：引导页里主界面还没挂上——记成一次待办，进入主界面后由应用层取走并跳转。
    await click(goConfig[0]);
    expect(takePendingNavigateConfig()).toBe(true);
    dismissInstallGuide();
  });
});
