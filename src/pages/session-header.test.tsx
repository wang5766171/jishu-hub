/**
 * 会话头（v0.10.3 需求6）的行为用例：
 * - 右上角只有三个钮、文件夹在最前（验收 1）；
 * - 「…」紧挨会话名（和会话号）右边，点开两组、中间分隔线，插件动作在第二组（验收 3）；
 * - 不能点的灰掉并在旁边写原因（验收 5，正在回答时刷新灰掉）；
 * - 点外面 / Esc 收起（验收 6）；
 * - 文件夹钮把会话实际所在目录交给 onOpenProjectDir，没有目录时灰掉写原因（验收 2 的组件半边）；
 * - 短号：同项目里前 8 位撞了自动多显示几位到能分清、不重复仍 8 位，悬浮全称是完整会话号（D1 甲，验收 10）；
 * - 中英文界面下文字都对（验收 9）。
 *
 * 菜单项的真实效果（刷新 / 悬浮 / 导出……）由各自的既有链路守（会话页接线 + 场景包
 * session-header-menu，只写未跑）；这里守会话头自己的行为。
 */
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { FileDown, FolderSearch } from "lucide-react";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { SessionHeaderBar, sessionShortIdLength, type SessionMenuItem } from "./session-header";

afterEach(() => {
  cleanup();
  void i18n.changeLanguage("zh");
});

function renderBar(overrides: Partial<Parameters<typeof SessionHeaderBar>[0]> = {}) {
  const props: Parameters<typeof SessionHeaderBar>[0] = {
    title: "只排查原因不改代码",
    sessionId: "01a2936aabcdef12",
    streaming: false,
    refreshing: false,
    projectDir: "D:/demo/project",
    onRefresh: vi.fn(),
    onFloat: vi.fn(),
    onOpenTerminal: vi.fn(),
    onRename: vi.fn(),
    onOpenProjectDir: vi.fn(),
    ...overrides,
  };
  render(<SessionHeaderBar {...props} />);
  return props;
}

const pluginFixtures: SessionMenuItem[] = [
  { key: "session.export:0", label: "导出会话", icon: FileDown, run: vi.fn() },
  { key: "session.export:2", label: "打开会话原始目录", icon: FolderSearch, run: vi.fn() },
];

function menuRows(): HTMLElement[] {
  return [...document.querySelectorAll("[role='menu'] [role='menuitem']")] as HTMLElement[];
}

function openMenu() {
  const trigger = document.querySelector("[data-session-overflow] button") as HTMLButtonElement;
  fireEvent.click(trigger);
  return document.querySelector("[role='menu']") as HTMLElement;
}

describe("会话头短号的显示位数（D1 甲）", () => {
  it("同项目里没有前 8 位撞车：仍 8 位", () => {
    expect(sessionShortIdLength("01a2936aabcdef12", ["01a2936b11111111", "01a2936c22222222"])).toBe(8);
  });

  it("前 8 位撞了：自动加长到能分清", () => {
    expect(sessionShortIdLength("01a2936aabcdef12", ["01a2936a99112233"])).toBe(9);
    // 撞到第 11 位才分清：显示 11 位（selectedId 自己的前缀 "aaaaaaaa991"）
    expect(sessionShortIdLength("aaaaaaaa9912", ["aaaaaaaa9987", "bbbbbbbb1111"])).toBe(11);
  });

  it("登录表不给（还没读到）：按 8 位", () => {
    expect(sessionShortIdLength("01a2936aabcdef12")).toBe(8);
    expect(sessionShortIdLength("01a2936aabcdef12", null)).toBe(8);
  });

  it("会话号比 8 位短：原样显示", () => {
    expect(sessionShortIdLength("abc", ["abc"])).toBe(3);
  });
});

