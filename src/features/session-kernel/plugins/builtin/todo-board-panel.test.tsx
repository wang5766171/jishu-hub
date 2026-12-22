/**
 * 待办面板渲染 ·「正在进行 / 已完成」两组与批次排布（v0.10.3 需求13 批次01 §1.2）。
 *
 * 验收 #2：让它建三条、把一条标成正在做、再做完一条——「正在进行」两条
 * （正在做的那条在最上面）、「已完成」一条，数对得上；「已完成」可收起；
 * 旧的批照旧折叠、排到当前批下面（需求文档口径「旧的批照旧折叠在最下」，
 * 此前实现画在当前批上面，这次一并对齐）。删掉的不显示在 derive 层测
 * （todo-board.test.ts）。
 *
 * 只换渲染，数据照旧走 ctx.subscribe.messages（组件唯一的取数入口）。
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { SessionKernelContext } from "../types";
import { dockPanelsOf } from "../types";
import { todoBoardPlugin } from "./todo-board";

type HubMsg = Parameters<Parameters<NonNullable<SessionKernelContext["subscribe"]>["messages"]>[0]>[0];

const Panel = dockPanelsOf(todoBoardPlugin)[0]!.Component as React.ComponentType<{
  ctx: SessionKernelContext;
}>;

const todoResult = (id: string, tasks: unknown[]): HubMsg =>
  ({
    role: "user",
    blocks: [{ type: "tool_result", id, details: { action: "create", tasks, nextId: tasks.length + 1 } }],
  }) as unknown as HubMsg;

const ctxWith = (msgs: HubMsg[]): SessionKernelContext =>
  ({
    subscribe: { messages: (cb: (m: HubMsg[]) => void) => { cb(msgs); return () => {}; } },
  }) as unknown as SessionKernelContext;

/** 建三条 → 标一条正在做 → 做完一条（验收 #2 的操作序列）。id 从 2 起——
 * 同文件其他用例的旧批用 id 1（rpiv 的 id 递增不重置，真实流里同会话不会
 * 出现两个 id 1 的任务）。 */
const MSGS_THREE = [
  todoResult("c1", [
    { id: 2, subject: "任务一", status: "pending" },
    { id: 3, subject: "任务二", status: "pending" },
    { id: 4, subject: "任务三", status: "pending" },
  ]),
  todoResult("c2", [
    { id: 2, subject: "任务一", status: "in_progress" },
    { id: 3, subject: "任务二", status: "pending" },
    { id: 4, subject: "任务三", status: "pending" },
  ]),
  todoResult("c3", [
    { id: 2, subject: "任务一", status: "completed" },
    { id: 3, subject: "任务二", status: "in_progress" },
    { id: 4, subject: "任务三", status: "pending" },
  ]),
];

/** 行的顺序 = DOM 里 span[title] 的顺序（面板按组平铺，已完成组在 details 里）。 */
function rowTitles(container: HTMLElement): Array<string | null> {
  return [...container.querySelectorAll("span[title]")].map((el) => el.getAttribute("title"));
}

describe("待办面板 · 正在进行 / 已完成 两组", () => {
  it("验收#2：进行中两条（正在做的最上）、已完成一条，分组文案与计数都在", () => {
    const { container } = render(<Panel ctx={ctxWith(MSGS_THREE)} />);
    expect(screen.getByText("正在进行")).toBeTruthy();
    const done = screen.getByText("已完成 · 1 条");
    // 已完成可收起：<details> 折叠块
    expect(done.closest("details")).toBeTruthy();
    // 行序：正在做（任务二）→ 没开始（任务三）→ 已完成组里的（任务一）
    expect(rowTitles(container)).toEqual(["任务二", "任务三", "任务一"]);
    // 概要头计数：1 完成 / 3 总数
    expect(container.textContent).toContain("1/3");
  });

  it("旧批照旧折叠，且排在当前批（含已完成组）下面", () => {
    const msgs = [
      todoResult("c1", [{ id: 1, subject: "旧批活", status: "completed" }]),
      ...MSGS_THREE,
    ];
    const { container } = render(<Panel ctx={ctxWith(msgs)} />);
    const summaries = [...container.querySelectorAll("summary")];
    expect(summaries).toHaveLength(2);
    // DOM 顺序：当前批的「已完成 · N 条」在前，历史批的「已完成批次 · N 条」在后
    expect(summaries[0]!.textContent).toContain("已完成 · 1 条");
    expect(summaries[1]!.textContent).toContain("已完成批次 · 1 条");
  });

  it("全部做完（当前批只剩已完成）：只画已完成组，不画空的正在进行组", () => {
    render(
      <Panel
        ctx={ctxWith([todoResult("c1", [{ id: 1, subject: "活", status: "completed" }])])}
      />,
    );
    expect(screen.queryByText("正在进行")).toBeNull();
    expect(screen.getByText("已完成 · 1 条")).toBeTruthy();
  });
});
