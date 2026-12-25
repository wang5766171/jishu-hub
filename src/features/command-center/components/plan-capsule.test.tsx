/**
 * 主会话输入框上方的方案胶囊（v0.10.2 需求15 批次03 F3，用户 2026-12-19 上午：「固定的整个任务卡片
 * 现在占据太大的会话区域了……增加一个会话上的悬浮胶囊，默认折叠，用户点击再居中展开」）。
 *
 * 覆盖：默认折叠成一枚一行摘要；点了在胶囊正上方展开面板（面板里就是方案卡的全部）；落位——竖中线对准胶囊、
 * 下沿离胶囊上方那一组 8px、宽度按列数给再被会话区域截住、高度上限是到会话区域顶上；展开 / 收起的动效——
 * 收起时先换成收起的样子、动效走完才从页面上拿掉，收走的那一小会儿不接指针；Esc / 点面板外收起；
 * 「方案待确认」时醒目描边、文字写「方案待确认 · 点开确认」；任务还没出方案不显示；「调整没成功」的小条
 * 不再浮在胶囊上方（v0.10.3 需求3 批次05，失败只进会话卡片与方案卡）。改一步只重画一张卡在 plan-card.test.tsx。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import { LeadTaskContext } from "./plan-card";
import {
  capsuleSummaryOf,
  LeadPlanFloating,
  PLAN_PANEL_EXIT_MS,
  planPanelColumns,
  planPanelGeometry,
  type Box,
} from "./plan-capsule";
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
  /** 上次的「调整方案没成功」那句（v0.10.3 需求3 批次05：有它也不再浮小条，失败只进会话卡片）。 */
  planIssue?: string;
}

function stateFor({ taskId = "task-1", status = "active", steps, planIssue }: MountOptions = {}) {
  installBackend(invokeMock, {
    planRevisions: { [taskId]: [] },
    planRevisionPlan: () => [],
  });
  return {
    startTask: vi.fn(async () => {}),
    setStepAgent: vi.fn(async () => {}),
    retryPlan: vi.fn(async () => {}),
    projects: [],
    projectLabel: () => null,
    agents: [],
    detail:
      steps !== null
        ? makeDetail({
            task: makeTask({
              id: taskId,
              status,
              title: "给登录页加验证码",
              plan_revision: 1,
              last_plan_issue: planIssue ? { text: planIssue, at: 1 } : null,
            }),
            steps: steps ?? defaultSteps(),
            batches: [makeBatch()],
          })
        : null,
  } as unknown as CommandCenterState;
}

/** 会话页把胶囊挂在「输入框上方」那一条里，这一条又在会话区域（`data-chat-column`）里——照这个结构挂。 */
function floatingOf(state: CommandCenterState, taskId: string, status: TaskStatus) {
  return (
    <div data-chat-column="">
      <div data-composer-above="">
        <CommandCenterContext.Provider value={state}>
          <LeadTaskContext.Provider value={{ taskId, taskStatus: status, detailReady: true }}>
            <LeadPlanFloating taskId={taskId} />
          </LeadTaskContext.Provider>
        </CommandCenterContext.Provider>
      </div>
    </div>
  );
}

function mountFloating(options: MountOptions = {}) {
  const taskId = options.taskId ?? "task-1";
  const status = options.status ?? "active";
  return render(floatingOf(stateFor(options), taskId, status));
}

/** 一块地方按给定的矩形量（jsdom 没有排版；数字取自开发实例 1280×814 上的实测）。 */
const LIVE = {
  capsule: { left: 673, top: 586, right: 826, bottom: 610 },
  group: { left: 225, top: 586, right: 1274, bottom: 610 },
  column: { left: 225, top: 40, right: 1280, bottom: 792 },
};

function mountInLayout({
  steps = defaultSteps(),
  rects = LIVE,
  viewportHeight = 814,
  remPx = 15,
}: {
  steps?: CommandCenterStep[];
  rects?: { capsule: Box; group: Box; column: Box };
  viewportHeight?: number;
  remPx?: number;
} = {}) {
  document.documentElement.style.fontSize = `${remPx}px`;
  Object.defineProperty(window, "innerHeight", { value: viewportHeight, configurable: true });
  const view = mountFloating({ steps });
  const stub = (selector: string, box: Box) => {
    const element = document.querySelector(selector) as HTMLElement;
    element.getBoundingClientRect = () =>
      ({ ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top, toJSON: () => ({}) }) as DOMRect;
  };
  stub("[data-lead-plan-capsule]", rects.capsule);
  stub("[data-composer-above]", rects.group);
  stub("[data-chat-column]", rects.column);
  return view;
}

