/**
 * v0.9.6 需求4 + 补充②：标题栏项目标签组件测试。
 * 覆盖：空态不渲染 / 当前项目标签（名 + 关得了才画的关闭钮，D38 甲）/ 固定标签渲染与灯色 /
 * 点击切换回调（最近会话+agentId）/ 解除固定不冒泡 / 已删项目过滤。
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import type { Project } from "@/types";
import type { ProjectTabsState, TabLight } from "./use-project-tabs";

import { ProjectTabs } from "./project-tabs";

const proj = (name: string, encoded: string): Project => ({
  name,
  path: `D:/${name}`,
  encoded_name: encoded,
  session_count: 1,
  last_active: null,
  agent_ids: ["jishu-self"],
  initialized: true,
  has_claude_md: false,
});

const PROJECT_A = proj("jishu-hub", "enc-a");
const PROJECT_B = proj("other-work", "enc-b");

function makeTabs(over: Partial<ProjectTabsState> = {}): ProjectTabsState {
  const base: ProjectTabsState = {
    pins: [],
    topped: [],
    tabOrder: [],
    lights: {},
    lastSession: {}, leaveSession: {},
    noteLeaveSession: () => {},
    forgetLastSession: vi.fn(),
    pinProject: vi.fn(),
    unpinProject: vi.fn(),
    topProject: vi.fn(),
    untopProject: vi.fn(),
    reorderPins: vi.fn(),
    suppressPinOnce: vi.fn(),
    noteLeave: vi.fn(),
    clearLight: vi.fn(),
  };
  const merged = { ...base, ...over };
  // 没显式给渲染序时按 pins 派生（无置顶时两者一致；置顶序的专测显式传 tabOrder）
  if (over.tabOrder === undefined) merged.tabOrder = merged.pins;
  return merged;
}

describe("v0.9.6 需求4（含补充②）：ProjectTabs", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => cleanup());

  it("空态：无当前项目且无固定 → 整条不渲染", () => {
    const { container } = render(
      <ProjectTabs projectMetas={null} currentProject={null} projects={[PROJECT_A]} tabs={makeTabs()} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    expect(screen.queryByText("jishu-hub")).toBeNull();
    expect(container.firstChild).toBeNull();
  });

  /** v0.10.1 D38 甲（2026-12-13 用户裁决）：关不了的时候不画关闭钮。 */
  const currentTab = () => screen.getByText("jishu-hub").closest("div[class*='rounded-t-md']") as HTMLElement;

  it("当前项目标签：显示项目名；除它以外没有别的打得开的标签时不画关闭钮，留等宽的占位", () => {
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A]} tabs={makeTabs()} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    expect(screen.getByText("jishu-hub")).toBeTruthy();
    expect(screen.queryByText("other-work")).toBeNull();
    expect(screen.queryByTitle("关闭当前项目")).toBeNull();
    // 占位和关闭钮一样宽（文字居中是按整个标签算的，标签宽度不能跟着变）
    const placeholder = currentTab().querySelector("[data-tab-close-placeholder]");
    expect(placeholder).not.toBeNull();
    expect(placeholder?.className).toContain("w-4.5");
    expect(placeholder?.className).toContain("h-4.5");
  });

  it("D38 甲：固定名单里只剩打不开的条目（项目已经不在清单里）时，也不画关闭钮", () => {
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A]} tabs={makeTabs({ pins: ["enc-gone", "enc-b"] })} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    expect(screen.queryByText("other-work")).toBeNull();
    expect(screen.queryByTitle("关闭当前项目")).toBeNull();
    expect(currentTab().querySelector("[data-tab-close-placeholder]")).not.toBeNull();
  });

  it("D38 甲：除当前标签以外还有打得开的标签时才画关闭钮，点了触发关闭", () => {
    const onClose = vi.fn();
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B]} tabs={makeTabs({ pins: ["enc-b"] })} onSwitchToProject={vi.fn()} onCloseCurrentProject={onClose} />,
    );
    expect(screen.getByText("other-work")).toBeTruthy();
    expect(screen.queryByTitle("关闭当前项目")).toBeTruthy();
    expect(currentTab().querySelector("[data-tab-close-placeholder]")).toBeNull();
    fireEvent.click(screen.getByTitle("关闭当前项目"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  /** 需求15-F4：管理页占用内容区时当前项目标签去白底（白底高亮只属于
   *  「正在查看该项目」态），回工作区（inactive=false）恢复。 */
  it("inactive（管理页）：当前项目标签无白底激活样式；默认态有", () => {
    const { unmount } = render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A]} tabs={makeTabs()} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} inactive />,
    );
    const tabInactive = screen.getByText("jishu-hub").closest("div");
    // v0.10.1 需求1 B2-2（窗框融合）：当前标签是抬起的卡（卡片的底），不再用层级面 layer-1
    expect(tabInactive?.className).not.toContain("bg-card");
    expect(tabInactive?.className).toContain("text-muted-foreground");
    unmount();

    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A]} tabs={makeTabs()} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    const tabActive = screen.getByText("jishu-hub").closest("div");
    expect(tabActive?.className).toContain("bg-card");
  });

  it("固定标签：渲染项目名；点击带最近会话+agentId 回调并清灯", () => {
    const onSwitch = vi.fn();
    const tabs = makeTabs({
      pins: ["enc-b"],
      lastSession: { "enc-b": { sessionId: "s-b", agentId: "codex" } },
    });
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B]} tabs={tabs} onSwitchToProject={onSwitch} onCloseCurrentProject={vi.fn()} />,
    );
    fireEvent.click(screen.getByText("other-work"));
    expect(onSwitch).toHaveBeenCalledWith(PROJECT_B, "s-b", "codex");
    // 补充⑨：点击=已读——清未读（绿/红消失）
    expect(tabs.clearLight).toHaveBeenCalledWith("enc-b");
  });

  it("灯色 class：running 蓝 / done 绿 / failed 红 / waiting 是「等你处理」的令牌（不再写死色板的黄）", () => {
    const cases: [TabLight, string][] = [
      ["running", "bg-[var(--tool-running)]"],
      ["done", "bg-(--state-ok)"],
      ["failed", "bg-(--state-err)"],
      // v0.10.1 需求1 C-8：那个项目的会话里有事等用户回答 = 黄点；颜色读 --attention-waiting（评审 ⑪）
      ["waiting", "bg-(--attention-waiting)"],
    ];
    for (const [light, cls] of cases) {
      cleanup();
      render(
        <ProjectTabs projectMetas={null}
          currentProject={PROJECT_A}
          projects={[PROJECT_A, PROJECT_B]}
          tabs={makeTabs({ pins: ["enc-b"], lights: { "enc-b": light } })}
          onSwitchToProject={vi.fn()}
          onCloseCurrentProject={vi.fn()}
        />,
      );
      // 类名里带括号，写不进 CSS 选择器：按类名列表找
      const dot = document.querySelectorAll("[data-project-tab] span.rounded-full")[0];
      expect(dot, `${light} → ${cls}`).toBeDefined();
      expect(dot.classList.contains(cls), `${light} → ${cls}`).toBe(true);
      // 没有哪一盏灯写死色板的黄
      for (const name of dot.classList) expect(name, name).not.toMatch(/^(bg|text|border)-(amber|yellow|orange)-\d+/);
    }
  });

  it("补充⑨空闲无点：不渲染圆点但占位保留（标签宽度不变）", () => {
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B]} tabs={makeTabs({ pins: ["enc-b"] })} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    // 无任何彩色圆点
    expect(document.querySelector("span.rounded-full")).toBeNull();
    // 占位 span 在（h-2 固定高、与关闭钮等宽 w-4——宽度不随有无点变化）
    const tab = screen.getByText("other-work").closest("div[class*='rounded-t-md']");
    expect(tab?.querySelector("span.flex.h-2.w-4")).not.toBeNull();
  });

  it("关闭标签（=取消固定）：按钮点击触发 unpinProject 且不触发切换", () => {
    const onSwitch = vi.fn();
    const tabs = makeTabs({ pins: ["enc-b"] });
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B]} tabs={tabs} onSwitchToProject={onSwitch} onCloseCurrentProject={vi.fn()} />,
    );
    fireEvent.click(screen.getByTitle("关闭标签"));
    expect(tabs.unpinProject).toHaveBeenCalledWith("enc-b");
    expect(onSwitch).not.toHaveBeenCalled();
  });


  it("补充③顺序：当前项目未固定时排末尾（不强制首位）；固定后按 pins 序渲染", () => {
    // B、C 已固定，当前项目 A 未固定 → 顺序 [B, C, A]
    const { unmount } = render(
      <ProjectTabs projectMetas={null}
        currentProject={PROJECT_A}
        projects={[PROJECT_A, PROJECT_B, proj("third", "enc-c")]}
        tabs={makeTabs({ pins: ["enc-b", "enc-c"] })}
        onSwitchToProject={vi.fn()}
        onCloseCurrentProject={vi.fn()}
      />,
    );
    const names = screen.queryAllByText(/other-work|third|jishu-hub/).map(e => e.textContent);
    expect(names.indexOf("other-work")).toBeLessThan(names.indexOf("third"));
    expect(names.indexOf("third")).toBeLessThan(names.indexOf("jishu-hub"));
    unmount();
    // 当前项目在 pins 中 → 按 pins 序（A 在首位则首位，带关闭钮）
    render(
      <ProjectTabs projectMetas={null}
        currentProject={PROJECT_A}
        projects={[PROJECT_A, PROJECT_B]}
        tabs={makeTabs({ pins: ["enc-a", "enc-b"] })}
        onSwitchToProject={vi.fn()}
        onCloseCurrentProject={vi.fn()}
      />,
    );
    const names2 = screen.queryAllByText(/other-work|jishu-hub/).map(e => e.textContent);
    expect(names2.indexOf("jishu-hub")).toBeLessThan(names2.indexOf("other-work"));
    expect(screen.getByTitle("关闭当前项目")).toBeTruthy();
  });

  it("补充③拖拽：dragStart→drop 触发 reorderPins", () => {
    const tabs = makeTabs({ pins: ["enc-b", "enc-gone"] });
    const PROJECT_C = proj("third", "enc-c");
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B, PROJECT_C]} tabs={{ ...tabs, pins: ["enc-b", "enc-c"], tabOrder: ["enc-b", "enc-c"] }} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    const src = screen.getByText("other-work").closest("[draggable]");
    const dst = screen.getByText("third").closest("[draggable]");
    fireEvent.dragStart(src!);
    fireEvent.dragOver(dst!, { preventDefault: () => {} });
    fireEvent.drop(dst!, { preventDefault: () => {} });
    expect(tabs.reorderPins).toHaveBeenCalledWith("enc-b", "enc-c");
  });

  it("v0.10.1 反馈#2：回合在跑的固定标签不再铺高亮底，和空闲固定标签同底色；灯和悬停态照旧；当前标签仍是唯一带底色的", () => {
    render(
      <ProjectTabs projectMetas={null}
        currentProject={PROJECT_A}
        projects={[PROJECT_A, PROJECT_B]}
        tabs={makeTabs({ pins: ["enc-b"], lights: { "enc-b": "running" } })}
        onSwitchToProject={vi.fn()}
        onCloseCurrentProject={vi.fn()}
      />,
    );
    const runningTab = screen.getByText("other-work").closest("div[class*='rounded-t-md']");
    // 不再铺高亮底（蓝点已经表明「有输出」，高亮会盖过当前标签）
    expect(runningTab?.className).not.toContain("bg-active");
    // 和空闲固定标签同底色：同样的弱化文字色 + 悬停态照旧
    expect(runningTab?.className).toContain("text-muted-foreground");
    expect(runningTab?.className).toContain("hover:bg-hover");
    // 灯语义不变：进行中的蓝点还在（呼吸）
    const dot = runningTab?.querySelector("span.rounded-full");
    expect(dot?.className).toContain("bg-[var(--tool-running)]");
    expect(dot?.className).toContain("animate-pulse");
    // 当前标签的「抬起的卡」不变，且是标签条里唯一带底色的标签（悬停底不算——那是 hover 态的类）
    const currentTab = screen.getByText("jishu-hub").closest("div[class*='rounded-t-md']");
    expect(currentTab?.className).toContain("bg-card");
    const allTabs = document.querySelectorAll("[data-project-tab]");
    const withBg = [...allTabs].filter(el =>
      el.className.split(/\s+/).some(token => /^bg-(active|card|hover)/.test(token)),
    );
    expect(withBg).toEqual([currentTab]);
  });

  it("v0.10.1 反馈#1：短名（OA）标签文字视觉居中——灯位与关闭钮等宽、文字在剩余区域内居中；宽度不随灯有无跳动；长名行为不变", () => {
    const oa = proj("OA", "enc-oa");
    render(
      <ProjectTabs projectMetas={null}
        currentProject={oa}
        projects={[oa, PROJECT_B]}
        tabs={makeTabs({ pins: ["enc-b"], lights: { "enc-b": "running" } })}
        onSwitchToProject={vi.fn()}
        onCloseCurrentProject={vi.fn()}
      />,
    );
    // 当前标签：灯位占位与关闭钮等宽（两侧对称，文字才按整个标签居中）
    const currentTab = screen.getByText("OA").closest("div[class*='rounded-t-md']");
    const slot = currentTab?.querySelector("span.flex.h-2");
    const closeBtn = currentTab?.querySelector("button");
    expect(slot?.className).toContain("w-4.5");
    expect(closeBtn?.className).toContain("w-4.5");
    // 文字 span 吃满两侧之间的剩余区域并居中；截断保留（长名照旧截）
    const label = currentTab?.querySelector("span.truncate");
    expect(label?.className).toContain("flex-1");
    expect(label?.className).toContain("text-center");
    // 灯位不随有无灯变化：无灯时占位也在（宽度不跳动）
    expect(slot?.querySelector("span.rounded-full")).toBeNull();

    // 固定标签（有灯）：同样两侧等宽；灯点居中在加宽后的灯位里
    const fixedTab = screen.getByText("other-work").closest("div[class*='rounded-t-md']");
    const fixedSlot = fixedTab?.querySelector("span.flex.h-2");
    const fixedBtn = fixedTab?.querySelector("button");
    expect(fixedSlot?.className).toContain("w-4");
    expect(fixedBtn?.className).toContain("w-4");
    const fixedLabel = fixedTab?.querySelector("span.truncate");
    expect(fixedLabel?.className).toContain("flex-1");
    expect(fixedLabel?.className).toContain("text-center");
    // 有灯时灯点在（呼吸蓝点），居中于灯位
    expect(fixedSlot?.querySelector("span.rounded-full")).not.toBeNull();

    // 长名行为不变：最小可读宽度、悬浮全称、截断类都还在
    expect(currentTab?.className).toContain("min-w-30");
    expect(fixedTab?.className).toContain("min-w-30");
    expect(currentTab?.getAttribute("title")).toBe("OA\nD:/OA");
  });

  it("pins 中已删除项目（projects 查无）不渲染；当前项目不重复为固定标签", () => {
    render(
      <ProjectTabs projectMetas={null}
        currentProject={PROJECT_A}
        projects={[PROJECT_A]}
        tabs={makeTabs({ pins: ["enc-a", "enc-gone"] })}
        onSwitchToProject={vi.fn()}
        onCloseCurrentProject={vi.fn()}
      />,
    );
    expect(screen.queryAllByText("jishu-hub").length).toBe(1); // 仅当前 tab
  });
});

