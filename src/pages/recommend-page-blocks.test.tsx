/**
 * v0.10.1 需求5：管理 → 插件推荐 页——默认关闭的说明（N1）、项目画像可看可改（P3）、
 * 我的场景（G1）、最近安装来源（F3）。
 */
import i18n from "@/i18n";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

import { RecommendPage } from "./recommend-page";
import { requestProjectProfileFocus, takeProjectProfileFocus } from "@/features/equipment/profile-nav";

const tag = (name: string, source: string) => ({ tag: name, source, at: 1 });

/** 内存里的一份画像：增删直接改它，模拟后端。 */
const store = {
  profile: {
    project_path: "D:\\a",
    display_path: "D:\\a",
    tags: [tag("rust", "file"), tag("记账工具", "agent"), tag("自定义", "manual")],
    removed: ["旧标签"],
    updated_at: 1,
  },
  scenes: ["office"] as string[],
};

const setup = (opts: { enabled?: boolean; origins?: unknown[] } = {}) => {
  invokeCommand.mockReset();
  store.profile = {
    project_path: "D:\\a",
    display_path: "D:\\a",
    tags: [tag("rust", "file"), tag("记账工具", "agent"), tag("自定义", "manual")],
    removed: ["旧标签"],
    updated_at: 1,
  };
  store.scenes = ["office"];
  invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
    switch (cmd) {
      case "equip_config_get":
        return Promise.resolve({
          enabled: opts.enabled ?? false, session_card: true, session_limit: 1, input_bar: true, market_zone: true, third_party: true,
        });
      case "equip_recommended_clear":
      case "set_scene_suggest_dismissed":
        return Promise.resolve(null);
      case "project_profile_list":
        return Promise.resolve([
          { project_path: "D:\\a", display_path: "D:\\a", tags: store.profile.tags, updated_at: 1 },
          { project_path: "D:\\b", display_path: "D:\\b", tags: [tag("python", "file")], updated_at: 2 },
        ]);
      case "project_profile_get":
        return Promise.resolve(args.projectPath === "D:\\b" ? { ...store.profile, project_path: "D:\\b", display_path: "D:\\b", tags: [tag("python", "file")], removed: [] } : { ...store.profile });
      case "project_profile_remove_tag":
        store.profile.tags = store.profile.tags.filter((t) => t.tag !== args.tag);
        if (!store.profile.removed.includes(String(args.tag))) store.profile.removed.push(String(args.tag));
        return Promise.resolve({ ...store.profile });
      case "project_profile_add_tag": {
        const name = String(args.tag).trim().toLowerCase();
        store.profile.removed = store.profile.removed.filter((t) => t !== name);
        if (!store.profile.tags.some((t) => t.tag === name)) store.profile.tags.push(tag(name, "manual"));
        return Promise.resolve({ ...store.profile });
      }
      case "get_onboarding_scenes":
        return Promise.resolve([...store.scenes]);
      case "set_onboarding_scenes":
        store.scenes = args.scenes as string[];
        return Promise.resolve(null);
      case "equip_origins_list":
        return Promise.resolve(opts.origins ?? [
          { ref: "curated:pi-lens", via: "recommend-card", at: 1700000000000 },
          { ref: "skillhub:demo", via: "input-bar", at: 1700000000001 },
          { ref: "skillhub:manual-one", via: "manual", at: 1700000000002 },
        ]);
      case "equipment_tags_list":
        return Promise.resolve([
          { ref: "skillhub:demo", title: "演示技能", tags: [], stars: 3, stars_basis: "signals", source: "lazy", installed_at: null, description: "", stars_note: "" },
        ]);
      case "market_list_curated":
        return Promise.resolve([{ id: "pi-lens", title: "写后诊断" }]);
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
const callsOf = (cmd: string) => invokeCommand.mock.calls.filter(([c]) => c === cmd);

describe("插件推荐页（v0.10.1 需求5）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  beforeEach(() => {
    // 模块级的「待跳转项目」跨用例留着：每条用例开头清掉。
    takeProjectProfileFocus();
  });

  it("N1 从没打开过：总开关是关的，旁边有一句话说明", async () => {
    setup();
    render(<RecommendPage />);
    const sw = await screen.findByRole("switch", { name: "插件推荐" });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(document.body.textContent).toContain("按当前项目的类型推荐相关插件");
  });

  it("P3 项目画像：选项目、标签按来源标出；删一个智能体标签、加一个、已移除的能恢复", async () => {
    setup();
    render(<RecommendPage />);
    const block = await waitFor(() => {
      const el = document.querySelector("[data-project-profile]") as HTMLElement | null;
      if (!el?.querySelector("[data-profile-tag]")) throw new Error("画像还没出来");
      return el;
    });
    expect(within(block).getByText("rust").closest("[data-profile-tag]")?.getAttribute("data-profile-source")).toBe("file");
    expect(within(block).getByText("记账工具").closest("[data-profile-tag]")?.textContent).toContain("智能体");
    expect(within(block).getByText("自定义").closest("[data-profile-tag]")?.textContent).toContain("手工");
    expect(within(block).getByText("文件识别")).toBeInTheDocument();
    // 已移除的标签列着，点了加回来。
    expect(within(block).getByText("已移除（不再当依据）：")).toBeInTheDocument();

    // 删掉智能体标签。
    await click(within(block).getByTitle("移除标签 记账工具"));
    await waitFor(() => expect(callsOf("project_profile_remove_tag")).toEqual([["project_profile_remove_tag", { projectPath: "D:\\a", tag: "记账工具" }]]));
    await waitFor(() => expect(document.querySelector('[data-profile-tag="记账工具"]')).toBeNull());
    expect(store.profile.removed).toContain("记账工具");

    // 加一个。
    const input = document.querySelector("[data-project-profile-input]") as HTMLInputElement;
    await act(async () => {
      fireEvent.change(input, { target: { value: " 视频剪辑 " } });
    });
    await click(within(document.querySelector("[data-project-profile]") as HTMLElement).getByText("添加"));
    await waitFor(() => expect(callsOf("project_profile_add_tag")).toEqual([["project_profile_add_tag", { projectPath: "D:\\a", tag: "视频剪辑" }]]));
    await waitFor(() => expect(document.querySelector('[data-profile-tag="视频剪辑"]')?.textContent).toContain("手工"));

    // 恢复一个已移除的。
    await click(screen.getByText("旧标签"));
    await waitFor(() => expect(callsOf("project_profile_add_tag")).toHaveLength(2));
    expect(callsOf("project_profile_add_tag")[1][1]).toEqual({ projectPath: "D:\\a", tag: "旧标签" });
  });

  it("P3 从建议条跳过来：选中要看的那个项目", async () => {
    setup();
    requestProjectProfileFocus("D:\\b");
    render(<RecommendPage projects={[{ path: "D:\\c", name: "c", encoded_name: "c", session_count: 0, last_active: null, has_claude_md: false, initialized: true }]} />);
    await waitFor(() => expect(callsOf("project_profile_get")).toContainEqual(["project_profile_get", { projectPath: "D:\\b" }]));
    expect((document.querySelector("[data-project-profile-picker]") as HTMLSelectElement).value).toBe("D:\\b");
    expect(document.querySelector('[data-profile-tag="python"]')).toBeTruthy();
    // 跳转请求取走即清。
    const { peekProjectProfileFocus } = await import("@/features/equipment/profile-nav");
    expect(peekProjectProfileFocus()).toBeNull();
  });

  it("G1 我的场景：读出上次的、点一下切换并写回", async () => {
    setup();
    render(<RecommendPage />);
    const office = await waitFor(() => {
      const el = document.querySelector("[data-my-scene='office']") as HTMLElement | null;
      if (!el) throw new Error("还没出来");
      return el;
    });
    expect(office.getAttribute("aria-pressed")).toBe("true");
    const video = document.querySelector("[data-my-scene='video']") as HTMLElement;
    expect(video.getAttribute("aria-pressed")).toBe("false");
    await click(video);
    await waitFor(() =>
      expect(callsOf("set_onboarding_scenes")).toEqual([["set_onboarding_scenes", { scenes: ["office", "video"] }]]),
    );
    await waitFor(() => expect(document.querySelector("[data-my-scene='video']")?.getAttribute("aria-pressed")).toBe("true"));
  });

  it("F3 最近安装来源：每件从哪来（只读）", async () => {
    setup();
    render(<RecommendPage />);
    const block = await waitFor(() => {
      const el = document.querySelector("[data-equip-origins]") as HTMLElement | null;
      if (!el?.querySelector("[data-equip-origin]")) throw new Error("还没出来");
      return el;
    });
    const rows = [...block.querySelectorAll("[data-equip-origin]")];
    expect(rows.map((r) => r.getAttribute("data-equip-origin"))).toEqual(["recommend-card", "input-bar", "manual"]);
    expect(block.textContent).toContain("写后诊断");
    expect(block.textContent).toContain("演示技能");
    expect(block.textContent).toContain("会话推荐卡");
    expect(block.textContent).toContain("输入框建议条");
    expect(block.textContent).toContain("手动安装");
    // 来源台账里没有的 ref：去掉前缀当名字。
    expect(block.textContent).toContain("manual-one");
  });

  it("F3 没有安装记录：写明", async () => {
    setup({ origins: [] });
    render(<RecommendPage />);
    expect(await screen.findByText("还没有安装记录")).toBeInTheDocument();
  });
});
