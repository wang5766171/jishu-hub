/**
 * 方案胶囊展开的性能量化与回归（v0.10.2 需求15 批次08 第 3 件，用户 2026-12-20 夜：
 * 「胶囊展开会概率性出现卡顿，尤其是方案调整的时候、深度思考的时候感觉出现的概率更大」）。
 *
 * 先量化再改。统计口径（React Profiler 的 onRender 数的是 render passes 不是提交——探针
 * 实测 bailout 的子树它也调，不能用）：
 * - `BailoutProbe`（memo 件，不消费 context，children 是稳定的 composer 元素）：父组件重渲染
 *   时 props 相同应被 memo 挡住、零执行——它执行了就说明「面板子树跟着会话页每 token 重渲染」；
 * - `ContextProbe`（消费 CommandCenterContext）：任务详情重查（context 新对象）时它和胶囊一样
 *   必然更新——它的执行次数就是「详情更新带动的提交次数」（与 token 数无关）；
 * - `ResizeObserverStub`：面板挂载时观察胶囊与浮动物组；detail 每次重查若连带 measure 重建
 *   （修复前：measure 依赖 steps 数组引用），layout effect 重跑一次就 disconnect + observe 一对——
 *   重连次数是「几何重复工作」的直接证据。修复目标：列数不变时零重连。
 *
 * 回归另钉一条：`.lead-plan-panel` 的动效只含 transform / opacity（不过渡 width / height 等
 * 布局属性——每帧布局是大面板卡顿的典型根因）。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { memo, Profiler, useContext } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { CommandCenterContext, type CommandCenterState } from "../use-command-center";
import { LeadTaskContext } from "./plan-card";
import { LeadPlanFloating, type Box } from "./plan-capsule";
import { installBackend } from "../__fixtures__/mock-backend";
import { makeBatch, makeDetail, makeStep, makeTask } from "../__fixtures__/test-data";
import type { CommandCenterStep } from "../types";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/agents", () => ({
  useAgent: () => ({ chatAgentId: "jishu-self", agents: [] }),
}));

const defaultSteps = (): CommandCenterStep[] => [
  makeStep({ id: "task-1-s1", position: 1, title: "写接口", status: "completed", session_id: "sess-1" }),
  makeStep({ id: "task-1-s2", position: 2, title: "登录页", status: "running" }),
  makeStep({ id: "task-1-s3", position: 3, title: "收尾", status: "queued" }),
];

function stateFor({ steps }: { steps?: CommandCenterStep[] } = {}): CommandCenterState {
  installBackend(invokeMock, {
    planRevisions: { "task-1": [] },
    planRevisionPlan: () => [],
  });
  return {
    startTask: vi.fn(async () => {}),
    setStepAgent: vi.fn(async () => {}),
    retryPlan: vi.fn(async () => {}),
    projects: [],
    projectLabel: () => null,
    agents: [],
    detail: makeDetail({
      task: makeTask({ id: "task-1", status: "active", title: "给登录页加验证码", plan_revision: 1 }),
      steps: steps ?? defaultSteps(),
      batches: [makeBatch()],
    }),
  } as unknown as CommandCenterState;
}

const LIVE = {
  capsule: { left: 673, top: 586, right: 826, bottom: 610 },
  group: { left: 225, top: 586, right: 1274, bottom: 610 },
  column: { left: 225, top: 40, right: 1280, bottom: 792 },
};

/** memo 探针：不消费 context。props（children）引用不变时父重渲染不应执行它。 */
const BailoutProbe = memo(function BailoutProbe({ children }: { children: ReactNode }) {
  stats.bailout += 1;
  return <>{children}</>;
});

/** context 探针：和 LeadPlanCapsule 同一张 context——它执行几次，详情更新就带动了几次提交。 */
function ContextProbe() {
  useContext(CommandCenterContext);
  stats.contextProbe += 1;
  return null;
}

const stats = { bailout: 0, contextProbe: 0 };

/** ResizeObserver 存根：记录 observe / disconnect（jsdom 没有真的实现）。 */
class ResizeObserverStub {
  static instances: ResizeObserverStub[] = [];
  observes = 0;
  disconnects = 0;
  constructor(_callback: ResizeObserverCallback) {
    ResizeObserverStub.instances.push(this);
  }
  observe() {
    this.observes += 1;
  }
  unobserve() {}
  disconnect() {
    this.disconnects += 1;
  }
}