/**
 * 需求7：新目录的标签。修的是「什么算一个项目」（后端：添加即写登记簿 + 合并扫描给登记簿里的目录列条目），
 * 标签条本身不动——这一组锁住它对「清单里有 / 没有这个目录」的渲染契约：
 * - 清单里有了（修后的合并扫描会把登记簿里还没有会话的新目录列出来）：打开的新目录是当前标签；切走后固定标签画出来、点得回去；
 * - 清单里没有（修前清单漏了新目录的样子）：照旧不画——总则：「标签还在」不能靠「全部都画」；
 * - 顺带锁 R7-06（验收 6）：人点的关闭照旧——新目录是当前标签时关得掉、右键菜单照常。
 */
describe("需求7：新目录的标签（清单里有它 → 切走还在、点得回；没有它 → 仍不画）", () => {
  afterEach(() => cleanup());

  /** 刚用「+」打开的新目录：在清单里（合并扫描把登记簿里的它列出来了），但还没固定过。 */
  const NEW_DIR = proj("fresh-dir", "enc-new");
  const menuItem = (probe: string) =>
    document.querySelector(`[data-tab-menu-${probe}]`) as HTMLDivElement | null;
  const openMenuOn = (label: string) => {
    fireEvent.contextMenu(screen.getByText(label), { button: 2, clientX: 10, clientY: 10 });
  };

  it("打开的新目录是当前标签：清单里有它就画（未固定，排末尾的当前标签形态）", () => {
    render(
      <ProjectTabs projectMetas={null} currentProject={NEW_DIR} projects={[PROJECT_A, NEW_DIR]}
        tabs={makeTabs({ pins: ["enc-a"] })} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    expect(screen.getByText("fresh-dir")).toBeTruthy();
    // 未固定：当前标签不可拖拽（固定标签才有 draggable）
    expect(screen.getByText("fresh-dir").closest("[data-project-tab]")?.hasAttribute("draggable")).toBe(false);
  });

  it("切走（自动固定后）：清单里有它 → 固定标签画出来，点击切回去（还没发过话：不带最近会话）", () => {
    const onSwitch = vi.fn();
    const view = render(
      <ProjectTabs projectMetas={null} currentProject={NEW_DIR} projects={[PROJECT_A, NEW_DIR]}
        tabs={makeTabs({ pins: [] })} onSwitchToProject={onSwitch} onCloseCurrentProject={vi.fn()} />,
    );
    // 切到别的项目：离开的项目被自动固定（app 层 noteLeave；组件层看到的就是 pins 里有了它、当前项目换了）
    view.rerender(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, NEW_DIR]}
        tabs={makeTabs({ pins: ["enc-new"] })} onSwitchToProject={onSwitch} onCloseCurrentProject={vi.fn()} />,
    );
    expect(screen.getByText("fresh-dir")).toBeTruthy();
    fireEvent.click(screen.getByText("fresh-dir"));
    expect(onSwitch).toHaveBeenCalledTimes(1);
    expect(onSwitch.mock.calls[0][0].encoded_name).toBe("enc-new");
    expect(onSwitch.mock.calls[0][1]).toBeNull();
    expect(onSwitch.mock.calls[0][2]).toBeNull();
  });

  it("清单里没有它（修前清单漏了新目录的样子）：固定名单里的它仍不画——不能靠「全部都画」", () => {
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A]}
        tabs={makeTabs({ pins: ["enc-new"] })} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    expect(screen.queryByText("fresh-dir")).toBeNull();
  });

  it("R7-06 人点的关闭照旧：新目录是当前标签时关得掉（有邻居就画关闭钮、点击触发关闭），右键菜单照常", () => {
    const onClose = vi.fn();
    render(
      <ProjectTabs projectMetas={null} currentProject={NEW_DIR} projects={[PROJECT_A, NEW_DIR]}
        tabs={makeTabs({ pins: ["enc-a"] })} onSwitchToProject={vi.fn()} onCloseCurrentProject={onClose}
        onCloseOthers={vi.fn()} onCloseRight={vi.fn()} />,
    );
    fireEvent.click(screen.getByTitle("关闭当前项目"));
    expect(onClose).toHaveBeenCalledTimes(1);
    // 没有任何自动清理：不点就一直在（上一条断言点到关闭钮本身已经是人点的路径；这里再核右键菜单照常）
    openMenuOn("fresh-dir");
    expect(menuItem("close")?.getAttribute("data-disabled")).toBeNull();
    expect(menuItem("close-others")?.getAttribute("data-disabled")).toBeNull();
    expect(menuItem("close")!.textContent).toContain("关闭标签");
  });

  it("R7-06 右键固定的新目录标签：关闭标签走 onCloseTab（不切项目）", () => {
    const onCloseTab = vi.fn();
    const onSwitch = vi.fn();
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, NEW_DIR]}
        tabs={makeTabs({ pins: ["enc-new"], tabOrder: ["enc-new"] })} onSwitchToProject={onSwitch}
        onCloseCurrentProject={vi.fn()} onCloseTab={onCloseTab} />,
    );
    openMenuOn("fresh-dir");
    expect(menuItem("close")?.getAttribute("data-disabled")).toBeNull();
    fireEvent.click(menuItem("close")!);
    expect(onCloseTab).toHaveBeenCalledWith(NEW_DIR);
    expect(onSwitch).not.toHaveBeenCalled();
  });
});

