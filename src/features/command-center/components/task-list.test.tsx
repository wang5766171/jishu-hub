/**
 * 任务列表右键菜单（2026-12-10 第四个测试包反馈第 12 条）：对一条任务点右键，
 * 菜单里有「取消任务」「删除任务」。取消：没结束的任务可以取消；删除：删除前
 * 二次确认，确认后走现有的删除逻辑（`command_center_delete_task`）；进行中的
 * 任务不能直接删除（先取消、结束之后才能删）——菜单项禁用并写明原因。
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import { TaskList } from "./task-list";
import { makeTask } from "../__fixtures__/test-data";
import type { TaskGroupInfo, TaskListItem } from "../types";

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: vi.fn(async () => null),
}));

// 需求18：开窗与主会话信息各是一份替身，原样交回给用例去数调用。其余 api 导出保留原样（本文件
// 的用例不碰它们，摊开保留是为了不牵动模块图里别处的加载期引用）。
const { getLeadSessionStub, openFloatingSessionStub } = vi.hoisted(() => ({
  getLeadSessionStub: vi.fn(),
  openFloatingSessionStub: vi.fn(),
}));
vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLeadSession: getLeadSessionStub,
}));
vi.mock("@/lib/floating-window", () => ({
  openFloatingSession: openFloatingSessionStub,
  closeFloatingSession: vi.fn(),
  isFloatingOpen: vi.fn(() => false),
}));

function rowOf(overrides: Partial<TaskListItem>): TaskListItem {
  return makeTask(overrides) as TaskListItem;
}

function stateOf(tasks: TaskListItem[]): CommandCenterState {
  return {
    tasks,
    listLoading: false,
    listError: null,
    selectedTaskId: null,
    selectTask: vi.fn(),
    projectLabel: () => "jishu-hub",
    cancelTask: vi.fn(async () => {}),
    deleteTask: vi.fn(async () => {}),
  } as unknown as CommandCenterState;
}

/** 画一份任务列表；右键菜单里的取消 / 删除各是一份替身，原样交回给用例去数调用。 */
function renderList(tasks: TaskListItem[]) {
  const cancelTask = vi.fn(async () => {});
  const deleteTask = vi.fn(async () => {});
  const state = { ...stateOf(tasks), cancelTask, deleteTask } as unknown as CommandCenterState;
  render(
    <CommandCenterContext.Provider value={state}>
      <TaskList />
    </CommandCenterContext.Provider>,
  );
  return { cancelTask, deleteTask };
}

const row = (title: string) => screen.getByRole("button", { name: new RegExp(title) });

beforeEach(() => {
  window.localStorage.clear();
});

