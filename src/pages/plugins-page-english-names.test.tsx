/**
 * 插件中心「核心引擎」卡片在英文界面下的名字与说明（v0.10.1 需求1 A2-3，走查「状态缺失」第 5 条）。
 *
 * 走查：14 张内置卡里 9 张取不到英文——页面拿插件 id 拼翻译键（`sessionPlugins.<id>.name`），
 * 而不少内置件的名字键不在那儿（对话记忆在 memory.*、指挥台的几张在 commandCenter.*），
 * 拼不出来就退回后端给的中文。
 *
 * 这里把注册表里的内置会话插件原样喂给页面（名字和说明给中文——后端清单里就是中文），切到英文逐张读：
 * 名字和说明都不许有汉字。页面级：真的插件中心页 + 后端替身。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { render, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

const listenMock = vi.hoisted(() => vi.fn<(event: string, handler: (e: unknown) => void) => Promise<() => void>>());
listenMock.mockResolvedValue(() => () => {});
vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: Parameters<typeof listenMock>) => listenMock(...args),
}));

import { AgentProvider } from "@/agents";
import { __resetConfigCacheForTest } from "@/features/session-kernel/plugins/config-plane";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { PluginsPage } from "./plugins-page";

const CJK = /[\u3400-\u9fff]/;

/** 注册表里的内置会话插件，写成后端清单那一条的形状。 */
const builtinItems = () =>
  listSessionPlugins()
    .filter((d) => d.source === "builtin")
    .map((d) => ({
      id: d.id,
      display_name: d.displayNameFallback,
      description: d.descriptionFallback ?? null,
      kind: "session" as const,
      version: "0.10.0",
      source_path: null,
      core: true,
      enabled: true,
      has_mcp: false,
      has_panel: false,
      has_skill: false,
      has_pi_extension: false,
      panel: null,
      system: true,
      icon: d.icon ?? null,
      composed: false,
      has_pipeline: false,
      category: "core",
      form: null,
    }));

describe("插件中心 · 核心引擎卡片在英文界面下全是英文", () => {
  beforeAll(async () => {
    const { default: i18n } = await import("@/i18n");
    await i18n.changeLanguage("en");
  });

  beforeEach(() => {
    __resetConfigCacheForTest();
    listenMock.mockReset();
    listenMock.mockResolvedValue(() => () => {});
    window.localStorage.removeItem("plugins-center-tab");
    invokeCommand.mockReset();
    invokeCommand.mockImplementation((cmd: string) => {
      switch (cmd) {
        case "plugin_list":
          return Promise.resolve({ plugins: builtinItems(), manifest_errors: [] });
        case "plugin_config_get_all":
          return Promise.resolve({});
        case "mcp_plugin_health":
          return Promise.resolve({ available: false, plugins: [] });
        default:
          return Promise.resolve(null);
      }
    });
  });

  it("逐张读名字和说明：都不含汉字", async () => {
    const items = builtinItems();
    expect(items.length).toBeGreaterThanOrEqual(10);
    // 前提：喂进去的确实是中文名（不然这条用例是空的）
    expect(items.every((item) => CJK.test(item.display_name))).toBe(true);

    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    await waitFor(() => {
      expect(document.querySelectorAll("[data-plugin-card]").length).toBeGreaterThanOrEqual(items.length);
    });

    const offenders: string[] = [];
    for (const item of items) {
      const card = document.querySelector(`[data-plugin-card="${item.id}"]`);
      if (!card) {
        offenders.push(`${item.id}：核心引擎页签上没有这张卡`);
        continue;
      }
      const name = card.querySelector("span.truncate")?.textContent ?? "";
      const description = card.querySelector(".line-clamp-2")?.textContent ?? "";
      if (name.trim() === "" || CJK.test(name)) offenders.push(`${item.id}：名字「${name}」`);
      if (description.trim() === "" || CJK.test(description)) offenders.push(`${item.id}：说明「${description}」`);
    }
    expect(offenders).toEqual([]);
  });
});

/**
 * v0.10.1 需求1 B4-1：另外 15 张随包卡（内置智能体、随包单文件扩展、核心工具件）的名字和说明
 * 来自后端清单，以前只有中文。现在后端按 id 给描述符挂上 `i18n`，页面按界面语言取。
 * 这里直接读后端那份真实的数据文件喂给页面，它改了测试就跟着变。
 */
