/**
 * v0.10.0 评审修复轮的纯函数：列表分组、任务行的项目一行、后端错误前缀、
 * 相对时间、已结束任务的判定、执行者的原话。
 */
import { describe, expect, it } from "vitest";
import i18next from "i18next";
import {
  groupTasks,
  involvesLabel,
  isEndedTask,
  isTaskAlreadyEndedError,
  isUsableAgent,
  projectLabelOf,
  rawRequestView,
  relativeTimeLabel,
  stripCommandCenterErrorPrefix,
  taskGroupOf,
  TASK_GROUP_LABEL_KEY,
  UNUSABLE_OPTION_KEY,
} from "./labels";
import { ALL_LABEL_KEYS } from "./labels";
import { makeRequest, makeTask, sampleProjects } from "./__fixtures__/test-data";

const T = 1_764_400_000_000;
const t = (key: string, options?: Record<string, string>) => i18next.t(key, options);

describe("列表分组（R4 ①）", () => {
  it("需要你处理 → 进行中 → 已结束；组内新的在前；空组不出现", () => {
    const groups = groupTasks([
      makeTask({ id: "old", status: "active", created_at: T + 1 }),
      makeTask({ id: "done", status: "done", created_at: T + 9 }),
      makeTask({ id: "att", status: "attention", created_at: T + 2 }),
      makeTask({ id: "new", status: "confirming", created_at: T + 5 }),
    ]);
    expect(groups.map((g) => g.group)).toEqual(["attention", "running", "ended"]);
    expect(groups[0].tasks.map((task) => task.id)).toEqual(["att"]);
    expect(groups[1].tasks.map((task) => task.id)).toEqual(["new", "old"]);
    expect(groups[2].tasks.map((task) => task.id)).toEqual(["done"]);
    // 不改动入参的顺序。
    expect(groupTasks([])).toEqual([]);
    expect(groupTasks([makeTask({ status: "cancelled" })]).map((g) => g.group)).toEqual(["ended"]);
  });

  it("每个状态归哪一组", () => {
    expect(taskGroupOf("attention")).toBe("attention");
    for (const status of ["pending", "dispatching", "confirming", "active"] as const) {
      expect(taskGroupOf(status), status).toBe("running");
    }
    for (const status of ["done", "cancelled"] as const) {
      expect(taskGroupOf(status), status).toBe("ended");
      expect(isEndedTask(status), status).toBe(true);
    }
    for (const status of ["pending", "dispatching", "confirming", "active", "attention"] as const) {
      expect(isEndedTask(status), status).toBe(false);
    }
    for (const key of Object.values(TASK_GROUP_LABEL_KEY)) expect(i18next.exists(key)).toBe(true);
  });
});

describe("任务行的项目一行（R4-bis ①）", () => {
  const projects = [
    { path: "D:\\work\\alpha", name: "alpha", display_name: "alpha" },
    { path: "D:\\work\\beta", name: "beta", display_name: "beta（work）" },
    { path: "D:\\demo\\gamma", name: "gamma", display_name: "gamma" },
  ];
  const labelOf = (path: string) => projectLabelOf(path, projects);

  it("一两个逐个列出；超过两个写「A 等 N 个项目」；没有项目为 null", () => {
    expect(involvesLabel(["D:\\work\\alpha", "D:\\work\\beta"], labelOf, t)).toBe("涉及：alpha、beta（work）");
    expect(involvesLabel(["D:\\work\\beta"], labelOf, t)).toBe("涉及：beta（work）");
    expect(involvesLabel(["D:\\work\\alpha", "D:\\work\\beta", "D:\\demo\\gamma"], labelOf, t)).toBe(
      "涉及：alpha 等 3 个项目",
    );
    expect(involvesLabel([], labelOf, t)).toBeNull();
  });

  it("同一个项目出现两次只算一个；清单里没有的项目退回路径最后一段", () => {
    expect(involvesLabel(["D:\\work\\alpha", "d:/work/alpha/"], labelOf, t)).toBe("涉及：alpha");
    expect(involvesLabel(["D:\\elsewhere\\jishu-hub"], labelOf, t)).toBe("涉及：jishu-hub");
  });
});

describe("项目显示名（S8）", () => {
  it("按路径取候选清单里的显示名（斜杠与大小写差异都认）；对不上退回名字，再退回路径最后一段", () => {
    const projects = [
      ...sampleProjects(),
      { path: "D:\\work\\test", name: "test", display_name: "test（work）" },
      { path: "D:\\demo\\plain", name: "plain", display_name: "" },
    ];
    expect(projectLabelOf("D:\\work\\test", projects)).toBe("test（work）");
    expect(projectLabelOf("d:/WORK/test/", projects)).toBe("test（work）");
    // 显示名是空白：退回清单里的名字。
    expect(projectLabelOf("D:\\demo\\plain", projects)).toBe("plain");
    // 清单里没有：路径最后一段。
    expect(projectLabelOf("/home/me/other", projects)).toBe("other");
    expect(projectLabelOf("", projects)).toBeNull();
    expect(projectLabelOf(null, projects)).toBeNull();
  });
});

