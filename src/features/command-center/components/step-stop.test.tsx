/**
 * 停下的说明在界面上的两块（v0.10.2 需求15 批次02 17.2）：
 * - 步骤卡：「为什么停 / 建议」两行（是谁停的从 by 分得清），有它时原来的错误 / 摘要行不再重复出；
 * - 「这一步的动态」：只列这一步的时间线、最多最近 5 条、旧前新后；
 * - 「需要你处理」面板里的步骤卡：主会话请你定的（by = lead）写进「分派者的判断」（带建议），
 *   你停的 / 系统停的写「为什么停」那两行。
 */
import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import { AttentionPanel } from "./attention-panel";
import { StepCard } from "./step-card";
import { stepEventsOf, stopNoteTextOf, STEP_ACTIVITY_LIMIT } from "./step-stop";
import { makeDetail, makeEvent, makeStep, makeTask } from "../__fixtures__/test-data";
import type { StopNote, TaskDetail } from "../types";
import i18n from "@/i18n";

vi.mock("@/agents", () => ({
  useAgent: () => ({
    chatAgentId: "jishu-self",
    agents: [{ id: "jishu-self", display_name: "Jishu Agent", capabilities: [] }],
  }),
}));

function stateOf(detail: TaskDetail): CommandCenterState {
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
  } as unknown as CommandCenterState;
}

const note = (overrides: Partial<StopNote>): StopNote => ({
  kind: "system_abort",
  text: "步骤在重派时被中止（不是你操作的）。",
  suggestion: "让它接着做",
  by: "system",
  at: 1_764_400_100_000,
  ...overrides,
});

const t = i18n.t.bind(i18n);

describe("「为什么停」那句话：是谁停的从 by 分得清（纯计算）", () => {
  it("你停的句尾带「（你操作的）」；主会话请你定的前面加「主会话看过，」；系统停的原样", () => {
    expect(stopNoteTextOf(t, note({ by: "user", text: "你打断了这一步。" }))).toBe("你打断了这一步。（你操作的）");
    expect(stopNoteTextOf(t, note({ by: "lead", text: "认为要你来定：先等一步。" }))).toBe("主会话看过，认为要你来定：先等一步。");
    expect(stopNoteTextOf(t, note({ by: "system" }))).toBe("步骤在重派时被中止（不是你操作的）。");
  });
});

describe("步骤卡：状态下面一行「为什么停」和「建议」", () => {
  const stopped = (stop: StopNote) =>
    makeStep({ id: "s-stopped", status: "interrupted", attention: "none", error: "执行者出错：退出码 1", stop_note: stop });

  function renderCard(step: ReturnType<typeof makeStep>) {
    return render(
      <CommandCenterContext.Provider value={stateOf(makeDetail({ task: makeTask(), steps: [step] }))}>
        <StepCard step={step} executorAgentId="jishu-self" task={makeTask()} />
      </CommandCenterContext.Provider>,
    );
  }

  it("三种 by 都写出是谁停的；建议为 null 时不出「建议」那一行", () => {
    const { container, unmount } = renderCard(stopped(note({ by: "system" })));
    const block = container.querySelector("[data-step-stop-note]") as HTMLElement;
    expect(block).toHaveTextContent("为什么停：步骤在重派时被中止（不是你操作的）。");
    expect(block).toHaveTextContent("建议：让它接着做");
    // 有停下的说明时，原来的错误行不再重复出（那一句已写明为什么停）。
    expect(container.querySelector("[data-step-id=\"s-stopped\"]")).not.toHaveTextContent("退出码 1");
    unmount();

    const user = renderCard(stopped(note({ by: "user", kind: "user_interrupt", text: "你打断了这一步。", suggestion: null })));
    const userBlock = user.container.querySelector("[data-step-stop-note]") as HTMLElement;
    expect(userBlock).toHaveTextContent("为什么停：你打断了这一步。（你操作的）");
    expect(userBlock).not.toHaveTextContent("建议：");
    expect(userBlock).toHaveAttribute("data-step-stop-note", "user_interrupt");
    user.unmount();

    const lead = renderCard(stopped(note({ by: "lead", kind: "lead_escalated", text: "认为要你来定：先等一步。" })));
    expect(lead.container.querySelector("[data-step-stop-note]")).toHaveTextContent("为什么停：主会话看过，认为要你来定：先等一步。");
  });

  it("没有停下的说明时照旧：错误 / 摘要那一行还在，不画这两行", () => {
    const { container } = renderCard(makeStep({ id: "s-failed", status: "failed", attention: "failed", error: "执行者出错：退出码 1" }));
    expect(container.querySelector("[data-step-stop-note]")).toBeNull();
    expect(container.querySelector("[data-step-id=\"s-failed\"]")).toHaveTextContent("执行者出错：退出码 1");
  });
});

