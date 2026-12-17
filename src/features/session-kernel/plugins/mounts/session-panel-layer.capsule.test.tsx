/**
 * 右上角一排的小牌规则（v0.10.2 需求4：右上角浮窗显示）。
 *
 * 现象与根因：浮窗的账记在本地（dock-layout，含小牌）、
 * 整栏的账记在内存（session-sidebar），两本账切换时没有互相清干净——从清单
 * 打开整栏类功能（产物中心）只收「正展开着的浮窗」，不清「已经缩小的浮窗
 * 小牌」，于是右上角同时挂两块小牌，还连带三处不顺：圆钮的图标和点下去的
 * 效果对不上、产物中心的小牌画着对话记忆的图标、两个功能同时展开。
 *
 * 五条用例：前两条修前红修后绿（两块小牌、两个同时展开）；「反过来不出两个」一直绿（防回归）；
 * 「对照」「小牌记在本地」只做记录（用户没定「不记」，浮窗的小牌照旧记在本地），断言不改写。
 */
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionKernelContext } from "../types";

vi.mock("@/hooks/use-invoke", () => ({ invokeCommand: vi.fn(async () => null) }));
vi.mock("@/components/dev/dev-log-center", () => ({ DevLogPanel: () => null }));

const plugins = vi.hoisted(() => [] as unknown[]);
vi.mock("../registry", () => ({
  listSessionPlugins: () => plugins,
  useEnabledSessionPlugins: () => new Set((plugins as Array<{ id: string }>).map((p) => p.id)),
}));

import { SessionPanelLayer } from "./session-panel-layer";
import { artifactsPlugin, ARTIFACTS_PLUGIN_ID } from "../builtin/artifacts";
import { dialogMemoryPlugin, DIALOG_MEMORY_PLUGIN_ID } from "../builtin/dialog-memory";
import {
  getSessionSidebarState,
  openSessionSidebar,
  resetSessionSidebarForTest,
} from "../../shell/session-sidebar";
import { setPluginConfigForTest } from "../config-plane";

function Probe() {
  return <div data-testid="probe" />;
}

plugins.push(
  { ...artifactsPlugin, mounts: [{ ...artifactsPlugin.mounts[0] }, { ...artifactsPlugin.mounts[1], Component: Probe }] },
  { ...dialogMemoryPlugin, mounts: [{ ...dialogMemoryPlugin.mounts[0], Component: Probe }] },
);

const ctxWith = (sessionId: string | null = "s1"): SessionKernelContext =>
  ({
    sessionId,
    messages: [],
    turns: [],
    activeTurnIndex: 0,
    subscribe: { messages: () => () => {} },
  }) as unknown as SessionKernelContext;

const hub = () => document.querySelector("[data-session-hub]") as HTMLElement;
const hubButton = () => document.querySelector("[data-session-hub-button]") as HTMLElement;
const entry = (id: string) => document.querySelector(`[data-session-hub-entry="${id}"]`) as HTMLElement | null;
const panel = (id: string) => document.querySelector(`[data-panel-id="${id}"]`) as HTMLElement | null;
/** 右上角一排里所有「带字的圆角小牌」（右侧栏的 + 悬浮窗的），按从左到右。 */
const pills = () =>
  [...hub().querySelectorAll("button")]
    .filter((b) => b.className.includes("rounded-full"))
    .map((b) => b.textContent?.trim());
/** 悬浮窗缩成的小牌（不带右侧栏胶囊的标记）。 */
const floatPills = () =>
  [...hub().querySelectorAll("button")].filter(
    (b) => b.className.includes("rounded-full") && !b.hasAttribute("data-right-sidebar-capsule"),
  );
/** 某一块上画的是哪个图标（产物中心自己的图标是「包裹」lucide-package，对话记忆是「大脑」lucide-brain）。 */
const iconOf = (el: Element | null) =>
  el?.querySelector("svg")?.getAttribute("class")?.match(/lucide-[a-z0-9-]+/)?.[0] ?? "(无)";

