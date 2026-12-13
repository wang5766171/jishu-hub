/**
 * v0.9.8 评审修复轮 R2：会话推荐卡——已装件不进卡（三源同一判定）、安装结果如实
 * 落行（扩展撞名弹确认卡）、安装中不出安装按钮。
 * 对应 M-用例清单 M1-9 / M2-7 / M2-8 / M3-5。确认卡用真实组件。
 */
import i18n from "@/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EquipRecommendCard, EquipSessionContext } from "./equip-recommend-card";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

const CURATED = [
  { id: "video-maker", kind: "composed", title: "视频生成助手", description: "d", required: false, tags: ["视频生成"], stars: 5 },
  { id: "task-plan", kind: "agent", title: "流程规划", description: "d", required: false, tags: ["任务拆解"], stars: 5 },
  { id: "item-a", kind: "agent", title: "件甲", description: "d", required: false, tags: ["任务拆解"], stars: 4 },
  { id: "item-b", kind: "agent", title: "件乙", description: "d", required: false, tags: ["流程规划"], stars: 4 },
];

/** 后端检出工具撞名时的返回：已回滚、实际没装，等用户决断。 */
const CONFLICT = {
  status: "conflict",
  conflicts: [
    { tool: "web_search", opponent_source: "npm:pi-web-access@0.32.0", opponent_display: "联网搜索", opponent_builtin: true },
  ],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** 后端替身：三份已装台账 + 推荐卡装载用到的命令；onCommand 优先。 */
function setup(opts: {
  installed?: { plugins?: string[]; skills?: string[]; pi?: string[] };
  onCommand?: (cmd: string, args: Record<string, unknown>) => unknown;
}) {
  invokeCommand.mockReset();
  invokeCommand.mockImplementation((cmd: string, args: Record<string, unknown>) => {
    const custom = opts.onCommand?.(cmd, args);
    if (custom !== undefined) return custom instanceof Promise ? custom : Promise.resolve(custom);
    switch (cmd) {
      case "equip_config_get":
        return Promise.resolve({
          enabled: true, session_card: true, session_limit: 1,
          input_bar: true, market_zone: true, third_party: true,
        });
      case "equip_recommended_count":
        return Promise.resolve(0);
      case "equip_recommended_list":
        return Promise.resolve([]);
      case "market_list_curated":
        return Promise.resolve(CURATED);
      case "equipment_tags_list":
        return Promise.resolve([]);
      case "plugin_list":
        return Promise.resolve({ plugins: (opts.installed?.plugins ?? []).map((id) => ({ id })) });
      case "skillhub_installed":
        return Promise.resolve(Object.fromEntries((opts.installed?.skills ?? []).map((s) => [s, "1.0.0"])));
      case "pi_package_installed_sources":
        return Promise.resolve(opts.installed?.pi ?? []);
      case "pi_package_install_confirmed":
        return Promise.resolve({ disabled: [{ opponent_display: "联网搜索" }] });
      default:
        return Promise.resolve("ok");
    }
  });
}

const renderCard = (items: Array<{ ref: string; reason?: string }>) =>
  render(
    <EquipSessionContext.Provider value="session-1">
      <EquipRecommendCard payload={{ items: items.map((i) => ({ ref: i.ref, reason: i.reason ?? "" })) }} />
    </EquipSessionContext.Provider>,
  );

const card = () => document.querySelector('[data-equip-recommend="card"]') as HTMLElement | null;
const cardButton = (name: string) =>
  [...(card()?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.includes(name));
const rowOf = (title: string) =>
  [...(card()?.querySelectorAll("label") ?? [])].find((l) => l.textContent?.includes(title)) as HTMLLabelElement;
const callsOf = (cmd: string) => invokeCommand.mock.calls.filter(([c]) => c === cmd);

describe("会话推荐卡 · 已装件不进卡", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });

  it("M1-9 已装的件不进卡（精选 / 技能 / 扩展三源同一判定）", async () => {
    setup({
      installed: {
        plugins: ["video-maker"],
        skills: ["tts"],
        // 注册串的三种落盘形态：带版本的 npm 源、不带版本的 scoped 包、带 https 前缀的 git 源
        pi: ["npm:pkg-x@1.0.0", "npm:@scope/pkg-z", "git:https://github.com/a/b"],
      },
    });
    renderCard([
      { ref: "curated:video-maker", reason: "r" },
      { ref: "skillhub:tts", reason: "r" },
      { ref: "pi:npm:pkg-x", reason: "r" },
      { ref: "pi:npm:@scope/pkg-z", reason: "r" },
      { ref: "pi:git:github.com/a/b", reason: "r" },
      { ref: "curated:task-plan", reason: "r" },
    ]);
    await waitFor(() => expect(card()).toBeTruthy());
    expect(card()!.textContent).toContain("流程规划");
    expect(card()!.textContent).not.toContain("视频生成助手");
    expect(card()!.textContent).not.toContain("tts");
    expect(card()!.textContent).not.toContain("pkg-x");
    expect(card()!.textContent).not.toContain("@scope/pkg-z");
    expect(card()!.textContent).not.toContain("github.com/a/b");
  });
});

