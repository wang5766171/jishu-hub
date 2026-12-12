/**
 * 任务清单的「已归档」分组（v0.10.1 需求11）：归档了的收在最后，不看状态；其余照旧按状态分。
 */
import { describe, expect, it } from "vitest";
import { TASK_GROUP_ORDER, groupTasks, taskGroupOf } from "./labels";
import { makeTask } from "./__fixtures__/test-data";
import type { TaskListItem } from "./types";

const task = (id: string, status: TaskListItem["status"], archived = false) =>
  makeTask({ id, title: id, status, ...(archived ? { archived: true } : {}) });

describe("任务清单的已归档分组——需求11", () => {
  it("归档了的收在最后的「已归档」里，不看它是什么状态；其余照旧按状态分", () => {
    const groups = groupTasks([
      task("live", "active"),
      task("need-you", "attention"),
      task("archived-need-you", "attention", true),
      task("archived-done", "done", true),
      task("archived-live", "active", true),
      task("done", "done"),
    ]);
    expect(groups.map((group) => group.group)).toEqual(["attention", "running", "ended", "archived"]);
    // 「需要你处理」里只剩没归档的那一个——数字永远等于这一组的行数
    expect(groups[0].tasks.map((item) => item.id)).toEqual(["need-you"]);
    expect(groups[3].tasks.map((item) => item.id)).toEqual(["archived-need-you", "archived-done", "archived-live"]);
  });

  it("没有归档的就只有原来三组；四组的先后是 需要你处理 → 进行中 → 已结束 → 已归档", () => {
    expect(TASK_GROUP_ORDER).toEqual(["attention", "running", "ended", "archived"]);
    expect(groupTasks([task("live", "active")]).map((group) => group.group)).toEqual(["running"]);
  });

  it("任务属于哪一组：归档了就进「已归档」，不看状态；没归档按状态", () => {
    expect(taskGroupOf("attention", true)).toBe("archived");
    expect(taskGroupOf("done", true)).toBe("archived");
    expect(taskGroupOf("attention")).toBe("attention");
    expect(taskGroupOf("cancelled")).toBe("ended");
    expect(taskGroupOf("dispatching")).toBe("running");
  });
});
