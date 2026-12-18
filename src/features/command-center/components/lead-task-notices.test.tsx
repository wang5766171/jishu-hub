/**
 * 主会话末尾的两条小条（v0.10.2 需求15 批次02 17.2 / 17.3）：
 * - 任务停下来等你：第一个没解决的停下的说明（含建议）；没有需要处理的步骤就不画；
 * - 上次的调整没成功（last_plan_issue）：那一句 +「重试」（走现成的 retryPlan）；清空后消失。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import { firstStoppedStepOf, LeadTaskNotices, planIssueTextOf } from "./lead-task-notices";
import { makeDetail, makeStep, makeTask } from "../__fixtures__/test-data";
import type { StopNote, TaskDetail } from "../types";

vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));

const note = (overrides: Partial<StopNote>): StopNote => ({
  kind: "system_abort",
  text: "步骤 5 在重派时被中止（不是你操作的）。",
  suggestion: "让它接着做",
  by: "system",
  at: 1_764_400_100_000,
  ...overrides,
});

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

describe("纯计算：第一个停下的步骤、上次的调整没成功那句", () => {
  it("按序号取第一个带停下的说明的步骤；没有 → null", () => {
    const s1 = makeStep({ id: "s1", position: 1, status: "running" });
    const s3 = makeStep({ id: "s3", position: 3, status: "failed", attention: "failed", stop_note: note({}) });
    const s2 = makeStep({ id: "s2", position: 2, status: "interrupted", attention: "failed", stop_note: note({ kind: "user_interrupt", text: "你打断了这一步。", suggestion: null, by: "user" }) });
    const detail = makeDetail({ steps: [s3, s1, s2] });
    expect(firstStoppedStepOf(detail)?.id).toBe("s2");
    expect(firstStoppedStepOf(makeDetail({ steps: [s1] }))).toBeNull();
    expect(planIssueTextOf(detail)).toBeNull();
    expect(planIssueTextOf(makeDetail({ task: makeTask({ last_plan_issue: { text: "等待分派者回应超时，方案没有改动。", at: 1 } }) }))).toBe("等待分派者回应超时，方案没有改动。");
  });
});

describe("小条的出现和消失", () => {
  it("任务停下来等你：写第一个没解决的停下的说明和我的建议；说明清掉后这条消失", () => {
    const stopped = makeStep({ id: "s1", position: 1, status: "interrupted", attention: "failed", stop_note: note({}) });
    const plain = makeStep({ id: "s2", position: 2, status: "running" });
    const { rerender } = mountNotice(makeDetail({ task: makeTask({ status: "attention" }), steps: [stopped, plain] }));
    const line = screen.getByText(/任务停下来了：步骤 5 在重派时被中止（不是你操作的）。/);
    expect(line).toHaveTextContent("我的建议：让它接着做");

    const released = makeStep({ id: "s1", position: 1, status: "running", stop_note: null });
    rerender(
      <CommandCenterContext.Provider value={stateOf(makeDetail({ task: makeTask({ status: "active" }), steps: [released, plain] }), vi.fn(async () => {}))}>
        <LeadTaskNotices taskId="task-1" />
      </CommandCenterContext.Provider>,
    );
    expect(screen.queryByText(/任务停下来了/)).toBeNull();
  });

  it("建议为 null 时只写那一句，不写「我的建议」", () => {
    const stopped = makeStep({
      id: "s1",
      position: 1,
      status: "interrupted",
      attention: "failed",
      stop_note: note({ kind: "user_stop", text: "你在会话里点了停止。", suggestion: null, by: "user" }),
    });
    mountNotice(makeDetail({ task: makeTask({ status: "attention" }), steps: [stopped] }));
    // 小条只写说明的那句和主会话的建议，不带「是谁停的」那半句（那是步骤卡上写的）。
    const line = screen.getByText(/任务停下来了：你在会话里点了停止。/);
    expect(line.textContent).toBe("任务停下来了：你在会话里点了停止。");
    expect(screen.queryByText(/我的建议/)).toBeNull();
  });

  it("上次的调整没成功：那一句 +「重试」走现成的 retryPlan；last_plan_issue 清空后消失", async () => {
    const retryPlan = vi.fn(async () => {});
    const detail = makeDetail({
      task: makeTask({ status: "active", last_plan_issue: { text: "等待分派者回应超时，方案没有改动。", at: 1 } }),
      steps: [makeStep({ id: "s1", status: "running" })],
    });
    const { rerender } = mountNotice(detail, retryPlan);
    expect(screen.getByText("上次的调整没有成功：等待分派者回应超时，方案没有改动。")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(retryPlan).toHaveBeenCalledWith("task-1"));

    rerender(
      <CommandCenterContext.Provider value={stateOf(makeDetail({ task: makeTask({ status: "active", last_plan_issue: null }) }), retryPlan)}>
        <LeadTaskNotices taskId="task-1" />
      </CommandCenterContext.Provider>,
    );
    expect(screen.queryByText(/上次的调整没有成功/)).toBeNull();
  });

  it("两件事都在时两条都画；任务没有要处理的就不画任何东西", () => {
    const stopped = makeStep({ id: "s1", position: 1, status: "failed", attention: "failed", stop_note: note({}) });
    const both = makeDetail({
      task: makeTask({ status: "attention", last_plan_issue: { text: "被后续的话搅了。", at: 2 } }),
      steps: [stopped],
    });
    const { container } = mountNotice(both);
    expect(container.querySelector("[data-lead-stop-note]")).not.toBeNull();
    expect(container.querySelector("[data-lead-plan-issue]")).not.toBeNull();

    const quiet = mountNotice(makeDetail({ task: makeTask({ status: "active" }), steps: [makeStep({ id: "s1", status: "running" })] }));
    expect(quiet.container.querySelector("[data-lead-stop-note]")).toBeNull();
    expect(quiet.container.querySelector("[data-lead-plan-issue]")).toBeNull();
  });
});