describe("任务列表右键菜单", () => {
  it("进行中的任务：「取消任务」「删除任务」都能点；删除的确认框写明还没结束、会先取消，确认后先取消再删除", async () => {
    const { cancelTask, deleteTask } = renderList([rowOf({ id: "t-live", title: "进行中的任务", status: "active" })]);
    fireEvent.contextMenu(row("进行中的任务"), { button: 2, clientX: 10, clientY: 10 });
    expect(screen.getByRole("menuitem", { name: /^取消任务$/ })).not.toHaveAttribute("aria-disabled");
    expect(screen.getByRole("menuitem", { name: /^删除任务$/ })).not.toHaveAttribute("aria-disabled");
    fireEvent.click(screen.getByRole("menuitem", { name: /^删除任务$/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("还没结束");
    expect(dialog).toHaveTextContent("会先取消");
    // 没确认之前既不取消也不删。
    expect(cancelTask).not.toHaveBeenCalled();
    expect(deleteTask).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "取消并删除" }));
    await waitFor(() => expect(deleteTask).toHaveBeenCalledWith("t-live"));
    expect(cancelTask).toHaveBeenCalledTimes(1);
    expect(cancelTask).toHaveBeenCalledWith("t-live");
    expect(cancelTask.mock.invocationCallOrder[0]).toBeLessThan(deleteTask.mock.invocationCallOrder[0]);
  });

  it("没结束的任务：取消成了、删除没成——照实说「任务已经取消，但没有删掉」", async () => {
    const { cancelTask, deleteTask } = renderList([rowOf({ id: "t-live", title: "进行中的任务", status: "active" })]);
    deleteTask.mockRejectedValueOnce(new Error("档案库被占用"));
    fireEvent.contextMenu(row("进行中的任务"), { button: 2, clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole("menuitem", { name: /^删除任务$/ }));
    fireEvent.click(await screen.findByRole("button", { name: "取消并删除" }));
    await screen.findByText(/任务已经取消，但没有删掉：档案库被占用/);
    expect(cancelTask).toHaveBeenCalledWith("t-live");
  });

  // 评审遗留第 2 条：点删除的那一下任务恰好自己结束了（列表里还是没结束的状态），
  // 取消那步报「已完成，不能再取消」——它已经结束了，当取消成了、接着删。
  it("删除时任务恰好已结束（取消报 TASK_DONE:）：当取消成了、接着删，不报错", async () => {
    const { cancelTask, deleteTask } = renderList([rowOf({ id: "t-live", title: "进行中的任务", status: "active" })]);
    cancelTask.mockRejectedValueOnce(new Error("TASK_DONE:任务已完成，不能再取消"));
    fireEvent.contextMenu(row("进行中的任务"), { button: 2, clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole("menuitem", { name: /^删除任务$/ }));
    fireEvent.click(await screen.findByRole("button", { name: "取消并删除" }));
    await waitFor(() => expect(deleteTask).toHaveBeenCalledWith("t-live"));
    expect(screen.queryByText(/任务已完成，不能再取消/)).toBeNull();
  });

  it("没结束的任务：取消没成——什么都不删，说取消的原因", async () => {
    const { cancelTask, deleteTask } = renderList([rowOf({ id: "t-live", title: "进行中的任务", status: "active" })]);
    cancelTask.mockRejectedValueOnce(new Error("这个任务取消不了"));
    fireEvent.contextMenu(row("进行中的任务"), { button: 2, clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole("menuitem", { name: /^删除任务$/ }));
    fireEvent.click(await screen.findByRole("button", { name: "取消并删除" }));
    await screen.findByText("这个任务取消不了");
    expect(deleteTask).not.toHaveBeenCalled();
  });

  it("已结束（已取消）的任务：取消灰着（已在终态），说明收在标签后面的问号里、点了才看得到；删除可用，过二次确认", async () => {
    const { cancelTask, deleteTask } = renderList([rowOf({ id: "t-done", title: "已结束的任务", status: "cancelled" })]);
    fireEvent.contextMenu(row("已结束的任务"), { button: 2, clientX: 10, clientY: 10 });
    const cancel = screen.getByRole("menuitem", { name: /^取消任务$/ });
    expect(cancel).toHaveAttribute("aria-disabled", "true");
    // 说明没有挤在标签后面，菜单里也还没有它
    expect(screen.queryByText("已结束的任务不能再取消")).toBeNull();
    // 点问号：说明在菜单里展开；菜单不关、取消没有被调用
    fireEvent.click(screen.getByRole("button", { name: "帮助" }));
    expect(screen.getByText("已结束的任务不能再取消")).toBeInTheDocument();
    expect(cancelTask).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeInTheDocument();
    // 再点一次收起
    fireEvent.click(screen.getByRole("button", { name: "帮助" }));
    expect(screen.queryByText("已结束的任务不能再取消")).toBeNull();
    // 灰着的项点了也没反应：不取消、菜单不关
    fireEvent.click(cancel);
    expect(cancelTask).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitem", { name: /^删除任务$/ }));
    // 二次确认弹窗：还没确认之前不删。已结束的任务不用先取消。
    expect(deleteTask).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    expect(dialog).not.toHaveTextContent("会先取消");
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(deleteTask).toHaveBeenCalledWith("t-done"));
    expect(cancelTask).not.toHaveBeenCalled();
  });

  it("确认弹窗里点取消：不删", async () => {
    const { deleteTask } = renderList([rowOf({ id: "t-done", title: "已结束的任务", status: "done" })]);
    fireEvent.contextMenu(row("已结束的任务"), { button: 2, clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole("menuitem", { name: /删除任务/ }));
    fireEvent.click(await screen.findByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(deleteTask).not.toHaveBeenCalled();
  });

  it("菜单里点「取消任务」：调用现有的取消，之后列表数据由数据层刷新", async () => {
    const { cancelTask, deleteTask } = renderList([rowOf({ id: "t-live", title: "进行中的任务", status: "active" })]);
    fireEvent.contextMenu(row("进行中的任务"), { button: 2, clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole("menuitem", { name: /取消任务/ }));
    await waitFor(() => expect(cancelTask).toHaveBeenCalledWith("t-live"));
    expect(deleteTask).not.toHaveBeenCalled();
  });

  it("列表里有多条已结束的任务：确认框整张列表只有一张，写的是被删那一条的名字，确认后删的也是那一条", async () => {
    const { deleteTask } = renderList([
      rowOf({ id: "t-first", title: "第一条已结束", status: "done" }),
      rowOf({ id: "t-second", title: "第二条已结束", status: "cancelled" }),
      rowOf({ id: "t-third", title: "第三条已结束", status: "done" }),
    ]);
    fireEvent.contextMenu(row("第二条已结束"), { button: 2, clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole("menuitem", { name: /删除任务/ }));
    const dialog = await screen.findByRole("dialog");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(dialog).toHaveTextContent("第二条已结束");
    expect(dialog).not.toHaveTextContent("第一条已结束");
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(deleteTask).toHaveBeenCalledWith("t-second"));
    expect(deleteTask).not.toHaveBeenCalledWith("t-first");
    expect(deleteTask).not.toHaveBeenCalledWith("t-third");
    // 删完这一条，确认框收起；换一条再删，写的换成那一条。
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.contextMenu(row("第三条已结束"), { button: 2, clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole("menuitem", { name: /删除任务/ }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("第三条已结束");
  });
});

/**
 * 归档与多选（v0.10.1 需求11）：右键「归档 / 取消归档」、默认收起的「已归档」、右键 →「多选」之后
 * 勾完一键归档 / 取消归档 / 删除。归档和批量删除是数据层的两个函数（替身），这里数调用。
 * 怎么归组在 features/command-center/labels-archive.test.ts，多选的规矩在
 * components/sidebar/sidebar-multi-select.test.tsx，这里不重复。
 */
function renderArchiveList(tasks: TaskListItem[]) {
  const archiveTasks = vi.fn(async () => {});
  const deleteTasks = vi.fn(async () => {});
  const cancelTask = vi.fn(async () => {});
  const selectTask = vi.fn();
  const state = { ...stateOf(tasks), selectTask, cancelTask, archiveTasks, deleteTasks } as unknown as CommandCenterState;
  render(
    <CommandCenterContext.Provider value={state}>
      <TaskList />
    </CommandCenterContext.Provider>,
  );
  return { archiveTasks, deleteTasks, cancelTask, selectTask };
}

const groupTitles = () =>
  [...document.querySelectorAll("[data-task-group]")].map(
    (section) => (section.querySelector("[data-sidebar-group]")?.textContent ?? "").replace(/\s+/g, ""),
  );
const archivedHeader = () => screen.getByRole("button", { name: /^已归档\(\d+\)/ });
const bar = () => screen.queryByRole("toolbar", { name: "批量操作" });
const rightClick = (name: string) => fireEvent.contextMenu(row(name), { button: 2, clientX: 10, clientY: 10 });
const menuItem = (name: string | RegExp) => screen.getByRole("menuitem", { name });
/** 右键某一行 →「多选」：进多选态并把这一行勾上。 */
const enterMulti = (name: string) => {
  rightClick(name);
  fireEvent.click(menuItem("多选"));
};

describe("任务列表 · 归档与多选——需求11", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh");
  });

  it("归档了的收在最后、默认收起的「已归档」里，不看它是什么状态；没有归档的就没有这一组", () => {
    renderArchiveList([
      rowOf({ id: "t-live", title: "进行中的任务", status: "active" }),
      rowOf({ id: "t-done", title: "已结束的任务", status: "done", archived: true }),
      rowOf({ id: "t-need", title: "归档的待处理", status: "attention", archived: true }),
    ]);
    expect(groupTitles()).toEqual(["进行中(1)", "已归档(2)"]);
    expect(screen.queryByRole("button", { name: /已结束的任务/ })).toBeNull();
    expect(archivedHeader()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(archivedHeader());
    expect(row("已结束的任务")).toHaveAttribute("data-task-archived", "true");
    expect(row("归档的待处理")).toBeInTheDocument();
  });

  it("右键「归档」：把这个任务交出去归档；归档了的右键是「取消归档」；归档不改它的状态", async () => {
    const { archiveTasks } = renderArchiveList([
      rowOf({ id: "t-live", title: "进行中的任务", status: "active" }),
      rowOf({ id: "t-arch", title: "归档的任务", status: "active", archived: true }),
    ]);
    rightClick("进行中的任务");
    fireEvent.click(menuItem("归档"));
    await waitFor(() => expect(archiveTasks).toHaveBeenCalledWith(["t-live"], true));

    fireEvent.click(archivedHeader());
    rightClick("归档的任务");
    expect(screen.queryByRole("menuitem", { name: "归档" })).toBeNull();
    // 归档不改任务自己的状态：还在走的任务照样能取消、也能删（删的时候先取消）
    expect(menuItem(/^取消任务$/)).not.toHaveAttribute("aria-disabled");
    expect(menuItem(/^删除任务$/)).not.toHaveAttribute("aria-disabled");
    fireEvent.click(menuItem("取消归档"));
    await waitFor(() => expect(archiveTasks).toHaveBeenCalledWith(["t-arch"], false));
  });

  it("右键 →「多选」：这一行已经勾上；点别的行是勾 / 不勾，不会选中它；操作栏点「归档」把勾着的交出去并退出多选", async () => {
    const { archiveTasks, selectTask } = renderArchiveList([
      rowOf({ id: "t-1", title: "第一个任务", status: "active" }),
      rowOf({ id: "t-2", title: "第二个任务", status: "active" }),
    ]);
    enterMulti("第一个任务");
    expect(bar()).toHaveTextContent("已选 1 项");
    expect(row("第一个任务")).toHaveAttribute("aria-pressed", "true");
    expect(document.querySelector("[data-task-list] [data-row-light]")).toBeNull();

    fireEvent.click(row("第二个任务"));
    expect(row("第二个任务")).toHaveAttribute("aria-pressed", "true");
    expect(bar()).toHaveTextContent("已选 2 项");
    fireEvent.click(row("第一个任务"));
    expect(bar()).toHaveTextContent("已选 1 项");
    expect(selectTask).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "归档" }));
    await waitFor(() => expect(archiveTasks).toHaveBeenCalledWith(["t-2"], true));
    await waitFor(() => expect(bar()).toBeNull());
  });

  it("勾的全是已归档的：操作栏的按钮是「取消归档」；Esc 退出多选；分组标题前的勾选框一次勾上整组", async () => {
    const { archiveTasks } = renderArchiveList([
      rowOf({ id: "t-live", title: "进行中的任务", status: "active" }),
      rowOf({ id: "t-arch", title: "归档的任务", status: "done", archived: true }),
    ]);
    fireEvent.click(archivedHeader());
    enterMulti("归档的任务");
    expect(screen.getByRole("button", { name: "取消归档" })).toBeInTheDocument();
    // 分组的次序：进行中 / 已归档
    expect(screen.getAllByRole("checkbox").map((box) => box.getAttribute("aria-checked"))).toEqual(["false", "true"]);
    fireEvent.click(screen.getAllByRole("checkbox")[0]);
    expect(bar()).toHaveTextContent("已选 2 项");
    expect(screen.getAllByRole("checkbox")[0]).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByRole("button", { name: "归档" }));
    await waitFor(() => expect(archiveTasks).toHaveBeenCalledWith(["t-live"], true));
    await waitFor(() => expect(bar()).toBeNull());

    enterMulti("进行中的任务");
    fireEvent.keyDown(document.querySelector("[data-task-list]") as HTMLElement, { key: "Escape" });
    expect(bar()).toBeNull();
  });

  it("批量删除：确认框写明删几个、其中有几个还没结束会先取消；确认后先取消没结束的，再把勾着的全部删除", async () => {
    const { cancelTask, deleteTasks } = renderArchiveList([
      rowOf({ id: "t-live", title: "进行中的任务", status: "active" }),
      rowOf({ id: "t-done", title: "已结束的任务", status: "done" }),
      rowOf({ id: "t-cancelled", title: "已取消的任务", status: "cancelled" }),
    ]);
    enterMulti("已结束的任务");
    fireEvent.click(row("进行中的任务"));
    fireEvent.click(row("已取消的任务"));
    expect(bar()).toHaveTextContent("已选 3 项");

    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("将删除 3 个任务");
    expect(dialog).toHaveTextContent("其中有 1 个还没结束，会先取消再删除");
    expect(cancelTask).not.toHaveBeenCalled();
    expect(deleteTasks).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(cancelTask).not.toHaveBeenCalled();
    expect(deleteTasks).not.toHaveBeenCalled();
    expect(bar()).toHaveTextContent("已选 3 项");

    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "删除 3 个" }));
    await waitFor(() => expect(deleteTasks).toHaveBeenCalledWith(["t-done", "t-live", "t-cancelled"]));
    await waitFor(() => expect(bar()).toBeNull());
    // 只取消没结束的那一个；取消在删除之前
    expect(cancelTask).toHaveBeenCalledTimes(1);
    expect(cancelTask).toHaveBeenCalledWith("t-live");
    expect(cancelTask.mock.invocationCallOrder[0]).toBeLessThan(deleteTasks.mock.invocationCallOrder[0]);
  });

  it("批量删除时取消有一条没成：停在那儿，一条都不删，说取消的原因", async () => {
    const { cancelTask, deleteTasks } = renderArchiveList([
      rowOf({ id: "t-live", title: "进行中的任务", status: "active" }),
      rowOf({ id: "t-done", title: "已结束的任务", status: "done" }),
    ]);
    cancelTask.mockRejectedValueOnce(new Error("取消不了"));
    enterMulti("已结束的任务");
    fireEvent.click(row("进行中的任务"));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    fireEvent.click(await screen.findByRole("button", { name: "删除 2 个" }));
    await screen.findByText("取消不了");
    expect(deleteTasks).not.toHaveBeenCalled();
  });

  // 评审遗留第 2 条：批量删里混进一个「勾选后、点删除前」恰好自己结束的任务——
  // 取消它报「已完成，不能再取消」，不再因为这一条把整批停住：其余照删，它也删。
  it("批量删里有一条恰好已结束（取消报 TASK_DONE:）：不整批停，其余照删、它也删", async () => {
    const { cancelTask, deleteTasks } = renderArchiveList([
      rowOf({ id: "t-live", title: "进行中的任务", status: "active" }),
      rowOf({ id: "t-done", title: "已结束的任务", status: "done" }),
      rowOf({ id: "t-just", title: "刚结束的任务", status: "active" }),
    ]);
    // 选择次序：t-done（已结束，不用取消）→ t-live → t-just；第二次取消落在 t-just 上
    cancelTask.mockResolvedValueOnce(undefined);
    cancelTask.mockRejectedValueOnce(new Error("TASK_DONE:任务已完成，不能再取消"));
    enterMulti("已结束的任务");
    fireEvent.click(row("进行中的任务"));
    fireEvent.click(row("刚结束的任务"));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    fireEvent.click(await screen.findByRole("button", { name: "删除 3 个" }));
    await waitFor(() => expect(deleteTasks).toHaveBeenCalledWith(["t-done", "t-live", "t-just"]));
    // 没报错；已结束的那个（t-done）不用取消，另两个没结束的都试过取消
    expect(cancelTask).toHaveBeenCalledTimes(2);
    expect(cancelTask).toHaveBeenCalledWith("t-live");
    expect(cancelTask).toHaveBeenCalledWith("t-just");
    await waitFor(() => expect(bar()).toBeNull());
  });

  it("勾着的全是还没结束的：「删除」照样能点；确认框写明会先取消；确认后先取消再删除", async () => {
    const { cancelTask, deleteTasks } = renderArchiveList([rowOf({ id: "t-live", title: "进行中的任务", status: "active" })]);
    enterMulti("进行中的任务");
    const del = screen.getByRole("button", { name: "删除" });
    expect(del).not.toBeDisabled();
    fireEvent.click(del);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("将删除 1 个任务");
    expect(dialog).toHaveTextContent("其中有 1 个还没结束，会先取消再删除");
    fireEvent.click(screen.getByRole("button", { name: "删除 1 个" }));
    await waitFor(() => expect(deleteTasks).toHaveBeenCalledWith(["t-live"]));
    expect(cancelTask).toHaveBeenCalledWith("t-live");
    expect(cancelTask.mock.invocationCallOrder[0]).toBeLessThan(deleteTasks.mock.invocationCallOrder[0]);
  });

  it("多选态里右键：勾着的都能删（不看结束没结束）", () => {
    renderArchiveList([rowOf({ id: "t-live", title: "进行中的任务", status: "active" })]);
    enterMulti("进行中的任务");
    rightClick("进行中的任务");
    expect(menuItem("删除 1 项")).toBeInTheDocument();
  });
});

