/**
 * 动态时间线（v0.10.2 需求15 批次02）：新的几种事件照常显示后端给的 text——
 * 方案修订（plan_revision，和方案落地记录 plan_adopted 不一样：那句是给人看的，要显示）、
 * 调整没成功（plan_issue）、主会话的调度动作（lead_action）、暂缓 / 取消暂缓（step_paused /
 * step_released）。plan_adopted 照旧隐藏（它给会话里的方案卡片用，见 timeline.tsx）。
 */
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { makeEvent } from "../__fixtures__/test-data";
import { Timeline } from "./timeline";

describe("时间线：新的几种事件照常显示", () => {
  it("plan_revision 显示那一句（不像 plan_adopted 那样藏起来）；plan_issue / lead_action / step_paused / step_released 也照常", () => {
    const { container } = render(
      <Timeline
        events={[
          makeEvent({ seq: 1, kind: "plan_adopted", text: "方案已确认开始执行" }),
          makeEvent({ seq: 2, kind: "plan_revision", text: "方案调整：新增 1 步" }),
          makeEvent({ seq: 3, kind: "plan_issue", text: "没能按你的意思调整方案：等待分派者回应超时，方案没有改动" }),
          makeEvent({ seq: 4, kind: "lead_action", text: "主会话让步骤 5 接着做：换个思路再试一次" }),
          makeEvent({ seq: 5, kind: "step_paused", text: "步骤 6 已暂缓" }),
          makeEvent({ seq: 6, kind: "step_released", text: "步骤 6 取消暂缓，回到排队中" }),
        ]}
      />,
    );
    const items = [...container.querySelectorAll("li")];
    expect(items.map((item) => item.textContent?.replace(/^\d+:\d+/, ""))).toEqual([
      "方案调整：新增 1 步",
      "没能按你的意思调整方案：等待分派者回应超时，方案没有改动",
      "主会话让步骤 5 接着做：换个思路再试一次",
      "步骤 6 已暂缓",
      "步骤 6 取消暂缓，回到排队中",
    ]);
    // plan_adopted 照旧不进「动态」（只给会话里的方案卡片用）。
    expect(container).not.toHaveTextContent("方案已确认开始执行");
  });
});

// ── v0.10.3 需求2 前半：动态区随内容拉长+ 上报事件不进动态 ──────────────

describe("动态区：去 256 像素上限", () => {
  it("滚动容器不再写死 max-h-64；动态区自己随内容拉长（宽屏由右栏粘性列撑高）", () => {
    const { container } = render(
      <Timeline
        events={[
          makeEvent({ seq: 1, kind: "step_started", text: "步骤 1 开始执行" }),
          makeEvent({ seq: 2, kind: "step_completed", text: "步骤 1 已完成" }),
        ]}
      />,
    );
    const log = container.querySelector("[role='log']") as HTMLElement;
    expect(log.className).not.toContain("max-h-64");
    expect(log.className).toContain("overflow-y-auto");
    expect(log.className).toContain("min-h-0");
    expect(log.className).toContain("flex-1");
    // 事件多时高度随内容走（没有 max-h 兜着），放不下才在动态区里滚。
  });

  it("执行者的结果上报（executor_reported）不进动态：主会话的往来卡片已经照实画了", () => {
    const { container } = render(
      <Timeline
        events={[
          makeEvent({ seq: 1, kind: "executor_reported", text: "codex 上报了步骤 3 的结果" }),
          makeEvent({ seq: 2, kind: "step_completed", text: "步骤 3 已完成" }),
        ]}
      />,
    );
    expect(container).not.toHaveTextContent("上报了步骤 3 的结果");
    expect(container).toHaveTextContent("步骤 3 已完成");
  });
});

// ── v0.10.3 需求2 后半：看板上的往来——任务动态用主会话同一种卡片按时间排 ──

describe("动态里的往来卡片（v0.10.3 需求2 后半）", () => {
  const card = (at: number, title: string) => ({
    v: 1,
    direction: "to_executor",
    kind: "message",
    title,
    entries: [{ id: at, at, detail: "dispatch", summary: title, content: `内容 ${at}` }],
  });

  it("往来卡片按时刻插进事件之间；卡片是主会话同一种（折叠行 + 展开钮），事件照旧小字", () => {
    const { container } = render(
      <Timeline
        events={[
          makeEvent({ seq: 1, at: 1000, kind: "step_started", text: "步骤 1 开始执行" }),
          makeEvent({ seq: 2, at: 3000, kind: "step_completed", text: "步骤 1 已完成" }),
        ]}
        interactionCards={[card(2000, "给 codex 发送了一条消息（第 1 步）")]}
      />,
    );
    const items = [...container.querySelectorAll("li")];
    expect(items).toHaveLength(3);
    expect(items[0].textContent).toContain("步骤 1 开始执行");
    expect(items[1].querySelector("[data-interaction-card]")).not.toBeNull();
    expect(items[1].querySelector("[data-interaction-title]")).toHaveTextContent("给 codex 发送了一条消息（第 1 步）");
    expect(items[1].querySelector("[data-interaction-expand]")).not.toBeNull();
    expect(items[2].textContent).toContain("步骤 1 已完成");
    // 事件行照旧是小字（系统自己的事折小字）。
    expect(items[0].className).toContain("text-xs");
  });

  it("没有往来卡片时动态与从前一样（只有事件行）", () => {
    const { container } = render(
      <Timeline events={[makeEvent({ seq: 1, kind: "step_started", text: "步骤 1 开始执行" })]} />,
    );
    expect(container.querySelectorAll("li")).toHaveLength(1);
    expect(container.querySelector("[data-interaction-card]")).toBeNull();
  });
});