describe("会话推荐卡 · 安装结果如实落行", () => {
  beforeEach(() => {
    invokeCommand.mockReset();
  });

  it("M2-7 扩展撞名 → 弹确认卡；取消 → 该件未安装、不算成功", async () => {
    setup({ onCommand: (cmd) => (cmd === "pi_package_install_online" ? CONFLICT : undefined) });
    renderCard([{ ref: "pi:npm:pkg-x", reason: "r" }]);
    await waitFor(() => expect(card()).toBeTruthy());
    await act(async () => {
      fireEvent.click(cardButton("安装选中项")!);
    });
    const title = await screen.findByText("能力重叠：pkg-x");
    const dialog = title.closest('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("「联网搜索」（工具 web_search）");
    // 等用户决断期间：行标「需确认」
    expect(card()!.textContent).toContain("需确认");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    });
    await waitFor(() => expect(card()!.textContent).toContain("安装完成：成功 0 项、失败 0 项、未安装 1 项"));
    expect(callsOf("pi_package_install_confirmed")).toHaveLength(0);
    expect(rowOf("pkg-x").textContent).toContain("未安装");
  });

  it("M2-8 扩展撞名 → 确认 → 停用对手并安装", async () => {
    setup({ onCommand: (cmd) => (cmd === "pi_package_install_online" ? CONFLICT : undefined) });
    renderCard([{ ref: "pi:npm:pkg-x", reason: "r" }]);
    await waitFor(() => expect(card()).toBeTruthy());
    await act(async () => {
      fireEvent.click(cardButton("安装选中项")!);
    });
    const title = await screen.findByText("能力重叠：pkg-x");
    const dialog = title.closest('[role="dialog"]') as HTMLElement;
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "停用并安装" }));
    });
    await waitFor(() => expect(card()!.textContent).toContain("安装完成：成功 1 项、失败 0 项"));
    expect(callsOf("pi_package_install_confirmed")).toEqual([["pi_package_install_confirmed", { source: "npm:pkg-x", meta: { via: "recommend-card", title: "npm:pkg-x", tags: [] } }]]);
    expect(card()!.textContent).not.toContain("未安装");
  });

  it("M3-5 安装中不出安装按钮（只有「取消剩余项」）", async () => {
    const slow = deferred<string>();
    setup({
      onCommand: (cmd, args) =>
        cmd === "market_install" && (args as { pluginId: string }).pluginId === "item-a" ? slow.promise : undefined,
    });
    renderCard([{ ref: "curated:item-a" }, { ref: "curated:item-b" }]);
    await waitFor(() => expect(cardButton("安装选中项")).toBeTruthy());
    await act(async () => {
      fireEvent.click(cardButton("安装选中项")!);
    });
    await waitFor(() => expect(callsOf("market_install")).toHaveLength(1));
    // 安装进行中：点了会对同一批件并行再装一轮——安装入口不出现
    expect(cardButton("取消剩余项")).toBeTruthy();
    expect(cardButton("安装选中项")).toBeUndefined();
    await act(async () => {
      slow.resolve("installed");
    });
    await waitFor(() => expect(card()!.textContent).toContain("安装完成：成功 2 项、失败 0 项"));
    expect(callsOf("market_install")).toHaveLength(2);
  });

  // 二轮评审 R3（P2-15）：行上的失败原因是执行器落行时清洗好的——推荐卡不改，
  // 这里守住展开出来的是给用户看的文字。
  it("P2-15-U4 推荐卡展开的原因是清洗后的文字（不带机器前缀、Error: 与括号里的英文原文）", async () => {
    setup({
      onCommand: (cmd) =>
        cmd === "pi_package_install_online" ? Promise.reject("[install_failed] 安装失败（npm ERR! network）") : undefined,
    });
    renderCard([{ ref: "pi:npm:pkg-x", reason: "r" }]);
    await waitFor(() => expect(cardButton("安装选中项")).toBeTruthy());
    await act(async () => {
      fireEvent.click(cardButton("安装选中项")!);
    });
    await waitFor(() => expect(cardButton("安装失败，查看原因")).toBeTruthy());
    await act(async () => {
      fireEvent.click(cardButton("安装失败，查看原因")!);
    });
    // 修前：卡上是「[install_failed] 安装失败（npm ERR! network）」原文
    const reason = rowOf("pkg-x").querySelector(".break-all")?.textContent ?? "";
    expect(reason).toBe("安装失败");
  });
});

