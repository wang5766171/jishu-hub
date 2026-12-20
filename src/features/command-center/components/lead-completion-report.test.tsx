/**
 * 「主会话的汇报」卡片（v0.10.2 需求15 批次08，02 的 25 节）：
 * - 任务时间线里没有汇报事件：不画；
 * - 主会话回成了：卡片画它的话 + 保底摘要的事实（每步一行，状态用产品的词）；
 * - 主会话没回成（ok=false / report 空）：给保底摘要加一句说明；
 * - 旧数据 / 半截 data：守门当没有，不端上卡片；
 * - 多批任务：批次数与每步一行都在。
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import { completionReportOf, COMPLETION_REPORTED_EVENT, type CompletionReportData } from "../completion";
import { LeadCompletionReport } from "./lead-completion-report";
import { makeDetail, makeTask } from "../__fixtures__/test-data";
import i18n from "@/i18n";

vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));

function reportData(overrides: Partial<CompletionReportData> = {}): CompletionReportData {
  return {
    summary: {
      task_id: "task-1",
      task_title: "给登录页加验证码",
      goal: "登录接口要有验证码",
      batch_count: 2,
      finished_at: 1_764_400_100_000,
      steps: [
        {
          position: 1,
          title: "写接口",
          agent_id: null,
          agent_model: "glm-5",
          status: "completed",
          started_at: 1,
          finished_at: 61,
          duration_secs: 60,
          commit: null,
          note: null,
        },
        {
          position: 2,
          title: "接前端",
          agent_id: "other-agent",
          agent_model: null,
          status: "skipped",
          started_at: null,
          finished_at: null,
          duration_secs: null,
          commit: null,
          note: "前置材料没准备好，主会话决定跳过",
        },
      ],
    },
    report: "任务做完啦：接口和页面都好了，第二步被跳过。",
    ok: true,
    ...overrides,
  };
}

function stateOf(events: Array<{ kind: string; data?: unknown }>): CommandCenterState {
  return {
    agents: [],
    projects: [],
    detail: makeDetail({ task: makeTask({ id: "task-1", status: "done" }), events: events as never }),
  } as unknown as CommandCenterState;
}

async function mountCard(events: Array<{ kind: string; data?: unknown }>) {
  await i18n.changeLanguage("zh");
  return render(
    <CommandCenterContext.Provider value={stateOf(events)}>
      <LeadCompletionReport taskId="task-1" />
    </CommandCenterContext.Provider>,
  );
}

describe("completion.ts：从任务详情取最新一笔汇报", () => {
  it("取时间线里最后一笔形状完整的汇报；别的任务、别的种类、半截 data 都不算", () => {
    const first = reportData({ report: "第一笔" });
    const last = reportData({ report: "最新一笔" });
    const detail = {
      task: { id: "task-1" },
      events: [
        { kind: "plan_adopted", data: { whatever: 1 } },
        { kind: COMPLETION_REPORTED_EVENT, data: first },
        { kind: COMPLETION_REPORTED_EVENT, data: { summary: { steps: "not-an-array" }, ok: true } },
        { kind: COMPLETION_REPORTED_EVENT, data: last },
      ],
    };
    expect(completionReportOf(detail, "task-1")?.report).toBe("最新一笔");
    expect(completionReportOf(detail, "other-task")).toBeNull();
    expect(completionReportOf(null, "task-1")).toBeNull();
    expect(completionReportOf({ task: { id: "task-1" }, events: [] }, "task-1")).toBeNull();
  });
});

describe("主会话的汇报卡片", () => {
  it("没有汇报事件：不画卡片", async () => {
    const view = await mountCard([{ kind: "plan_adopted" }]);
    expect(document.querySelector("[data-lead-completion-report]")).toBeNull();
    view.unmount();
  });

  it("主会话回成了：画它的话 + 保底摘要的事实（每步一行，状态用产品的词，带模型与耗时、跳过说明）", async () => {
    await mountCard([{ kind: COMPLETION_REPORTED_EVENT, data: reportData() }]);
    const card = document.querySelector("[data-lead-completion-report]") as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.getAttribute("data-completion-ok")).toBe("true");
    expect(screen.getByText("主会话的汇报")).toBeInTheDocument();
    expect(screen.getByText("任务做完啦：接口和页面都好了，第二步被跳过。")).toBeInTheDocument();
    const facts = card.querySelector("[data-completion-facts]") as HTMLElement;
    expect(facts.textContent).toContain("共 2 批");
    expect(facts.textContent).toContain("步骤 1「写接口」");
    expect(facts.textContent).toContain("已完成");
    expect(facts.textContent).toContain("glm-5");
    expect(facts.textContent).toContain("用时 60 秒");
    expect(facts.textContent).toContain("步骤 2「接前端」");
    expect(facts.textContent).toContain("已跳过");
    expect(facts.textContent).toContain("前置材料没准备好");
    expect(facts.textContent).toContain("other-agent");
    // 没回成的兜底说明不出现。
    expect(card.querySelector("[data-completion-fallback]")).toBeNull();
  });

  it("主会话没回成（ok=false）：保底摘要 + 一句说明", async () => {
    await mountCard([{ kind: COMPLETION_REPORTED_EVENT, data: reportData({ ok: false, report: null }) }]);
    const card = document.querySelector("[data-lead-completion-report]") as HTMLElement;
    expect(card.getAttribute("data-completion-ok")).toBe("false");
    expect(screen.getByText("主会话这轮没回成，以下是任务小结")).toBeInTheDocument();
    // 事实照画（保底摘要不依赖模型）。
    expect(card.textContent).toContain("步骤 1「写接口」");
    // 主会话的话那一段不画。
    expect(card.querySelector("[data-completion-report-text]")).toBeNull();
  });
});
