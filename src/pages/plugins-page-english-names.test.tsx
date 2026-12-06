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
