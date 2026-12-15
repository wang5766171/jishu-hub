/**
 * 侧栏折叠的两阶段动画与收起态的图标栏（v0.10.1 需求1 B2-1，风格「紧凑工作台」）。
 *
 * 用假定时器把过渡一步步拨：
 *   收起：内容先淡出（collapsing，宽度还没动）→ 淡出结束宽度换成图标栏的 → 滑动结束停稳（内容藏起、图标栏显示）
 *   展开：图标栏淡出（expanding）→ 宽度滑回 → 内容淡入
 * 中途反过来要从现在这一步接着走；系统开着「减少动画」时不等、直接到位。
 * 真实的过渡曲线与像素由场景包 `v0101-ui` 的 UL-12 在开发实例上录屏看。
 */
import i18n from "@/i18n";
import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useTitlebarLeftExpand } from "@/components/titlebar/left-column";
import { renderSessionSidebar, renderTaskSidebar } from "./__fixtures__/render-sidebars";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));
vi.mock("@/features/session-kernel/session-unread", () => ({ useSessionUnread: () => ({}) }));
vi.mock("@/features/session-kernel/plugins/registry", () => ({ useEnabledSessionPlugins: () => new Set<string>() }));
vi.mock("@/features/session-kernel/shell/menu-page", () => ({ requestMenuPage: vi.fn() }));
vi.mock("@/features/session-kernel/capabilities/composition/loader", () => ({
  composedPlugins: () => [],
  composedVersion: () => 0,
  subscribeComposed: () => () => {},
}));

const stageOf = (root: HTMLElement) => root.getAttribute("data-sidebar-stage");
/** 展开态的内容：头部块和列表区两块，阶段写成同一个属性。 */
const content = (root: HTMLElement) => [...root.querySelectorAll(":scope > [data-sidebar-fold]")] as HTMLElement[];
const contentStage = (root: HTMLElement) => content(root).map((el) => el.getAttribute("data-sidebar-fold"));
const railOf = (root: HTMLElement) => root.querySelector(":scope > [data-sidebar-rail]") as HTMLElement;
const widthOf = (root: HTMLElement) => (root.className.includes("w-(--sidebar-rail-width)") ? "图标栏宽" : "展开宽");
/**
 * 淡出 100 毫秒、滑动 300 毫秒，再等 40 毫秒算到位（见 WorkspaceSidebarRoot）。
 * 每一步只拨一小段，分辨得出先后——一上来就拨 100 毫秒的话，「没有淡出、直接滑」也测不出来。
 */
const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