describe("右上角只有三个钮（验收 1）", () => {
  it("文件夹、打开终端、重命名三个，文件夹在最前；刷新 / 悬浮不再出现在头上", () => {
    renderBar();
    const header = document.querySelector("[data-session-header]");
    expect(header).not.toBeNull();
    const rightSide = header!.querySelectorAll(":scope > div:last-child > button");
    const titles = [...rightSide].map((b) => b.getAttribute("title"));
    // 文件夹在最前，然后打开终端、重命名
    expect(titles).toEqual(["打开项目目录", "打开终端", "重命名"]);
    // 原来排在头上的刷新、悬浮窗口按钮没了（收进菜单）
    expect(document.querySelector("[data-session-header] svg.lucide-rotate-cw")).toBeNull();
    expect(document.querySelector("[data-session-header] svg.lucide-picture-in-picture-2")).toBeNull();
  });

  it("没有可打开的目录：文件夹钮灰掉并写原因", () => {
    renderBar({ projectDir: null });
    const folder = document.querySelector("[data-open-project-dir]") as HTMLButtonElement;
    expect(folder).toBeDisabled();
    expect(folder.getAttribute("title")).toBe("没有可打开的目录");
  });

  it("有目录：文件夹钮可用，点了把目录交给 onOpenProjectDir", () => {
    const props = renderBar();
    const folder = document.querySelector("[data-open-project-dir]") as HTMLButtonElement;
    expect(folder).toBeEnabled();
    expect(folder.getAttribute("title")).toBe("打开项目目录");
    fireEvent.click(folder);
    expect(props.onOpenProjectDir).toHaveBeenCalledWith("D:/demo/project");
  });

  it("打开终端进行中：终端钮灰掉（与改前一致）", () => {
    renderBar({ terminalBusy: true });
    const terminal = [...document.querySelectorAll("[data-session-header] button")].find(
      (b) => b.getAttribute("title") === "打开终端",
    ) as HTMLButtonElement;
    expect(terminal).toBeDisabled();
  });
});

