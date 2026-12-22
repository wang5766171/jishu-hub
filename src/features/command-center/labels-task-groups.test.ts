/**
 * 自己建的任务分组（v0.10.3 需求19）：有分组的任务收进列表最上面的分组节（按建的先后、
 * 空分组也显示），归档优先（归档了的只出现在「已归档」里、不占分组的位置），组内新的在前；
 * 搜索时没有命中任务的分组条不跟着出现。
 */
import { describe, expect, it } from "vitest";
import { TASK_GROUP_LIMIT, groupTasksWithUserGroups } from "./labels";
import { makeTask } from "./__fixtures__/test-data";
import type { TaskGroupInfo, TaskListItem } from "./types";

const task = (id: string, overrides: Partial<TaskListItem> = {}) => makeTask({ id, title: id, ...overrides });

const group = (id: string, name: string, created_at: number): TaskGroupInfo => ({ id, name, created_at });

const idsOf = (sections: ReturnType<typeof groupTasksWithUserGroups>["userSections"]) =>
  sections.map((section) => ({ id: section.group.id, tasks: section.tasks.map((item) => item.id) }));

describe("任务清单的自己建分组——需求19", () => {
  const groups = [group("g1", "先建的", 1), group("g2", "后建的", 2)];

  it("有分组的任务收进最上面的分组节、按建的先后排；组内新的在前；其余照旧走状态分组", () => {
    const { userSections, statusGroups } = groupTasksWithUserGroups(
      [
        task("b-in-g1", { group_id: "g1", created_at: 5, status: "active" }),
        task("a-in-g1", { group_id: "g1", created_at: 6, status: "active" }),
        task("in-g2", { group_id: "g2", created_at: 4, status: "done" }),
        task("no-group", { status: "attention", created_at: 7 }),
      ],
      groups,
    );
    // 分组节在最前面、按建的先后（g1 → g2）；组内新的在前。
    expect(idsOf(userSections)).toEqual([
      { id: "g1", tasks: ["a-in-g1", "b-in-g1"] },
      { id: "g2", tasks: ["in-g2"] },
    ]);
    // 没进分组的照旧按状态分；分组节里的任务不再出现在状态分组里。
    expect(statusGroups.map((item) => item.group)).toEqual(["attention"]);
    expect(statusGroups[0].tasks.map((item) => item.id)).toEqual(["no-group"]);
  });

  it("空分组也显示（不然没法往里加）；分组不在了（被删了、清单还没刷到）的任务不丢", () => {
    const { userSections, statusGroups } = groupTasksWithUserGroups(
      [task("lonely", { group_id: "gone", status: "active" })],
      [group("empty", "空的", 1)],
    );
    expect(idsOf(userSections)).toEqual([{ id: "empty", tasks: [] }]);
    expect(statusGroups.map((item) => item.group)).toEqual(["running"]);
    expect(statusGroups[0].tasks.map((item) => item.id)).toEqual(["lonely"]);
  });

  it("归档优先：归档了的只出现在「已归档」里、不占分组的位置；取消归档后数据没动过，它自己回分组", () => {
    const member = { group_id: "g1", status: "active" as const };
    const before = groupTasksWithUserGroups([task("m", member)], groups);
    expect(before.userSections[0].tasks.map((item) => item.id)).toEqual(["m"]);
    expect(before.statusGroups).toEqual([]);

    const { userSections, statusGroups } = groupTasksWithUserGroups([task("m", { ...member, archived: true })], groups);
    expect(userSections[0].tasks).toEqual([]);
    expect(statusGroups.map((item) => item.group)).toEqual(["archived"]);
    expect(statusGroups[0].tasks.map((item) => item.id)).toEqual(["m"]);
    // 取消归档：group_id 一直是 g1，回到分组节里（上两行已经验了两侧的样子）。
  });

  it("搜索时没有命中任务的分组条不跟着出现；命中的照常落在它的分组节里", () => {
    // visible 已是搜索过滤后的清单（真机上 TaskList 先滤再交进来）：miss 没命中，不在里面。
    const visible = [task("hit", { group_id: "g1", status: "active", title: "验证码" })];
    const searched = groupTasksWithUserGroups(visible, groups, { hideEmpty: true });
    expect(idsOf(searched.userSections)).toEqual([{ id: "g1", tasks: ["hit"] }]);
    // 不搜索时空分组照常显示（确认83）；命中的照常落在它的分组节里。
    const plain = groupTasksWithUserGroups(
      [...visible, task("other", { group_id: "g2", status: "active" })],
      groups,
    );
    expect(idsOf(plain.userSections)).toEqual([
      { id: "g1", tasks: ["hit"] },
      { id: "g2", tasks: ["other"] },
    ]);
  });

  it("上限就是你定的 5 个（菜单按它灰掉；后端创建命令里再拦一道）", () => {
    expect(TASK_GROUP_LIMIT).toBe(5);
  });
});