let expandCalls: boolean[] = [];

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});
beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve(null));
  expandCalls = [];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("折叠的两阶段动画", () => {
  it("收起：内容先淡出 → 宽度换成图标栏的 → 停稳后内容藏起、图标栏显示", () => {
    const { root, rerenderWith } = renderSessionSidebar({ setSidebarCollapsed: (v) => expandCalls.push(v) });
    expect(stageOf(root())).toBe("expanded");
    expect(widthOf(root())).toBe("展开宽");
    expect(contentStage(root())).toEqual(["expanded", "expanded"]);
    expect(railOf(root()).getAttribute("data-fold")).toBe("hidden");

    act(() => { rerenderWith({ sidebarCollapsed: true }); });
    expect(stageOf(root())).toBe("collapsing");
    expect(contentStage(root())).toEqual(["collapsing", "collapsing"]);
    expect(railOf(root()).getAttribute("data-fold")).toBe("faded");
    expect(widthOf(root())).toBe("展开宽"); // 第一步只淡出，宽度还没动
    for (const el of content(root())) expect(el.hasAttribute("inert")).toBe(true); // 看不见了就不该被点到、被读到

    tick(50);
    expect(widthOf(root())).toBe("展开宽"); // 淡出到一半，宽度还没动
    expect(stageOf(root())).toBe("collapsing");
    tick(50); // 淡出结束
    expect(widthOf(root())).toBe("图标栏宽"); // 开始滑
    expect(stageOf(root())).toBe("collapsing");
    expect(contentStage(root())).toEqual(["collapsing", "collapsing"]);
    tick(150);
    expect(stageOf(root())).toBe("collapsing"); // 滑到一半还没停稳
    tick(150); // 滑完
    expect(stageOf(root())).toBe("collapsing"); // 多等一帧才算到位
    tick(40);
    expect(stageOf(root())).toBe("collapsed");
    expect(contentStage(root())).toEqual(["collapsed", "collapsed"]);
    expect(railOf(root()).getAttribute("data-fold")).toBe("shown");
    expect(railOf(root()).hasAttribute("inert")).toBe(false);
    expect(railOf(root()).getAttribute("aria-hidden")).toBeNull();
  });

  it("展开：图标栏淡出 → 宽度滑回 → 内容淡入", () => {
    const { root, rerenderWith } = renderSessionSidebar({ sidebarCollapsed: true });
    expect(stageOf(root())).toBe("collapsed");

    act(() => { rerenderWith({ sidebarCollapsed: false }); });
    expect(stageOf(root())).toBe("expanding");
    expect(railOf(root()).getAttribute("data-fold")).toBe("faded");
    expect(contentStage(root())).toEqual(["expanding", "expanding"]);
    tick(50);
    expect(widthOf(root())).toBe("图标栏宽"); // 图标栏淡出到一半，宽度还没动
    tick(50);
    expect(widthOf(root())).toBe("展开宽");
    expect(stageOf(root())).toBe("expanding");
    expect(contentStage(root())).toEqual(["expanding", "expanding"]); // 还在滑，内容还没出来
    tick(340);
    expect(stageOf(root())).toBe("expanded");
    expect(contentStage(root())).toEqual(["expanded", "expanded"]);
    for (const el of content(root())) expect(el.hasAttribute("inert")).toBe(false);
    expect(railOf(root()).getAttribute("data-fold")).toBe("hidden");
  });

  it("过渡中途反过来：从现在这一步接着走，不会卡在半路", () => {
    const { root, rerenderWith } = renderSessionSidebar();
    // 淡出到一半又要展开：宽度从头到尾不用动
    act(() => { rerenderWith({ sidebarCollapsed: true }); });
    tick(50);
    act(() => { rerenderWith({ sidebarCollapsed: false }); });
    expect(stageOf(root())).toBe("expanding");
    tick(100);
    expect(widthOf(root())).toBe("展开宽");
    tick(340);
    expect(stageOf(root())).toBe("expanded");
    expect(contentStage(root())).toEqual(["expanded", "expanded"]);
    // 宽度滑到一半又要展开：从半路反向滑回去，最后停在展开态
    act(() => { rerenderWith({ sidebarCollapsed: true }); });
    tick(100);
    tick(150);
    expect(stageOf(root())).toBe("collapsing");
    act(() => { rerenderWith({ sidebarCollapsed: false }); });
    expect(stageOf(root())).toBe("expanding");
    tick(100);
    tick(340);
    expect(stageOf(root())).toBe("expanded");
    expect(widthOf(root())).toBe("展开宽");
    // 收起途中同方向再点一次：不从头再走一遍淡出，按原来的进度停稳
    act(() => { rerenderWith({ sidebarCollapsed: true }); });
    tick(100);
    act(() => { rerenderWith({ sidebarCollapsed: true }); });
    expect(stageOf(root())).toBe("collapsing");
    tick(150);
    expect(widthOf(root())).toBe("图标栏宽");
    tick(190);
    expect(stageOf(root())).toBe("collapsed");
  });

  it("系统开着「减少动画」：不等、直接到位", () => {
    const original = window.matchMedia;
    const reduced = (query: string) => ({ matches: /reduced-motion/.test(query), media: query, addEventListener() {}, removeEventListener() {} });
    window.matchMedia = reduced as unknown as typeof window.matchMedia;
    try {
      const { root, rerenderWith } = renderSessionSidebar();
      act(() => { rerenderWith({ sidebarCollapsed: true }); });
      act(() => { vi.advanceTimersByTime(60); }); // 淡出和滑动都是 0 毫秒，只等算到位的那一帧
      expect(stageOf(root())).toBe("collapsed");
      expect(widthOf(root())).toBe("图标栏宽");
      expect(railOf(root()).getAttribute("data-fold")).toBe("shown");
    } finally {
      window.matchMedia = original;
    }
  });

  it("任务模式的侧栏走的是同一套", async () => {
    vi.useRealTimers(); // 渲染要等任务行画出来（轮询用真定时器），之后再换成假的
    const { root, rerenderWith } = await renderTaskSidebar(invokeMock);
    vi.useFakeTimers();
    act(() => { rerenderWith({ collapsed: true }); });
    expect(stageOf(root())).toBe("collapsing");
    expect(contentStage(root())).toEqual(["collapsing", "collapsing"]);
    tick(100);
    expect(widthOf(root())).toBe("图标栏宽");
    tick(340);
    expect(stageOf(root())).toBe("collapsed");
    expect(railOf(root()).getAttribute("data-fold")).toBe("shown");
  });

  it("时长令牌写成 .1s / .3s（正式构建压缩后的写法）也按 100 / 300 毫秒算——2026-12-08 在正式包上查出来的", () => {
    // 开发实例的样式不压缩，令牌是「100ms」，parseFloat 读出来正好是 100；压缩器把它写成「.1s」，
    // parseFloat 只读到 0.1——两个计时器立刻就响。开发实例上一切都对，正式包里内容淡出和宽度滑动
    // 同时开始、图标栏 40 毫秒就出来（场景包 v0101-ui 的 UL-12 在包上稳定红，在开发实例上稳定绿）。
    const original = window.getComputedStyle.bind(window);
    const minified: Record<string, string> = { "--dur-fast": ".1s", "--dur-slow": ".3s" };
    const spy = vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      const style = original(el, pseudo);
      if (el !== document.documentElement) return style;
      return new Proxy(style, {
        get: (target, prop) => {
          if (prop === "getPropertyValue") return (name: string) => minified[name] ?? target.getPropertyValue(name);
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });
    try {
      const { root, rerenderWith } = renderSessionSidebar({});
      act(() => { rerenderWith({ sidebarCollapsed: true }); });
      expect(stageOf(root())).toBe("collapsing");
      tick(50);
      // 修前：淡出计时器 0.1 毫秒就响，这里宽度已经换成图标栏的了
      expect(widthOf(root())).toBe("展开宽");
      tick(50);
      expect(widthOf(root())).toBe("图标栏宽");
      tick(300);
      expect(stageOf(root())).toBe("collapsing"); // 修前：0.3 + 40 毫秒就算到位，图标栏早就出来了
      tick(40);
      expect(stageOf(root())).toBe("collapsed");
      expect(railOf(root()).getAttribute("data-fold")).toBe("shown");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("图标栏", () => {
  /** 站在标题栏那边读：这一栏报上来的「怎么展开」。 */
  function ExpandProbe() {
    const expand = useTitlebarLeftExpand();
    return <span data-probe-expand={expand ? "yes" : "no"} onClick={expand ?? undefined} />;
  }

  it("「展开侧栏」不在图标栏里：这一栏把「怎么展开」报给标题栏（它画在左上角那一格），按下去就是把侧栏展开", () => {
    const { root, unmount } = renderSessionSidebar({ sidebarCollapsed: true, setSidebarCollapsed: (v) => expandCalls.push(v) });
    const railButtons = [...railOf(root()).querySelectorAll("button")];
    expect(railButtons.map((b) => b.getAttribute("title"))).not.toContain("展开侧栏");
    expect(railButtons.some((b) => b.getAttribute("aria-label") === "展开侧栏")).toBe(false);
    // 图标栏自己的容器就是那一列按钮，上面没有另起一行
    expect(railOf(root()).children.length).toBe(railButtons.length);
    const probe = render(<ExpandProbe />);
    const expand = document.querySelector("[data-probe-expand]") as HTMLElement;
    expect(expand.dataset.probeExpand).toBe("yes");
    fireEvent.click(expand);
    expect(expandCalls).toEqual([false]);
    unmount();
    // 侧栏卸载：报上去的动作跟着撤掉
    expect(expand.dataset.probeExpand).toBe("no");
    probe.unmount();
  });

  it("「搜索」：把侧栏展开，展开停稳后搜索框拿到焦点", () => {
    const { root, rerenderWith } = renderSessionSidebar({ sidebarCollapsed: true, setSidebarCollapsed: (v) => expandCalls.push(v) });
    const search = [...railOf(root()).querySelectorAll("button")].find((b) => b.getAttribute("title") === "搜索会话") as HTMLButtonElement;
    search.click();
    expect(expandCalls).toEqual([false]);
    act(() => { rerenderWith({ sidebarCollapsed: false }); });
    tick(100);
    expect(document.activeElement).not.toBe(document.querySelector('[data-sidebar-mode="sessions"] input'));
    tick(340);
    expect(document.activeElement).toBe(document.querySelector('[data-sidebar-mode="sessions"] input'));
    // 只用一次：之后再展开，不抢焦点
    act(() => { rerenderWith({ sidebarCollapsed: true }); });
    tick(100);
    tick(340);
    (document.activeElement as HTMLElement | null)?.blur();
    act(() => { rerenderWith({ sidebarCollapsed: false }); });
    tick(100);
    tick(340);
    expect(document.activeElement).not.toBe(document.querySelector('[data-sidebar-mode="sessions"] input'));
  });

  it("停稳在收起态时四个钮都在、都有名字，从上到下是 设置、新对话、任务指挥台、搜索（展开钮在标题栏）；内容对辅助技术藏起、不可聚焦", () => {
    const { root } = renderSessionSidebar({ sidebarCollapsed: true });
    const buttons = [...railOf(root()).querySelectorAll("button")];
    expect(buttons.map((b) => b.getAttribute("title"))).toEqual(["设置", "新对话", "任务指挥台", "搜索会话"]);
    for (const el of content(root())) {
      expect(el.hasAttribute("inert")).toBe(true);
      expect(el.getAttribute("aria-hidden")).toBe("true");
    }
  });
});
