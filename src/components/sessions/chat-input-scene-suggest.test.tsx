import i18n from "@/i18n";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatInput } from "./chat-input";
import { dismissInstallGuide, peekInstallGuide } from "@/features/equipment/guide-card";
import { peekProjectProfileFocus } from "@/features/equipment/profile-nav";

const invokeCommand = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand,
}));

vi.mock("@/hooks/use-stream-store", () => ({
  streamStore: {
    start: vi.fn(),
    alias: vi.fn(),
    getState: vi.fn(),
    drop: vi.fn(),
  },
  useIsSessionStreaming: () => false,
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

vi.mock("@/lib/dev-log", () => ({
  devLog: vi.fn(),
}));

/** v0.10.1 需求5 S1 / S2：输入框建议条只认「项目标签 + 输入」——对不上一件不出，
 *  没有入门兜底；已装可引用的技能同一规则（默认 3 个，多的收进「更多」）。
 *  配置夹具显式打开（插件推荐默认关闭）。 */
const DEFAULT_CONFIG = {
  enabled: true,
  session_card: true,
  session_limit: 1,
  input_bar: true,
  market_zone: true,
  third_party: true,
};

const PROJECT = "D:\\JishuProjects";

const profileOf = (tags: string[]) => ({
  project_path: PROJECT,
  display_path: PROJECT,
  tags: tags.map((tag, i) => ({ tag, source: "file", at: i + 1 })),
  removed: [],
  updated_at: 1,
});

const CURATED = [
  { id: "task-plan", kind: "agent", title: "流程规划", description: "把任务拆成计划", category: "", scenes: ["programming"], required: false, tags: ["任务拆解"], stars: 5 },
  { id: "session.video-maker", kind: "composed", title: "视频生成助手", description: "视频流水线", category: "", scenes: ["video"], required: false, tags: ["视频生成", "分镜"], stars: 5 },
  { id: "session.tts-helper", kind: "composed", title: "配音助手", description: "生成旁白音频", category: "", scenes: ["video"], required: false, tags: ["配音"], stars: 3 },
  { id: "pi-lens", kind: "pi-package", title: "写后诊断", description: "写完代码自动体检", category: "", scenes: ["programming"], required: false, tags: ["代码检查", "开发"], stars: 4 },
  { id: "session.desktop-notify", kind: "composed", title: "桌面通知", description: "回合完成发系统通知", category: "", scenes: [], required: false, tags: ["桌面通知", "提醒我"], stars: 5 },
];

const tool = (id: string, name: string, category: "cli" | "skill", description = "") => ({
  id,
  display_name: name,
  description,
  usage: "",
  enabled: false,
  injectable: true,
  category,
});

interface FixtureOptions {
  dismissed?: boolean;
  /** 项目的标签（文件识别那一类）；undefined = 「视频」。 */
  projectTags?: string[];
  /** 货架上的第三方件。 */
  tagRows?: Array<{
    ref: string;
    title: string;
    tags: string[];
    stars: number;
    description?: string;
    stars_basis?: string;
    stars_note?: string;
    downloads?: number | null;
    downloads_at?: number | null;
  }>;
  /** 已装可引用的技能与插件。 */
  tools?: ReturnType<typeof tool>[];
}

const fixtures = (opts?: FixtureOptions) => {
  const projectTags = opts?.projectTags === undefined ? ["视频"] : opts.projectTags;
  const tagRows = (opts?.tagRows ?? []).map((row) => ({
    stars_basis: "signals",
    source: "lazy",
    installed_at: null,
    stars_note: "",
    downloads: null,
    downloads_at: null,
    ...row,
  }));
  const tools = opts?.tools ?? [
    // enabled=会话级挂载选中态：建议对象恰是「装了没挂」（enabled=false）
    tool("task-plan", "流程规划", "cli"),
    tool("not-injectable", "扩展件", "cli"),
    tool("pmaster", "产品经理综合技能", "skill"),
  ];
  invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
    switch (cmd) {
      case "session_tool_list":
        return Promise.resolve(tools.map((t) => (t.id === "not-injectable" ? { ...t, injectable: false } : t)));
      case "get_scene_suggest_dismissed":
        return Promise.resolve(opts?.dismissed ?? false);
      case "equip_config_get":
        return Promise.resolve(DEFAULT_CONFIG);
      case "project_profile_get":
        return Promise.resolve(profileOf(projectTags));
      case "equipment_tags_list":
        return Promise.resolve(tagRows);
      case "plugin_list":
        return Promise.resolve({ plugins: [] });
      case "skillhub_installed":
        return Promise.resolve({});
      case "pi_package_installed_sources":
        return Promise.resolve([]);
      case "market_list_curated":
        return Promise.resolve(CURATED);
      case "list_project_files":
        // 草稿里出现 @ 之后输入框会取项目文件做补全；这里用不上。
        return Promise.resolve([]);
      default:
        return Promise.resolve({ agent_id: "codex", session_id: "s1", process_id: 1, ...args });
    }
  });
};

const renderInput = (props = {}) =>
  render(
    <ChatInput
      sessionId={null}
      projectPath={PROJECT}
      agentId="claude-code"
      showSceneSuggest
      {...props}
    />,
  );

const strip = () => document.querySelector("[data-scene-suggest]");
const typeDraft = async (text: string) => {
  const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: text } });
  // 草稿 400ms 防抖之后才重算。
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 550));
  });
};