/** v0.10.1 需求5 F1 / H3：装完出汇总引导卡（与其他入口同一个出口）；条目旁标口径小字。 */
describe("会话推荐卡 · 装完有下文与口径小字（v0.10.1 需求5）", () => {
  beforeEach(() => {
    invokeCommand.mockReset();
  });

  const SHELF_ROW = {
    ref: "skillhub:skill-b", title: "技能乙", tags: ["视频"], stars: 4,
    stars_basis: "skillhub-score", source: "lazy", installed_at: null, description: "技能乙的说明", stars_note: "1234.5",
    downloads: null, downloads_at: null,
  };

  it("F1 装成的几件出一张汇总引导卡；撞名取消的不算", async () => {
    const { peekInstallGuide, dismissInstallGuide } = await import("@/features/equipment/guide-card");
    // 全局出口是模块级的：上面 M2-8 装成的那件还留在卡上，先清掉。
    dismissInstallGuide();
    setup({ onCommand: (cmd) => (cmd === "equipment_tags_list" ? [SHELF_ROW] : undefined) });
    renderCard([
      { ref: "curated:item-a", reason: "r" },
      { ref: "skillhub:skill-b", reason: "r" },
    ]);
    await waitFor(() => expect(card()).toBeTruthy());
    // H3：官方件标「官方」；第三方件（旧行没有下载量）只写「技能市场」，不显示评分。
    expect(rowOf("件甲").textContent).toContain("官方");
    expect(rowOf("技能乙").textContent).toContain("技能市场");
    expect(rowOf("技能乙").textContent).not.toContain("技能市场评分");
    expect(rowOf("技能乙").textContent).not.toContain("1234.5");
    expect(card()?.textContent).not.toContain("★");
    await act(async () => {
      fireEvent.click(cardButton("安装选中项")!);
    });
    await waitFor(() => expect(card()?.textContent).toContain("安装完成：成功 2 项"));
    expect(peekInstallGuide().map((info) => [info.title, info.kind])).toEqual([
      ["件甲", "plugin"],
      ["技能乙", "skill"],
    ]);
    expect(peekInstallGuide()[1].description).toBe("技能乙的说明");
    dismissInstallGuide();

    // 撞名后取消：一件都没装成，不出卡。
    dismissInstallGuide();
    cleanup();
    invokeCommand.mockReset();
    setup({ onCommand: (cmd) => (cmd === "pi_package_install_online" ? CONFLICT : undefined) });
    renderCard([{ ref: "pi:npm:pkg-x", reason: "r" }]);
    await waitFor(() => expect(card()).toBeTruthy());
    await act(async () => {
      fireEvent.click(cardButton("安装选中项")!);
    });
    const title = await screen.findByText("能力重叠：pkg-x");
    const dialog = title.closest('[role="dialog"]') as HTMLElement;
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    });
    await waitFor(() => expect(card()?.textContent).toContain("未安装 1 项"));
    expect(peekInstallGuide()).toEqual([]);
  });
});