/**
 * 需求16：右键菜单每一项都带图标。单个菜单七项（重命名 / 取消任务 / 删除任务 / 悬浮窗口 / 加入分组 / 归档 / 多选
 * ——其中「重命名」「悬浮窗口」「加入分组」是需求20 / 18 / 19 加的，照同一条规矩带图标）
 * 与多选菜单各项都是「图标 + 文字」，图标尺寸（h-3.5 w-3.5）与和文字的间距（mr-2）
 * 是同一条规矩；删除项沿用危险色（text-(--state-err-ink)）。
 * 图标规矩见需求16 批次01 的 02-分析与方案「图标规矩」一节。
 */
describe("任务列表右键菜单 · 需求16：每一项都带图标", () => {
  /** 图标规矩：14px（h-3.5 w-3.5）+ 与文字间距 8px（mr-2）。 */
  const ICON_RULE = ["h-3.5", "w-3.5", "mr-2"];
  const expectIconed = (item: Element) => {
    const svg = item.querySelector("svg");
    expect(svg, `菜单项「${item.textContent}」没有图标`).not.toBeNull();
    const cls = (svg!.getAttribute("class") ?? "").split(/\s+/);
    for (const token of ICON_RULE) {
      expect(cls, `「${item.textContent}」的图标缺 ${token}`).toContain(token);
    }
  };

  it("单个菜单七项都是「图标 + 文字」，规矩一致；取消任务=Ban、删除任务=Trash2 带危险色", () => {
    renderList([rowOf({ id: "t-live", title: "进行中的任务", status: "active" })]);
    fireEvent.contextMenu(row("进行中的任务"), { button: 2, clientX: 10, clientY: 10 });
    const items = [...document.querySelectorAll("[role='menu'] [role='menuitem']")];
    // 七项 = 原四项（取消任务 / 删除任务 / 归档 / 多选）+ 需求20「重命名」+ 需求18「悬浮窗口」+ 需求19「加入分组」
    expect(items).toHaveLength(7);
    for (const item of items) expectIconed(item);
    expect(document.querySelector("[role='menuitem'] svg.lucide-ban")).not.toBeNull();
    const del = screen.getByRole("menuitem", { name: /^删除任务$/ });
    expect(del.querySelector("svg.lucide-trash-2")).not.toBeNull();
    expect((del.querySelector("svg")!.getAttribute("class") ?? "").split(/\s+/)).toContain("text-(--state-err-ink)");
  });

  it("多选态的右键菜单各项都带图标，规矩一致", () => {
    renderArchiveList([rowOf({ id: "t-live", title: "进行中的任务", status: "active" })]);
    enterMulti("进行中的任务");
    rightClick("进行中的任务");
    const items = [...document.querySelectorAll("[role='menu'] [role='menuitem']")];
    // 勾着 1 项、没归档：菜单是「归档 1 项」「删除 1 项」两项
    expect(items).toHaveLength(2);
    for (const item of items) expectIconed(item);
  });

  it("英文界面下同样：单个菜单七项都是「图标 + 文字」", async () => {
    renderList([rowOf({ id: "t-live", title: "进行中的任务", status: "active" })]);
    await i18n.changeLanguage("en");
    try {
      fireEvent.contextMenu(screen.getByRole("button", { name: /进行中的任务/ }), { button: 2, clientX: 10, clientY: 10 });
      expect(screen.getByRole("menuitem", { name: /^Cancel task$/ })).toBeInTheDocument();
      const items = [...document.querySelectorAll("[role='menu'] [role='menuitem']")];
      expect(items).toHaveLength(7);
      for (const item of items) expectIconed(item);
    } finally {
      await i18n.changeLanguage("zh");
    }
  });
});

