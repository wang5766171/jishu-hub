/**
 * 需求16：会话列表行右键菜单每一项都带图标——守护断言。
 * 开工核查结论（见需求16 批次01 的 02-分析与方案）：平时的菜单十项（置顶 / 归档 / 进入会话 /
 * 悬浮窗口 / 打开终端 / 重命名 / 创建分支 / 删除 / 刷新会话 / 多选）与多选菜单三项（归档 /
 * 取消归档 / 删除）现状都已带图标——这里把「每一项都是图标 + 文字、尺寸与间距同一规矩」
 * 钉住，防以后往菜单里加项时再漏。英文界面下同样。
 * 直接渲染行组件（v0.10.2 需求10 抽出的 SessionSidebarRow），不动整条侧栏。
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { SessionSidebarRow, type SessionRowActions, type SessionSidebarRowProps } from "./chat-sidebar-row";
import type { Session } from "@/types";

const session = (id: string): Session => ({
  id,
  path: "",
  messages: [],
  display_name: "测试会话",
  started_at: null,
  last_active: new Date().toISOString(),
});

const actions = (): { current: SessionRowActions } => ({
  current: {
    rowClick: vi.fn(),
    enterSession: vi.fn(),
    togglePin: vi.fn(),
    archiveOne: vi.fn(),
    floatSession: vi.fn(),
    resumeSession: vi.fn(),
    rename: vi.fn(),
    fork: vi.fn(),
    remove: vi.fn(),
    refresh: vi.fn(),
    enterMulti: vi.fn(),
    bulkArchiveSelected: vi.fn(),
    bulkUnarchiveSelected: vi.fn(),
    bulkDeleteSelected: vi.fn(),
  },
});

function renderRow(over: Partial<SessionSidebarRowProps> = {}) {
  const acts = actions();
  const props: SessionSidebarRowProps = {
    session: session("s-1"),
    pinned: false,
    tabIndex: 0,
    selected: false,
    name: "测试会话",
    timeStr: null,
    hitCount: null,
    hitPreview: null,
    refreshing: false,
    streaming: false,
    waiting: false,
    unread: null,
    multi: false,
    checked: false,
    canForkSession: true,
    canDeleteSession: true,
    forking: false,
    isSearching: true,
    plainCount: 1,
    archivedCount: 0,
    totalCount: 1,
    actions: acts,
    ...over,
  };
  render(<SessionSidebarRow {...props} />);
  return acts;
}

/** 图标规矩：14px（h-3.5 w-3.5）+ 与文字间距 8px（mr-2）。 */
const ICON_RULE = ["h-3.5", "w-3.5", "mr-2"];
const menuItems = () => [...document.querySelectorAll("[role='menu'] [role='menuitem']")];
const expectIconed = (item: Element) => {
  const svg = item.querySelector("svg");
  expect(svg, `菜单项「${item.textContent}」没有图标`).not.toBeNull();
  const cls = (svg!.getAttribute("class") ?? "").split(/\s+/);
  for (const token of ICON_RULE) {
    expect(cls, `「${item.textContent}」的图标缺 ${token}`).toContain(token);
  }
};
const openRowMenu = () => {
  fireEvent.contextMenu(screen.getByRole("button", { name: /测试会话/ }), { button: 2, clientX: 10, clientY: 10 });
};

describe("会话行右键菜单 · 需求16：每一项都带图标", () => {
  afterEach(cleanup);

  it("平时的菜单十项都是「图标 + 文字」，图标尺寸与和文字的间距同一规矩", () => {
    renderRow();
    openRowMenu();
    // isSearching=true：置顶 / 归档 / 进入会话 / 悬浮窗口 / 打开终端 / 重命名 / 创建分支 / 删除 / 刷新会话 / 多选
    const items = menuItems();
    expect(items).toHaveLength(10);
    for (const item of items) expectIconed(item);
    // 图标各归各位（可变项逐一验，防「画了个图标但不是那个」）
    expect(document.querySelector("[role='menu'] svg.lucide-pin")).not.toBeNull();
    expect(document.querySelector("[role='menu'] svg.lucide-archive")).not.toBeNull();
    expect(document.querySelector("[role='menu'] svg.lucide-log-in")).not.toBeNull();
    expect(document.querySelector("[role='menu'] svg.lucide-picture-in-picture-2")).not.toBeNull();
    expect(document.querySelector("[role='menu'] svg.lucide-pencil")).not.toBeNull();
    expect(document.querySelector("[role='menu'] svg.lucide-git-branch")).not.toBeNull();
    expect(document.querySelector("[role='menu'] svg.lucide-trash-2")).not.toBeNull();
    expect(document.querySelector("[role='menu'] svg.lucide-rotate-cw")).not.toBeNull();
    expect(document.querySelector("[role='menu'] svg.lucide-list-checks")).not.toBeNull();
  });

  it("多选态的右键菜单各项都带图标，规矩一致", () => {
    renderRow({ multi: true });
    openRowMenu();
    // 勾着 1 项、没归档：菜单是「归档 1 项」「删除 1 项」两项
    const items = menuItems();
    expect(items).toHaveLength(2);
    for (const item of items) expectIconed(item);
  });

  it("英文界面下同样：菜单各项都是「图标 + 文字」", async () => {
    renderRow();
    await i18n.changeLanguage("en");
    try {
      openRowMenu();
      expect(screen.getByRole("menuitem", { name: "Pin to top" })).toBeInTheDocument();
      const items = menuItems();
      expect(items).toHaveLength(10);
      for (const item of items) expectIconed(item);
    } finally {
      await i18n.changeLanguage("zh");
    }
  });
});