/**
 * v0.10.1 需求1 B2-5（走查 UI-P2-7：标签多时只剩「jish…」「默…」）。
 * 标签有了最小可读宽度，放不下时标签条横向滚：滚轮在标签条上横着滚、当前标签换了自己滚进视野、
 * 两头渐隐提示后面还有、被挤出视野的标签亮着灯时那一头点一个点。jsdom 没有布局，位置一律由用例摆。
 */
describe("v0.10.1 需求1 B2-5：标签栏最小可读宽度与横向滚动", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const tabOf = (name: string) => screen.getByText(name).closest("[data-project-tab]") as HTMLElement;
  const strip = () => document.querySelector("[data-tab-strip]") as HTMLElement;

  /** 给标签条和各个标签摆位置：标签按名字取左沿（像素），宽都是 120；标签条的可视宽 / 内容宽写死。
   *  左沿是现读的——渲染之间改 offsets，标签就「挪了」。 */
  function place(offsets: Record<string, number>, view: { clientWidth: number; scrollWidth: number }) {
    vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) {
      return offsets[this.querySelector("span.truncate")?.textContent ?? ""] ?? 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(120);
    Object.defineProperty(strip(), "clientWidth", { configurable: true, get: () => view.clientWidth });
    Object.defineProperty(strip(), "scrollWidth", { configurable: true, get: () => view.scrollWidth });
  }
  const scrollStrip = () => act(() => { strip().dispatchEvent(new Event("scroll")); });
  /** 那一头的点的类名；没有点就让用例红在「应当有一个点」上。 */
  const edgeLightClass = (side: "left" | "right") => {
    const el = document.querySelector(`[data-tab-edge-light="${side}"]`);
    expect(el, `${side} 那一头应当有一个点`).not.toBeNull();
    return (el as HTMLElement).className;
  };

  it("当前标签和固定标签都有最小可读宽度（7.5rem）；悬浮提示写全称和路径", () => {
    render(
      <ProjectTabs projectMetas={{ "enc-b": { custom_name: "默认空间" } }} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B]}
        tabs={makeTabs({ pins: ["enc-b"] })} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    for (const name of ["jishu-hub", "默认空间"]) {
      expect(tabOf(name).className.split(/\s+/), name).toContain("min-w-30");
    }
    expect(tabOf("jishu-hub").getAttribute("title")).toBe(`jishu-hub\nD:/jishu-hub`);
    // 自定义名字优先于目录名
    expect(tabOf("默认空间").getAttribute("title")).toBe("默认空间\nD:/other-work");
  });

  // 2026-12-10 真机 UL-16：反馈#1 把灯位加到和关闭钮等宽之后，当前标签在最小宽度下名字只剩约 3.9 个字，
  // 不够「截断后至少留 4 个字」。jsdom 没有布局，这里按样式类算这笔账（Tailwind 的间距类 = 数值 × 0.25rem）。
  it("最小宽度下当前标签的名字至少留 4 个字（宽度的账按样式类算）", () => {
    /** 间距类换成 rem（`min-w-30` → 7.5rem）；没有这个类就是 null。 */
    const rem = (className: string, prefix: string): number | null => {
      const hit = className.split(/\s+/).find((name) => name.startsWith(prefix));
      return hit === undefined ? null : parseFloat(hit.slice(prefix.length)) * 0.25;
    };
    // 关得了的时候这一格画的是关闭钮，关不了的时候画等宽的占位（D38 甲）：两种都算一遍，名字剩下的宽度一样
    const cases: [string, Project[], string[]][] = [
      ["关不了（占位）", [PROJECT_A], []],
      ["关得了（关闭钮）", [PROJECT_A, PROJECT_B], ["enc-b"]],
    ];
    for (const [what, projects, pins] of cases) {
      cleanup();
      render(
        <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={projects}
          tabs={makeTabs({ pins })} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
      );
      const tab = tabOf("jishu-hub");
      const minWidth = rem(tab.className, "min-w-");
      const paddingX = rem(tab.className, "px-");
      const gap = rem(tab.className, "gap-");
      const slot = tab.querySelector("span.flex.h-2");
      const close = tab.querySelector("button, [data-tab-close-placeholder]");
      const label = tab.querySelector("span.truncate");
      expect([minWidth, paddingX, gap, slot, close, label].every((value) => value !== null), what).toBe(true);
      const slotW = rem((slot as HTMLElement).className, "w-");
      const closeW = rem((close as HTMLElement).className, "w-");
      expect(slotW, what).not.toBeNull();
      expect(closeW, what).not.toBeNull();
      const fontSize = 0.75; // text-xs
      // 标签自己左右各 1px 边框（真机上就差这一点：gap-1.5 时按 rem 算刚好 4 个字，减掉边框就不够了）
      const borderWidth = 2 / 15;
      const nameWidth =
        (minWidth as number) - 2 * (paddingX as number) - (slotW as number) - (closeW as number) - 2 * (gap as number) - borderWidth;
      expect(nameWidth, `${what}：名字只剩 ${nameWidth}rem`).toBeGreaterThanOrEqual(4 * fontSize);
      // 灯位和关闭钮照旧等宽（文字居中才按整个标签算）
      expect(slotW, what).toBe(closeW);
    }
  });

  it("在标签条上竖着滚滚轮 = 横向滚；放得下的时候滚了也不动", () => {
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B]}
        tabs={makeTabs({ pins: ["enc-b"] })} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    place({}, { clientWidth: 400, scrollWidth: 400 });
    fireEvent.wheel(strip(), { deltaY: 120 });
    expect(strip().scrollLeft).toBe(0);
    place({}, { clientWidth: 400, scrollWidth: 1000 });
    fireEvent.wheel(strip(), { deltaY: 120 });
    expect(strip().scrollLeft).toBe(120);
    fireEvent.wheel(strip(), { deltaX: -50, deltaY: 0 });
    expect(strip().scrollLeft).toBe(70);
  });

  it("当前标签换到视野外面的那一个时，标签条自己滚到看得见它", () => {
    const tabs = makeTabs({ pins: ["enc-b", "enc-c"] });
    const view = render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B, proj("third", "enc-c")]}
        tabs={tabs} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    place({ "jishu-hub": 0, "other-work": 300, third: 900 }, { clientWidth: 400, scrollWidth: 1100 });
    // 排在最后面的 third 成了当前项目：右沿 1020 超出视野（0 ~ 400）→ 滚到 620 让它整个露出来
    view.rerender(
      <ProjectTabs projectMetas={null} currentProject={proj("third", "enc-c")} projects={[PROJECT_A, PROJECT_B, proj("third", "enc-c")]}
        tabs={tabs} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    expect(strip().scrollLeft).toBe(620);
    // 再换回最前面的那一个：它的左沿在视野左边外面 → 滚回去
    view.rerender(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B, proj("third", "enc-c")]}
        tabs={tabs} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    expect(strip().scrollLeft).toBe(0);
  });

  it("标签变多时把当前标签再滚进视野（上一个项目晚一步固定下来，会把它顶出视野）；标签变少时不滚", () => {
    const C = proj("third", "enc-c");
    // third 是当前项目、没固定，排在固定标签后面
    const view = render(
      <ProjectTabs projectMetas={null} currentProject={C} projects={[PROJECT_A, PROJECT_B, C]}
        tabs={makeTabs({ pins: ["enc-b"] })} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    const offsets = { "other-work": 120, third: 280 };
    place(offsets, { clientWidth: 400, scrollWidth: 600 });
    expect(strip().scrollLeft).toBe(0);
    // 离开的那个项目晚一步固定下来，插在 third 前面：third 被顶到 900
    offsets["other-work"] = 300;
    offsets.third = 900;
    view.rerender(
      <ProjectTabs projectMetas={null} currentProject={C} projects={[PROJECT_A, PROJECT_B, C]}
        tabs={makeTabs({ pins: ["enc-a", "enc-b"] })} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    expect(strip().scrollLeft).toBe(620);
    // 标签变少：不动（人可能正滚到左边关标签）
    strip().scrollLeft = 0;
    view.rerender(
      <ProjectTabs projectMetas={null} currentProject={C} projects={[PROJECT_A, PROJECT_B, C]}
        tabs={makeTabs({ pins: ["enc-b"] })} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    expect(strip().scrollLeft).toBe(0);
  });

  it("两头渐隐：往左藏着标签时左边渐隐，往右藏着时右边渐隐，两头都藏着时两头都渐隐；没藏着时没有", () => {
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B]}
        tabs={makeTabs({ pins: ["enc-b"] })} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    place({}, { clientWidth: 400, scrollWidth: 1000 });
    scrollStrip();
    expect(strip().getAttribute("data-tab-overflow")).toBe("right");
    strip().scrollLeft = 300;
    scrollStrip();
    expect(strip().getAttribute("data-tab-overflow")).toBe("both");
    strip().scrollLeft = 600;
    scrollStrip();
    expect(strip().getAttribute("data-tab-overflow")).toBe("left");
    place({}, { clientWidth: 400, scrollWidth: 400 });
    // jsdom 不会把滚动位置压回范围里（真浏览器里内容缩到放得下时自然回到 0），这里自己摆回去
    strip().scrollLeft = 0;
    scrollStrip();
    expect(strip().getAttribute("data-tab-overflow")).toBeNull();
    // 样式表里三种取值各有自己的遮罩（jsdom 量不出渐隐，这里只认规则在）
    const css = fs.readFileSync(path.resolve(__dirname, "../../index.css"), "utf8");
    // 工作区的行尾 LF / CRLF 都有（autocrlf），按行切时两种都认
    const cssLines = css.split(/\r?\n/);
    for (const kind of ["left", "right", "both"]) {
      const rule = cssLines.findIndex((line) => line === `[data-tab-overflow="${kind}"] {`);
      expect(rule, kind).toBeGreaterThan(-1);
      expect(cssLines.slice(rule, rule + 4).join("\n")).toMatch(/mask-image: linear-gradient\(/);
    }
  });

  it("被挤出视野的标签亮着灯：那一头点一个点，几个都亮时点最要紧的（失败 > 进行中 > 完成）；看得见的不点", () => {
    const C = proj("third", "enc-c");
    const D = proj("fourth", "enc-d");
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B, C, D]}
        tabs={makeTabs({ pins: ["enc-b", "enc-c", "enc-d"], lights: { "enc-b": "failed", "enc-c": "running", "enc-d": "done" } })}
        onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    // 标签各占 120：jishu-hub 0~120、other-work（失败）300~420、third（进行中）600~720、fourth（完成）900~1020
    place({ "jishu-hub": 0, "other-work": 300, third: 600, fourth: 900 }, { clientWidth: 400, scrollWidth: 1100 });
    scrollStrip();
    // 视野 0~400：左外头没有标签；右外头有 third（进行中）和 fourth（完成）→ 点「进行中」
    expect(document.querySelector('[data-tab-edge-light="left"]')).toBeNull();
    expect(edgeLightClass("right")).toContain("bg-[var(--tool-running)]");

    strip().scrollLeft = 430;
    scrollStrip();
    // 视野 430~830：左外头有 other-work（失败）；third 露着（它的灯不点）；右外头 fourth（完成）
    expect(edgeLightClass("left")).toContain("bg-(--state-err)");
    expect(edgeLightClass("right")).toContain("bg-(--state-ok)");

    strip().scrollLeft = 750;
    scrollStrip();
    // 视野 750~1150：左外头 other-work（失败）、third（进行中）→ 点「失败」；fourth 露着 → 右边不点
    expect(edgeLightClass("left")).toContain("bg-(--state-err)");
    expect(document.querySelector('[data-tab-edge-light="right"]')).toBeNull();
  });
});

