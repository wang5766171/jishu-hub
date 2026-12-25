/**
 * 任务批次：详情按批次分组、「安排下一批」的可见性与提交、确认面板只列
 * 新批次、处理面板只看最新批次、列表行的批次数、错误前缀。
 * 用例编号是任务批次的 BF 系列。
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterPage } from "./command-center-page";
import { argsOf, installBackend } from "@/features/command-center/__fixtures__/mock-backend";
import { showBoard } from "@/features/command-center/__fixtures__/show-board";
import { resetCenterViewForTests } from "@/features/command-center/command-center-view";
import { resetBatchCollapseForTests } from "@/features/command-center/batch-collapse";
afterEach(() => {
  resetCenterViewForTests();
  resetBatchCollapseForTests();
});
import { makeBatch, makeDetail, makeStep, makeTask } from "@/features/command-center/__fixtures__/test-data";
import { attentionScopeSteps, deriveAttentionItems } from "@/features/command-center/attention-items";
import { groupStepsByBatches, isSettledTask, stripCommandCenterErrorPrefix } from "@/features/command-center/labels";
import type { CommandCenterStep, TaskBatch, TaskDetail, TaskStatus } from "@/features/command-center/types";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));

const FIRST: CommandCenterStep[] = [
  makeStep({ id: "task-1-s1", position: 1, batch_no: 1, title: "写接口", status: "completed", session_id: null, result_summary: "创建了 a.txt" }),
  makeStep({ id: "task-1-s2", position: 2, batch_no: 1, title: "写测试", status: "completed", session_id: null }),
];
const SECOND: CommandCenterStep[] = [
  makeStep({ id: "task-1-b2-s1", position: 3, batch_no: 2, title: "合并文件", status: "completed", session_id: "sess-3" }),
];
const BATCHES: TaskBatch[] = [
  makeBatch({ no: 1, status: "done" }),
  makeBatch({ no: 2, instruction: "把上一批的两个文件合并成 all.txt", status: "done" }),
];

function detailOf(status: TaskStatus, overrides: Partial<TaskDetail> = {}): TaskDetail {
  const steps = overrides.steps ?? [...FIRST, ...SECOND];
  return makeDetail({
    steps,
    // 拷一份批次数组：有用例（安排下一批）会往 detail.batches 里 push，不能把模块级 BATCHES
    // 泄漏给后续用例——批次02 起「全部批次是否都完成」的判定吃这个数组，泄漏会串用例。
    batches: [...BATCHES],
    ...overrides,
    task: makeTask({
      id: "task-1",
      status,
      total_steps: steps.length,
      completed_steps: steps.filter((step) => step.status === "completed").length,
      running_steps: steps.filter((step) => step.status === "running").length,
      batch_count: 2,
      ...((overrides.task ?? {}) as Partial<ReturnType<typeof makeTask>>),
    }),
  });
}

type BackendData = NonNullable<Parameters<typeof installBackend>[1]>;

/** 打开一个任务的详情，等它的步骤区画出来。 */
async function openDetail(detail: TaskDetail, extra: BackendData = {}) {
  const data: BackendData = { ...extra, tasks: [makeTask(detail.task)], details: { "task-1": detail } };
  installBackend(invokeMock, data);
  const { container, unmount } = render(
    <CommandCenterPage onBack={vi.fn()} onOpenSession={vi.fn()} focusTask={{ taskId: "task-1", key: 1 }} />,
  );
  await showBoard("task-1");
  return { container, data, unmount };
}

const composer = () => document.querySelector("[data-add-batch]") as HTMLElement | null;