/**
 * 需求18 · 任务列表右键「悬浮窗口」：点了开任务主会话的悬浮窗（同一个任务只开一个、再点聚焦由
 * openFloatingSession 自己管，这里数调用与入参）；主会话还没建出来时这一项灰掉、旁边写「会话还没开始」；
 * 归档了的任务照样能悬浮；多选态不加这一项。开窗要的四样（会话号、会话名、智能体、项目）从
 * `command_center_lead_session` 来，窗口名用任务标题——与指挥台「会话」页签里悬浮主会话的同一口径。
 */
describe("任务列表右键「悬浮窗口」——需求18", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("zh");
    getLeadSessionStub.mockReset();
    openFloatingSessionStub.mockClear();
  });

  it("主会话已建出来：这一项可点（带图标、合需求16 的规矩），点了问主会话信息、开悬浮窗——会话号、任务名、智能体、目录、任务号都带对", async () => {
    getLeadSessionStub.mockResolvedValue({
      task_id: "t-live",
      session_id: "sess-lead-1234",
      project_path: "D:\\hub\\command-center\\dispatcher",
      project_encoded: "hub-dispatcher",
      agent_id: "jishu-self",
    });
    renderArchiveList([
      rowOf({ id: "t-live", title: "进行中的任务", status: "active", dispatcher_session_id: "sess-lead-1234" }),
    ]);
    fireEvent.contextMenu(row("进行中的任务"), { button: 2, clientX: 10, clientY: 10 });
    const item = menuItem("悬浮窗口");
    expect(item).not.toHaveAttribute("aria-disabled");
    // 需求16 的图标规矩：lucide 图标在前、h-3.5 w-3.5 mr-2
    const icon = item.querySelector("svg");
    expect(icon).not.toBeNull();
    expect(icon).toHaveClass("h-3.5", "w-3.5", "mr-2");
    fireEvent.click(item);
    await waitFor(() =>
      expect(openFloatingSessionStub).toHaveBeenCalledWith(
        "sess-lead-1234",
        "进行中的任务",
        "jishu-self",
        "hub-dispatcher",
        undefined,
        "t-live",
      ),
    );
    expect(getLeadSessionStub).toHaveBeenCalledWith("t-live");
  });

  it("主会话还没建出来（会话号为空）：这一项灰掉、旁边写「会话还没开始」，点了不开窗也不问", () => {
    renderArchiveList([rowOf({ id: "t-new", title: "刚发起的任务", status: "active", dispatcher_session_id: null })]);
    fireEvent.contextMenu(row("刚发起的任务"), { button: 2, clientX: 10, clientY: 10 });
    const item = menuItem(/^悬浮窗口/);
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveClass("opacity-50");
    expect(item).toHaveTextContent("会话还没开始");
    fireEvent.click(item);
    expect(getLeadSessionStub).not.toHaveBeenCalled();
    expect(openFloatingSessionStub).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("会话号还是临时号（pending-）：也算「还没开始」，同样灰掉（与后端 is_transient_session_id 同一条规则）", () => {
    renderArchiveList([
      rowOf({ id: "t-pending", title: "临时号的任务", status: "active", dispatcher_session_id: "pending-abc" }),
    ]);
    fireEvent.contextMenu(row("临时号的任务"), { button: 2, clientX: 10, clientY: 10 });
    const item = menuItem(/^悬浮窗口/);
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveTextContent("会话还没开始");
    fireEvent.click(item);
    expect(getLeadSessionStub).not.toHaveBeenCalled();
    expect(openFloatingSessionStub).not.toHaveBeenCalled();
  });

  it("点了、但权威值说会话还没落下来（行数据滞后一拍）：不开窗，把原因浮到列表顶上", async () => {
    getLeadSessionStub.mockResolvedValue({
      task_id: "t-live",
      session_id: null,
      project_path: "",
      project_encoded: "",
      agent_id: "jishu-self",
    });
    renderArchiveList([
      rowOf({ id: "t-live", title: "进行中的任务", status: "active", dispatcher_session_id: "sess-lead" }),
    ]);
    rightClick("进行中的任务");
    fireEvent.click(menuItem("悬浮窗口"));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(screen.getByText("会话还没开始")).toBeInTheDocument();
    expect(openFloatingSessionStub).not.toHaveBeenCalled();
  });

  it("归档了的任务照样能悬浮；问主会话信息出了错，原因浮到列表顶上", async () => {
    getLeadSessionStub.mockRejectedValue(new Error("档案库被占用"));
    renderArchiveList([
      rowOf({ id: "t-arch", title: "归档的任务", status: "done", archived: true, dispatcher_session_id: "sess-arch" }),
    ]);
    fireEvent.click(archivedHeader());
    rightClick("归档的任务");
    expect(menuItem("悬浮窗口")).not.toHaveAttribute("aria-disabled");
    fireEvent.click(menuItem("悬浮窗口"));
    await screen.findByText("档案库被占用");
    expect(openFloatingSessionStub).not.toHaveBeenCalled();
  });

  it("多选态的右键菜单里没有「悬浮窗口」（一次悬浮几个没有意义）", () => {
    renderArchiveList([
      rowOf({ id: "t-live", title: "进行中的任务", status: "active", dispatcher_session_id: "sess-1" }),
    ]);
    enterMulti("进行中的任务");
    rightClick("进行中的任务");
    expect(screen.queryByRole("menuitem", { name: /悬浮窗口/ })).toBeNull();
  });

  it("英文界面下同样：菜单项与灰态原因都是英文", async () => {
    renderArchiveList([rowOf({ id: "t-new", title: "Fresh task", status: "active", dispatcher_session_id: null })]);
    await i18n.changeLanguage("en");
    fireEvent.contextMenu(row("Fresh task"), { button: 2, clientX: 10, clientY: 10 });
    const item = screen.getByRole("menuitem", { name: /Floating Window/ });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveTextContent("Session not started yet");
    await i18n.changeLanguage("zh");
  });
});

