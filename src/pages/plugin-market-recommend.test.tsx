/**
 * v0.10.1 需求5 M1 / G1 / H1 / H2 / H3：插件市场的「为你推荐」、入门套装卡排序、
 * 通用件标签、按标签搜索、见过即入库。
 */
import i18n from "@/i18n";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { PluginMarketPanel } from "./plugin-market";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

const listenMock = vi.hoisted(() => vi.fn<(event: string, handler: (e: unknown) => void) => Promise<() => void>>());
listenMock.mockResolvedValue(() => () => {});
vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: Parameters<typeof listenMock>) => listenMock(...args),
}));

const CURATED = [
  { id: "item-a", kind: "agent", title: "件甲", description: "d", category: "c", scenes: ["programming"], required: false, tags: ["代码检查"], stars: 5 },
  { id: "item-b", kind: "agent", title: "件乙", description: "d", category: "c", scenes: ["office"], required: false, tags: ["会议纪要"], stars: 4 },
  { id: "session.desktop-notify", kind: "composed", title: "桌面通知", description: "回合完成发系统通知", category: "session", scenes: [], required: false, tags: ["提醒我"], stars: 5 },
  { id: "session.theme-midnight", kind: "composed-theme", title: "午夜蓝主题", description: "官方示范主题", category: "theme", scenes: [], required: false, tags: ["深色主题"], stars: 5 },
];

interface Options {
  /** 最近活跃项目（编码名）；null = 没有项目。 */
  lastProject?: string | null;
  /** 它的画像。 */
  profileTags?: string[];
  workspaceScene?: { scene: string; basis: string[] } | null;
  enabled?: boolean;
  installed?: string[];
  bundles?: unknown[];
  myScenes?: string[] | null;
}

const setup = (opts: Options = {}) => {
  invokeCommand.mockReset();
  const lastProject = opts.lastProject === undefined ? "enc-project" : opts.lastProject;
  const tags = opts.profileTags ?? [];
  invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
    switch (cmd) {
      case "plugin_list":
        return Promise.resolve({ plugins: (opts.installed ?? []).map((id) => ({ id, enabled: true })) });
      case "market_list_curated":
        return Promise.resolve(args.scene ? CURATED.filter((c) => c.scenes.includes(String(args.scene))) : CURATED);
      case "market_list_bundles":
        return Promise.resolve(opts.bundles ?? []);
      case "skillhub_installed":
        return Promise.resolve({});
      case "pi_package_catalog":
      case "pi_package_installed_sources":
      case "piindex_search":
        return Promise.resolve([]);
      case "skillhub_list":
        return Promise.resolve({ skills: [], total: 0 });
      case "skillhub_detail":
        return Promise.resolve({
          slug: String(args.slug), name: "技能甲", description: "技能甲的说明", category: "c",
          downloads: 2570628, score: 1200, sub_categories: ["代码生成", "Bug 修复"],
          version: "1.0.0", requires_api_key: false, publisher_verified: false, publisher_name: "p",
        });
      case "equip_config_get":
        return Promise.resolve({
          enabled: opts.enabled ?? true, session_card: true, session_limit: 1,
          input_bar: true, market_zone: true, third_party: true,
        });
      case "equipment_tags_list":
        return Promise.resolve([]);
      case "load_last_project":
        return Promise.resolve(lastProject);
      case "project_profile_get":
        return Promise.resolve({
          project_path: "D:/p", display_path: "D:/p", updated_at: 1, removed: [],
          tags: tags.map((tag, i) => ({ tag, source: "file", at: i })),
        });
      case "workspace_scene":
        return Promise.resolve(opts.workspaceScene === undefined ? null : opts.workspaceScene);
      case "get_onboarding_scenes":
        return Promise.resolve(opts.myScenes === undefined ? null : opts.myScenes);
      default:
        return Promise.resolve({});
    }
  });
};

const dynamicCard = () => document.querySelector('[data-bundle-card="dynamic"]') as HTMLElement | null;
const tabButton = (name: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name) as HTMLButtonElement;
const bundleTitles = () =>
  [...document.querySelectorAll("[data-bundle-card]")].filter((el) => el.getAttribute("data-bundle-card") !== "dynamic").map((el) => el.textContent ?? "");