function mountPerfHarness(state: CommandCenterState) {
  stats.bailout = 0;
  stats.contextProbe = 0;
  ResizeObserverStub.instances = [];
  vi.stubGlobal("ResizeObserver", ResizeObserverStub as unknown as typeof ResizeObserver);
  // 照 LeadConversation / ChatPage 的真实形态缓存：composerAbove 元素 useMemo([taskId])、
  // LeadTaskContext 的 value useMemo——引用稳定；父重渲染传给插槽的还是同一份。
  const composer = (
    <BailoutProbe>
      <LeadPlanFloating taskId="task-1" />
      <ContextProbe />
    </BailoutProbe>
  );
  const leadContextValue = { taskId: "task-1", taskStatus: "active", detailReady: true } as const;
  const leadProvider = (
    <LeadTaskContext.Provider value={leadContextValue}>{composer}</LeadTaskContext.Provider>
  );
  const onRender = () => {};
  const ui = (current: CommandCenterState): ReactNode => (
    <div data-chat-column="">
      <div data-composer-above="">
        <Profiler id="floating" onRender={onRender}>
          <CommandCenterContext.Provider value={current}>{leadProvider}</CommandCenterContext.Provider>
        </Profiler>
      </div>
    </div>
  );
  const handle = render(ui(state));
  const stub = (selector: string, box: Box) => {
    const element = document.querySelector(selector) as HTMLElement | null;
    if (!element) return;
    element.getBoundingClientRect = () =>
      ({ ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top, toJSON: () => ({}) }) as DOMRect;
  };
  stub("[data-lead-plan-capsule]", LIVE.capsule);
  stub("[data-composer-above]", LIVE.group);
  stub("[data-chat-column]", LIVE.column);
  return {
    handle,
    rerenderParent: () => handle.rerender(ui(state)),
    rerenderContext: (next: CommandCenterState) => handle.rerender(ui(next)),
    /** 面板挂载期间的 observer 重连次数（disconnect + observe 各一次算一对）。 */
    observerReconnects: () => {
      const live = ResizeObserverStub.instances.filter((i) => i.observes > 0);
      const totalDisconnects = live.reduce((sum, i) => sum + i.disconnects, 0);
      const totalObserves = live.reduce((sum, i) => sum + i.observes, 0);
      return { totalDisconnects, totalObserves, live };
    },
  };
}

async function openPanel() {
  const capsule = screen.getByRole("button", { name: /给登录页加验证码/ }) as HTMLButtonElement;
  fireEvent.click(capsule);
  await waitFor(() => expect(document.querySelector("[data-lead-plan-panel]")).toHaveAttribute("data-open", "true"));
}

afterEach(() => {
  document.documentElement.style.fontSize = "";
  vi.unstubAllGlobals();
});

describe("展开卡顿的量化（批次08 第 3 件）", () => {
  it("通路 A · 深度思考（逐 token 父重渲染）×20：面板子树零提交——提交次数与 token 数无关", async () => {
    const view = mountPerfHarness(stateFor());
    // 收起状态：会话页每 token 重渲染，面板子树（胶囊等）不该跟着动。
    view.rerenderParent();
    const before = stats.bailout;
    for (let i = 0; i < 20; i += 1) view.rerenderParent();
    expect(stats.bailout - before).toBe(0);

    // 展开状态：同一件事。
    await openPanel();
    const beforeOpen = stats.bailout;
    for (let i = 0; i < 20; i += 1) view.rerenderParent();
    expect(stats.bailout - beforeOpen).toBe(0);
    view.handle.unmount();
  });

  it("通路 B · 任务详情重查（方案调整落地）×10：胶囊跟着更新（数据活的），但几何不做重复工作", async () => {
    const view = mountPerfHarness(stateFor());
    await openPanel();
    // 面板刚挂载：观察已建立（胶囊 + 组各一），还没有重连。
    const fresh = view.observerReconnects();
    expect(fresh.totalObserves).toBeGreaterThan(0);
    expect(fresh.totalDisconnects).toBe(0);

    const beforeContext = stats.contextProbe;
    for (let i = 0; i < 10; i += 1) {
      // 内容相同的详情新对象（任务每有变化详情就重查一份，引用必新）。
      view.rerenderContext(stateFor());
    }
    // 数据面要求胶囊状态是活的：详情更新带动胶囊提交（探针与胶囊同一张 context）。
    expect(stats.contextProbe - beforeContext).toBe(10);
    // 但列数没变时几何不该重算重写：measure 不重建、观察不重连（修复前每次详情重查
    // 都 disconnect + observe 一对、面板跟着多提交一次 geometry）。
    const after = view.observerReconnects();
    expect(after.totalDisconnects).toBe(0);
    view.handle.unmount();
  });

  it("动效只含 transform / opacity：.lead-plan-panel 不过渡 width / height 等布局属性", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const css = readFileSync(join(__dirname, "../../../index.css"), "utf-8");
    const start = css.indexOf(".lead-plan-panel {");
    const openAt = css.indexOf(".lead-plan-panel[data-open=\"true\"]", start);
    expect(start).toBeGreaterThan(0);
    expect(openAt).toBeGreaterThan(start);
    const collapsed = css.slice(start, openAt);
    const opened = css.slice(openAt, css.indexOf("}", openAt) + 1);
    for (const [name, block] of [
      ["收起态", collapsed] as const,
      ["展开态", opened] as const,
    ]) {
      const transition = block.match(/transition:\s*([^;]+);/)?.[1] ?? "";
      expect(transition, `${name}有 transition`).not.toBe("");
      for (const banned of ["width", "height", "max-height", "margin", "top:", "left:"]) {
        expect(transition, `${name}的动效不含布局属性 ${banned}`).not.toContain(banned);
      }
      expect(transition).toContain("transform");
      expect(transition).toContain("opacity");
    }
  });
});
