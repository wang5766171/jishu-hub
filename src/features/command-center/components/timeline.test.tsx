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
