/**
 * 两个工作区的左栏是同一副骨架（v0.10.0 用户实测反馈轮，用户裁决「复用会话的左栏」）。
 *
 * 把会话模式的侧栏与任务模式的侧栏各渲染一份，逐行比对几何类名：根、名称行、动作行、
 * 主动作、入口行、搜索行与输入框、分组标题、列表行、收起态的图标栏。
 * 哪一边单独改了样式（比如入口字号又比「新对话」小一档），这里就红。
 */
import i18n from "@/i18n";
import { waitFor } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderSessionSidebar, renderTaskSidebar } from "./__fixtures__/render-sidebars";
import { installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { makeTask } from "@/features/command-center/__fixtures__/test-data";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/features/session-kernel/session-unread", () => ({ useSessionUnread: () => ({}) }));
vi.mock("@/features/session-kernel/plugins/registry", () => ({ useEnabledSessionPlugins: () => new Set<string>() }));
vi.mock("@/features/session-kernel/shell/menu-page", () => ({ requestMenuPage: vi.fn() }));
vi.mock("@/features/session-kernel/capabilities/composition/loader", () => ({
  composedPlugins: () => [],
  composedVersion: () => 0,
  subscribeComposed: () => () => {},
}));

const norm = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
const classOf = (root: Element, selector: string) => {
  // 用 querySelectorAll 取第一个：jsdom 的 querySelector 对「兄弟 + 首个子元素」这类组合选择器偶有取不到的时候。
  const el = root.querySelectorAll(selector)[0] as HTMLElement | undefined;
  if (!el) throw new Error(`侧栏里找不到 ${selector}（mode=${root.getAttribute("data-sidebar-mode")}）`);
  return norm(el.className);
};

beforeAll(async () => {
  await i18n.changeLanguage("zh");
  invokeMock.mockImplementation(() => Promise.resolve(null));
});

describe("会话侧栏与任务侧栏是同一副骨架", () => {
  it("根、名称行、动作行、主动作、入口行、搜索行的几何类名两边一致；主动作与入口都是 text-sm", async () => {
    installBackend(invokeMock, { tasks: [makeTask()] });
    const sessions = renderSessionSidebar().root();
    const tasks = await renderTaskSidebar(invokeMock);
    await waitFor(() => expect(tasks.root().querySelector("button[data-task-id]")).not.toBeNull());

    // 根：同样的宽度（令牌）、底色钩子，停在展开态。
    expect(norm(tasks.root().className)).toBe(norm(sessions.className));
    expect(norm(tasks.root().className)).toContain("w-(--sidebar-width)");
    expect(norm(tasks.root().className)).not.toContain("w-(--sidebar-rail-width)");
    expect(norm(tasks.root().className)).toContain("chat-sidebar");
    expect(tasks.root().getAttribute("data-sidebar-stage")).toBe("expanded");

    // 头部块及其四行。
    const rows: Array<[string, string]> = [
      ["[data-sidebar-title-row]", "[data-sidebar-title-row]"],
      ["[data-sidebar-title-row] + div", "[data-sidebar-title-row] + div"],
      ["[data-sidebar-title-row] + div > button:first-child", "[data-sidebar-title-row] + div > button:first-child"],
      ["[data-sidebar-title-row] ~ div:nth-child(3)", "[data-sidebar-title-row] ~ div:nth-child(3)"],
      ["[data-sidebar-title-row] ~ div:nth-child(3) > div:first-child > [data-workspace-entry]", "[data-sidebar-title-row] ~ div:nth-child(3) > div:first-child > [data-workspace-entry]"],
      ["[data-sidebar-title-row] ~ div:nth-child(4)", "[data-sidebar-title-row] ~ div:nth-child(4)"],
      ["[data-sidebar-title-row] ~ div:nth-child(4) input", "[data-sidebar-title-row] ~ div:nth-child(4) input"],
    ];
    for (const [sessionSel, taskSel] of rows) {
      expect(classOf(tasks.root(), taskSel), taskSel).toBe(classOf(sessions, sessionSel));
    }

    // 字号：主动作（新对话 / 新建任务）与入口（任务指挥台 / 会话工作区）都是 14px。
    for (const root of [sessions, tasks.root()]) {
      const primary = classOf(root, "[data-sidebar-title-row] + div > button:first-child");
      const entry = classOf(root, "[data-workspace-entry]");
      for (const cls of [primary, entry]) {
        expect(cls).toMatch(/(^|\s)text-sm(\s|$)/);
        expect(cls).not.toMatch(/(^|\s)text-xs(\s|$)/);
      }
    }

    // 名称行的图标与文字也是同一套几何（图标本身不同：文件夹 / 剪贴板，颜色也不同——只比尺寸与位置类）。
    const titleIcon = (root: Element) =>
      norm((root.querySelectorAll("[data-sidebar-title-row] > svg")[0] as HTMLElement).getAttribute("class"))
        .split(" ")
        .filter((c) => !c.startsWith("lucide") && !c.startsWith("text-"))
        .join(" ");
    expect(titleIcon(tasks.root())).toBe(titleIcon(sessions));
    const titleText = (root: Element) =>
      norm((root.querySelectorAll("[data-sidebar-title-row] > span")[0] as HTMLElement).className)
        .split(" ")
        .filter((c) => c.startsWith("text-"))
        .join(" ");
    expect(titleText(tasks.root())).toBe(titleText(sessions));
  });

  it("列表区：分组标题与列表行的几何类名两边一致", async () => {
    installBackend(invokeMock, {
      tasks: [makeTask(), makeTask({ id: "task-2", title: "另一个任务", updated_at: makeTask().updated_at + 5000 })],
    });
    // 两边都是「一个选中、一个没选中」：进指挥台没带任务时默认落在最近的任务上（v0.10.0 公司实测
    // 反馈轮第 11 条），任务这边一定有一行是选中态——选中比选中，没选比没选。
    const sessions = renderSessionSidebar({ selectedSession: "s1" }).root();
    const tasks = await renderTaskSidebar(invokeMock);
    await waitFor(() => expect(tasks.root().querySelector('button[data-task-id][data-selected="true"]')).not.toBeNull());

    expect(classOf(tasks.root(), 'button[data-sidebar-group="running"]')).toBe(classOf(sessions, 'button[data-sidebar-group="session-earlier"]'));
    const sessionRows = [...sessions.querySelectorAll("[data-sidebar-list] button:not([data-sidebar-group])")];
    const taskRows = [...tasks.root().querySelectorAll("button[data-task-id]")];
    expect(sessionRows).toHaveLength(2);
    expect(taskRows).toHaveLength(2);
    const selectedTask = taskRows.find((row) => row.getAttribute("data-selected") === "true") as HTMLElement;
    const plainTask = taskRows.find((row) => row.getAttribute("data-selected") !== "true") as HTMLElement;
    // 任务行带第二行（状态 / 批次 / 涉及空间），会话行不带——高度写法因此不同，其余几何类名两边一致。
    const withoutHeight = (cls: string) =>
      norm(cls.replace(/(min-)?h-\(--row-h\)/g, " ").replace(/py-1\.5/g, " "));
    expect(withoutHeight(plainTask.className)).toBe(withoutHeight(sessionRows[1].className));
    expect(withoutHeight(selectedTask.className)).toBe(withoutHeight(sessionRows[0].className));
    // 行首灯槽同一个尺寸（选中 / 没选中各比一次）。
    const light = (row: Element) =>
      norm((row.firstElementChild?.firstElementChild as HTMLElement | null)?.className);
    expect(light(plainTask)).toBe(light(sessionRows[1]));
    expect(light(selectedTask)).toBe(light(sessionRows[0]));
  });

  it("收起态的图标栏：两边结构一样，最上面是「展开侧栏」，下面四个图标钮都有名字", async () => {
    installBackend(invokeMock, { tasks: [makeTask()] });
    const sessions = renderSessionSidebar().root();
    const tasks = await renderTaskSidebar(invokeMock);
    await waitFor(() => expect(tasks.root().querySelector("button[data-task-id]")).not.toBeNull());

    const rail = (root: Element) => root.querySelector(":scope > [data-sidebar-rail]") as HTMLElement;
    const expandButton = (root: Element) => rail(root).querySelector(":scope > div:first-child > button") as HTMLElement;
    const railButtons = (root: Element) => [...rail(root).querySelectorAll(":scope > div:last-child > button")] as HTMLElement[];
    const rowsOf = (root: Element) => [...rail(root).children].map((el) => norm(el.className));

    for (const [name, root] of [["会话", sessions], ["任务", tasks.root()]] as const) {
      // 展开态停稳时图标栏是藏着的（样式在 index.css，这里只认属性），对辅助技术不可见、不可点
      expect(rail(root).getAttribute("data-fold"), name).toBe("hidden");
      expect(rail(root).hasAttribute("inert"), name).toBe(true);
      expect(expandButton(root).getAttribute("aria-label"), name).toBe("展开侧栏");
      expect(expandButton(root).getAttribute("title"), name).toBe("展开侧栏");
      const buttons = railButtons(root);
      expect(buttons, name).toHaveLength(4);
      for (const button of buttons) {
        expect((button.getAttribute("title") ?? "").trim().length, `${name}：${button.innerHTML.slice(0, 40)}`).toBeGreaterThan(0);
        for (const token of ["h-(--control-h-md)", "w-(--control-h-md)", "rounded-md"]) {
          expect(norm(button.className).split(" "), `${name}：${token}`).toContain(token);
        }
      }
    }
    // 结构与类名两边一致
    expect(rowsOf(tasks.root())).toEqual(rowsOf(sessions));
    expect(norm(expandButton(tasks.root()).className)).toBe(norm(expandButton(sessions).className));
    expect(railButtons(tasks.root()).map((b) => norm(b.className))).toEqual(railButtons(sessions).map((b) => norm(b.className)));
    // 两边各是哪四个（顺序）：主动作、去另一个工作区、搜索、设置
    expect(railButtons(sessions).map((b) => b.getAttribute("title"))).toEqual(["新对话", "任务指挥台", "搜索会话", "管理"]);
    expect(railButtons(tasks.root()).map((b) => b.getAttribute("title"))).toEqual(["新建任务", "会话工作区", "搜索会话", "指挥台设置"]);
  });
});