describe("ChatInput 装备建议条（v0.10.1 需求5：只认项目标签 + 输入）", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  beforeEach(() => {
    invokeCommand.mockReset();
    dismissInstallGuide();
  });

  it("S1-1: 项目标签驱动——只出对得上项目的件；标题写「适合这个项目：…」，点一下跳到项目画像", async () => {
    fixtures();
    const onNav = vi.fn();
    window.addEventListener("jishu:navigate-manage", onNav);
    try {
      renderInput();
      // 项目标签「视频」：视频生成助手对得上；写后诊断、配音助手、桌面通知对不上。
      const stripEl = await waitFor(() => {
        const found = strip();
        if (!found) throw new Error("建议条没有出现");
        return found as HTMLElement;
      });
      expect(stripEl.getAttribute("data-scene-suggest")).toBe("project");
      expect(within(stripEl).getByRole("button", { name: /视频生成助手/ })).toBeInTheDocument();
      for (const absent of ["写后诊断", "配音助手", "桌面通知", "流程规划"]) {
        expect(within(stripEl).queryByRole("button", { name: new RegExp(absent) })).toBeNull();
      }
      // 已装可引用的也按同一规则筛：这几个都对不上「视频」，不出。
      expect(document.querySelector("[data-mount-suggest]")).toBeNull();
      // 标题写依据；点一下 = 跳管理页「插件推荐」+ 记下要选中的项目。
      expect(within(stripEl).getByText("适合这个项目：视频")).toBeInTheDocument();
      fireEvent.click(within(stripEl).getByText("适合这个项目：视频"));
      expect(onNav).toHaveBeenCalledTimes(1);
      expect(onNav.mock.calls[0][0].detail).toEqual({ tab: "recommend" });
      expect(peekProjectProfileFocus()).toBe(PROJECT);
    } finally {
      window.removeEventListener("jishu:navigate-manage", onNav);
    }
  });

  it("S1-2: 输入命中排最前，标题改成「因为你输入了“…”」", async () => {
    fixtures();
    renderInput();
    await waitFor(() => expect(strip()).toBeTruthy());
    // 输入前：桌面通知不在（项目的「视频」对不上它）。
    expect(screen.queryByRole("button", { name: /桌面通知/ })).toBeNull();

    await typeDraft("做完提醒我");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /桌面通知/ })).toBeInTheDocument();
    });
    expect(strip()?.getAttribute("data-scene-suggest")).toBe("input");
    expect(screen.getByText("因为你输入了“提醒我”")).toBeInTheDocument();
    // 输入命中的（2 分）排在项目标签命中的（1 分）前面。
    const titles = [...(strip()?.querySelectorAll("[data-equip-suggest]") ?? [])].map((b) => b.textContent ?? "");
    expect(titles[0]).toContain("桌面通知");
    expect(titles[1]).toContain("视频生成助手");
  });

  it("S1-3（宁缺毋滥）: 没有项目标签、输入也对不上 → 一件不出；有标签但一件都对不上也不出", async () => {
    // 默认空间（没有项目）+ 不输入。
    fixtures({ projectTags: [] });
    const first = renderInput({ projectPath: null });
    await waitFor(() => expect(invokeCommand).toHaveBeenCalledWith("equip_config_get"));
    // 让异步链路走完。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(strip()).toBeNull();
    first.unmount();

    // 项目有标签，但没有任何一件对得上。
    invokeCommand.mockReset();
    fixtures({ projectTags: ["量子计算"] });
    renderInput();
    await waitFor(() => expect(invokeCommand).toHaveBeenCalledWith("project_profile_get", { projectPath: PROJECT }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(strip()).toBeNull();
  });

  it("S1-4: 未装件点击出浮卡 → 安装（via=input-bar）→ 从建议条摘除并出装后引导卡", async () => {
    fixtures();
    renderInput();
    await waitFor(() => expect(strip()).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /视频生成助手/ }));
    await waitFor(() => {
      expect(document.querySelector("[data-equip-popover]")).toBeTruthy();
    });
    const installBtn = [...document.querySelectorAll("[data-equip-popover] button")].find((b) =>
      b.textContent?.includes("安装"),
    )!;
    expect(installBtn).toBeTruthy();
    fireEvent.click(installBtn);
    await waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("market_install", {
        pluginId: "session.video-maker",
        meta: { via: "input-bar", title: "视频生成助手" },
      });
    });
    // 装成后浮卡关闭、该件从建议条摘除
    await waitFor(() => {
      expect(document.querySelector("[data-equip-popover]")).toBeFalsy();
    });
    expect(screen.queryByRole("button", { name: /视频生成助手/ })).not.toBeInTheDocument();
    // v0.10.1 需求5 F1：装完有下文——这一件交给了引导卡的全局出口（卡的宿主挂在应用层）。
    await waitFor(() => expect(peekInstallGuide().map((info) => info.title)).toContain("视频生成助手"));
  });

  it("U1c: 浮卡里的「取消」是描边小按钮、「安装」是主按钮；点「取消」关浮卡、不装（v0.10.1 需求1 A2-3）", async () => {
    fixtures();
    renderInput();
    await waitFor(() => expect(strip()).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /视频生成助手/ }));
    const popover = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-equip-popover]");
      if (!found) throw new Error("浮卡没有出现");
      return found;
    });
    const cancel = within(popover).getByRole("button", { name: "取消" });
    const install = within(popover).getByRole("button", { name: "安装" });
    expect(cancel).toHaveAttribute("data-variant", "outline");
    expect(cancel).toHaveAttribute("data-size", "xs");
    expect(install).toHaveAttribute("data-variant", "default");
    expect(install).toHaveAttribute("data-size", "xs");

    fireEvent.click(cancel);
    await waitFor(() => {
      expect(document.querySelector("[data-equip-popover]")).toBeFalsy();
    });
    expect(invokeCommand).not.toHaveBeenCalledWith("market_install", expect.anything());
  });

  it("S1-5: 建议条胶囊与浮卡不画星形符号——技能市场的件写「下载 N」（万单位），悬停见原始数字", async () => {
    fixtures({
      projectTags: ["电子印章"],
      tagRows: [{
        ref: "skillhub:cic", title: "电子印章互认", tags: ["电子印章"], stars: 3, description: "电子印章互认平台",
        stars_basis: "skillhub-score", stars_note: "85000",
        downloads: 2570628, downloads_at: new Date(2026, 11, 13, 12, 0, 0).getTime(),
      }],
    });
    renderInput();
    const pill = await screen.findByRole("button", { name: /电子印章互认/ });
    expect(pill.textContent).toContain("下载 257.06万");
    expect(pill.textContent).not.toContain("技能市场评分");
    // 星形符号整个建议条都不出现。
    expect(strip()?.textContent).not.toContain("★");
    // 悬停提示：原始数字 + 字段名 + 取值日期（在口径小字那一截上）。
    const basisSpan = pill.querySelector("[data-stars-basis]");
    expect(basisSpan?.getAttribute("title")).toContain("downloads 2570628");
    expect(basisSpan?.getAttribute("title")).toContain("2026-12-13");

    fireEvent.click(pill);
    const popover = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-equip-popover]");
      if (!found) throw new Error("浮卡没有出现");
      return found;
    });
    expect(popover.textContent).not.toContain("★");
    expect(popover.textContent).toContain("下载 257.06万");
  });

  it("U2: 已关闭 / 配置关（总开关·input_bar 链路）不出现", async () => {
    // a) 用户点过 ×
    fixtures({ dismissed: true });
    const { unmount } = renderInput();
    await waitFor(() =>
      expect(invokeCommand).toHaveBeenCalledWith("get_scene_suggest_dismissed"),
    );
    expect(strip()).toBeNull();
    unmount();

    // b) input_bar 链路开关关
    invokeCommand.mockReset();
    fixtures();
    const originalImpl = invokeCommand.getMockImplementation()!;
    invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
      if (cmd === "equip_config_get")
        return Promise.resolve({ ...DEFAULT_CONFIG, input_bar: false });
      return originalImpl(cmd, args);
    });
    renderInput();
    await waitFor(() =>
      expect(invokeCommand).toHaveBeenCalledWith("equip_config_get"),
    );
    expect(strip()).toBeNull();
  });

  it("U2b: 插件推荐默认关闭——读不到配置 / 从没打开过时不出建议条", async () => {
    invokeCommand.mockReset();
    fixtures();
    const base = invokeCommand.getMockImplementation()!;
    // 读不到配置：前端按「关」回退。
    invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
      if (cmd === "equip_config_get") return Promise.reject(new Error("读不到"));
      return base(cmd, args);
    });
    const first = renderInput();
    await waitFor(() => expect(invokeCommand).toHaveBeenCalledWith("equip_config_get"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(strip()).toBeNull();
    first.unmount();

    // 配置读到了、总开关没打开：不出。
    invokeCommand.mockReset();
    fixtures();
    invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
      if (cmd === "equip_config_get") return Promise.resolve({ ...DEFAULT_CONFIG, enabled: false });
      return base(cmd, args);
    });
    renderInput();
    await waitFor(() => expect(invokeCommand).toHaveBeenCalledWith("equip_config_get"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(strip()).toBeNull();
  });

  it("U3: 点 × 持久化关闭标志并立即隐藏", async () => {
    fixtures();
    renderInput();
    await waitFor(() => expect(strip()).toBeTruthy());

    fireEvent.click(screen.getByTitle("不再提示"));
    await waitFor(() => {
      expect(invokeCommand).toHaveBeenCalledWith("set_scene_suggest_dismissed", { value: true });
    });
    expect(strip()).toBeNull();
  });

  it("S2-1: 已装技能同一规则——只列对得上项目标签或输入的，最多 3 个，其余收进「更多 ▾」", async () => {
    const skill = (id: string, name: string) => tool(id, name, "skill");
    fixtures({
      tools: [
        skill("video-cut", "视频剪辑助手"),
        skill("video-sub", "视频字幕助手"),
        skill("video-cover", "视频封面助手"),
        skill("video-bgm", "视频配乐助手"),
        // 和项目、输入都对不上：不出。
        skill("pmaster", "产品经理综合技能"),
      ],
      tagRows: ["video-cut", "video-sub", "video-cover", "video-bgm"].map((slug) => ({
        ref: `skillhub:${slug}`,
        title: slug,
        tags: ["视频"],
        stars: 3,
        description: "视频技能",
      })),
    });
    renderInput();
    await waitFor(() => expect(document.querySelectorAll("[data-mount-suggest]").length).toBe(3));
    const visible = [...document.querySelectorAll("[data-mount-suggest]")].map((el) => el.getAttribute("data-mount-suggest") ?? "");
    expect(visible.some((id) => id.startsWith("video-"))).toBe(true);
    // 和项目、输入都对不上：不出。
    expect(document.querySelector("[data-mount-suggest='pmaster']")).toBeNull();
    // 第四个收在「更多」里（不在条上直接摆着）。
    const more = screen.getByRole("button", { name: /更多/ });
    fireEvent.click(more);
    const listed = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-equip-suggest-more-list]");
      if (!found) throw new Error("「更多」没有展开");
      return found;
    });
    const folded = [...listed.querySelectorAll("[data-mount-suggest-more]")];
    expect(folded).toHaveLength(1);
    const foldedName = folded[0].textContent?.trim() ?? "";
    expect(visible).not.toContain(folded[0].getAttribute("data-mount-suggest-more"));
    fireEvent.click(folded[0]);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toContain(`@[${foldedName}]`);
    // 引用过之后它不再出现在建议里（输入里 @ 过的不出现）→ 只剩 3 个，「更多」收起。
    await typeDraft(`@[${foldedName}]`);
    await waitFor(() => expect(document.querySelector("[data-equip-suggest-more]")).toBeNull());
    expect(document.querySelector("[data-equip-suggest-more-list]")).toBeNull();
    expect([...document.querySelectorAll("[data-mount-suggest]")].some((el) => el.textContent?.includes(foldedName))).toBe(false);
  });

  it("S2-2: 默认空间（没有项目）不输入 → 已装技能胶囊一个都不出", async () => {
    fixtures({
      projectTags: [],
      tools: [tool("video-cut", "视频剪辑助手", "skill"), tool("pmaster", "产品经理综合技能", "skill")],
      tagRows: [{ ref: "skillhub:video-cut", title: "video-cut", tags: ["视频"], stars: 3, description: "视频技能" }],
    });
    renderInput({ projectPath: null });
    await waitFor(() => expect(invokeCommand).toHaveBeenCalledWith("equip_config_get"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(strip()).toBeNull();
  });

  it("C17: 推荐开关关着（默认）时不取项目画像——挂载不白扫一遍项目", async () => {
    invokeCommand.mockReset();
    fixtures();
    const base = invokeCommand.getMockImplementation()!;
    // 总开关没打开（默认状态）：后端取一次画像要扫项目顶层，不该发生。
    invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
      if (cmd === "equip_config_get") return Promise.resolve({ ...DEFAULT_CONFIG, enabled: false });
      return base(cmd, args);
    });
    renderInput();
    await waitFor(() => expect(invokeCommand).toHaveBeenCalledWith("equip_config_get"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
    });
    expect(invokeCommand).not.toHaveBeenCalledWith("project_profile_get", expect.anything());
  });

  it("M1-10: 已装的扩展不进建议条（git 源落盘带 https 前缀也算已装）", async () => {
    invokeCommand.mockReset();
    fixtures({
      projectTags: ["视频生成"],
      tagRows: [
        { ref: "pi:npm:pkg-x", title: "扩展甲", tags: ["视频生成"], stars: 4, description: "视频扩展" },
        { ref: "pi:git:github.com/a/b", title: "扩展乙", tags: ["视频生成"], stars: 4, description: "视频扩展" },
      ],
    });
    const base = invokeCommand.getMockImplementation()!;
    invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
      // 扩展乙已装：落盘的注册串带 https 前缀，和 ref 里的写法不一样
      if (cmd === "pi_package_installed_sources") return Promise.resolve(["git:https://github.com/a/b"]);
      return base(cmd, args);
    });
    renderInput();
    // 同标签、同星级的两件：没装的（扩展甲）在条上，装了的（扩展乙）不在
    await screen.findByRole("button", { name: /扩展甲/ });
    expect(screen.queryByRole("button", { name: /扩展乙/ })).not.toBeInTheDocument();
  });

  /** v0.9.8 评审修复轮 R2（R2-7）：建议条里装一个第三方扩展（标签库行），后端检出
   * 工具撞名——已回滚、实际没装。确认卡用真实组件。 */
  const installPiWithConflict = async (answer: "取消" | "停用并安装") => {
    invokeCommand.mockReset();
    fixtures({
      projectTags: ["视频"],
      tagRows: [{ ref: "pi:npm:pkg-x", title: "扩展甲", tags: ["视频"], stars: 4, description: "视频扩展" }],
    });
    const base = invokeCommand.getMockImplementation()!;
    invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
      if (cmd === "pi_package_install_online") {
        return Promise.resolve({
          status: "conflict",
          conflicts: [
            { tool: "web_search", opponent_source: "npm:pi-web-access@0.32.0", opponent_display: "联网搜索", opponent_builtin: true },
          ],
        });
      }
      if (cmd === "pi_package_install_confirmed") return Promise.resolve({ disabled: [{ opponent_display: "联网搜索" }] });
      return base(cmd, args);
    });
    renderInput();
    fireEvent.click(await screen.findByRole("button", { name: /扩展甲/ }));
    await waitFor(() => expect(document.querySelector("[data-equip-popover]")).toBeTruthy());
    const installBtn = [...document.querySelectorAll("[data-equip-popover] button")].find((b) =>
      b.textContent?.includes("安装"),
    )!;
    await act(async () => {
      fireEvent.click(installBtn);
    });
    const title = await screen.findByText("能力重叠：pkg-x");
    const dialog = title.closest('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("「联网搜索」（工具 web_search）");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: answer }));
    });
  };

  /** 浮卡里点安装，返回浮卡里的报错文字（没有返回 null）。 */
  const installAndGetError = async (beforeClick?: () => void) => {
    fireEvent.click(await screen.findByRole("button", { name: /扩展甲/ }));
    await waitFor(() => expect(document.querySelector("[data-equip-popover]")).toBeTruthy());
    beforeClick?.();
    const installBtn = [...document.querySelectorAll("[data-equip-popover] button")].find((b) =>
      b.textContent?.includes("安装"),
    )!;
    await act(async () => {
      fireEvent.click(installBtn);
    });
    await waitFor(() => expect(document.querySelector("[data-equip-suggest-error]")).toBeTruthy());
    return (document.querySelector("[data-equip-suggest-error]")?.textContent || "").trim();
  };

  it("M2-R3-1（二轮评审 R3 P2-7）: 安装没成——原因显示在浮卡里，浮卡与建议条都留着", async () => {
    invokeCommand.mockReset();
    fixtures({
      projectTags: ["视频"],
      tagRows: [{ ref: "pi:npm:pkg-x", title: "扩展甲", tags: ["视频"], stars: 4, description: "视频扩展" }],
    });
    const base = invokeCommand.getMockImplementation()!;
    // 只让「点安装之后」的那一次读失败——建议条自己算推荐时也要读已装清单，那次是好的
    let failLedger = false;
    invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
      // 执行前读已装清单：后端报错（带机器前缀与括号里的英文原文）
      if (cmd === "plugin_list" && failLedger) return Promise.reject(new Error("[x] 无法读取已装清单（read failed）"));
      return base(cmd, args);
    });
    renderInput();
    // 修前：这里什么都不显示——转圈停了、浮卡原样留着，没有安装调用也没有原因
    const text = await installAndGetError(() => {
      failLedger = true;
    });
    expect(invokeCommand).not.toHaveBeenCalledWith("pi_package_install_online", expect.anything());
    expect(text).toContain("无法读取已安装清单");
    expect(text).not.toContain("[x]");
    expect(text).not.toContain("read failed");
    expect(document.querySelector("[data-equip-popover]")).toBeTruthy();
    expect(screen.getByRole("button", { name: /扩展甲/ })).toBeInTheDocument();
    // 关掉浮卡，原因一并清掉
    await act(async () => {
      fireEvent.click(within(document.querySelector("[data-equip-popover]") as HTMLElement).getByRole("button", { name: "取消" }));
    });
    expect(document.querySelector("[data-equip-suggest-error]")).toBeNull();
    expect(document.querySelector("[data-equip-popover]")).toBeNull();
  });

  it("M2-R3-2（二轮评审 R3 P2-7）: 安装命令自己失败——原因照样显示在浮卡里", async () => {
    invokeCommand.mockReset();
    fixtures({
      projectTags: ["视频"],
      tagRows: [{ ref: "pi:npm:pkg-x", title: "扩展甲", tags: ["视频"], stars: 4, description: "视频扩展" }],
    });
    const base = invokeCommand.getMockImplementation()!;
    invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
      if (cmd === "pi_package_install_online") return Promise.reject(new Error("[install_failed] 安装失败（ECONNRESET）"));
      return base(cmd, args);
    });
    renderInput();
    const text = await installAndGetError();
    expect(text).toBe("安装失败");
    expect(screen.getByRole("button", { name: /扩展甲/ })).toBeInTheDocument();
  });

  it("M2-5: 扩展撞名 → 弹确认卡；取消 → 该件留在建议条（实际没装）", async () => {
    await installPiWithConflict("取消");
    await waitFor(() => expect(screen.queryByText("能力重叠：pkg-x")).toBeNull());
    expect(screen.getByRole("button", { name: /扩展甲/ })).toBeInTheDocument();
    expect(invokeCommand).not.toHaveBeenCalledWith("pi_package_install_confirmed", expect.anything());
  });

  it("M2-6: 扩展撞名 → 确认 → 停用对手并安装，该件摘除", async () => {
    await installPiWithConflict("停用并安装");
    // 确认后的安装带同一份安装链信息（来源 = 建议条），登记时才不会记成手动安装
    expect(invokeCommand).toHaveBeenCalledWith("pi_package_install_confirmed", { source: "npm:pkg-x", meta: { via: "input-bar", title: "扩展甲" } });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /扩展甲/ })).not.toBeInTheDocument();
    });
  });
});