const defaultSteps = (): CommandCenterStep[] => [
  makeStep({ id: "task-1-s1", position: 1, title: "写接口", status: "completed", session_id: "sess-1" }),
  makeStep({ id: "task-1-s2", position: 2, title: "登录页", status: "running" }),
  makeStep({ id: "task-1-s3", position: 3, title: "收尾", status: "queued" }),
];

const capsule = () => screen.getByRole("button", { name: /给登录页加验证码|方案待确认/ }) as HTMLButtonElement;
const panel = () => document.querySelector("[data-lead-plan-panel]") as HTMLElement | null;

/** 点胶囊，等面板换成展开的样子（挂上以后隔两帧才换——过渡才有得走）。 */
async function openPanel() {
  fireEvent.click(capsule());
  await waitFor(() => expect(panel()).toHaveAttribute("data-open", "true"));
}

/** 动效走完那一拍（面板上 transform 的过渡结束）。 */
function finishMotion() {
  fireEvent.transitionEnd(panel() as HTMLElement, { propertyName: "transform" });
}
/** 透明度那一程先结束（收起时 280ms，位移那一程 500ms）：这时候面板还在往回缩，不能就此拿掉。 */
function opacityMotionEnded() {
  fireEvent.transitionEnd(panel() as HTMLElement, { propertyName: "opacity" });
}

afterEach(() => {
  document.documentElement.style.fontSize = "";
  Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
});

describe("胶囊摘要（纯函数）", () => {
  const t = (key: string, options?: Record<string, string>) => i18n.t(key, options);
  it("任务名 · 了结数/总数 · 状态段全列（进行中 / 排队 / 跳过 / 需要你处理，是 0 的段不写；R25C-3）；方案待确认只写那一句", async () => {
    await i18n.changeLanguage("zh");
    const detail = makeDetail({ task: makeTask({ title: "给登录页加验证码", status: "active" }), steps: defaultSteps() });
    // 1 完成 + 1 进行中 + 1 排队：排队段新出现（原「进行中 1」后面没有排队——批次03 反馈）。
    expect(capsuleSummaryOf(t, detail)).toBe("给登录页加验证码 · 1/3 · 进行中 1 · 排队 1");
    // 含跳过（本批反馈的场景小样）：2 完成 + 1 跳过 + 1 进行中 + 2 排队 = 6 → 3/6，剩余一眼 = 进行中 + 排队。
    const skipped = makeDetail({
      task: makeTask({ title: "给登录页加验证码", status: "active" }),
      steps: [
        makeStep({ id: "task-1-s1", position: 1, title: "写接口", status: "completed", session_id: "sess-1" }),
        makeStep({ id: "task-1-s2", position: 2, title: "写测试", status: "skipped" }),
        makeStep({ id: "task-1-s3", position: 3, title: "收尾", status: "completed", session_id: "sess-3" }),
        makeStep({ id: "task-1-s4", position: 4, title: "合并", status: "running" }),
        makeStep({ id: "task-1-s5", position: 5, title: "打包", status: "queued" }),
        makeStep({ id: "task-1-s6", position: 6, title: "复制", status: "queued" }),
      ],
    });
    expect(capsuleSummaryOf(t, skipped)).toBe("给登录页加验证码 · 3/6 · 进行中 1 · 排队 2 · 跳过 1");
    const attention = makeDetail({
      task: makeTask({ title: "给登录页加验证码", status: "attention" }),
      steps: [makeStep({ status: "failed", attention: "failed" }), makeStep({ id: "task-1-s2", position: 2, status: "queued" })],
    });
    expect(capsuleSummaryOf(t, attention)).toBe("给登录页加验证码 · 0/2 · 排队 1 · 需要你处理 1");
    const awaiting = makeDetail({ task: makeTask({ status: "confirming" }), steps: defaultSteps() });
    expect(capsuleSummaryOf(t, awaiting)).toBe("方案待确认 · 点开确认");
  });
});