describe("「…」的位置与菜单（验收 3）", () => {
  it("「…」紧跟在会话号右边（标题区里，短号之后）", () => {
    renderBar({ titleTrailing: <span data-pill="">pill</span> });
    const header = document.querySelector("[data-session-header]")!;
    const titleArea = header.querySelector(":scope > div:first-child")!;
    const kids = [...titleArea.children].map((el) =>
      el.hasAttribute("data-session-title")
        ? "title"
        : el.hasAttribute("data-session-short-id")
          ? "short-id"
          : el.hasAttribute("data-pill")
            ? "pill"
            : el.hasAttribute("data-session-overflow")
              ? "overflow"
              : "other",
    );
    expect(kids).toEqual(["title", "short-id", "pill", "overflow"]);
  });

  it("点「…」展开：第一组刷新 / 悬浮，分隔线，第二组插件动作", () => {
    renderBar({ pluginItems: pluginFixtures });
    const menu = openMenu();
    const rows = menuRows().map((r) => r.textContent);
    expect(rows).toEqual(["刷新会话", "悬浮窗口", "导出会话", "打开会话原始目录"]);
    // 两组中间一条分隔线；分隔线前面是会话自己的操作（2 行）、后面是插件动作（2 行）
    const separator = menu.querySelector("[data-session-overflow-separator]")!;
    expect(separator).not.toBeNull();
    const before = menuRows().filter((el) => el.compareDocumentPosition(separator) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(before).toHaveLength(2);
    // 插件动作变多菜单跟着变长：再给一项，行数跟着加
    cleanup();
    renderBar({ pluginItems: [...pluginFixtures, { key: "p:1", label: "第三项", run: vi.fn() }] });
    openMenu();
    expect(menuRows()).toHaveLength(5);
    // 不做二级菜单：插件动作就在菜单里，没有再嵌的 menu
    expect(document.querySelectorAll("[role='menu'] [role='menu']")).toHaveLength(0);
  });

  it("没有插件动作时：只有第一组，分隔线不画", () => {
    renderBar({ pluginItems: [] });
    const menu = openMenu();
    expect(menuRows()).toHaveLength(2);
    expect(menu.querySelector("[data-session-overflow-separator]")).toBeNull();
  });
});

describe("灰态与提示（验收 5）", () => {
  it("正在回答：菜单里「刷新会话」灰掉并在旁边写原因；悬浮窗口可用", () => {
    const props = renderBar({ streaming: true, pluginItems: pluginFixtures });
    openMenu();
    const refreshRow = menuRows().find((el) => el.textContent?.includes("刷新会话")) as HTMLButtonElement;
    expect(refreshRow).toBeDisabled();
    expect(refreshRow.textContent).toContain("输出中无法刷新，请等待本轮结束");
    const floatRow = menuRows().find((el) => el.textContent?.includes("悬浮窗口")) as HTMLButtonElement;
    expect(floatRow).toBeEnabled();
    // 灰掉的项点了不触发
    fireEvent.click(refreshRow);
    expect(props.onRefresh).not.toHaveBeenCalled();
  });

  it("回答结束：恢复可用（不写原因）、点了触发并收起菜单", () => {
    const props = renderBar({ pluginItems: pluginFixtures });
    openMenu();
    const refreshRow = menuRows().find((el) => el.textContent?.includes("刷新会话")) as HTMLButtonElement;
    expect(refreshRow).toBeEnabled();
    expect(refreshRow.textContent).not.toContain("输出中无法刷新");
    fireEvent.click(refreshRow);
    expect(props.onRefresh).toHaveBeenCalledTimes(1);
    // 菜单项点下去菜单收起
    return waitFor(() => expect(document.querySelector("[role='menu']")).toBeNull());
  });

  it("刷新进行中：菜单项也禁用、图标转", () => {
    renderBar({ refreshing: true });
    openMenu();
    const refreshRow = menuRows().find((el) => el.textContent?.includes("刷新会话")) as HTMLButtonElement;
    expect(refreshRow).toBeDisabled();
    expect(refreshRow.querySelector("svg")?.classList.contains("animate-spin")).toBe(true);
  });
});

describe("收起（验收 6）", () => {
  it("点菜单外面：收起", async () => {
    renderBar({ pluginItems: pluginFixtures });
    openMenu();
    expect(document.querySelector("[role='menu']")).not.toBeNull();
    fireEvent.mouseDown(document.body);
    await waitFor(() => expect(document.querySelector("[role='menu']")).toBeNull());
  });

  it("按 Esc：收起", async () => {
    renderBar({ pluginItems: pluginFixtures });
    openMenu();
    await act(async () => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    await waitFor(() => expect(document.querySelector("[role='menu']")).toBeNull());
  });
});

describe("短号重复时头上能分清（验收 10 的渲染半边）", () => {
  it("重复：显示位数超过 8；不重复：仍 8 位；悬浮全称是完整会话号", () => {
    const { unmount } = render(<SessionHeaderBar
      title="t"
      sessionId="01a2936aabcdef12"
      streaming={false}
      refreshing={false}
      projectDir={null}
      onRefresh={vi.fn()}
      onFloat={vi.fn()}
      onOpenTerminal={vi.fn()}
      onRename={vi.fn()}
      onOpenProjectDir={vi.fn()}
      sessionIds={["01a2936a99112233", "01a2936aabcdef12"]}
    />);
    const shortId = document.querySelector("[data-session-short-id]")!;
    expect(shortId.textContent).toBe("01a2936aa");
    expect(shortId.getAttribute("title")).toBe("01a2936aabcdef12");
    unmount();
    cleanup();
    renderBar({ sessionIds: ["01a2936b11111111"] });
    expect(document.querySelector("[data-session-short-id]")!.textContent).toBe("01a2936a");
  });
});

describe("中英文界面（验收 9）", () => {
  it("英文界面：菜单、按钮、禁用原因都是英文", async () => {
    await i18n.changeLanguage("en");
    renderBar({ streaming: true, pluginItems: pluginFixtures });
    // 触发钮、文件夹钮的名字是英文
    expect(document.querySelector("[data-session-overflow] button")!.getAttribute("aria-label")).toBe("More actions");
    expect(document.querySelector("[data-open-project-dir]")!.getAttribute("title")).toBe("Open project folder");
    openMenu();
    const rows = menuRows().map((r) => r.textContent);
    expect(rows).toEqual([
      "Refresh sessionCannot refresh while the agent is streaming — wait for the turn to finish",
      "Floating Window",
      "导出会话",
      "打开会话原始目录",
    ]);
  });
});