describe("默认空间的标签名", () => {
  afterEach(async () => {
    // 先卸载再换语言：不然挂着的事还在，换语言会让它们重画
    cleanup();
    await i18n.changeLanguage("zh");
  });

  it("英文界面下不露中文：产品预置的名字按界面语言显示", async () => {
    await i18n.changeLanguage("en");
    const defaultSpace = { ...proj("JishuProjects", "enc-default"), is_default_workspace: true };
    render(
      <ProjectTabs
        projectMetas={{ "enc-default": { custom_name: "默认空间" } }}
        currentProject={defaultSpace}
        projects={[defaultSpace]}
        tabs={makeTabs()}
        onSwitchToProject={vi.fn()}
        onCloseCurrentProject={vi.fn()}
      />,
    );
    expect(screen.getByText("Default workspace")).toBeTruthy();
    expect(screen.queryByText("默认空间")).toBeNull();
  });
});

describe("需求11：右键菜单（关闭/关闭其他/关闭右侧/置顶标签）", () => {
  const openMenuOn = (label: string) => {
    fireEvent.contextMenu(screen.getByText(label), { button: 2, clientX: 10, clientY: 10 });
  };
  const menuItem = (probe: string) =>
    document.querySelector(`[data-tab-menu-${probe}]`) as HTMLDivElement | null;

  it("右键固定标签：菜单有四项；置顶点击触发 topProject；取消置顶触发 untopProject", () => {
    const tabs = makeTabs({ pins: ["enc-b"], tabOrder: ["enc-b"], topped: [] });
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B]} tabs={tabs} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    openMenuOn("other-work");
    expect(menuItem("close")).not.toBeNull();
    expect(menuItem("close-others")).not.toBeNull();
    expect(menuItem("close-right")).not.toBeNull();
    expect(menuItem("top")).not.toBeNull();
    expect(menuItem("top")!.textContent).toContain("置顶标签");
    fireEvent.click(menuItem("top")!);
    expect(tabs.topProject).toHaveBeenCalledWith("enc-b");

    // 已置顶的：菜单项变「取消置顶」
    cleanup();
    const tabs2 = makeTabs({ pins: ["enc-b"], tabOrder: ["enc-b"], topped: ["enc-b"] });
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B]} tabs={tabs2} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    openMenuOn("other-work");
    expect(menuItem("top")!.textContent).toContain("取消置顶");
    fireEvent.click(menuItem("top")!);
    expect(tabs2.untopProject).toHaveBeenCalledWith("enc-b");
  });

  it("右键当前标签：菜单也在；关闭项关不了时置灰（除它以外没有打得开的标签）", () => {
    const tabs = makeTabs({ pins: [], tabOrder: [] });
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A]} tabs={tabs} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    openMenuOn("jishu-hub");
    expect(menuItem("close")).not.toBeNull();
    expect(menuItem("close")!.getAttribute("data-disabled")).toBe("");
    expect(menuItem("close-others")!.getAttribute("data-disabled")).toBe("");
    expect(menuItem("close-right")!.getAttribute("data-disabled")).toBe("");
  });

  it("菜单关闭非当前标签：走 onCloseTab（不切项目）；关闭其他/右侧项可用", () => {
    const tabs = makeTabs({ pins: ["enc-b"], tabOrder: ["enc-b"] });
    const onCloseTab = vi.fn();
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B]} tabs={tabs} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} onCloseTab={onCloseTab} onCloseOthers={vi.fn()} onCloseRight={vi.fn()} />,
    );
    openMenuOn("other-work");
    expect(menuItem("close")!.getAttribute("data-disabled")).toBeNull();
    expect(menuItem("close-others")!.getAttribute("data-disabled")).toBeNull();
    // 当前标签在渲染序里补尾排在它右边：关闭右侧可用（右边有当前标签）
    expect(menuItem("close-right")!.getAttribute("data-disabled")).toBeNull();
    fireEvent.click(menuItem("close")!);
    expect(onCloseTab).toHaveBeenCalledWith(PROJECT_B);
  });

  it("两个标签时右键第一个：关闭右侧可用、关闭其他可用", () => {
    const tabs = makeTabs({ pins: ["enc-b"], tabOrder: ["enc-b"] });
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B]} tabs={tabs} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} onCloseOthers={vi.fn()} onCloseRight={vi.fn()} />,
    );
    openMenuOn("jishu-hub");
    // 当前标签补尾排在最后：右边没有别的标签，关闭右侧置灰；关闭其他可用
    expect(menuItem("close-right")!.getAttribute("data-disabled")).toBe("");
    expect(menuItem("close-others")!.getAttribute("data-disabled")).toBeNull();
  });

  it("置顶的标签排在最前（组件按 tabOrder 渲染）", () => {
    const tabs = makeTabs({ pins: ["enc-a", "enc-b", "enc-c"], tabOrder: ["enc-c", "enc-a", "enc-b"] });
    render(
      <ProjectTabs projectMetas={null} currentProject={null} projects={[PROJECT_A, PROJECT_B, proj("third", "enc-c")]} tabs={tabs} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} />,
    );
    const strip = document.querySelector("[data-tab-strip]")!;
    const labels = [...strip.querySelectorAll("[data-project-tab] span.flex-1")].map((el) => el.textContent);
    expect(labels).toEqual(["third", "jishu-hub", "other-work"]);
  });
});