/**
 * 任务列表右键「重命名」——需求20：菜单里多一项（带图标，照需求16 的规矩），点了名字原地
 * 变成输入框：回车保存、Esc 取消、点别处也算保存、空名存不了、超过 40 个字截到 40。
 * 改名命令是数据层的一个函数（替身），这里数调用；「列表里显示新名字」按数据层重查回来的
 * 清单重渲染后核对（真实链路：命令成功 → afterChange 重查 → 行显示新名）。
 */
function renderRenameList(tasks: TaskListItem[]) {
  const renameTask = vi.fn(async (_taskId: string, _title: string) => {});
  const state = { ...stateOf(tasks), renameTask } as unknown as CommandCenterState;
  const view = render(
    <CommandCenterContext.Provider value={state}>
      <TaskList />
    </CommandCenterContext.Provider>,
  );
  const rerenderWith = (next: TaskListItem[]) =>
    view.rerender(
      <CommandCenterContext.Provider value={{ ...state, tasks: next } as unknown as CommandCenterState}>
        <TaskList />
      </CommandCenterContext.Provider>,
    );
  return { renameTask, rerenderWith };
}

const renameItem = () => screen.getByRole("menuitem", { name: /重命名/ });
/** 右键 →「重命名」→ 行内的输入框。 */
async function openEditor(title: string) {
  rightClick(title);
  fireEvent.click(renameItem());
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  const box = screen.getByRole("textbox") as HTMLInputElement;
  expect(box).toHaveValue(title);
  return box;
}

