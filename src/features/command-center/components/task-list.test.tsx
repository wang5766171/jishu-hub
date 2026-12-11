/**
 * 任务列表右键菜单（2026-12-10 第四个测试包反馈第 12 条）：对一条任务点右键，
 * 菜单里有「取消任务」「删除任务」。取消：没结束的任务可以取消；删除：删除前
 * 二次确认，确认后走现有的删除逻辑（`command_center_delete_task`）；进行中的
 * 任务不能直接删除（先取消、结束之后才能删）——菜单项禁用并写明原因。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