describe("任务批次：纯函数", () => {
  it("走完的任务才能安排下一批：已完成 / 需要处理 / 已取消；其余不行", () => {
    expect(isSettledTask("done")).toBe(true);
    expect(isSettledTask("attention")).toBe(true);
    expect(isSettledTask("cancelled")).toBe(true);
    for (const status of ["pending", "dispatching", "confirming", "active"] as TaskStatus[]) {
      expect(isSettledTask(status), status).toBe(false);
    }
  });

  it("步骤按批次归组：有记录没步骤的批次也列出来；批次号对不上的步骤照样成组，不丢", () => {
    const orphan = makeStep({ id: "task-1-x", batch_no: 5, position: 9, title: "孤儿" });
    const groups = groupStepsByBatches([...BATCHES, makeBatch({ no: 3, status: "dispatching" })], [...FIRST, ...SECOND, orphan]);
    expect(groups.map((group) => [group.no, group.steps.length])).toEqual([
      [1, 2],
      [2, 1],
      [3, 0],
      [5, 1],
    ]);
    expect(groups[3].batch).toBeNull();
  });

  it("处理面板只看最新批次的步骤，加上任何批次里还没结束的（BF-8）", () => {
    const failedOld = makeStep({ id: "task-1-s1", batch_no: 1, status: "failed", attention: "failed", session_id: null });
    const retryingOld = makeStep({ id: "task-1-s2", batch_no: 1, status: "running", attention: "stuck", session_id: "sess-2" });
    const doneNew = makeStep({ id: "task-1-b2-s1", position: 3, batch_no: 2, status: "completed", session_id: null });
    // 第 1 批的失败是历史：不出卡；第 1 批里重新执行、被标疑似卡住的那一步在跑：出卡。
    const items = deriveAttentionItems(detailOf("done", { steps: [failedOld, retryingOld, doneNew] }), 0);
    expect(items.filter((item) => item.type === "step").map((item) => item.key)).toEqual(["step:task-1-s2"]);
    expect(attentionScopeSteps(BATCHES, [failedOld, doneNew]).map((step) => step.id)).toEqual(["task-1-b2-s1"]);
  });

  it("TASK_NOT_SETTLED 前缀：去掉前缀只留人话（BF-11）", () => {
    expect(stripCommandCenterErrorPrefix("TASK_NOT_SETTLED:任务现在是「进行中」，等这一批结束后再安排下一批")).toBe(
      "任务现在是「进行中」，等这一批结束后再安排下一批",
    );
  });
});

