/**
 * 两个工作区的左栏是同一副骨架（v0.10.0 用户实测反馈轮，用户裁决「复用会话的左栏」）。
 *
 * 把会话模式的侧栏与任务模式的侧栏各渲染一份，逐行比对几何类名：根、动作行、主动作、入口行、
 * 搜索行与输入框、列表区顶上的标题、分组标题、列表行、收起态的图标栏。
 * 哪一边单独改了样式（比如入口字号又比「新对话」小一档），这里就红。
 */
import fs from "node:fs";
import path from "node:path";
import i18n from "@/i18n";
import { render, waitFor } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderSessionSidebar, renderTaskSidebar } from "./__fixtures__/render-sidebars";
import { SidebarGroupHeader } from "./workspace-sidebar";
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
  it("根、动作行、主动作、入口行、搜索行的几何类名两边一致；主动作与入口都是 text-sm；左栏自己从动作行开始（软件名在标题栏左区）", async () => {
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

    // 头部块就三行，第一行是动作行（上面没有名称行：软件名在标题栏左区）
    for (const [name, root] of [["会话", sessions], ["任务", tasks.root()]] as const) {
      const block = root.querySelector(":scope > [data-sidebar-fold]") as HTMLElement;
      expect([...block.children].map((el) => el.getAttribute("data-sidebar-actions") !== null ? "actions" : el.getAttribute("data-sidebar-entries") !== null ? "entries" : el.getAttribute("data-sidebar-search") !== null ? "search" : "?"), name)
        .toEqual(["actions", "entries", "search"]);
      expect(root.querySelector("[data-sidebar-title-row]"), name).toBeNull();
      expect(root.querySelector("img"), name).toBeNull();
    }

    const rows: Array<[string, string]> = [
      ["[data-sidebar-actions]", "[data-sidebar-actions]"],
      ["[data-sidebar-actions] > button:first-child", "[data-sidebar-actions] > button:first-child"],
      ["[data-sidebar-entries]", "[data-sidebar-entries]"],
      ["[data-sidebar-entries] > div:first-child > [data-workspace-entry]", "[data-sidebar-entries] > div:first-child > [data-workspace-entry]"],
      ["[data-sidebar-search]", "[data-sidebar-search]"],
      ["[data-sidebar-search] input", "[data-sidebar-search] input"],
    ];
    for (const [sessionSel, taskSel] of rows) {
      expect(classOf(tasks.root(), taskSel), taskSel).toBe(classOf(sessions, sessionSel));
    }

    // 字号：主动作（新对话 / 新建任务）与入口（任务指挥台 / 会话工作区）都是 14px。
    for (const root of [sessions, tasks.root()]) {
      const primary = classOf(root, "[data-sidebar-actions] > button:first-child");
      const entry = classOf(root, "[data-workspace-entry]");
      for (const cls of [primary, entry]) {
        expect(cls).toMatch(/(^|\s)text-sm(\s|$)/);
        expect(cls).not.toMatch(/(^|\s)text-xs(\s|$)/);
      }
    }
  });

  /**
   * 四个图标在同一条左沿上（新对话 / 任务指挥台 / 搜索 / 列表区顶上的标题）。
   * jsdom 里没有布局：三个盒子（动作行、入口行、搜索行）出自同一条留白规则，前两个的图标前是 10px（0.625rem）左内边距，
   * 搜索框的放大镜离盒子左边 10px，标题的图标离侧栏左边是「那三行盒子的留白 + 10px」——这四个左沿就落在同一个地方。
   */
  it("新对话、任务指挥台、搜索框、目录名的图标在同一条左沿上", async () => {
    const css = fs.readFileSync(path.resolve(__dirname, "../../index.css"), "utf8");
    expect(css).toMatch(
      /\.chat-sidebar \[data-sidebar-actions\],\s*\.chat-sidebar \[data-sidebar-entries\],\s*\.chat-sidebar \[data-sidebar-search\]\s*\{\s*padding-inline:\s*calc\(0\.75rem \+ var\(--sidebar-paint-inset\)\);/,
    );
    for (const root of [renderSessionSidebar().root(), (await renderTaskSidebar(invokeMock)).root()]) {
      const actions = root.querySelector("[data-sidebar-actions]") as HTMLElement;
      const entries = root.querySelector("[data-sidebar-entries]") as HTMLElement;
      const search = root.querySelector("[data-sidebar-search]") as HTMLElement;
      // 三个盒子自己不另写横向留白，留白只来自上面那条规则
      for (const el of [actions, entries, search]) expect(norm(el.className)).not.toMatch(/(^|\s)p(x|l|r)-/);
      const leftOf = (el: Element) => norm((el as HTMLElement).className).split(" ").filter((c) => /^p[lx]-/.test(c)).join(" ");
      expect(leftOf(actions.querySelector(":scope > button:first-child")!)).toBe("pl-2.5");
      expect(leftOf(entries.querySelector("[data-workspace-entry]")!)).toBe("pl-2.5");
      const searchIcon = norm(search.querySelector("svg")!.getAttribute("class"));
      expect(searchIcon.split(" ")).toContain("left-2.5");
      const header = root.querySelector("[data-sidebar-list-header]") as HTMLElement;
      // 留白和那三行的盒子一样多（0.75rem 让位 + 缩进），再加 10px（0.625rem，和按钮里的左内边距一样多）：同一个左沿
      expect(norm(header.className)).toContain("pl-[calc(1.375rem+var(--sidebar-paint-inset))]");
      // 目录名上面多留一截：离头部块的下沿 10px（原来是 4px）
      expect(norm(header.className)).toContain("pt-2.5");
    }
  });

  it("列表区顶上的标题回答「这份列表属于谁」：会话模式写项目名（默认空间带徽标），任务模式写「任务指挥台」+「全部空间」；不跟着列表滚", async () => {
    const headerOf = (root: Element) => root.querySelector("[data-sidebar-list-header]") as HTMLElement;
    // 当前空间是默认空间：会话列表顶上的标题带「默认」徽标
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "is_default_workspace" ? true : null));
    const sessions = renderSessionSidebar().root();
    await waitFor(() => expect(headerOf(sessions).textContent).toContain("默认"));
    const tasks = await renderTaskSidebar(invokeMock);

    for (const root of [sessions, tasks.root()]) {
      const header = headerOf(root);
      const scroller = root.querySelector("[data-sidebar-list]") as HTMLElement;
      // 在滚动容器外面、排在它前面：列表滚它不滚
      expect(scroller.contains(header)).toBe(false);
      expect(header.compareDocumentPosition(scroller) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(norm(header.className)).toContain("shrink-0");
    }
    // 几何类名两边一致（图标不同、文字不同，只比长相）
    expect(norm(headerOf(tasks.root()).className)).toBe(norm(headerOf(sessions).className));
    expect(norm(headerOf(tasks.root()).querySelector("span")!.className)).toBe(norm(headerOf(sessions).querySelector("span")!.className));
    const headerIcon = (root: Element) =>
      norm((root.querySelector("[data-sidebar-list-header] > svg") as HTMLElement).getAttribute("class"))
        .split(" ")
        .filter((c) => !c.startsWith("text-") && !c.startsWith("lucide"))
        .join(" ");
    expect(headerIcon(tasks.root())).toBe(headerIcon(sessions));
    // 和上面几行的图标同一个尺寸（14px）
    expect(headerIcon(sessions).split(" ")).toContain("h-3.5");
    expect(headerIcon(sessions).split(" ")).toContain("w-3.5");

    const sessionHeader = headerOf(sessions);
    expect([...sessionHeader.querySelectorAll("span")].map((el) => el.textContent)).toEqual(["jishu-hub", "默认"]);
    expect(sessionHeader.querySelector("span")?.getAttribute("title")).toBe("jishu-hub");
    expect(norm(sessionHeader.querySelector("span")!.className)).not.toContain("text-muted-foreground");
    const taskHeader = headerOf(tasks.root());
    expect([...taskHeader.querySelectorAll("span")].map((el) => el.textContent)).toEqual(["任务指挥台", "全部空间"]);
  });

  it("还没选项目时，会话列表顶上的标题是弱化的「请选择项目」、没有徽标", () => {
    const { root } = renderSessionSidebar({ currentProject: null, projectDisplayName: "", projectId: null });
    const header = root().querySelector("[data-sidebar-list-header]") as HTMLElement;
    expect((header.querySelector("span")?.textContent ?? "").trim()).toBe("请选择项目");
    expect(norm(header.querySelector("span")!.className)).toContain("text-muted-foreground");
    expect(header.querySelectorAll("span")).toHaveLength(1);
  });

  it("指挥台的左栏里没有设置齿轮（指挥台设置的入口在标题栏任务条上）；动作行只有新建任务和刷新", async () => {
    installBackend(invokeMock, { tasks: [makeTask()] });
    const tasks = await renderTaskSidebar(invokeMock);
    const buttons = [...tasks.root().querySelectorAll("[data-sidebar-actions] button")].map((b) => b.getAttribute("title") ?? b.textContent?.trim());
    expect(buttons).toEqual(["新建任务", "刷新任务列表"]);
    expect(tasks.root().querySelector('[data-sidebar-action="settings"]')).toBeNull();
    for (const button of tasks.root().querySelectorAll("button")) {
      expect(norm(button.textContent), button.outerHTML.slice(0, 80)).not.toContain("指挥台设置");
    }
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

  it("收起态的图标栏：两边结构一样，就是一列四个图标钮（从上到下 设置、主动作、去另一个工作区、搜索），都有名字；「展开侧栏」不在这一列里", async () => {
    installBackend(invokeMock, { tasks: [makeTask()] });
    const sessions = renderSessionSidebar().root();
    const tasks = await renderTaskSidebar(invokeMock);
    await waitFor(() => expect(tasks.root().querySelector("button[data-task-id]")).not.toBeNull());

    const rail = (root: Element) => root.querySelector(":scope > [data-sidebar-rail]") as HTMLElement;
    const railButtons = (root: Element) => [...rail(root).querySelectorAll(":scope > button")] as HTMLElement[];

    for (const [name, root] of [["会话", sessions], ["任务", tasks.root()]] as const) {
      // 展开态停稳时图标栏是藏着的（样式在 index.css，这里只认属性），对辅助技术不可见、不可点
      expect(rail(root).getAttribute("data-fold"), name).toBe("hidden");
      expect(rail(root).hasAttribute("inert"), name).toBe(true);
      // 容器里直接是四个按钮：上面没有另起一行（「展开侧栏」在标题栏左区那一格）
      expect(rail(root).children.length, name).toBe(4);
      const buttons = railButtons(root);
      expect(buttons, name).toHaveLength(4);
      for (const button of buttons) {
        expect((button.getAttribute("title") ?? "").trim().length, `${name}：${button.innerHTML.slice(0, 40)}`).toBeGreaterThan(0);
        expect(button.getAttribute("aria-label"), `${name}：展开钮不该在这一列里`).toBeNull();
        for (const token of ["h-(--control-h-md)", "w-(--control-h-md)", "rounded-md"]) {
          expect(norm(button.className).split(" "), `${name}：${token}`).toContain(token);
        }
      }
    }
    // 结构与类名两边一致
    expect(norm(rail(tasks.root()).className)).toBe(norm(rail(sessions).className));
    expect(railButtons(tasks.root()).map((b) => norm(b.className))).toEqual(railButtons(sessions).map((b) => norm(b.className)));
    // 两边各是哪四个（顺序）：系统「设置」、主动作、去另一个工作区、搜索——和展开态从上到下的次序对应
    expect(railButtons(sessions).map((b) => b.getAttribute("title"))).toEqual(["设置", "新对话", "任务指挥台", "搜索会话"]);
    expect(railButtons(tasks.root()).map((b) => b.getAttribute("title"))).toEqual(["设置", "新建任务", "会话工作区", "搜索会话"]);
    // 两边最上面那枚是同一个入口（系统设置）
    expect(railButtons(sessions)[0].getAttribute("title")).toBe(railButtons(tasks.root())[0].getAttribute("title"));
  });

  it("分组标题的左沿和上面几行的图标在同一条线上；多选态里勾选框的中心落在图标中心上", () => {
    const sessions = renderSessionSidebar().root();
    const header = sessions.querySelector('button[data-sidebar-group="session-earlier"]') as HTMLElement;
    // 列表容器自己带了 3px 缩进；标题再留「让位 0.75rem + 10px」，左沿就和动作行 / 入口行 / 搜索行 / 目录名的图标对齐
    expect(norm(header.className)).toContain("pl-[calc(0.75rem+0.625rem)]");
    expect(norm(header.className)).not.toMatch(/(^|\s)pl-3(\s|$)/);
    const multi = render(
      <SidebarGroupHeader
        label="更早"
        count={2}
        open
        onToggle={() => {}}
        check={{ state: "none", label: "选择这一组的会话", onToggle: () => {} }}
      />,
    );
    const wrap = multi.container.firstElementChild as HTMLElement;
    // 勾选框 20px、图标 14px：让位 + 图标的一半 - 勾选框的一半 = 0.75rem + 0.4375rem
    expect(norm(wrap.className)).toContain("pl-[calc(0.75rem+0.4375rem)]");
    expect(wrap.querySelector("[data-group-check]")).not.toBeNull();
    multi.unmount();
  });
});