describe("任务列表右键「重命名」——需求20", () => {
  it("菜单里有「重命名」这一项，带图标（照需求16 的规矩：lucide 图标在前、h-3.5 w-3.5 mr-2）；多选态没有这一项", () => {
    renderRenameList([rowOf({ id: "t1", title: "要改名的任务", status: "active" })]);
    // 先验多选态（这一项没有；一次改几个没有意义），退出多选后再验单项菜单与图标。
    enterMulti("要改名的任务");
    rightClick("要改名的任务");
    expect(screen.queryByRole("menuitem", { name: /重命名/ })).toBeNull();
    // 菜单开着时行被 aria-hidden：先把菜单关掉（Esc），再退出多选。
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.keyDown(row("要改名的任务"), { key: "Escape" });
    rightClick("要改名的任务");
    const item = renameItem();
    const icon = item.querySelector("svg");
    expect(icon).not.toBeNull();
    expect(icon).toHaveClass("h-3.5", "w-3.5", "mr-2");
  });

  it("输入新名字回车：调改名命令；数据层重查回来后列表行显示新名字", async () => {
    const original = [rowOf({ id: "t1", title: "要改名的任务", status: "active" })];
    const { renameTask, rerenderWith } = renderRenameList(original);
    const box = await openEditor("要改名的任务");
    fireEvent.change(box, { target: { value: "支架" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(renameTask).toHaveBeenCalledWith("t1", "支架"));
    // 数据层重查回来的清单（替身模拟）：行的标题、悬浮提示都是新名字。
    rerenderWith([rowOf({ id: "t1", title: "支架", status: "active" })]);
    expect(row("支架")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("Esc 取消：不调命令，名字不变", async () => {
    const { renameTask } = renderRenameList([rowOf({ id: "t1", title: "要改名的任务", status: "active" })]);
    const box = await openEditor("要改名的任务");
    fireEvent.change(box, { target: { value: "改了一半" } });
    fireEvent.keyDown(box, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    expect(renameTask).not.toHaveBeenCalled();
    expect(row("要改名的任务")).toBeInTheDocument();
  });

  it("点别处（输入框外真按下）：也算保存——2026-12-26 修复轮 P-8 起「点别处」认指针不认失焦", async () => {
    const { renameTask } = renderRenameList([rowOf({ id: "t1", title: "要改名的任务", status: "active" })]);
    const box = await openEditor("要改名的任务");
    fireEvent.change(box, { target: { value: "点了别处" } });
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(renameTask).toHaveBeenCalledWith("t1", "点了别处"));
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("键盘 Tab 走人：也算保存（失焦唯一认键盘的场合；指针外的失焦一律领回焦点）", async () => {
    const { renameTask } = renderRenameList([rowOf({ id: "t1", title: "要改名的任务", status: "active" })]);
    const box = await openEditor("要改名的任务");
    fireEvent.change(box, { target: { value: "Tab 走人" } });
    fireEvent.keyDown(box, { key: "Tab" });
    fireEvent.blur(box);
    await waitFor(() => expect(renameTask).toHaveBeenCalledWith("t1", "Tab 走人"));
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("菜单收起的焦点还原晚一拍来（2026-12-26 集中测试 P-8 真机时序）：不当成「点别处」，焦点领回编辑框接着编辑", async () => {
    const { renameTask } = renderRenameList([rowOf({ id: "t1", title: "要改名的任务", status: "active" })]);
    const box = await openEditor("要改名的任务");
    // Radix 菜单出场动画结束后 FocusScope 的卸载清理才把焦点还原给菜单打开前的那个元素
    //（真机上就是这一行）——晚到的还原抢走刚聚焦的编辑框的焦点：那一刻的 blur 不得当成
    //「点别处」提交（名字没变 → 编辑框原地收起 = 真机 6 条 × 2 遍的红），焦点要领回来。
    fireEvent.change(box, { target: { value: "改了一半" } });
    // 改名中行的标题就是输入框本身，按角色名找不回行钮——直接按 data-task-id 拿。
    const rowButton = document.querySelector<HTMLButtonElement>("button[data-task-id='t1']");
    expect(rowButton).not.toBeNull();
    act(() => {
      rowButton!.focus();
    });
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(screen.getByRole("textbox")).toBe(box);
    expect(box).toHaveValue("改了一半");
    expect(renameTask).not.toHaveBeenCalled();
    // 焦点稳住以后接着编辑照样提交（草稿与光标没被领回动作打断）。
    fireEvent.change(box, { target: { value: "改了一半补全" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(renameTask).toHaveBeenCalledWith("t1", "改了一半补全"));
  });

  it("空名字、只有空格的名字存不了：回车不关编辑框，点别处恢复原名，都不调命令", async () => {
    const { renameTask } = renderRenameList([rowOf({ id: "t1", title: "要改名的任务", status: "active" })]);
    const box = await openEditor("要改名的任务");
    fireEvent.change(box, { target: { value: "   " } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(renameTask).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toBeInTheDocument();
    // 点别处：空白存不了的那类放弃，恢复显示原来的名字。
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    expect(renameTask).not.toHaveBeenCalled();
    expect(row("要改名的任务")).toBeInTheDocument();
  });

  it("超过 40 个字：提交时截到 40（后端还会再截一道）", async () => {
    const { renameTask } = renderRenameList([rowOf({ id: "t1", title: "要改名的任务", status: "active" })]);
    const box = await openEditor("要改名的任务");
    fireEvent.change(box, { target: { value: "字".repeat(50) } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(renameTask).toHaveBeenCalled());
    // 与建任务同一条口径：39 个字 + 省略号（后端 truncate_chars）。
    expect(renameTask.mock.calls[0][1]).toBe("字".repeat(39) + "…");
  });

  it("英文界面下同样：这一项叫 Rename", () => {
    renderRenameList([rowOf({ id: "t1", title: "Fresh task", status: "active" })]);
    return i18n.changeLanguage("en").then(() => {
      fireEvent.contextMenu(row("Fresh task"), { button: 2, clientX: 10, clientY: 10 });
      expect(screen.getByRole("menuitem", { name: /Rename/ })).toBeInTheDocument();
      return i18n.changeLanguage("zh");
    });
  });
});

/**
 * 任务列表右键「加入分组」与列表最上面的分组节——需求19。分组存档案库（后端命令替身在数据层
 * 用例里验过），这里验界面：子菜单（列已有的分组 +「新建分组…」弹起名框、满了灰掉）、移出分组、
 * 分组节在最上面按建的先后排（空分组也显示、标题条收起展开、显示名字和任务数）、标题条右键
 * 改名（行内）与删除（确认框写明任务不会删）、归档优先、搜索搜得到分组里的任务、英文界面。
 */
function renderGroupList(tasks: TaskListItem[], groups: TaskGroupInfo[], query = "") {
  const setTaskGroup = vi.fn(async (_taskId: string, _groupId: string | null) => {});
  const createTaskGroup = vi.fn(
    async (name: string) => ({ id: `group-new-${groups.length + 1}`, name, created_at: 1000 + groups.length + 1 }),
  );
  const renameTaskGroup = vi.fn(async (_groupId: string, _name: string) => {});
  const deleteTaskGroup = vi.fn(async (_groupId: string) => {});
  const state = { ...stateOf(tasks), groups, setTaskGroup, createTaskGroup, renameTaskGroup, deleteTaskGroup } as unknown as CommandCenterState;
  const view = render(
    <CommandCenterContext.Provider value={state}>
      <TaskList query={query} />
    </CommandCenterContext.Provider>,
  );
  const rerenderWith = (nextQuery = query) =>
    view.rerender(
      <CommandCenterContext.Provider value={state}>
        <TaskList query={nextQuery} />
      </CommandCenterContext.Provider>,
    );
  return { setTaskGroup, createTaskGroup, renameTaskGroup, deleteTaskGroup, rerenderWith };
}

const groupOf = (id: string, name: string, created_at: number): TaskGroupInfo => ({ id, name, created_at });
/** 清单里的分组节，按画出来的先后（自己建的分组节在前，状态分组在后）。 */
const allSections = () => Array.from(document.querySelectorAll<HTMLElement>("[data-task-group]"));
const addGroupTrigger = () => screen.getByRole("menuitem", { name: /^加入分组/ });
/** 右键 →「加入分组」▸ 展开子菜单，等子菜单（第二个菜单层）出现。jsdom 里悬停的指针方向
 * 逻辑推不动 Radix 的展开，用回车键展开（键盘那一路，OPEN_KEYS 同款）。 */
async function openGroupSubmenu(title: string) {
  rightClick(title);
  const trigger = addGroupTrigger();
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "ArrowRight" });
  await waitFor(() => expect(screen.getAllByRole("menu").length).toBeGreaterThan(1));
}

describe("任务列表右键「加入分组」——需求19", () => {
  const groups = [groupOf("g1", "常看", 1), groupOf("g2", "后建的", 2)];

  it("子菜单列已有的分组 +「新建分组…」：选已有的把任务放进那个分组；「新建分组…」弹起名框，回车建完这个任务就进那个分组", async () => {
    const { setTaskGroup, createTaskGroup } = renderGroupList(
      [rowOf({ id: "t1", title: "要分组的任务", status: "active" })],
      groups,
    );
    await openGroupSubmenu("要分组的任务");
    // 子菜单里是已有的分组（照档案库给的先后）+「新建分组…」。
    expect(screen.getAllByRole("menuitem", { name: "常看" })[0]).toBeInTheDocument();
    expect(screen.getAllByRole("menuitem", { name: "后建的" })[0]).toBeInTheDocument();
    // 没进分组的任务没有「移出分组」——移无可移。
    expect(screen.queryByRole("menuitem", { name: /^移出分组/ })).toBeNull();
    fireEvent.click(screen.getAllByRole("menuitem", { name: "常看" })[0]);
    await waitFor(() => expect(setTaskGroup).toHaveBeenCalledWith("t1", "g1"));

    // 「新建分组…」：弹起名框，回车建分组；建完这个任务就进那个分组。
    await openGroupSubmenu("要分组的任务");
    fireEvent.click(screen.getAllByRole("menuitem", { name: "新建分组…" })[0]);
    const dialog = await screen.findByRole("dialog", { name: "新建分组" });
    expect(dialog).toBeInTheDocument();
    const box = screen.getByRole("textbox", { name: "分组的新名字" }) as HTMLInputElement;
    fireEvent.change(box, { target: { value: "下一个" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(createTaskGroup).toHaveBeenCalledWith("下一个"));
    await waitFor(() => expect(setTaskGroup).toHaveBeenCalledWith("t1", "group-new-3"));
  });

  it("已在分组里的：菜单里有「移出分组」，点了回到普通列表；再选别的分组就是挪过去（一个任务只在一个分组里）", async () => {
    const { setTaskGroup } = renderGroupList(
      [rowOf({ id: "t1", title: "在分组里的任务", status: "active", group_id: "g1" })],
      groups,
    );
    await openGroupSubmenu("在分组里的任务");
    expect(screen.getByRole("menuitem", { name: /^移出分组/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: /^移出分组/ }));
    await waitFor(() => expect(setTaskGroup).toHaveBeenCalledWith("t1", null));

    await openGroupSubmenu("在分组里的任务");
    fireEvent.click(screen.getAllByRole("menuitem", { name: "后建的" })[0]);
    await waitFor(() => expect(setTaskGroup).toHaveBeenCalledWith("t1", "g2"));
  });

  it("建满 5 个：子菜单里「新建分组…」灰掉，写着「最多 5 个分组」", async () => {
    const five = [1, 2, 3, 4, 5].map((n) => groupOf(`g${n}`, `第${n}组`, n));
    renderGroupList([rowOf({ id: "t1", title: "要分组的任务", status: "active" })], five);
    await openGroupSubmenu("要分组的任务");
    const item = screen.getAllByRole("menuitem", { name: /最多 5 个分组/ })[0];
    expect(item).toHaveAttribute("aria-disabled", "true");
    // 灰掉的点了不动（不弹起名框）。
    fireEvent.click(item);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getAllByRole("menuitem", { name: /最多 5 个分组/ })[0]).toBeInTheDocument();
  });
});

describe("列表最上面的分组节——需求19", () => {
  const groups = [groupOf("g1", "先建的", 1), groupOf("g2", "空着的", 2)];

  it("分组节在最上面、按建的先后排；标题条显示名字和任务数；空分组也显示；能收起展开", () => {
    renderGroupList(
      [
        rowOf({ id: "t1", title: "分组里的任务", status: "active", group_id: "g1" }),
        rowOf({ id: "t2", title: "没分组的任务", status: "attention" }),
      ],
      groups,
    );
    const sections = allSections();
    expect(sections.map((node) => node.getAttribute("data-task-group"))).toEqual(["g1", "g2", "attention"]);
    // 空分组照常显示（确认83，不然没法往里加）；计数是它此刻的任务数。
    expect(sections[1]).toHaveTextContent("空着的");
    expect(sections[1]).toHaveTextContent("(0)");
    expect(sections[0]).toHaveTextContent("先建的");
    expect(sections[0]).toHaveTextContent("(1)");
    // 收起展开：点标题条把「先建的」收起，任务行没了，再点回来。
    fireEvent.click(screen.getByRole("button", { name: /先建的/ }));
    expect(screen.queryByRole("button", { name: /分组里的任务/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /先建的/ }));
    expect(screen.getByRole("button", { name: /分组里的任务/ })).toBeInTheDocument();
  });

  it("归档优先：分组里的任务归档后只出现在「已归档」里、不占分组的位置（分组节计数变 0）", () => {
    renderGroupList(
      [
        rowOf({ id: "t1", title: "分组里的任务", status: "active", group_id: "g1", archived: true }),
        rowOf({ id: "t2", title: "没分组的任务", status: "attention" }),
      ],
      groups,
    );
    const sections = allSections();
    expect(sections[0]).toHaveTextContent("(0)");
    expect(screen.queryByRole("button", { name: /分组里的任务/ })).toBeNull();
    // 已归档在最后（默认收起）；展开后归档的任务在那里（取消归档后数据没动过，它自己回分组）。
    expect(sections[sections.length - 1].getAttribute("data-task-group")).toBe("archived");
    fireEvent.click(screen.getByRole("button", { name: /已归档/ }));
    expect(screen.getByRole("button", { name: /分组里的任务/ })).toBeInTheDocument();
  });

  it("搜索搜得到分组里的任务（照常落在它的分组节里）；没命中任务的分组条不跟着出现", () => {
    const { rerenderWith } = renderGroupList(
      [
        rowOf({ id: "t1", title: "分组里的验证码任务", status: "active", group_id: "g1" }),
        // goal 与别的任务错开：搜索的匹配面是标题 / 目标 / 涉及项目，别让默认的 goal 混进来。
        rowOf({ id: "t2", title: "别的任务", goal: "写文档", status: "active", group_id: "g2" }),
      ],
      groups,
    );
    // 不搜索：两个分组节都在（两个任务都在分组里，状态分组那层没有行）。
    expect(allSections().map((node) => node.getAttribute("data-task-group"))).toEqual(["g1", "g2"]);
    // 搜「验证码」：命中的照常在「先建的」节里；「空着的」节没有命中任务，不出现。
    rerenderWith("验证码");
    expect(allSections().map((node) => node.getAttribute("data-task-group"))).toEqual(["g1"]);
    expect(screen.getByRole("button", { name: /分组里的验证码任务/ })).toBeInTheDocument();
  });

  it("分组标题条右键：能改名（行内编辑，回车保存）能删除（确认框写明任务不会删；不删任务）", async () => {
    const { renameTaskGroup, deleteTaskGroup } = renderGroupList(
      [rowOf({ id: "t1", title: "分组里的任务", status: "active", group_id: "g1" })],
      groups,
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: /先建的/ }), { button: 2 });
    expect(screen.getByRole("menuitem", { name: /重命名分组/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: /重命名分组/ }));
    const box = screen.getByRole("textbox", { name: "分组的新名字" }) as HTMLInputElement;
    expect(box).toHaveValue("先建的");
    fireEvent.change(box, { target: { value: "要紧的" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(renameTaskGroup).toHaveBeenCalledWith("g1", "要紧的"));

    fireEvent.contextMenu(screen.getByRole("button", { name: /要紧的|先建的/ }), { button: 2 });
    fireEvent.click(screen.getByRole("menuitem", { name: /删除分组/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("任务不会删");
    expect(dialog).toHaveTextContent("回到普通列表");
    fireEvent.click(screen.getByRole("button", { name: "删除分组" }));
    await waitFor(() => expect(deleteTaskGroup).toHaveBeenCalledWith("g1"));
  });

  it("英文界面下同样：菜单项与标题条动作是英文", async () => {
    renderGroupList(
      [rowOf({ id: "t1", title: "grouped task", status: "active", group_id: "g1" })],
      [groupOf("g1", "watched", 1)],
    );
    await i18n.changeLanguage("en");
    try {
      // 标题条右键：改 / 删两项是英文。先关掉这个菜单，再开下一个。
      fireEvent.contextMenu(screen.getByRole("button", { name: /watched/ }), { button: 2 });
      expect(screen.getByRole("menuitem", { name: /Rename group/ })).toBeInTheDocument();
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
      // 行的右键：「加入分组」子菜单展开后是 New group…。
      fireEvent.contextMenu(screen.getByRole("button", { name: /grouped task/ }), { button: 2 });
      expect(screen.getByRole("menuitem", { name: /^Add to group/ })).toBeInTheDocument();
      const trigger = screen.getByRole("menuitem", { name: /^Add to group/ });
      trigger.focus();
      fireEvent.keyDown(trigger, { key: "ArrowRight" });
      await waitFor(() => expect(screen.getAllByRole("menu").length).toBeGreaterThan(1));
      expect(screen.getAllByRole("menuitem", { name: "New group…" }).length).toBeGreaterThan(0);
    } finally {
      await i18n.changeLanguage("zh");
    }
  });
});
