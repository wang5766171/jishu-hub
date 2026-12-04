/**
 * 顶部任务条与「看板 / 会话」模式（v0.10.0 公司实测反馈轮第 6、8 条；装包后第七轮反馈：默认会话）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import { CommandTaskBar } from "./components/task-bar";
import { TaskStatusBadge } from "./components/status-badge";
import { getViewMode, resetCenterViewForTests, setTaskBarSnapshot } from "./command-center-view";

const MODE_KEY = "jishu-hub.command-center.view.v1";

describe("顶部任务条", () => {
  beforeEach(async () => {
    resetCenterViewForTests();
    window.localStorage.clear();
    await i18n.changeLanguage("zh");
  });
  afterEach(() => resetCenterViewForTests());

  it("没选任务：只写「任务指挥台」和看板 / 会话两项；默认选中「会话」", () => {
    render(<CommandTaskBar />);
    expect(screen.getByText("任务指挥台")).toBeInTheDocument();
    expect(getViewMode()).toBe("chat");
    expect(screen.getByRole("tab", { name: "会话" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "看板" })).toHaveAttribute("aria-selected", "false");
    expect(document.querySelector("[data-task-bar-title]")).toBeNull();
  });

  it("选了任务：任务名、状态、进行中的步骤数、需要你处理的角标；没有进行中的步骤就不出那一句", () => {
    setTaskBarSnapshot({ taskId: "t1", title: "给登录页加验证码", status: "attention", running: 2, attention: 1 });
    render(<CommandTaskBar />);
    expect(screen.getByText("给登录页加验证码")).toBeInTheDocument();
    expect(screen.getByText("2 步进行中")).toBeInTheDocument();
    // 任务状态就是「需要你处理」时，状态徽标和角标说的是同一件事：只出一次（带条数的角标）——
    // 用户 2026-12-04：「很多重复信息显示，比如标题，需要你处理，这些优化下，不要重复显示」。
    expect(screen.getAllByText("需要你处理")).toHaveLength(1);
    expect(document.querySelector("[data-task-bar-attention]")).toHaveAttribute("data-task-bar-attention", "1");
    expect(document.querySelector("[data-task-bar-attention]")).toHaveAttribute("data-task-bar-status", "attention");
    act(() => setTaskBarSnapshot({ taskId: "t1", title: "给登录页加验证码", status: "active", running: 0, attention: 0 }));
    expect(screen.queryByText(/步进行中/)).toBeNull();
    expect(document.querySelector("[data-task-bar-attention]")).toBeNull();
    expect(screen.getAllByText("进行中")).toHaveLength(1);
  });

  it("任务在跑、另有要处理的事：状态徽标和角标各说各的，都出；事多了角标带条数", () => {
    setTaskBarSnapshot({ taskId: "t1", title: "给登录页加验证码", status: "active", running: 1, attention: 3 });
    render(<CommandTaskBar />);
    expect(screen.getAllByText("进行中")).toHaveLength(1);
    expect(screen.getAllByText(/需要你处理/)).toHaveLength(1);
    expect(document.querySelector("[data-task-bar-attention]")).toHaveTextContent("需要你处理 3");
  });

  it("模式切换：进来默认「会话」；点「看板」切过去；点「会话」切回来；不记在本机", () => {
    render(<CommandTaskBar />);
    expect(getViewMode()).toBe("chat");
    fireEvent.click(screen.getByRole("tab", { name: "看板" }));
    expect(getViewMode()).toBe("board");
    expect(window.localStorage.getItem(MODE_KEY)).toBeNull();
    expect(screen.getByRole("tab", { name: "看板" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("tab", { name: "会话" }));
    expect(getViewMode()).toBe("chat");
    expect(window.localStorage.getItem(MODE_KEY)).toBeNull();
    // 以前记在本机存储里的「产物」不再认：启动时清掉，模式只有看板 / 会话。
    expect(screen.queryByRole("tab", { name: "产物" })).toBeNull();
    expect(getViewMode()).not.toBe("artifacts");
  });

  it("任务模式下标题栏换成任务条，不再显示项目标签；其它页面照旧是项目标签（App 源码）", () => {
    const app = readFileSync(join(__dirname, "..", "..", "app.tsx"), "utf-8");
    expect(app).toContain('currentPage === "command" ? (');
    expect(app).toContain("<CommandTaskBar />");
    expect(app).toContain("<ProjectTabs");
    // 任务条的切换按钮设成不可拖拽（它在标题栏的拖拽区里）。
    const bar = readFileSync(join(__dirname, "components", "task-bar.tsx"), "utf-8");
    expect(bar).toContain('WebkitAppRegion: "no-drag"');
  });

  it("状态徽标用的是任务状态那一套词", () => {
    setTaskBarSnapshot({ taskId: "t1", title: "T", status: "confirming", running: 0, attention: 0 });
    render(<TaskStatusBadge status="confirming" />);
    expect(screen.getByText("待确认方案")).toBeInTheDocument();
  });
});
