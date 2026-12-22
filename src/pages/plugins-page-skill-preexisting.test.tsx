/**
 * 插件中心技能卡上的「副本是你自己放的」提示（v0.10.3 需求22 确认90）。
 *
 * 归属登记 v2 里「启用前就在」的副本分布（skill_preexisting_copies）按
 * `<pid>` / `<pid>__<name>` 前缀对号到插件卡：有记录的卡露一行「这个技能在
 * N 处的副本是你自己放的，禁用插件后还在」（分布明细在悬停提示里）；
 * 没记录的卡不露。英文界面下同一行是英文（验收 10）。页面级：真的插件
 * 中心页 + 后端替身，切到技能页签读卡。
 */
import { render, screen } from "@testing-library/react";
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
import { PluginsPage } from "./plugins-page";

const CJK = /[\u3400-\u9fff]/;

/** 后端清单里一条目录形式技能插件的形状（kind = tool + has_skill）。 */
const skillPlugin = () => ({
  id: "p9",
  display_name: "演示技能包",
  description: "目录形式源的技能插件",
  kind: "tool" as const,
  version: "1.0.0",
  source_path: null,
  core: false,
  enabled: true,
  has_mcp: false,
  has_panel: false,
  has_skill: true,
  has_pi_extension: false,
  panel: null,
  system: false,
  icon: null,
  composed: false,
  has_pipeline: false,
  category: "skill",
  form: null,
});

describe("插件中心 · 技能卡「副本是你自己放的」提示", () => {
  beforeAll(async () => {
    const { default: i18n } = await import("@/i18n");
    await i18n.changeLanguage("zh-CN");
  });

  beforeEach(() => {
    __resetConfigCacheForTest();
    listenMock.mockReset();
    listenMock.mockResolvedValue(() => () => {});
    window.localStorage.setItem("plugins-center-tab", "skill");
    invokeCommand.mockReset();
    invokeCommand.mockImplementation((cmd: string) => {
      switch (cmd) {
        case "plugin_list":
          return Promise.resolve({ plugins: [skillPlugin()], manifest_errors: [] });
        case "skill_preexisting_copies":
          return Promise.resolve([{ dir_name: "p9__demo", agents: ["claude-code", "codex"] }]);
        case "plugin_config_get_all":
          return Promise.resolve({});
        case "mcp_plugin_health":
          return Promise.resolve({ available: false, plugins: [] });
        default:
          return Promise.resolve(null);
      }
    });
  });

  it("有 preexisting 记录的技能卡露提示，按 agent 去重计数", async () => {
    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    const hint = await screen.findByText(
      "这个技能在 2 处的副本是你自己放的，禁用插件后还在",
      {},
      { timeout: 5000 },
    );
    expect(hint).not.toBeNull();
    // 悬停提示带分布明细（agent 列表）。
    expect(hint.getAttribute("title")).toContain("claude-code");
    expect(hint.getAttribute("data-skill-preexisting")).toBe("p9");
  });

  it("没有记录的技能卡不露提示", async () => {
    invokeCommand.mockImplementation((cmd: string) => {
      if (cmd === "skill_preexisting_copies") return Promise.resolve([]);
      if (cmd === "plugin_list") {
        return Promise.resolve({ plugins: [skillPlugin()], manifest_errors: [] });
      }
      if (cmd === "plugin_config_get_all") return Promise.resolve({});
      if (cmd === "mcp_plugin_health") return Promise.resolve({ available: false, plugins: [] });
      return Promise.resolve(null);
    });
    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    // 卡本体先到（说明清单读完了），提示行不出现。
    await screen.findByText("演示技能包", {}, { timeout: 5000 });
    expect(screen.queryByText(/副本是你自己放的/)).toBeNull();
  });

  it("英文界面下同一行是英文（验收 10）", async () => {
    const { default: i18n } = await import("@/i18n");
    await i18n.changeLanguage("en");
    render(
      <AgentProvider>
        <PluginsPage />
      </AgentProvider>,
    );
    const hint = await screen.findByText(
      "Copies of this skill in 2 place(s) were put there by you — they stay when the plugin is disabled",
      {},
      { timeout: 5000 },
    );
    expect(hint).not.toBeNull();
    expect(CJK.test(hint.textContent ?? "")).toBe(false);
    await i18n.changeLanguage("zh-CN");
  });
});
