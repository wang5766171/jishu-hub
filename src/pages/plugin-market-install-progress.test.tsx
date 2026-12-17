/**
 * 需求14 · 核心场景（市场卡端到端，组件级）：
 * 点「安装」→ 一秒内（同一拍）按钮变「安装中」、卡上出进度行；
 * 后端步骤事件到达 → 进度行显示走到哪一步；
 * 落定 → 进度行消失（结果照旧）。
 * 修前（红）：点安装只有小转圈，无「安装中」文案、无进度行。
 */
import i18n from "@/i18n";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { PluginMarketPanel } from "./plugin-market";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand,
}));

// 事件替身：面板挂载即监听目录更新事件；进度事件 handler 也从这里捕获
// （订阅模块级一次性，handler 持久保存）。
const captured = vi.hoisted(() => ({
  handler: null as null | ((event: { payload: Record<string, unknown> }) => void),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((_event: string, handler: (event: { payload: Record<string, unknown> }) => void) => {
    captured.handler = handler;
    return Promise.resolve(() => {});
  }),
}));

vi.mock("@/components/ui/confirm-dialog", () => ({
  useConfirmDialog: () => ({
    confirm: async () => true,
    alert: async () => {},
    dialogNode: null,
  }),
}));

/** 在线目录返回一个未装候选（piindex 条目形状）。 */
const ENTRY = {
  name: "测试扩展",
  description: "测试用扩展",
  category: "扩展",
  npm_package: "test-ext",
  install_command: "pi install npm:test-ext",
  github_url: null,
};

let resolveInstall: ((v: unknown) => void) | null = null;

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  resolveInstall = null;
  invokeCommand.mockReset();
  invokeCommand.mockImplementation((cmd: string) => {
    switch (cmd) {
      case "plugin_list":
        return Promise.resolve({ plugins: [] });
      case "skillhub_installed":
        return Promise.resolve({});
      case "pi_package_installed_sources":
        return Promise.resolve([]);
      case "piindex_search":
        return Promise.resolve([ENTRY]);
      case "pi_package_search":
        return Promise.resolve([]);
      case "pi_package_catalog":
        return Promise.resolve([]);
      case "pi_extension_overrides_list":
        return Promise.resolve([]);
      case "pi_package_install_online":
        // 挂起：锁住「装中」态供断言
        return new Promise((resolve) => {
          resolveInstall = resolve;
        });
      case "market_list_curated":
        return Promise.resolve([]);
      default:
        return Promise.resolve({});
    }
  });
});

describe("插件市场安装进度（需求14 核心场景）", () => {
  it("点「安装」：按钮变「安装中」，卡上出进度行；事件到达显示走到哪一步；落定进度行消失", async () => {
    render(<PluginMarketPanel onChanged={() => {}} />);

    // 切到「扩展生态」页签，等在线卡渲染出来
    fireEvent.click(screen.getByRole("button", { name: "扩展生态" }));
    await screen.findByText("测试扩展");
    const card = [...document.querySelectorAll("[data-market-card]")].find((el) =>
      el.textContent?.includes("测试扩展"),
    );
    expect(card).toBeTruthy();
    const btn = [...(card as HTMLElement).querySelectorAll("button")].find((b) =>
      b.textContent?.includes("安装"),
    );
    expect(btn).toBeTruthy();

    // 修前（红）：点完只有小转圈——按钮文字不变、无进度行。
    fireEvent.click(btn as HTMLElement);
    await waitFor(() => {
      expect(btn as HTMLElement).toBeDisabled();
    });
    expect((btn as HTMLElement).textContent).toContain("安装中");

    // 进度行出现：同一拍「安装中 · 0s」
    const cardNow = [...document.querySelectorAll("[data-market-card]")].find((el) =>
      el.textContent?.includes("安装中"),
    ) as HTMLElement;
    const line = cardNow?.querySelector("[data-install-progress]");
    expect(line).toBeTruthy();
    expect(line!.textContent).toContain("安装中");

    // 后端步骤事件到达：显示走到哪一步（键归一：事件源带版本也对得上）
    captured.handler?.({ payload: { source: "npm:test-ext", stage: "download" } });
    await waitFor(() => {
      expect(line!.textContent).toContain("当前：下载");
    });

    // 落定（装成）：进度行消失，三种结果照旧（这里验「成功」分支不崩）
    resolveInstall?.({ status: "installed" });
    await waitFor(() => {
      expect(
        [...document.querySelectorAll("[data-market-card]")].find((el) =>
          el.textContent?.includes("测试扩展"),
        )?.querySelector("[data-install-progress]"),
      ).toBeNull();
    });
  });
});