describe("落位（纯计算）", () => {
  const remPx = 15;
  const viewportHeight = 814;

  it("几步用几列：一到三步一步一列，四步两列，五步以上三列", () => {
    expect([0, 1, 2, 3, 4, 5, 8, 25].map(planPanelColumns)).toEqual([1, 1, 2, 3, 2, 3, 3, 3]);
  });

  it("胶囊在正中：竖中线对准胶囊，下沿离胶囊上方那一组 8px，高度上限到会话区域顶上", () => {
    const geometry = planPanelGeometry({ ...LIVE, viewportHeight, remPx, stepCount: 2 });
    // 两列 51rem = 765px；胶囊中线 749.5 → 左沿 749.5 − 765/2 = 367。
    expect(geometry).toMatchObject({ left: 367, bottom: 236, width: 765, maxHeight: 530, columns: 2, originX: 382.5 });
    expect(planPanelGeometry({ ...LIVE, viewportHeight, remPx, stepCount: 1 }).width).toBe(450);
    expect(planPanelGeometry({ ...LIVE, viewportHeight, remPx, stepCount: 3 }).width).toBe(915);
    // 字号变了（根字号 18px），想要的宽度跟着 rem 走（61rem = 1098）；会话区域只放得下 1049 − 24 = 1025 时被它截住。
    expect(planPanelGeometry({ ...LIVE, viewportHeight, remPx: 18, stepCount: 3 }).width).toBe(1025);
    expect(
      planPanelGeometry({ ...LIVE, group: { ...LIVE.group, right: 2000 }, viewportHeight, remPx: 18, stepCount: 3 }).width,
    ).toBe(1098);
  });

  it("会话区域不够宽：取能放下的宽度，贴着边缘也不伸出去；锚点仍是胶囊的中线", () => {
    const group = { left: 225, top: 586, right: 825, bottom: 610 };
    const geometry = planPanelGeometry({ capsule: LIVE.capsule, group, column: LIVE.column, viewportHeight, remPx, stepCount: 3 });
    // 能放下 600 − 24 = 576；按中线算左沿是 749.5 − 288 = 461.5，右沿会到 1037.5、伸出去 → 截到区域里能放下的位置。
    expect(geometry.width).toBe(576);
    expect(geometry.left).toBeGreaterThanOrEqual(237);
    expect(geometry.left + geometry.width).toBeLessThanOrEqual(813);
    expect(geometry.originX).toBe(749.5 - geometry.left);
  });

  it("胶囊变高变矮：面板仍中线对胶囊、下沿离 8px——几何按量出来的盒子走，不写死胶囊高度", () => {
    for (const capsule of [
      { left: 673, top: 586, right: 826, bottom: 610 }, // 现档：24px 高
      { left: 673, top: 578, right: 826, bottom: 612 }, // 视觉加大后：34px 高
      { left: 673, top: 570, right: 826, bottom: 628 }, // 再大一号：58px 高
    ]) {
      const geometry = planPanelGeometry({ ...LIVE, capsule, viewportHeight, remPx, stepCount: 2 });
      const capsuleCenter = (capsule.left + capsule.right) / 2;
      const panelCenter = geometry.left + geometry.width / 2;
      // 面板没被会话区域截住时中线对准胶囊（这里胶囊在正中，两种口径都落到胶囊中线）。
      expect(Math.abs(panelCenter - capsuleCenter)).toBeLessThan(1e-9);
      expect(geometry.originX).toBeCloseTo(capsuleCenter - geometry.left, 9);
      expect(geometry.bottom).toBe(814 - LIVE.group.top + 8);
    }
  });

  it("胶囊靠边：面板被会话区域的边截住，中线对不准时锚点还落在胶囊中线上", () => {
    const geometry = planPanelGeometry({ ...LIVE, capsule: { left: 1100, top: 586, right: 1250, bottom: 610 }, viewportHeight, remPx, stepCount: 2 });
    expect(geometry.left).toBe(1274 - 12 - 765);
    expect(geometry.originX).toBe(1175 - geometry.left);
  });

  it("胶囊上面有小条、会话区域矮：面板从小条顶上起，高度上限跟着变小；再矮也给留一截", () => {
    const withNote = planPanelGeometry({ ...LIVE, group: { ...LIVE.group, top: 540 }, viewportHeight, remPx, stepCount: 2 });
    expect(withNote.bottom).toBe(814 - 540 + 8);
    expect(withNote.maxHeight).toBe(540 - 8 - 40 - 8);
    const short = planPanelGeometry({ ...LIVE, column: { ...LIVE.column, top: 700 }, viewportHeight, remPx, stepCount: 2 });
    expect(short.maxHeight).toBe(120);
  });
});