describe("「这一步的动态」：只列这一步的最近几条，旧前新后", () => {
  it("只算这一步的；最多最近 5 条；顺序旧前新后", () => {
    const events = [
      makeEvent({ seq: 1, step_id: "s-a", kind: "step_started", text: "开始了" }),
      makeEvent({ seq: 2, step_id: "s-b", kind: "step_started", text: "别的步骤开始了" }),
      ...Array.from({ length: 7 }, (_, i) =>
        makeEvent({ seq: 3 + i, step_id: "s-a", kind: "step_progress", text: `第 ${i + 1} 条` }),
      ),
    ];
    const own = stepEventsOf(events, "s-a");
    expect(own).toHaveLength(STEP_ACTIVITY_LIMIT);
    expect(own.map((event) => event.text)).toEqual(["第 3 条", "第 4 条", "第 5 条", "第 6 条", "第 7 条"]);
    // 旧的在前（seq 升序），即使给进来的顺序是乱的。
    expect(stepEventsOf([...events].reverse(), "s-a").map((event) => event.seq)).toEqual([5, 6, 7, 8, 9]);
  });

  it("步骤卡上可展开；这一步没有记录时整块不出", () => {
    const step = makeStep({ id: "s-a", status: "failed", attention: "failed" });
    const events = [
      makeEvent({ seq: 1, step_id: "s-a", kind: "step_failed", text: "执行者出错了" }),
      makeEvent({ seq: 2, step_id: null, kind: "plan_revision", text: "方案调整：新增 1 步" }),
    ];
    const { container } = render(
      <CommandCenterContext.Provider value={stateOf(makeDetail({ task: makeTask(), steps: [step], events }))}>
        <StepCard step={step} executorAgentId="jishu-self" task={makeTask()} events={events} />
      </CommandCenterContext.Provider>,
    );
    const activity = container.querySelector("[data-step-activity=\"s-a\"]") as HTMLElement;
    expect(activity).not.toBeNull();
    expect(activity.querySelectorAll("li")).toHaveLength(1);
    expect(activity).toHaveTextContent("执行者出错了");
    expect(activity).not.toHaveTextContent("方案调整：新增 1 步");

    const quiet = render(
      <CommandCenterContext.Provider value={stateOf(makeDetail({ task: makeTask(), steps: [step], events }))}>
        <StepCard step={makeStep({ id: "s-quiet" })} executorAgentId="jishu-self" task={makeTask()} events={events} />
      </CommandCenterContext.Provider>,
    );
    expect(quiet.container.querySelector("[data-step-activity]")).toBeNull();
  });
});

describe("「需要你处理」面板里的步骤卡：顶部读停下的说明", () => {
  function renderPanel(detail: TaskDetail) {
    return render(
      <CommandCenterContext.Provider value={stateOf(detail)}>
        <AttentionPanel />
      </CommandCenterContext.Provider>,
    );
  }

  it("主会话请你定的（by = lead）：「分派者的判断」带它的建议；判断只来自停下的说明，不来自时间线里的处置事件", () => {
    const step = makeStep({
      id: "s-lead",
      status: "blocked",
      attention: "blocked",
      stop_note: note({ by: "lead", kind: "lead_escalated", text: "认为要你来定：换一家服务商再试。", suggestion: "重试" }),
    });
    const { container } = renderPanel(
      makeDetail({
        task: makeTask({ status: "attention" }),
        steps: [step],
        events: [makeEvent({ seq: 9, step_id: step.id, kind: "step_auto_instruct", text: "分派者替你推进了" })],
      }),
    );
    const judgment = container.querySelector("[data-dispatcher-note=\"s-lead\"]") as HTMLElement;
    expect(judgment).toHaveTextContent("分派者的判断：主会话看过，认为要你来定：换一家服务商再试。");
    expect(judgment).toHaveTextContent("分派者建议：重试");
    // 判断的那一块里没有时间线上那句处置（它只进「这一步的动态」）。
    expect(judgment).not.toHaveTextContent("分派者替你推进了");
  });

  it("你停的 / 系统停的：写「为什么停 / 建议」那两行（是谁停的照 by 写明）", () => {
    const step = makeStep({
      id: "s-user",
      status: "interrupted",
      attention: "failed",
      error: "执行者出错：退出码 1",
      stop_note: note({ by: "user", kind: "user_interrupt", text: "你打断了这一步。", suggestion: "重试" }),
    });
    const { container } = renderPanel(makeDetail({ task: makeTask({ status: "attention" }), steps: [step] }));
    const card = container.querySelector("[data-attention-step-id=\"s-user\"]") as HTMLElement;
    expect(card.querySelector("[data-step-stop-note]")).toHaveTextContent("为什么停：你打断了这一步。（你操作的）");
    expect(card).toHaveTextContent("建议：重试");
    // 有停下的说明时错误行不重复出。
    expect(card).not.toHaveTextContent("退出码 1");
  });

  it("面板里的步骤卡也有「这一步的动态」", () => {
    const step = makeStep({ id: "s-dyn", status: "failed", attention: "failed" });
    const events = [makeEvent({ seq: 4, step_id: "s-dyn", kind: "step_failed", text: "执行者出错了" })];
    const { container } = renderPanel(makeDetail({ task: makeTask({ status: "attention" }), steps: [step], events }));
    const activity = container.querySelector("[data-step-activity=\"s-dyn\"]") as HTMLElement;
    expect(activity).not.toBeNull();
    expect(activity).toHaveTextContent("执行者出错了");
  });
});
