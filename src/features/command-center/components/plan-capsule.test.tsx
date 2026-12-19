/**
 * 主会话输入框上方的方案胶囊（v0.10.2 需求15 批次03 F3，用户 2026-12-19 上午：「固定的整个任务卡片
 * 现在占据太大的会话区域了……增加一个会话上的悬浮胶囊，默认折叠，用户点击再居中展开」）。
 *
 * 覆盖：默认折叠成一枚一行摘要；点了在窗口正中展开面板（面板里就是方案卡的全部）；Esc / 点面板外收起；
 * 「方案待确认」时醒目描边、文字写「方案待确认 · 点开确认」；任务还没出方案不显示；和任务有关的小条
 * 浮在胶囊上方。改一步只重画一张卡在 plan-card.test.tsx。
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import { LeadTaskContext } from "./plan-card";
import { capsuleSummaryOf, LeadPlanFloating } from "./plan-capsule";
import { installBackend } from "../__fixtures__/mock-backend";
import { makeBatch, makeDetail, makeStep, makeTask } from "../__fixtures__/test-data";
import type { CommandCenterStep, TaskStatus } from "../types";
import i18n from "@/i18n";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));

interface MountOptions {
  taskId?: string;
  status?: TaskStatus;
  steps?: CommandCenterStep[] | null;
}

function mountFloating({ taskId = "task-1", status = "active", steps }: MountOptions = {}) {
  installBackend(invokeMock, {
    planRevisions: { [taskId]: [] },
    planRevisionPlan: () => [],
  });
  const state = {
    startTask: vi.fn(async () => {}),
    setStepAgent: vi.fn(async () => {}),
    retryPlan: vi.fn(async () => {}),
    projects: [],
    projectLabel: () => null,
    agents: [],
    detail:
      steps !== null
        ? makeDetail({
            task: makeTask({ id: taskId, status, title: "给登录页加验证码", plan_revision: 1 }),
            steps: steps ?? defaultSteps(),
            batches: [makeBatch()],
          })
        : null,
  } as unknown as CommandCenterState;
  return render(
    <CommandCenterContext.Provider value={state}>
      <LeadTaskContext.Provider value={{ taskId, taskStatus: status, detailReady: true }}>
        <LeadPlanFloating taskId={taskId} />
      </LeadTaskContext.Provider>
    </CommandCenterContext.Provider>,
  );
}

const defaultSteps = (): CommandCenterStep[] => [
  makeStep({ id: "task-1-s1", position: 1, title: "写接口", status: "completed", session_id: "sess-1" }),
  makeStep({ id: "task-1-s2", position: 2, title: "登录页", status: "running" }),
  makeStep({ id: "task-1-s3", position: 3, title: "收尾", status: "queued" }),
];

const capsule = () => screen.getByRole("button", { name: /给登录页加验证码|方案待确认/ }) as HTMLButtonElement;

describe("胶囊摘要（纯函数）", () => {
  const t = (key: string, options?: Record<string, string>) => i18n.t(key, options);
  it("任务名 · 完成数/总数 · 进行中 n · 需要你处理 n（是 0 的那段不写）；方案待确认只写那一句", async () => {
    await i18n.changeLanguage("zh");
    const detail = makeDetail({ task: makeTask({ title: "给登录页加验证码", status: "active" }), steps: defaultSteps() });
    expect(capsuleSummaryOf(t, detail)).toBe("给登录页加验证码 · 1/3 · 进行中 1");
    const attention = makeDetail({
      task: makeTask({ title: "给登录页加验证码", status: "attention" }),
      steps: [makeStep({ status: "failed", attention: "failed" }), makeStep({ id: "task-1-s2", position: 2, status: "queued" })],
    });
    expect(capsuleSummaryOf(t, attention)).toBe("给登录页加验证码 · 0/2 · 需要你处理 1");
    const awaiting = makeDetail({ task: makeTask({ status: "confirming" }), steps: defaultSteps() });
    expect(capsuleSummaryOf(t, awaiting)).toBe("方案待确认 · 点开确认");
  });
});

describe("方案胶囊（默认折叠、点了展开、Esc 收起）", () => {
  it("默认折叠成一枚：一行摘要（任务名 · 进度 · 状态段）；面板和方案卡都不在页面上", () => {
    mountFloating({});
    const button = capsule();
    expect(button).toHaveAttribute("data-lead-plan-capsule", "");
    expect(button).toHaveAttribute("data-plan-state", "running");
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button.textContent).toBe("给登录页加验证码 · 1/3 · 进行中 1");
    expect(document.querySelector("[data-lead-plan-panel]")).toBeNull();
    expect(document.querySelector("[data-plan-card]")).toBeNull();
  });

  it("点胶囊展开：窗口正中的面板里是那张方案卡的全部（标题、步骤、「＋ 追加步骤」）；再点胶囊外收不起、Esc 收起", () => {
    mountFloating({});
    fireEvent.click(capsule());
    expect(capsule()).toHaveAttribute("aria-expanded", "true");
    const panel = document.querySelector("[data-lead-plan-panel]") as HTMLElement;
    expect(panel).not.toBeNull();
    const section = panel.querySelector("[data-plan-card]") as HTMLElement;
    expect(section).toHaveAttribute("data-plan-card-state", "running");
    expect(section).toHaveTextContent("步骤 1 · 写接口");
    expect(section).toHaveTextContent("共 3 步");
    expect(panel.querySelector('[data-step-append]')).not.toBeNull();
    // Esc 收起。
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector("[data-lead-plan-panel]")).toBeNull();
    expect(capsule()).toHaveAttribute("aria-expanded", "false");
  });

  it("点面板外面（透明的那一层）也收起；点面板里面不收", () => {
    mountFloating({});
    fireEvent.click(capsule());
    const overlay = document.querySelector("[data-lead-plan-overlay]") as HTMLElement;
    const panel = document.querySelector("[data-lead-plan-panel]") as HTMLElement;
    fireEvent.pointerDown(panel);
    expect(document.querySelector("[data-lead-plan-panel]")).not.toBeNull();
    fireEvent.pointerDown(overlay);
    expect(document.querySelector("[data-lead-plan-panel]")).toBeNull();
  });

  it("「方案待确认」：胶囊用醒目描边，文字写「方案待确认 · 点开确认」；面板里有「开始执行」", () => {
    mountFloating({ status: "confirming" });
    const button = capsule();
    expect(button).toHaveAttribute("data-plan-state", "awaiting");
    expect(button.textContent).toBe("方案待确认 · 点开确认");
    // 醒目描边：胶囊的类名里带着主色描边那一档。
    expect(button.className).toContain("border-primary");
    fireEvent.click(button);
    const panel = document.querySelector("[data-lead-plan-panel]") as HTMLElement;
    expect(panel.querySelector('[data-plan-card]')).toHaveAttribute("data-plan-card-state", "awaiting");
    expect(screen.getByRole("button", { name: "开始执行" })).toBeInTheDocument();
  });

  it("任务还没出方案（没有步骤）不显示胶囊；详情取不到也不显示", () => {
    const empty = mountFloating({ steps: [] });
    expect(empty.container.querySelector("[data-lead-plan-capsule]")).toBeNull();
    expect(empty.container.textContent).toBe("");
    empty.unmount();
    const gone = mountFloating({ steps: null });
    expect(gone.container.querySelector("[data-lead-plan-capsule]")).toBeNull();
  });

  it("和任务有关的小条浮在胶囊上方（有才画）：任务停下来等你的一条在上面，没有不画", () => {
    const withStop = mountFloating({
      steps: [
        makeStep({
          id: "task-1-s1",
          position: 1,
          title: "停下的那步",
          status: "failed",
          stop_note: { kind: "turn_error", text: "出错了。", suggestion: "重试", by: "system", at: 1 },
        }),
        makeStep({ id: "task-1-s2", position: 2, title: "等着的一步", status: "queued" }),
      ],
    });
    const note = withStop.container.querySelector("[data-lead-stop-note]") as HTMLElement;
    expect(note).not.toBeNull();
    expect(note.textContent).toContain("任务停下来了：出错了。");
    // 小条在胶囊上面（同一列浮动，小条在前）。
    const capsuleNode = withStop.container.querySelector("[data-lead-plan-capsule]") as HTMLElement;
    expect(capsuleNode.previousElementSibling?.contains(note)).toBe(true);
    withStop.unmount();

    const plain = mountFloating({});
    expect(plain.container.querySelector("[data-lead-stop-note]")).toBeNull();
  });
});