describe("任务批次：详情的步骤区", () => {
  beforeEach(() => installBackend(invokeMock));

  it("两个批次各成一组：标题、状态、要求、步数；全完成时最后一批默认展开、其余照旧收起（BF-3 / R25-3 / R25B-3）", async () => {
    const { container } = await openDetail(detailOf("done"));
    const groups = [...container.querySelectorAll("[data-batch]")];
    expect(groups.map((group) => group.getAttribute("data-batch"))).toEqual(["1", "2"]);
    // 任务已完成、两个批次都走完：第 1 批照批次01 默认收起，只留标题行（批次名、状态徽标、步数都在）。
    const firstToggle = groups[0]!.querySelector("[data-batch-toggle]") as HTMLElement;
    expect(firstToggle).toHaveAttribute("aria-expanded", "false");
    expect(within(firstToggle).getByText("第 1 批")).toBeInTheDocument();
    expect(within(firstToggle).getByText("已完成")).toBeInTheDocument();
    expect(within(firstToggle).getByText("2 步")).toBeInTheDocument();
    expect(within(firstToggle).queryByText(/这一批的要求/)).toBeNull();
    expect(groups[0]!.querySelectorAll("li[data-step-id]").length).toBe(0);
    // 点开见步骤。
    fireEvent.click(firstToggle);
    expect(firstToggle).toHaveAttribute("aria-expanded", "true");
    expect(groups[0]!.querySelectorAll("li[data-step-id]").length).toBe(2);
    // 全部批次都完成：最后一批（第 2 批）默认展开（批次02），最后的结果不收掉；
    // 最新一批不画状态徽标：它的状态就是任务状态，标题栏的任务条上已经写着。
    const secondToggle = groups[1]!.querySelector("[data-batch-toggle]") as HTMLElement;
    expect(within(secondToggle).getByText("这一批的要求：把上一批的两个文件合并成 all.txt")).toBeInTheDocument();
    expect(within(secondToggle).getByText("1 步")).toBeInTheDocument();
    expect(within(secondToggle).queryByText("已完成")).toBeNull();
    expect(secondToggle).toHaveAttribute("aria-expanded", "true");
    expect(groups[1]!.querySelectorAll("li[data-step-id]").length).toBe(1);
    expect(groups[1]!.querySelector("li[data-step-id]")!.getAttribute("data-step-id")).toBe("task-1-b2-s1");
    // 手动收起最后一批：能记住（记忆优先于默认）。
    fireEvent.click(secondToggle);
    expect(secondToggle).toHaveAttribute("aria-expanded", "false");
    expect(groups[1]!.querySelectorAll("li[data-step-id]").length).toBe(0);
    // 步骤区标题旁的整体进度按统一口径算（R25C-4）：全了结时不再显示分数，显示「已完成」。
    const stepsSection = container.querySelector('[data-detail-steps="all"]') as HTMLElement;
    expect(stepsSection.querySelector("[data-detail-progress]")!.textContent).toBe("已完成");
  });

  it("步骤区表头进度串：跳过算了结、状态数列全（R25C-4）——剩余一眼 = 进行中 + 排队；批次行步数照旧", async () => {
    // 反馈场景小样：1 完成 + 1 跳过 + 1 进行中 + 1 排队 = 4 → 2/4（原来会写 1/4，看着剩 3 步）。
    const { container } = await openDetail(
      detailOf("active", {
        steps: [
          makeStep({ id: "task-1-s1", position: 1, batch_no: 1, title: "写接口", status: "completed" }),
          makeStep({ id: "task-1-s2", position: 2, batch_no: 1, title: "写测试", status: "skipped" }),
          makeStep({ id: "task-1-s3", position: 3, batch_no: 1, title: "合并文件", status: "running", session_id: "sess-3" }),
          makeStep({ id: "task-1-s4", position: 4, batch_no: 1, title: "收尾", status: "queued" }),
        ],
        batches: [makeBatch({ no: 1, status: "active" })],
      }),
    );
    const stepsSection = container.querySelector('[data-detail-steps="all"]') as HTMLElement;
    expect(stepsSection.querySelector("[data-detail-progress]")!.textContent).toBe("2/4 · 进行中 1 · 排队 1 · 跳过 1");
    // 批次行的步数是批内总数（无完成口径），照旧。
    const toggle = container.querySelector("[data-batch-toggle]") as HTMLElement;
    expect(within(toggle).getByText("4 步")).toBeInTheDocument();
  });

  it("只有一个批次时也显示「第 1 批」；还没有任何步骤时不显示批次行（BF-3）", async () => {
    const single = makeDetail({
      steps: FIRST,
      batches: [makeBatch({ no: 1, status: "active" })],
      task: makeTask({ status: "active" }),
    });
    const { container } = await openDetail(single);
    expect(container.querySelectorAll("[data-batch]").length).toBe(1);
    expect(within(container.querySelector("[data-batch]") as HTMLElement).getByText("第 1 批")).toBeInTheDocument();

    const empty = makeDetail({ steps: [], batches: [makeBatch({ no: 1, status: "dispatching" })], task: makeTask({ status: "dispatching" }) });
    const again = await openDetail(empty);
    expect(again.container.querySelectorAll("[data-batch]")).toHaveLength(0);
    expect(screen.getByText("分派者正在拆分步骤，方案出来后会立即执行。")).toBeInTheDocument();
  });

  it("「安排下一批」只对走完且已有方案的任务出现（BF-4）", async () => {
    for (const status of ["done", "attention", "cancelled"] as TaskStatus[]) {
      const { unmount } = await openDetail(detailOf(status));
      expect(composer(), status).not.toBeNull();
      unmount();
    }
    for (const status of ["active", "dispatching", "confirming", "pending"] as TaskStatus[]) {
      const { unmount } = await openDetail(detailOf(status));
      expect(composer(), status).toBeNull();
      unmount();
    }
    const { unmount } = await openDetail(
      makeDetail({ steps: [], batches: [makeBatch({ no: 1, status: "attention" })], task: makeTask({ status: "attention", batch_count: 1 }) }),
    );
    expect(composer(), "没有方案").toBeNull();
    unmount();
  });

  it("空内容点「安排」：输入框下提示、不发请求；写一句话：发出去的是去掉首尾空格的那句（BF-5）", async () => {
    const { container, data } = await openDetail(detailOf("done"));
    const input = within(composer() as HTMLElement).getByRole("textbox", { name: "安排下一批" });
    fireEvent.click(screen.getByRole("button", { name: "安排" }));
    expect(await within(composer() as HTMLElement).findByRole("alert")).toHaveTextContent("请写一句这一批要做什么");
    expect(argsOf(invokeMock, "command_center_add_batch")).toEqual([]);

    // 写一句话：替身把任务改成「分派中」（真实后端出完方案才返回，期间任务就是分派中）。
    data.addBatch = (_taskId, instruction) => {
      const detail = data.details!["task-1"] as TaskDetail;
      detail.task.status = "dispatching";
      detail.batches.push(makeBatch({ no: 3, instruction, status: "dispatching" }));
    };
    fireEvent.change(input, { target: { value: "  再写一份使用说明  " } });
    fireEvent.click(screen.getByRole("button", { name: "安排" }));
    await waitFor(() =>
      expect(argsOf(invokeMock, "command_center_add_batch")).toEqual([{ taskId: "task-1", instruction: "再写一份使用说明" }]),
    );
    await waitFor(() => expect(composer()).toBeNull());
    // 安排中的新批次：标题在、还没有步骤；前面两批已全部完成、默认收起（需求25），所以整屏看不到步骤卡。
    const pending = container.querySelector('[data-batch="3"]');
    expect(pending).not.toBeNull();
    expect(within(pending as HTMLElement).getByText("分派者正在安排这一批的步骤")).toBeInTheDocument();
    expect(container.querySelectorAll("li[data-step-id]").length).toBe(0);
  });

  it("还有没结束的步骤时提示「会先停下它们」（BF-5）", async () => {
    const waiting = makeStep({ id: "task-1-s1", batch_no: 1, position: 1, status: "running", attention: "manual_review", session_id: "sess-1" });
    await openDetail(detailOf("attention", { steps: [waiting], batches: [makeBatch({ no: 1, status: "attention" })] }));
    expect(composer()).not.toBeNull();
    expect(document.querySelector("[data-add-batch-live]")).toHaveAttribute("data-add-batch-live", "1");
    expect(screen.getByText("当前批次还有 1 步没结束，安排下一批会先停下它们")).toBeInTheDocument();
    // 执行中的步骤卡带呼吸点（需求25，三处同一套）；徽标里的旋转图标照旧。
    const runningCard = document.querySelector('li[data-step-id="task-1-s1"]') as HTMLElement;
    expect(runningCard.querySelector("[data-running-pulse]")).not.toBeNull();
    expect(runningCard.querySelector(".animate-spin")).not.toBeNull();
  });

  it("后端拒绝（任务还没走完）：页面内提示后端给的那句话，不带前缀", async () => {
    await openDetail(detailOf("done"), { fail: { command_center_add_batch: "TASK_NOT_SETTLED:任务的状态刚刚变了" } });
    fireEvent.change(screen.getByRole("textbox", { name: "安排下一批" }), { target: { value: "再来一批" } });
    fireEvent.click(screen.getByRole("button", { name: "安排" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("任务的状态刚刚变了");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("点批次标题：展开 / 收起，其它组不受影响；全完成时最后一批默认展开、手动收起能记住（BF-6 / R25B-3）", async () => {
    const { container } = await openDetail(detailOf("done"));
    // 全部完成：第 1 批照默认收起；最后一批（第 2 批）默认展开（批次02）。
    const toggle = container.querySelector('[data-batch-toggle="1"]') as HTMLElement;
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const lastToggle = container.querySelector('[data-batch-toggle="2"]') as HTMLElement;
    expect(lastToggle).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelector('[data-batch="2"]')!.querySelectorAll("li[data-step-id]").length).toBe(1);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelector('[data-batch="1"]')!.querySelectorAll("li[data-step-id]").length).toBe(2);
    // 手动收起最后一批：记住，且不影响第 1 批的展开。
    fireEvent.click(lastToggle);
    expect(lastToggle).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelector('[data-batch="1"]')!.querySelectorAll("li[data-step-id]").length).toBe(2);
    fireEvent.click(toggle);
    expect(container.querySelector('[data-batch="1"]')!.querySelectorAll("li[data-step-id]").length).toBe(0);
  });

  it("待确认方案：面板标题「第 2 批方案」、只列第 2 批的步骤；第 1 批的步骤列在下面的历史里（BF-7）", async () => {
    const second = [{ ...SECOND[0]!, status: "queued" as const, session_id: null }];
    const { container } = await openDetail(detailOf("confirming", { steps: [...FIRST, ...second], batches: [makeBatch({ no: 1, status: "done" }), makeBatch({ no: 2, instruction: "合并", status: "confirming" })] }));
    const panel = container.querySelector("section[data-plan-confirm]") as HTMLElement;
    expect(panel.getAttribute("data-plan-batch")).toBe("2");
    expect(within(panel).getByRole("heading", { level: 3 })).toHaveTextContent("第 2 批方案");
    expect(panel.querySelectorAll("li[data-step-id]").length).toBe(1);
    expect(panel.querySelector("li[data-step-id]")!.getAttribute("data-step-id")).toBe("task-1-b2-s1");
    // 历史批次照旧列着，而且带着它自己的状态徽标：它的状态（已完成）和任务现在的状态（待确认）不是
    // 一回事，不算重复（评审修复：此前把它当成「最新一批」，徽标被藏掉了）；
    // 已完成的历史批次默认收起（需求25）：点开才看到它里面的步骤。
    const history = container.querySelector('[data-detail-steps="history"]') as HTMLElement;
    expect(history).not.toBeNull();
    const historyToggle = history.querySelector("[data-batch-toggle]") as HTMLElement;
    expect(within(historyToggle).getByText("已完成")).toBeInTheDocument();
    expect(history.querySelectorAll("li[data-step-id]").length).toBe(0);
    fireEvent.click(historyToggle);
    expect(history.querySelectorAll("li[data-step-id]").length).toBe(2);
    expect(composer()).toBeNull();
  });

  it("待确认方案的第 1 批：面板标题仍是「分派方案」，步骤区不重复列（与以前一致）", async () => {
    const { container } = await openDetail(
      makeDetail({ steps: [{ ...FIRST[0]!, status: "queued", session_id: null }], batches: [makeBatch({ no: 1, status: "confirming" })], task: makeTask({ status: "confirming" }) }),
    );
    const panel = container.querySelector("section[data-plan-confirm]") as HTMLElement;
    expect(within(panel).getByRole("heading", { level: 3 })).toHaveTextContent("分派方案");
    expect(container.querySelector('[data-detail-steps="history"]')).toBeNull();
    expect(container.querySelectorAll("li[data-step-id]").length).toBe(1);
  });

  it("列表行第二行显示「2 个批次」，只有一个批次时不显示（BF-9）", async () => {
    await openDetail(detailOf("done"));
    const row = screen.getByRole("button", { name: /给登录页加验证码/ });
    expect(row.querySelector("[data-task-batches]")?.textContent).toBe("2 个批次");
  });

  it("列表行只有一个批次时不显示批次数（BF-9）", async () => {
    await openDetail(makeDetail({ steps: FIRST, batches: [makeBatch({ no: 1 })], task: makeTask({ batch_count: 1 }) }));
    const row = screen.getByRole("button", { name: /给登录页加验证码/ });
    expect(row.querySelector("[data-task-batches]")).toBeNull();
  });
});