/** 同一张卡再画一遍（这一轮结束会话重读、切走再回来、重开应用都会再画）：不算新推。
 *  真机上抓到过：主智能体这一轮一结束，卡就变成一行「本次会话已推荐过插件」——被它自己第一次画时记下的那一笔挡掉了。 */
describe("会话推荐卡 · 同一张卡再画一遍", () => {
  beforeAll(async () => {
    await i18n.changeLanguage("zh");
  });
  // 这几条按「页面上有没有卡、有没有提示」判：上一条留下的节点先清掉。
  beforeEach(() => {
    cleanup();
    invokeCommand.mockReset();
  });

  const limited = () => document.querySelector('[data-equip-recommend="limited"]') as HTMLElement | null;
  const block = [{ ref: "curated:task-plan", reason: "r" }, { ref: "curated:item-a", reason: "r" }];

  it("第一次画：记一笔；再画一遍：卡还在，不再记、不查次数", async () => {
    // 后端替身带一点状态：记了以后「已推清单」里才有。
    const recorded: string[] = [];
    setup({
      onCommand: (cmd, args) => {
        if (cmd === "equip_recommended_list") return [...recorded];
        if (cmd === "equip_recommended_count") return recorded.length ? 1 : 0;
        if (cmd === "equip_recommended_add") {
          recorded.push(...(args.refs as string[]));
          return "ok";
        }
        return undefined;
      },
    });
    const first = renderCard(block);
    await waitFor(() => expect(card()).toBeTruthy());
    expect(card()!.textContent).toContain("流程规划");
    expect(card()!.textContent).toContain("件甲");
    expect(limited()).toBeNull();
    expect(callsOf("equip_recommended_add")).toHaveLength(1);
    expect(callsOf("equip_recommended_add")[0][1]).toEqual({ sessionId: "session-1", refs: ["curated:task-plan", "curated:item-a"] });
    expect(callsOf("equip_recommended_count")).toHaveLength(1);

    // 卸掉重画，和这一轮结束会话重读以后一样。
    first.unmount();
    renderCard(block);
    await waitFor(() => expect(card()).toBeTruthy());
    expect(card()!.textContent).toContain("流程规划");
    expect(card()!.textContent).toContain("件甲");
    expect(limited()).toBeNull();
    expect(callsOf("equip_recommended_add")).toHaveLength(1);
    expect(callsOf("equip_recommended_count")).toHaveLength(1);
  });

  it("再画一遍的时候，已经装上的那件不进卡；全装上了就什么都不画", async () => {
    const drawn = (cmd: string) =>
      cmd === "equip_recommended_list" ? ["curated:task-plan", "curated:item-a"] : cmd === "equip_recommended_count" ? 1 : undefined;
    setup({ installed: { plugins: ["item-a"] }, onCommand: drawn });
    const view = renderCard(block);
    await waitFor(() => expect(card()).toBeTruthy());
    expect(card()!.textContent).toContain("流程规划");
    expect(card()!.textContent).not.toContain("件甲");
    expect(callsOf("equip_recommended_add")).toHaveLength(0);

    view.unmount();
    setup({ installed: { plugins: ["task-plan", "item-a"] }, onCommand: drawn });
    renderCard(block);
    await waitFor(() => expect(callsOf("equipment_tags_list").length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(card()).toBeNull();
    expect(limited()).toBeNull();
  });

  it("别的块不算再画：到了上限出「已推荐过」的提示，没到上限只留没推过的那件", async () => {
    const listed = (count: number) => (cmd: string) =>
      cmd === "equip_recommended_list" ? ["curated:task-plan"] : cmd === "equip_recommended_count" ? count : undefined;
    setup({ onCommand: listed(1) });
    const first = renderCard(block);
    await waitFor(() => expect(limited()?.textContent).toContain("本次会话已推荐过"));
    expect(card()).toBeNull();
    expect(callsOf("equip_recommended_add")).toHaveLength(0);

    first.unmount();
    setup({ onCommand: listed(0) });
    renderCard(block);
    await waitFor(() => expect(card()).toBeTruthy());
    expect(card()!.textContent).toContain("件甲");
    expect(card()!.textContent).not.toContain("流程规划");
    expect(limited()).toBeNull();
  });
});
