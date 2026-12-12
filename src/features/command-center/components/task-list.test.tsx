/**
 * 任务列表右键菜单（2026-12-10 第四个测试包反馈第 12 条）：对一条任务点右键，
 * 菜单里有「取消任务」「删除任务」。取消：没结束的任务可以取消；删除：删除前
 * 二次确认，确认后走现有的删除逻辑（`command_center_delete_task`）；进行中的
 * 任务不能直接删除（先取消、结束之后才能删）——菜单项禁用并写明原因。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import { TaskList } from "./task-list";
import { makeTask } from "../__fixtures__/test-data";
import type { TaskListItem } from "../types";

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: vi.fn(async () => null),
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
  it("进行中的任务：菜单里有「取消任务」「删除任务」两项；取消可用，删除禁用并写明要先取消", () => {
    renderList([rowOf({ id: "t-live", title: "进行中的任务", status: "active" })]);
    fireEvent.contextMenu(row("进行中的任务"), { button: 2, clientX: 10, clientY: 10 });
    const cancel = screen.getByRole("menuitem", { name: /取消任务/ });
    const del = screen.getByRole("menuitem", { name: /删除任务/ });
    expect(cancel).not.toHaveAttribute("data-disabled");
    expect(del).toHaveAttribute("data-disabled");
    // 原因要说清（不靠悬浮提示：禁用的项收不到 pointer 事件）。
    expect(del).toHaveTextContent(/取消.*再删除|先取消/);
  });

  it("已结束（已取消）的任务：取消禁用（已在终态），删除可用；删除要过二次确认，确认后才调用现有删除", async () => {
    const { deleteTask } = renderList([rowOf({ id: "t-done", title: "已结束的任务", status: "cancelled" })]);
    fireEvent.contextMenu(row("已结束的任务"), { button: 2, clientX: 10, clientY: 10 });
    expect(screen.getByRole("menuitem", { name: /取消任务/ })).toHaveAttribute("data-disabled");
    fireEvent.click(screen.getByRole("menuitem", { name: /删除任务/ }));
    // 二次确认弹窗：还没确认之前不删。
    expect(deleteTask).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "删除" }));
    await waitFor(() => expect(deleteTask).toHaveBeenCalledWith("t-done"));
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
  const selectTask = vi.fn();
  const state = { ...stateOf(tasks), selectTask, archiveTasks, deleteTasks } as unknown as CommandCenterState;
  render(
    <CommandCenterContext.Provider value={state}>
      <TaskList />
    </CommandCenterContext.Provider>,
  );
  return { archiveTasks, deleteTasks, selectTask };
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
    // 归档不改任务自己的状态：还在走的任务照样能取消、还不能删
    expect(menuItem(/取消任务/)).not.toHaveAttribute("data-disabled");
    expect(menuItem(/删除任务/)).toHaveAttribute("data-disabled");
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

  it("批量删除：确认框写明删几个；勾了的里面还没结束的不删，确认框里说清有几个不删；只删能删的", async () => {
    const { deleteTasks } = renderArchiveList([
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
    expect(dialog).toHaveTextContent("将删除 2 个任务");
    expect(dialog).toHaveTextContent("另有 1 个还没结束");
    expect(deleteTasks).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(deleteTasks).not.toHaveBeenCalled();
    expect(bar()).toHaveTextContent("已选 3 项");

    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "删除 2 个" }));
    await waitFor(() => expect(deleteTasks).toHaveBeenCalledWith(["t-done", "t-cancelled"]));
    await waitFor(() => expect(bar()).toBeNull());
  });

  it("勾着的全是还没结束的：「删除」按不动，停上去看得到要先取消", () => {
    renderArchiveList([rowOf({ id: "t-live", title: "进行中的任务", status: "active" })]);
    enterMulti("进行中的任务");
    const del = screen.getByRole("button", { name: "删除" });
    expect(del).toBeDisabled();
    expect(del).toHaveAttribute("title", "进行中的任务要先取消，结束后才能删除");
    expect(screen.getByRole("button", { name: "归档" })).not.toBeDisabled();
  });
});