describe("后端错误前缀", () => {
  it("去掉 TASK_NOT_CONFIRMABLE: / TASK_NOT_FINISHED: / TASK_DONE:，只留后面的人话", () => {
    expect(stripCommandCenterErrorPrefix("TASK_NOT_CONFIRMABLE:这个任务不在待确认状态")).toBe("这个任务不在待确认状态");
    expect(stripCommandCenterErrorPrefix("TASK_NOT_FINISHED: 任务还没结束")).toBe("任务还没结束");
    expect(stripCommandCenterErrorPrefix("TASK_DONE:任务已完成，不能再取消")).toBe("任务已完成，不能再取消");
    expect(stripCommandCenterErrorPrefix(new Error("TASK_DONE:任务已完成"))).toBe("任务已完成");
  });

  it("不是这些前缀的原样返回；前缀只认开头的整段", () => {
    expect(stripCommandCenterErrorPrefix("任务不存在")).toBe("任务不存在");
    expect(stripCommandCenterErrorPrefix("任务 TASK_DONE: 不在开头")).toBe("任务 TASK_DONE: 不在开头");
    expect(stripCommandCenterErrorPrefix("TASK_DONE_TASK:别的")).toBe("TASK_DONE_TASK:别的");
  });

  // 评审遗留第 2 条：删除前的取消碰到「任务已结束」（TASK_DONE:）当成了，接着删。
  it("isTaskAlreadyEndedError 认 TASK_DONE: 前缀，只认开头的整段", () => {
    expect(isTaskAlreadyEndedError(new Error("TASK_DONE:任务已完成，不能再取消"))).toBe(true);
    expect(isTaskAlreadyEndedError("TASK_DONE:任务已完成")).toBe(true);
    expect(isTaskAlreadyEndedError("TASK_DONE_TASK:别的")).toBe(false);
    expect(isTaskAlreadyEndedError("TASK_NOT_FINISHED:任务还没结束")).toBe(false);
    expect(isTaskAlreadyEndedError("取消不了")).toBe(false);
    expect(isTaskAlreadyEndedError(null)).toBe(false);
  });
});

describe("相对时间（R3 最近进展用）", () => {
  const now = T;

  it("刚刚 / N 分钟前 / N 小时前 / N 天前 / 一周以上给日期", () => {
    expect(relativeTimeLabel(now - 30_000, t, now)).toBe("刚刚");
    expect(relativeTimeLabel(now - 3 * 60_000, t, now)).toBe("3 分钟前");
    expect(relativeTimeLabel(now - 2 * 3_600_000, t, now)).toBe("2 小时前");
    expect(relativeTimeLabel(now - 3 * 86_400_000, t, now)).toBe("3 天前");
    expect(relativeTimeLabel(new Date(2025, 10, 1, 8, 0).getTime(), t, now)).toBe("2025-11-01");
    expect(relativeTimeLabel(null, t, now)).toBe("");
  });
});

describe("不可用智能体的原因（S6；公司实测反馈轮第 2 条：原因写进下拉选项）", () => {
  it("usable 缺省按能用算；每种原因都有文案键", () => {
    expect(isUsableAgent({ usable: true })).toBe(true);
    expect(isUsableAgent({ usable: undefined as unknown as boolean })).toBe(true);
    expect(isUsableAgent({ usable: false })).toBe(false);
    for (const key of Object.values(UNUSABLE_OPTION_KEY)) {
      expect(i18next.exists(key)).toBe(true);
      expect(ALL_LABEL_KEYS).toContain(key);
    }
  });
});

describe("执行者的原话（R2 / R5）", () => {
  it("审批请求给工具与说明，提问给问题与选项", () => {
    expect(
      rawRequestView(makeRequest({ kind: "approval", payload: { tool: "rm", summary: "删除 dist 目录" } })),
    ).toEqual({ tool: "rm", summary: "删除 dist 目录", prompt: null, options: [] });
    expect(
      rawRequestView(makeRequest({ payload: { prompt: "升级依赖吗", options: [{ id: "a", label: "甲" }] } })),
    ).toEqual({ tool: null, summary: null, prompt: "升级依赖吗", options: [{ id: "a", label: "甲", description: null }] });
    expect(rawRequestView(makeRequest({ payload: null }))).toEqual({
      tool: null,
      summary: null,
      prompt: null,
      options: [],
    });
  });
});