describe("方案胶囊（默认折叠、点了在胶囊上方展开、Esc 收起）", () => {
  it("默认折叠成一枚：一行摘要（任务名 · 进度 · 状态段）；面板和方案卡都不在页面上", () => {
    mountFloating({});
    const button = capsule();
    expect(button).toHaveAttribute("data-lead-plan-capsule", "");
    expect(button).toHaveAttribute("data-plan-state", "running");
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button.textContent).toBe("给登录页加验证码 · 1/3 · 进行中 1 · 排队 1");
    expect(panel()).toBeNull();
    expect(document.querySelector("[data-plan-card]")).toBeNull();
  });

  it("点胶囊展开：面板里是那张方案卡的全部（标题、步骤、「追加步骤」）；Esc 收起，动效走完才从页面上拿掉", async () => {
    mountFloating({});
    await openPanel();
    expect(capsule()).toHaveAttribute("aria-expanded", "true");
    const section = panel()?.querySelector("[data-plan-card]") as HTMLElement;
    expect(section).toHaveAttribute("data-plan-card-state", "running");
    expect(section).toHaveTextContent("步骤 1 · 写接口");
    // 展开里的文字口径一致（R25C-6 同源）：头部是同一份进度串，不再是「共 3 步」。
    expect(section).toHaveTextContent("1/3 · 进行中 1 · 排队 1");
    expect(panel()?.querySelector('[data-step-append]')).not.toBeNull();
    // Esc：先换成收起的样子（动效倒着走），面板还在页面上。
    fireEvent.keyDown(window, { key: "Escape" });
    expect(panel()).toHaveAttribute("data-open", "false");
    expect(capsule()).toHaveAttribute("aria-expanded", "false");
    // 透明度那一程先走完，面板还在页面上；位移那一程走完才拿掉。
    opacityMotionEnded();
    expect(panel()).not.toBeNull();
    finishMotion();
    await waitFor(() => expect(panel()).toBeNull());
  });

  it("收走的动效没等到那一拍：到时间上限也从页面上拿掉", async () => {
    mountFloating({});
    await openPanel();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(panel()).not.toBeNull();
    await waitFor(() => expect(panel()).toBeNull(), { timeout: PLAN_PANEL_EXIT_MS + 600 });
  });

  it("收走的那一小会儿不接指针：外头那一层放行，底下的胶囊点得到；这时再点胶囊重新展开", async () => {
    mountFloating({});
    await openPanel();
    const outer = document.querySelector("[data-lead-plan-overlay]") as HTMLElement;
    expect(outer.className).toContain("pointer-events-auto");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(outer.className).toContain("pointer-events-none");
    // 动效还没走完就再点胶囊：回到展开的样子，不会被上一轮的收走拿掉。
    fireEvent.click(capsule());
    await waitFor(() => expect(panel()).toHaveAttribute("data-open", "true"));
    await new Promise((resolve) => setTimeout(resolve, PLAN_PANEL_EXIT_MS + 150));
    expect(panel()).toHaveAttribute("data-open", "true");
    expect(document.querySelector("[data-lead-plan-overlay]")?.className).toContain("pointer-events-auto");
  });

  it("点面板外面（透明的那一层）也收起；点面板里面不收", async () => {
    mountFloating({});
    await openPanel();
    const overlay = document.querySelector("[data-lead-plan-overlay]") as HTMLElement;
    fireEvent.pointerDown(panel() as HTMLElement);
    expect(panel()).toHaveAttribute("data-open", "true");
    fireEvent.pointerDown(overlay);
    expect(panel()).toHaveAttribute("data-open", "false");
    finishMotion();
    await waitFor(() => expect(panel()).toBeNull());
  });

  it("面板落在胶囊正上方：中线、间距、宽度、高度上限都是量出来写上去的（三步三列）", async () => {
    mountInLayout();
    await openPanel();
    const element = panel() as HTMLElement;
    expect(element.style.left).toBe("292px");
    expect(element.style.bottom).toBe("236px");
    expect(element.style.width).toBe("915px");
    expect(element.style.maxHeight).toBe("530px");
    expect(element.style.getPropertyValue("--plan-panel-origin-x")).toBe("457.5px");
    expect(element).toHaveAttribute("data-plan-panel-columns", "3");
  });

  it("宽度跟着方案走：一步 450px 一列；会话区域不够宽时被它截住", async () => {
    const one = mountInLayout({ steps: [defaultSteps()[0]] });
    await openPanel();
    expect(panel()?.style.width).toBe("450px");
    expect(panel()).toHaveAttribute("data-plan-panel-columns", "1");
    expect(panel()?.style.left).toBe("524.5px");
    one.unmount();

    const narrow = mountInLayout({
      rects: { capsule: LIVE.capsule, group: { left: 225, top: 586, right: 825, bottom: 610 }, column: LIVE.column },
    });
    await openPanel();
    expect(panel()?.style.width).toBe("576px");
    expect(Number.parseFloat(panel()?.style.left ?? "0") + 576).toBeLessThanOrEqual(1274 - 12);
    narrow.unmount();
  });

  it("「方案待确认」：胶囊用醒目描边，文字写「方案待确认 · 点开确认」；面板里有「开始执行」", async () => {
    mountFloating({ status: "confirming" });
    const button = capsule();
    expect(button).toHaveAttribute("data-plan-state", "awaiting");
    expect(button.textContent).toBe("方案待确认 · 点开确认");
    // 醒目描边：胶囊的类名里带着主色描边那一档。
    expect(button.className).toContain("border-primary");
    await openPanel();
    expect(panel()?.querySelector('[data-plan-card]')).toHaveAttribute("data-plan-card-state", "awaiting");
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

  it("胶囊视觉与侧栏「会话工作区」入口同档（批次08）：字号 text-sm、内边距 py-1.5、边框加深 border-l3、字色提亮 text-foreground；图标 h-4、箭头 h-3.5", () => {
    mountFloating({});
    const button = capsule();
    expect(button.className).toContain("text-sm");
    expect(button.className).toContain("py-1.5");
    expect(button.className).not.toContain("text-xs");
    expect(button.className).not.toContain("py-1 ");
    expect(button.className).not.toContain("px-3 ");
    expect(button.className).toContain("border-l3");
    expect(button.className).not.toContain("border-l2");
    expect(button.className).toContain("text-foreground");
    expect(button.className).not.toContain("text-muted-foreground");
    const icons = button.querySelectorAll("svg");
    expect(icons.length).toBe(2);
    expect(icons[0].getAttribute("class")).toContain("h-4 w-4");
    expect(icons[1].getAttribute("class")).toContain("h-3.5 w-3.5");
    // 「方案待确认」激活态不受影响：仍主色描边主色字。
    const awaiting = mountFloating({ status: "confirming" });
    const active = awaiting.container.querySelector("[data-lead-plan-capsule]") as HTMLElement;
    expect(active.className).toContain("border-primary");
    expect(active.className).toContain("text-primary-ink");
  });

  it("胶囊上方不再浮「调整没成功」的小条（v0.10.3 需求3 批次05：失败只进会话卡片与方案卡）；停住的浮条照旧退役不画", () => {
    // last_plan_issue 挂着也不画：失败的那句在方案卡与往来卡片里看得见（用户 2026-12-25 夜的截图反馈）。
    const withIssue = mountFloating({ planIssue: "没通过校验：步骤「s1」要沿用的步骤「s1」是新步骤，还没有自己的会话，不能被沿用" });
    expect(withIssue.container.querySelector("[data-lead-stop-note]")).toBeNull();
    expect(withIssue.container.querySelector("[data-lead-plan-issue]")).toBeNull();
    expect(withIssue.container.textContent).not.toContain("上次的调整没有成功");
    const capsuleNode = withIssue.container.querySelector("[data-lead-plan-capsule]") as HTMLElement;
    expect(capsuleNode).not.toBeNull();
    withIssue.unmount();
    const quiet = mountFloating({});
    expect(quiet.container.querySelector("[data-lead-plan-issue]")).toBeNull();
    quiet.unmount();
  });
});