describe("市场「为你推荐」与套装卡（v0.10.1 需求5）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  beforeEach(() => {
    listenMock.mockReset();
    listenMock.mockResolvedValue(() => () => {});
  });

  it("M1-1 项目标签命中 1 件就出；卡上写对上的标签", async () => {
    setup({ profileTags: ["代码检查"] });
    render(<PluginMarketPanel />);
    const card = await waitFor(() => {
      const el = dynamicCard();
      if (!el) throw new Error("推荐卡未渲染");
      return el;
    });
    expect(card.getAttribute("data-bundle-basis")).toBe("project");
    expect(card.textContent).toContain("适合这个项目：代码检查");
    expect(card.textContent).toContain("1");
    // 主题不进任何推荐面（即便它的标签…）：只有对上的那一件。
    expect(card.textContent).not.toContain("午夜蓝主题");
  });

  it("M1-2 项目标签一件都对不上 → 按场景回落（该场景的官方件）；场景也没有 → 不出", async () => {
    setup({ profileTags: ["量子计算"], workspaceScene: { scene: "office", basis: ["会议纪要.docx"] } });
    const first = render(<PluginMarketPanel />);
    const card = await waitFor(() => {
      const el = dynamicCard();
      if (!el) throw new Error("推荐卡未渲染");
      return el;
    });
    expect(card.getAttribute("data-bundle-basis")).toBe("scene");
    expect(card.textContent).toContain("按场景：办公");
    // 弹层里是该场景的官方件里没装的。
    await act(async () => {
      fireEvent.click(card);
    });
    await waitFor(() => expect(document.querySelector("[data-bundle-dialog]")?.textContent).toContain("件乙"));
    first.unmount();

    // 没有项目：不出（宁缺毋滥的那一半——自动推荐面不套硬条件，但也没有依据就不出）。
    setup({ lastProject: null, workspaceScene: null });
    render(<PluginMarketPanel />);
    await waitFor(() => expect(invokeCommand).toHaveBeenCalledWith("equip_config_get"));
    // 让异步链路走完。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(dynamicCard()).toBeNull();
  });

  it("M1-3 推荐开关关着 → 不出「为你推荐」（入门套装卡是市场内容，照常显示）", async () => {
    setup({ enabled: false, profileTags: ["代码检查"], bundles: [{ id: "b1", scene: "programming", title: "套装甲", description: "甲", items: [{ ref: "curated:item-a", required: true }] }] });
    render(<PluginMarketPanel />);
    await screen.findByText("套装甲");
    expect(dynamicCard()).toBeNull();
  });

  it("M1-4 入门套装卡：我的场景排前；装齐的标「已装齐」排后", async () => {
    setup({
      myScenes: ["office"],
      installed: ["item-a"],
      bundles: [
        { id: "b-prog", scene: "programming", title: "编程套装", description: "甲", items: [{ ref: "curated:item-a", required: true }] },
        { id: "b-office", scene: "office", title: "办公套装", description: "乙", items: [{ ref: "curated:item-b", required: true }] },
      ],
    });
    render(<PluginMarketPanel />);
    await waitFor(() => expect(bundleTitles().length).toBe(2));
    const titles = bundleTitles();
    expect(titles[0]).toContain("办公套装");
    expect(titles[0]).not.toContain("已装齐");
    // 编程套装的两件…这里一件已装：装齐了 → 标出并排后。
    expect(titles[1]).toContain("编程套装");
    expect(titles[1]).toContain("已装齐");
    expect([...document.querySelectorAll("[data-bundle-card]")][1].hasAttribute("data-bundle-complete")).toBe(true);
  });

  it("H2 通用件标「通用」、主题不标；H1 搜索按标签命中", async () => {
    setup({ lastProject: null });
    render(<PluginMarketPanel />);
    const notify = (await screen.findByText("桌面通知")).closest("[data-market-card]") as HTMLElement;
    expect(notify.querySelector("[data-market-general]")?.textContent).toBe("通用");
    const theme = (await screen.findByText("午夜蓝主题")).closest("[data-market-card]") as HTMLElement;
    expect(theme.querySelector("[data-market-general]")).toBeNull();

    // 说出口的话（标签）搜得到：精选页签的搜索框。
    const search = screen.getByPlaceholderText("搜索…");
    await act(async () => {
      fireEvent.change(search, { target: { value: "提醒我" } });
    });
    await waitFor(() => expect(screen.queryByText("件甲")).toBeNull());
    expect(screen.getByText("桌面通知")).toBeInTheDocument();
  });

  it("H3 打开技能详情即入货架（equip_note_seen）：标签传市场真实分类、下载量如实入库", async () => {
    setup({ lastProject: null });
    const base = invokeCommand.getMockImplementation()!;
    invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
      if (cmd === "skillhub_list") {
        return Promise.resolve({
          entries: [{
            slug: "slug-x", name: "技能甲", description: "技能甲的说明", category: "c",
            downloads: 2570628, score: 1200, sub_categories: ["代码生成", "Bug 修复"],
            version: "1.0.0", requires_api_key: false, publisher_verified: false, publisher_name: "p",
          }],
          total: 1, page: 1, page_size: 20,
        });
      }
      return base(cmd, args);
    });
    render(<PluginMarketPanel />);
    await act(async () => {
      fireEvent.click(tabButton("技能市场"));
    });
    const card = await screen.findByText("技能甲");
    // 技能卡上显示的是下载量（万单位），不显示排序分，也没有星形符号。
    const cardText = (card.closest("[data-market-card]")?.textContent ?? "");
    expect(cardText).toContain("下载 257.06万");
    expect(cardText).not.toContain("1200");
    expect(cardText).not.toContain("★");
    // 技能卡上的「详情」按钮（图标钮，读屏名字是「详情」）。
    const detailButton = screen.getByRole("button", { name: "详情" });
    await act(async () => {
      fireEvent.click(detailButton);
    });
    await waitFor(() =>
      expect(invokeCommand).toHaveBeenCalledWith(
        "equip_note_seen",
        expect.objectContaining({
          ref: "skillhub:slug-x", title: "技能甲", description: "技能甲的说明",
          tags: ["代码生成", "Bug 修复"], downloads: 2570628,
          starsBasis: "skillhub-score", starsNote: "1200",
        }),
      ),
    );
  });
});