/**
 * 需求16：右键菜单每一项都带图标。四个菜单项都是「图标 + 文字」，图标尺寸（h-3.5 w-3.5）
 * 与和文字的间距（mr-2）是同一条规矩；置顶项在已置顶时换「取消置顶」、图标实心（fill-current）。
 * 图标规矩见需求16 批次01 的 02-分析与方案「图标规矩」一节。
 */
describe("需求16：右键菜单每一项都带图标", () => {
  /** 图标规矩：14px（h-3.5 w-3.5）+ 与文字间距 8px（mr-2）。 */
  const ICON_RULE = ["h-3.5", "w-3.5", "mr-2"];
  const PROBES = ["close", "close-others", "close-right", "top"] as const;
  const openMenuOn = (label: string) => {
    fireEvent.contextMenu(screen.getByText(label), { button: 2, clientX: 10, clientY: 10 });
  };
  const expectEveryItemIconed = () => {
    const items = PROBES.map((probe) => document.querySelector(`[data-tab-menu-${probe}]`));
    for (const item of items) {
      expect(item, `菜单项 ${PROBES[items.indexOf(item)]} 没画出来`).not.toBeNull();
      const svg = item!.querySelector("svg");
      expect(svg, `菜单项「${item!.textContent}」没有图标`).not.toBeNull();
      const cls = (svg!.getAttribute("class") ?? "").split(/\s+/);
      for (const token of ICON_RULE) {
        expect(cls, `「${item!.textContent}」的图标缺 ${token}`).toContain(token);
      }
    }
  };

  it("中文界面：四个菜单项都是「图标 + 文字」，图标尺寸与和文字的间距同一规矩", () => {
    const tabs = makeTabs({ pins: ["enc-b"], tabOrder: ["enc-b"] });
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B]} tabs={tabs} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} onCloseOthers={vi.fn()} onCloseRight={vi.fn()} />,
    );
    openMenuOn("other-work");
    expectEveryItemIconed();
    // 具体图标各归各位：关标签=X、关其他=CopyX、关右侧=PanelRightClose、置顶=Pin
    expect(document.querySelector("[data-tab-menu-close] svg.lucide-x")).not.toBeNull();
    expect(document.querySelector("[data-tab-menu-close-others] svg.lucide-copy-x")).not.toBeNull();
    expect(document.querySelector("[data-tab-menu-close-right] svg.lucide-panel-right-close")).not.toBeNull();
    expect(document.querySelector("[data-tab-menu-top] svg.lucide-pin")).not.toBeNull();
  });

  it("置顶以后那一项变成「取消置顶」、图标跟着变实心（fill-current）；图标规矩不变", () => {
    const tabs = makeTabs({ pins: ["enc-b"], tabOrder: ["enc-b"], topped: ["enc-b"] });
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B]} tabs={tabs} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} onCloseOthers={vi.fn()} onCloseRight={vi.fn()} />,
    );
    openMenuOn("other-work");
    expectEveryItemIconed();
    expect(document.querySelector("[data-tab-menu-top]")!.textContent).toContain("取消置顶");
    const pin = document.querySelector("[data-tab-menu-top] svg.lucide-pin");
    expect(pin).not.toBeNull();
    expect((pin!.getAttribute("class") ?? "").split(/\s+/)).toContain("fill-current");
  });

  it("英文界面下同样：四个菜单项都是「图标 + 文字」，规矩不变", async () => {
    const tabs = makeTabs({ pins: ["enc-b"], tabOrder: ["enc-b"] });
    render(
      <ProjectTabs projectMetas={null} currentProject={PROJECT_A} projects={[PROJECT_A, PROJECT_B]} tabs={tabs} onSwitchToProject={vi.fn()} onCloseCurrentProject={vi.fn()} onCloseOthers={vi.fn()} onCloseRight={vi.fn()} />,
    );
    await i18n.changeLanguage("en");
    try {
      openMenuOn("other-work");
      expect(document.querySelector("[data-tab-menu-close-others]")!.textContent).toContain("Close other tabs");
      expectEveryItemIconed();
    } finally {
      await i18n.changeLanguage("zh");
    }
  });
});
