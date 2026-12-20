/**
 * 主会话末尾的小条（v0.10.2 需求15 批次02 17.3，批次08 第 4 件起只剩一条）：
 * - 上次的调整没成功（last_plan_issue）：那一句 +「重试」（走现成的 retryPlan）；清空后消失。
 * - 「任务停下来了：……」的停住浮条已去掉（批次08 第 4 件，用户 2026-12-20 夜看截图后的原话见
 *   批次08 的 01：说明信息这种应该去掉，应该放到主会话 agent 去反馈情况，而不是飘在这）——
 *   停下等人的情况改由主会话在对话里反馈；步骤卡与「需要你处理」面板里的结构化「停下的说明」
 *   不变。带停下的说明的步骤不再让这条浮条出现。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import { LeadTaskNotices, planIssueTextOf } from "./lead-task-notices";
import { makeDetail, makeStep, makeTask } from "../__fixtures__/test-data";
import type { TaskDetail } from "../types";

vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));

function stateOf(detail: TaskDetail, retryPlan: () => Promise<void>): CommandCenterState {
  return {
    agents: [],
    projects: [],
    candidatesReady: true,
    projectLabel: () => "jishu-hub",
    tasks: [],
    listLoading: false,
    listError: null,
    selectedTaskId: detail.task.id,
    detail,
    detailLoading: false,
    detailError: null,
    retryPlan,
  } as unknown as CommandCenterState;
}

function mountNotice(detail: TaskDetail, retryPlan: () => Promise<void> = vi.fn(async () => {})) {
  return render(
    <CommandCenterContext.Provider value={stateOf(detail, retryPlan)}>
      <LeadTaskNotices taskId={detail.task.id} />
    </CommandCenterContext.Provider>,
  );
}

describe("纯计算：上次的调整没成功那句", () => {
  it("取 last_plan_issue 的那一句；没有 → null", () => {
    const detail = makeDetail({ task: makeTask({ last_plan_issue: { text: "等待分派者回应超时，方案没有改动。", at: 1 } }) });
    expect(planIssueTextOf(detail)).toBe("等待分派者回应超时，方案没有改动。");
    expect(planIssueTextOf(makeDetail({}))).toBeNull();
  });
});

describe("小条的出现和消失（批次08 第 4 件起只有「调整没成功」一条）", () => {
  it("停住浮条不再渲染：步骤带着「停下的说明」也没有小条（情况改由主会话在对话里反馈）", () => {
    const stopped = makeStep({
      id: "s1",
      position: 1,
      status: "interrupted",
      attention: "failed",
      stop_note: { kind: "system_abort", text: "步骤 5 在重派时被中止（不是你操作的）。", suggestion: "让它接着做", by: "system", at: 1_764_400_100_000 },
    });
    const view = mountNotice(makeDetail({ task: makeTask({ status: "attention" }), steps: [stopped] }));
    expect(view.container.querySelector("[data-lead-stop-note]")).toBeNull();
    expect(screen.queryByText(/任务停下来了/)).toBeNull();
    // 调整没成功的那条与此无关，照常由它自己的条件画。
    view.unmount();
  });

  it("上次的调整没成功：那一句 +「重试」走现成的 retryPlan；last_plan_issue 清空后消失", async () => {
    const retryPlan = vi.fn(async () => {});
    const detail = makeDetail({
      task: makeTask({ status: "active", last_plan_issue: { text: "等待分派者回应超时，方案没有改动。", at: 1 } }),
      steps: [makeStep({ id: "s1", status: "running" })],
    });
    const { rerender, container } = mountNotice(detail, retryPlan);
    expect(screen.getByText("上次的调整没有成功：等待分派者回应超时，方案没有改动。")).toBeTruthy();
    expect(container.querySelector("[data-lead-plan-issue]")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(retryPlan).toHaveBeenCalledWith("task-1"));

    rerender(
      <CommandCenterContext.Provider value={stateOf(makeDetail({ task: makeTask({ status: "active", last_plan_issue: null }) }), retryPlan)}>
        <LeadTaskNotices taskId="task-1" />
      </CommandCenterContext.Provider>,
    );
    expect(screen.queryByText(/上次的调整没有成功/)).toBeNull();
    expect(container.querySelector("[data-lead-plan-issue]")).toBeNull();
  });

  it("任务没有要处理的（步骤带着说明也不画——那是浮条退役后唯一的改变）就不画任何东西", () => {
    const stopped = makeStep({ id: "s1", position: 1, status: "failed", attention: "failed", stop_note: { kind: "turn_error", text: "出错了。", suggestion: "重试", by: "system", at: 1 } });
    const quiet = mountNotice(makeDetail({ task: makeTask({ status: "active" }), steps: [stopped] }));
    expect(quiet.container.querySelector("[data-lead-stop-note]")).toBeNull();
    expect(quiet.container.querySelector("[data-lead-plan-issue]")).toBeNull();
    expect(quiet.container.textContent).toBe("");
  });
});