async function openFromList(id: string) {
  fireEvent.click(hubButton());
  await waitFor(() => expect(entry(id)).toBeTruthy());
  fireEvent.click(entry(id)!);
}

async function shrinkDialogMemory() {
  const shrink = panel(DIALOG_MEMORY_PLUGIN_ID)!.querySelector('button[title="收起为胶囊"]') as HTMLElement;
  fireEvent.click(shrink);
  await waitFor(() => expect(pills()).toEqual(["对话记忆"]));
}

describe("右上角一排的小牌规则（v0.10.2 需求4）", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetSessionSidebarForTest();
    setPluginConfigForTest({}, ARTIFACTS_PLUGIN_ID);
    setPluginConfigForTest({}, DIALOG_MEMORY_PLUGIN_ID);
  });

  it("对话记忆缩成小牌后，打开再收起产物中心：同一时间只留一块「产物中心」小牌（B01-两块小牌）", async () => {
    render(<SessionPanelLayer ctx={ctxWith("s1")} />);

    // 1 打开对话记忆（浮窗）→ 2 缩成小牌
    await openFromList(DIALOG_MEMORY_PLUGIN_ID);
    await waitFor(() => expect(panel(DIALOG_MEMORY_PLUGIN_ID)).toBeTruthy());
    await shrinkDialogMemory();

    // 3 从清单打开产物中心（整栏）：旧的对 话记忆小牌应该已经被清掉、圆钮提示跟着展开着的
    await openFromList(ARTIFACTS_PLUGIN_ID);
    await waitFor(() =>
      expect(getSessionSidebarState()).toMatchObject({ openId: ARTIFACTS_PLUGIN_ID, collapsed: false }),
    );
    const pillsAt3 = pills();
    const titleAt3 = hubButton().getAttribute("title");

    // 4 点圆钮把产物中心收起（缩成小牌）：同一时间只留一块
    fireEvent.click(hubButton());
    await waitFor(() => expect(getSessionSidebarState().collapsed).toBe(true));
    const pillsAt4 = pills();

    expect({ pillsAt3, titleAt3, pillsAt4 }).toEqual({
      pillsAt3: [],
      titleAt3: "产物中心",
      pillsAt4: ["产物中心"],
    });
    // 应该：产物中心的小牌画产物中心自己的图标（「包裹」），和圆钮一致
    const sidebarPillIcon = iconOf(document.querySelector("[data-right-sidebar-capsule]"));
    const roundIcon = iconOf(hubButton());
    expect(sidebarPillIcon).toBe(roundIcon === "(无)" ? "(无)" : "lucide-package");
  });

  it("产物中心展开着的时候不该有旧的小牌；点小牌恢复只展开一个（B01-两个同时展开）", async () => {
    render(<SessionPanelLayer ctx={ctxWith("s1")} />);
    await openFromList(DIALOG_MEMORY_PLUGIN_ID);
    await waitFor(() => expect(panel(DIALOG_MEMORY_PLUGIN_ID)).toBeTruthy());
    await shrinkDialogMemory();

    // 从清单打开产物中心：旧的对 话记忆小牌应该随浮窗的账一起清掉（修前它还挂着）
    await openFromList(ARTIFACTS_PLUGIN_ID);
    await waitFor(() => expect(getSessionSidebarState().openId).toBe(ARTIFACTS_PLUGIN_ID));
    expect(floatPills().map((b) => b.textContent?.trim())).toEqual([]);

    // ── 第二段（构造）：小牌和右侧栏住户并存。修复后「整栏开着 + 旧小牌」在会话页
    // 的入口上已经造不出来（旧小牌一打开整栏就被清掉），这里重开一次对话记忆缩成
    // 小牌、再把住户（从别的区域登记进来，如指挥台的「需要你处理」）登记进壳层，
    // 单看点小牌恢复走的是哪个入口。（壳层是模块级单例，段间重置要包 act 让组件
    // 先重渲染完再点圆钮，与 session-sidebar-layer.test.tsx 同一做法。）
    act(() => resetSessionSidebarForTest());
    await openFromList(DIALOG_MEMORY_PLUGIN_ID);
    await waitFor(() => expect(panel(DIALOG_MEMORY_PLUGIN_ID)).toBeTruthy());
    await shrinkDialogMemory();
    act(() => openSessionSidebar({ id: "command-center.attention", titleKey: "", titleFallback: "需要你处理" }));
    expect(floatPills()).toHaveLength(1);
    fireEvent.click(floatPills()[0]!);
    await waitFor(() => expect(panel(DIALOG_MEMORY_PLUGIN_ID)).toBeTruthy());
    // 应该：同一时间只展开一个——点小牌后右侧栏的住户被收掉
    expect(getSessionSidebarState().openId).toBeNull();
  });

  it("反过来（先缩小产物中心，再打开对话记忆）不出两块小牌（B01-反过来不出两个）", async () => {
    const view = render(<SessionPanelLayer ctx={ctxWith("s1")} />);
    await openFromList(ARTIFACTS_PLUGIN_ID);
    await waitFor(() => expect(getSessionSidebarState().openId).toBe(ARTIFACTS_PLUGIN_ID));
    fireEvent.click(hubButton());
    await waitFor(() => expect(getSessionSidebarState().collapsed).toBe(true));
    expect(pills()).toEqual(["产物中心"]);
    await openFromList(DIALOG_MEMORY_PLUGIN_ID);
    await waitFor(() => expect(panel(DIALOG_MEMORY_PLUGIN_ID)).toBeTruthy());
    // 打开浮窗时整栏的账整本清掉：没有小牌、右侧栏没有住户
    expect(pills()).toEqual([]);
    expect(getSessionSidebarState().openId).toBeNull();
    view.unmount();
  });

  it("对照：浮窗展开着时点圆钮、整栏展开着时点圆钮，各自收成什么（B01-对照，只记录）", async () => {
    render(<SessionPanelLayer ctx={ctxWith("s1")} />);
    await openFromList(DIALOG_MEMORY_PLUGIN_ID);
    await waitFor(() => expect(panel(DIALOG_MEMORY_PLUGIN_ID)).toBeTruthy());
    fireEvent.click(hubButton());
    await waitFor(() => expect(panel(DIALOG_MEMORY_PLUGIN_ID)).toBeNull());
    // [E1] 浮窗展开着时点圆钮：浮窗直接收掉，不留小牌
    expect(pills()).toEqual([]);

    act(() => {
      window.localStorage.clear();
      resetSessionSidebarForTest();
    });
    await openFromList(ARTIFACTS_PLUGIN_ID);
    await waitFor(() => expect(getSessionSidebarState().openId).toBe(ARTIFACTS_PLUGIN_ID));
    fireEvent.click(hubButton());
    await waitFor(() => expect(getSessionSidebarState().collapsed).toBe(true));
    // [E2] 整栏展开着时点圆钮：缩成小牌（两种形态现在的口径不一样，改不改由用户定，只记录）
    expect(pills()).toEqual(["产物中心"]);
    expect(true).toBe(true);
  });

  it("悬浮窗的小牌记在本地：卸载重挂之后还在（B01-小牌记在本地，只记录）", async () => {
    const first = render(<SessionPanelLayer ctx={ctxWith("s1")} />);
    await openFromList(DIALOG_MEMORY_PLUGIN_ID);
    await waitFor(() => expect(panel(DIALOG_MEMORY_PLUGIN_ID)).toBeTruthy());
    await shrinkDialogMemory();
    first.unmount();
    render(<SessionPanelLayer ctx={ctxWith("s1")} />);
    await waitFor(() => expect(hub()).toBeTruthy());
    // 丁没定「不记」：浮窗的小牌照旧记在本地，断言不改写
    expect(pills()).toEqual(["对话记忆"]);
  });
});
