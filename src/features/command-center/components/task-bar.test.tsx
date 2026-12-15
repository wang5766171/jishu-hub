/**
 * 标题栏任务条上的「指挥台设置」入口（v0.10.0 一页纸批注第 5 条；v0.10.1 需求1 把入口收到这里）：
 * 进了指挥台就一直在——没选任务、停在哪个页签都在；点了直达插件中心「任务指挥台」卡的设置。
 * 左栏里和看板右上角都不再放这一枚（标题栏左区有一枚系统「设置」，挨着的齿轮分不清各管什么）。
 */
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import { takePendingPluginCenterTarget } from "@/lib/plugin-center-nav";
import { resetCenterViewForTests, setViewMode } from "../command-center-view";
import { CommandTaskBar } from "./task-bar";

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});
afterEach(() => {
  cleanup();
  resetCenterViewForTests();
});

describe("任务条上的指挥台设置入口", () => {
  const settingsButton = () => document.querySelector("[data-board-settings-button]") as HTMLButtonElement | null;

  it("没选任务时也在；停在「会话」页签、切回「看板」也都在", () => {
    render(<CommandTaskBar />);
    expect(document.querySelector("[data-task-bar]")?.getAttribute("data-task-bar")).toBe("none");
    expect(settingsButton()).not.toBeNull();
    expect(settingsButton()!.getAttribute("title")).toBe("指挥台设置");
    expect(settingsButton()!.getAttribute("aria-label")).toBe("指挥台设置");
    for (const mode of ["chat", "board"] as const) {
      act(() => setViewMode(mode));
      expect(settingsButton(), mode).not.toBeNull();
      expect(document.querySelector(`[data-view-mode="${mode}"]`)?.getAttribute("aria-selected"), mode).toBe("true");
    }
  });

  it("和「看板 / 会话」切换在同一个框里、排在切换后面；它不是页签", () => {
    render(<CommandTaskBar />);
    const button = settingsButton()!;
    const box = button.parentElement as HTMLElement;
    const tabs = box.querySelector("[role='tablist']") as HTMLElement;
    expect(tabs).not.toBeNull();
    expect(within(tabs).getAllByRole("tab")).toHaveLength(2);
    expect(tabs.querySelectorAll("[data-board-settings-button]")).toHaveLength(0);
    // 同一个框里，按钮在页签后面
    expect(button.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(button.getAttribute("role")).toBeNull();
    // 整个框不让拖窗口（页签和这枚按钮都在里面）
    expect((box.style as unknown as { WebkitAppRegion?: string }).WebkitAppRegion).toBe("no-drag");
  });

  it("点了直达插件中心「任务指挥台」卡的设置", () => {
    render(<CommandTaskBar />);
    const navigated: string[] = [];
    const onManage = () => navigated.push("manage");
    const onOpen = (e: Event) => navigated.push((e as CustomEvent<{ id: string }>).detail.id);
    window.addEventListener("jishu:navigate-manage", onManage);
    window.addEventListener("jishu:plugin-center-open", onOpen);
    try {
      fireEvent.click(settingsButton()!);
    } finally {
      window.removeEventListener("jishu:navigate-manage", onManage);
      window.removeEventListener("jishu:plugin-center-open", onOpen);
    }
    expect(navigated).toEqual(["manage", "session.command-center"]);
    expect(takePendingPluginCenterTarget()).toEqual({ id: "session.command-center", open: "settings" });
    expect(takePendingPluginCenterTarget()).toBeNull();
  });
});