describe("插件中心 · 随包卡按界面语言取名字和说明", () => {
  type Lang = { display_name?: string; description?: string };
  const tablePath = path.resolve(__dirname, "../../src-tauri/resources/plugins/first-party-i18n.json");
  const table = () => JSON.parse(readFileSync(tablePath, "utf8")) as Record<string, Record<string, Lang>>;
  /** 清单那一条的形状：名字和说明是中文，另带着 i18n。 */
  const itemsOf = (entries: Array<[string, Record<string, Lang>]>) =>
    entries.map(([id, i18n]) => ({
      id,
      display_name: `中文名·${id}`,
      description: `中文说明·${id}`,
      kind: "tool" as const,
      version: "0.10.1",
      source_path: null,
      core: false,
      enabled: true,
      has_mcp: false,
      has_panel: false,
      has_skill: false,
      has_pi_extension: false,
      panel: null,
      system: true,
      icon: null,
      composed: false,
      has_pipeline: false,
      category: "core",
      form: null,
      i18n,
    }));
  const renderWith = async (items: unknown[]) => {
    __resetConfigCacheForTest();
    listenMock.mockReset();
    listenMock.mockResolvedValue(() => () => {});
    window.localStorage.removeItem("plugins-center-tab");
    invokeCommand.mockReset();
    invokeCommand.mockImplementation((cmd: string) => {
      switch (cmd) {
        case "plugin_list":
          return Promise.resolve({ plugins: items, manifest_errors: [] });
        case "plugin_config_get_all":
          return Promise.resolve({});
        default:
          return Promise.resolve(null);
      }
    });
    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    await waitFor(() => {
      expect(document.querySelectorAll("[data-plugin-card]").length).toBeGreaterThanOrEqual(items.length);
    });
  };
  const read = (id: string) => {
    const card = document.querySelector(`[data-plugin-card="${id}"]`);
    return {
      name: card?.querySelector("span.truncate")?.textContent ?? "",
      description: card?.querySelector(".line-clamp-2")?.textContent ?? "",
    };
  };

  beforeAll(async () => {
    const { default: i18n } = await import("@/i18n");
    await i18n.changeLanguage("en");
  });

  it("表里每件都有英文名字或英文说明（至少一件两样都有）", () => {
    const entries = Object.entries(table());
    // 16 件：内置四家智能体加随包扩展；工作树工具是 v0.10.2 新加的一件
    expect(entries.length).toBe(16);
    for (const [id, langs] of entries) {
      const en = langs.en;
      if (!en?.display_name && !en?.description) throw new Error(`「${id}」既没有英文名字也没有英文说明`);
      for (const text of [en.display_name, en.description]) {
        if (text !== undefined) expect(text.trim().length, `「${id}」的英文是空的`).toBeGreaterThan(0);
      }
    }
    expect(entries.some(([, langs]) => langs.en?.display_name && langs.en?.description)).toBe(true);
  });

  it("英文界面：名字和说明都取表里的英文", async () => {
    const entries = Object.entries(table());
    await renderWith(itemsOf(entries));
    const offenders: string[] = [];
    for (const [id, langs] of entries) {
      const shown = read(id);
      const wantName = langs.en?.display_name ?? `中文名·${id}`;
      const wantDescription = langs.en?.description ?? `中文说明·${id}`;
      if (shown.name !== wantName) offenders.push(`${id}：名字是「${shown.name}」，应为「${wantName}」`);
      if (shown.description !== wantDescription) offenders.push(`${id}：说明是「${shown.description}」，应为「${wantDescription}」`);
    }
    expect(offenders).toEqual([]);
  });

  it("英文界面读下来没有一处汉字（名字没给英文的那几件除外，它们的名字本来就是英文）", async () => {
    const entries = Object.entries(table()).filter(([, langs]) => langs.en?.display_name && langs.en?.description);
    await renderWith(itemsOf(entries));
    for (const [id] of entries) {
      const shown = read(id);
      expect(CJK.test(shown.name), `${id} 的名字「${shown.name}」`).toBe(false);
      expect(CJK.test(shown.description), `${id} 的说明「${shown.description}」`).toBe(false);
    }
  });

  it("中文界面：照旧显示清单原来的字", async () => {
    const { default: i18n } = await import("@/i18n");
    await i18n.changeLanguage("zh");
    try {
      await renderWith(itemsOf(Object.entries(table())));
      const first = read(Object.keys(table())[0]);
      expect(first.name).toBe(`中文名·${Object.keys(table())[0]}`);
      expect(first.description).toBe(`中文说明·${Object.keys(table())[0]}`);
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("表里没有界面这种语言：退回清单原来的字", async () => {
    await renderWith(itemsOf([["sample.plugin", { ja: { display_name: "サンプル", description: "説明" } }]]));
    expect(read("sample.plugin")).toEqual({ name: "中文名·sample.plugin", description: "中文说明·sample.plugin" });
  });
});
