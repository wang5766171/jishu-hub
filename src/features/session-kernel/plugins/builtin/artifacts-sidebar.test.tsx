/** 修复22：智能体自己弹开的产物侧栏，切会话（含切到新对话）时收起——真实组件渲染测试。
 * 用户实测：A 会话 HTML 预览后点「新对话」，右半空白占位（侧栏 openId 未清）。
 * v0.10.1 需求1 B1-4 起分「谁弹开的」：只有插件自己弹开的才在这里收，人点开的不收（见下面一组）。
 * v0.10.1 评审 P1：「是不是插件自己弹开的」由宿主（侧栏那一层）当入参 `requested` 交给面板——面板不自己去读
 * 壳层的布局状态（内建插件不引用内核的布局，守卫在 ../../layer-direction.test.ts）。 */
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactsSidebar } from "./artifacts";
import { ArtifactPreviewBody } from "./artifact-preview";
import type { PluginMessage, SessionKernelContext } from "../types";
import * as panelActivation from "../../shell/panel-activation";
import { resetSessionSidebarForTest, setSessionSidebarEffectiveWidth } from "../../shell/session-sidebar";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }));

/** 智能体调 preview_html 时面板是自己弹开的（插件请求展开）：宿主把这一点当入参交给面板。 */
const openedByPlugin = (ctx: SessionKernelContext) => <ArtifactsSidebar ctx={ctx} requested />;
/** 人从能力中心点开的。 */
const openedByUser = (ctx: SessionKernelContext) => <ArtifactsSidebar ctx={ctx} />;

function makeCtx(sessionId: string | null): SessionKernelContext {
  return {
    sessionId,
    messages: [],
    sessionMeta: {
      agentId: "jishu-self",
      agentName: "jishu",
      model: null,
      thinkingLevel: null,
      projectPath: "E:/JishuTest",
      projectEncodedName: "p1",
    },
    openPanel: vi.fn(),
    closePanel: vi.fn(),
  } as unknown as SessionKernelContext;
}

const writes = (paths: string[]): PluginMessage[] => [
  {
    role: "assistant",
    blocks: paths.map((path, i) => ({ type: "tool_use", text: "write", id: `t${i}`, input: { path, content: "x" } })),
  },
];

describe("ArtifactsSidebar 会话切换收起", () => {
  beforeEach(() => {
    resetSessionSidebarForTest();
    invokeMock.mockReset().mockResolvedValue({ content: "x", truncated: false, size: 1 });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
    resetSessionSidebarForTest();
  });

  it("A 会话切到新对话（sessionId → null）时收起面板", async () => {
    const closeSpy = vi.fn();
    const spy = vi
      .spyOn(panelActivation, "requestPanelClose")
      .mockImplementation(() => undefined);
    // 经 ctx.closePanel 走 requestPanelClose——mock 模块函数捕获调用。
    const ctxA = { ...makeCtx("session-A"), closePanel: closeSpy } as SessionKernelContext;
    const { rerender } = render(openedByPlugin(ctxA));
    // 切到新对话。
    const ctxNew = { ...makeCtx(null), closePanel: closeSpy } as SessionKernelContext;
    await act(async () => {
      rerender(openedByPlugin(ctxNew));
    });
    expect(closeSpy).toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled(); // ctx.closePanel 由壳层接线，此处直调 mock
  });

  it("v0.10.1 需求1 B1-4：人自己点开的产物中心，切到没有产物的会话不收起，给一句空态（面板自己不收）", async () => {
    const closeSpy = vi.fn();
    const { rerender, container } = render(openedByUser({ ...makeCtx("session-A"), messages: writes(["docs/a.html"]), closePanel: closeSpy } as SessionKernelContext));
    await act(async () => {});
    rerender(openedByUser({ ...makeCtx("session-B"), closePanel: closeSpy } as SessionKernelContext));
    await act(async () => {});
    expect(closeSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain("尚未检测到本会话的产物文件");
    // 归属换成「新对话」面板自己也不收。真机上点「新对话」时它还是会消失，但那是页面那一层的事：
    // 新对话页不渲染右侧栏的宿主，没人能画就收掉（session-sidebar-layer 的收尾），不留空白的让位。
    rerender(openedByUser({ ...makeCtx(null), closePanel: closeSpy } as SessionKernelContext));
    await act(async () => {});
    expect(closeSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain("尚未检测到本会话的产物文件");
  });

  it("同一个面板，人再点开一次：宿主把「谁弹开的」改成人，此后换到没有产物的归属就不收了", async () => {
    const closeSpy = vi.fn();
    const ctx = (id: string) => ({ ...makeCtx(id), closePanel: closeSpy } as SessionKernelContext);
    const { rerender } = render(openedByPlugin(ctx("session-A")));
    await act(async () => {});
    rerender(openedByUser(ctx("session-A")));
    await act(async () => {});
    rerender(openedByUser(ctx("session-B")));
    await act(async () => {});
    expect(closeSpy).not.toHaveBeenCalled();
  });

  // 「换到没有产物的归属就自己收」也是从会话消息认出来的：消息还在读 / 读不到的时候不能拿「现在是空的」下结论。
  it("自己弹开的面板换归属时会话消息还在读：先不收（有没有产物还不知道）；读到以后确实没有才收", async () => {
    const closeSpy = vi.fn();
    const reading = (id: string) =>
      ({ ...makeCtx(id), messages: [], messagesStatus: "loading", closePanel: closeSpy }) as SessionKernelContext;
    const { rerender } = render(openedByPlugin(reading("session-A")));
    await act(async () => {});
    rerender(openedByPlugin(reading("session-B")));
    await act(async () => {});
    expect(closeSpy, "消息还在读，不收").not.toHaveBeenCalled();
    rerender(openedByPlugin({ ...reading("session-B"), messagesStatus: "ready" } as SessionKernelContext));
    await act(async () => {});
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("自己弹开的面板换归属、消息读到以后有产物：不收，列出这一批产物", async () => {
    const closeSpy = vi.fn();
    const reading = (id: string) =>
      ({ ...makeCtx(id), messages: [], messagesStatus: "loading", closePanel: closeSpy }) as SessionKernelContext;
    const { rerender, container } = render(openedByPlugin(reading("session-A")));
    await act(async () => {});
    rerender(openedByPlugin(reading("session-C")));
    await act(async () => {});
    rerender(openedByPlugin({ ...reading("session-C"), messagesStatus: "ready", messages: writes(["docs/c.html"]) } as SessionKernelContext));
    await act(async () => {});
    expect(closeSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain("c.html");
  });

  it("消息读到一半失败了：不收，也不自己再下结论", async () => {
    const closeSpy = vi.fn();
    const reading = (id: string) =>
      ({ ...makeCtx(id), messages: [], messagesStatus: "loading", closePanel: closeSpy }) as SessionKernelContext;
    const { rerender } = render(openedByPlugin(reading("session-A")));
    await act(async () => {});
    rerender(openedByPlugin(reading("session-B")));
    await act(async () => {});
    rerender(openedByPlugin({ ...reading("session-B"), messagesStatus: "error" } as SessionKernelContext));
    await act(async () => {});
    expect(closeSpy, "读失败也是不知道，不收").not.toHaveBeenCalled();
  });

  it("v0.10.1 需求1 B1-4：空态里有一个「关闭」钮，点了面板自己收（人点开的面板不再自动收，得给个出口）", async () => {
    const closeSpy = vi.fn();
    // 用一个别的会话号：上一条用例给 session-A 留下的预览还在（模块级状态），同号的话面板会直接开出那个标签、不是空态
    const { container } = render(<ArtifactsSidebar ctx={{ ...makeCtx("session-empty"), closePanel: closeSpy } as SessionKernelContext} />);
    await act(async () => {});
    const close = container.querySelector("[data-artifact-empty] button") as HTMLButtonElement | null;
    expect(close, "空态里要有「关闭」钮").not.toBeNull();
    expect(close!.textContent).toContain("关闭产物中心");
    fireEvent.click(close!);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("v0.10.1 需求1 B1-4：看板上（任务把产物交进来）切到没有产物的任务不收起，切回去标签归位这一批产物", async () => {
    const closeSpy = vi.fn();
    const ofTask = (owner: string, files: string[]): SessionKernelContext =>
      ({ ...makeCtx(null), artifactFiles: { owner, files, labels: null }, closePanel: closeSpy }) as unknown as SessionKernelContext;
    const { rerender, container } = render(<ArtifactsSidebar ctx={ofTask("task-a", ["D:/p/fix-a.txt"])} />);
    await act(async () => {});
    expect(container.textContent).toContain("fix-a.txt");
    rerender(<ArtifactsSidebar ctx={ofTask("task-b", [])} />);
    await act(async () => {});
    expect(closeSpy).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("fix-a.txt");
    rerender(<ArtifactsSidebar ctx={ofTask("task-c", ["D:/p/fix-c.txt"])} />);
    await act(async () => {});
    expect(closeSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain("fix-c.txt");
  });

  it("面板不订阅壳层的右侧栏状态：拖右栏宽度时它一次都不重画（v0.10.1 评审 P2-8）", async () => {
    let commits = 0;
    const ctx = { ...makeCtx("session-width"), messages: writes(["docs/w.html"]) } as SessionKernelContext;
    render(
      <Profiler id="artifacts" onRender={() => { commits += 1; }}>
        <ArtifactsSidebar ctx={ctx} requested={false} />
      </Profiler>,
    );
    await act(async () => {}); // 等自动打开的那个产物的读取落定
    const before = commits;
    await act(async () => {
      for (let width = 200; width <= 480; width += 16) setSessionSidebarEffectiveWidth(width);
    });
    expect(commits, "宽度变了很多次，面板一次都不该跟着重画").toBe(before);
  });
});

/** v0.10.1 评审 P1：验收口径「所有浮层与表单 Esc 可关」，产物中心的两个浮层原来没有 Esc。
 *  「会话产出」清单是悬停 / 点击打开的：悬停和 Esc 要并存——Esc 关了以后鼠标还停在上面，不能又自己弹开。 */
describe("产物中心的两个浮层按 Esc 关", () => {
  const ctxWith = (messages: PluginMessage[], sessionId = "session-esc"): SessionKernelContext =>
    ({ ...makeCtx(sessionId), messages }) as unknown as SessionKernelContext;
  const listButton = (container: HTMLElement) =>
    container.querySelector('button[title="会话产出"]') as HTMLButtonElement | null;
  const moreButton = (container: HTMLElement) =>
    container.querySelector('button[title="更多"]') as HTMLButtonElement | null;
  const list = (container: HTMLElement) => container.querySelector("[data-artifact-list]");
  /** 「…」菜单开没开：按它里面的两项动作认。 */
  const menuOpen = (container: HTMLElement) => container.textContent?.includes("打开文件夹") ?? false;
  const mount = async () => {
    const view = render(<ArtifactsSidebar ctx={ctxWith(writes(["docs/a.html", "docs/b.html"]))} />);
    await act(async () => {}); // 等自动打开的那个产物的读取落定（「…」钮要有当前预览才可点）
    return view;
  };

  beforeEach(() => {
    resetSessionSidebarForTest();
    invokeMock.mockReset().mockResolvedValue({ content: "x", truncated: false, size: 1 });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("「会话产出」清单：悬停打开 → 按 Esc 关；鼠标还停在上面也不会自己再弹开，移出再移入才重新打开", async () => {
    const { container } = await mount();
    const button = listButton(container) as HTMLButtonElement;
    fireEvent.mouseEnter(button);
    expect(list(container)).not.toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(list(container)).toBeNull();
    // 鼠标还停在按钮上：多渲染几轮也不会自己弹开（悬停和 Esc 并存）
    await act(async () => {});
    expect(list(container)).toBeNull();
    // 移出再移入：照旧能开
    fireEvent.mouseLeave(button);
    fireEvent.mouseEnter(button);
    expect(list(container)).not.toBeNull();
    // 点一下触发钮：切换（收起）
    fireEvent.click(button);
    expect(list(container)).toBeNull();
  });

  it("焦点进了清单再按 Esc：清单关，焦点回到「会话产出」钮（不掉到页面根上）", async () => {
    const { container } = await mount();
    fireEvent.mouseEnter(listButton(container) as HTMLButtonElement);
    const item = container.querySelector("[data-artifact-list-scroll] button") as HTMLButtonElement | null;
    expect(item).not.toBeNull();
    item!.focus();
    expect(document.activeElement).toBe(item);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(list(container)).toBeNull();
    expect(document.activeElement).toBe(listButton(container));
  });

  it("「…」菜单：打开 → 按 Esc 关；关了再点钮能重开；点外面也关", async () => {
    const { container } = await mount();
    const more = moreButton(container) as HTMLButtonElement;
    expect(more.disabled).toBe(false);
    fireEvent.click(more);
    expect(menuOpen(container)).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(menuOpen(container)).toBe(false);
    // 关了之后该回来的状态回来：再点一次照旧能开
    fireEvent.click(more);
    expect(menuOpen(container)).toBe(true);
    // 点外面关
    fireEvent.mouseDown(document.body);
    expect(menuOpen(container)).toBe(false);
  });

  it("两个浮层各开各的：清单开着时按 Esc 只关最上面（后开）的那个，再按一次才关另一个", async () => {
    const { container } = await mount();
    fireEvent.mouseEnter(listButton(container) as HTMLButtonElement);
    expect(list(container)).not.toBeNull();
    fireEvent.click(moreButton(container) as HTMLButtonElement);
    expect(menuOpen(container)).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(menuOpen(container)).toBe(false);
    expect(list(container)).not.toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(list(container)).toBeNull();
  });
});

/** v0.10.1 评审 P2-2（D9 丙的通例：没读到就是不知道）：会话消息还在从磁盘读的那一会儿，产物中心不下「没有产物」的结论。 */
describe("产物中心：会话消息还在读 / 读失败", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });
  // 需求27 批次03：读取期改断言骨架容器（data-artifact-list-loading），不再读空态行的文字

  it("消息还在读：清单位画骨架（需求27 批次03，不再写「正在读取会话消息…」文字），不下「尚未检测到」的结论；读到之后才是结论", async () => {
    const reading = { ...makeCtx("session-reading"), messages: [], messagesStatus: "loading" } as unknown as SessionKernelContext;
    const { rerender, container } = render(<ArtifactsSidebar ctx={reading} />);
    await act(async () => {});
    expect(container.querySelector("[data-artifact-list-loading] [data-slot=skeleton]")).toBeTruthy();
    expect(container.textContent).not.toContain("正在读取会话消息");
    expect(container.textContent).not.toContain("尚未检测到本会话的产物文件");
    rerender(<ArtifactsSidebar ctx={{ ...reading, messagesStatus: "ready" } as SessionKernelContext} />);
    await act(async () => {});
    expect(container.textContent).toContain("尚未检测到本会话的产物文件");
    expect(container.querySelector("[data-artifact-list-loading]")).toBeNull();
  });

  it("消息读失败：说出来并给「重试」；点了重试经上下文重读，也不下「没有产物」的结论", async () => {
    const reload = vi.fn();
    const failed = { ...makeCtx("session-failed"), messages: [], messagesStatus: "error", reloadMessages: reload } as unknown as SessionKernelContext;
    const { container } = render(<ArtifactsSidebar ctx={failed} />);
    await act(async () => {});
    expect(container.textContent).toContain("会话消息读取失败");
    expect(container.textContent).not.toContain("尚未检测到本会话的产物文件");
    const retry = container.querySelector("[data-artifact-empty] button") as HTMLButtonElement | null;
    expect(retry, "读失败要有重试入口").not.toBeNull();
    fireEvent.click(retry!);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("宿主代给文件时（任务看板）不看会话消息的读取状态", async () => {
    const ctx = {
      ...makeCtx(null),
      messagesStatus: "loading",
      artifactFiles: { owner: "task-a", files: [], labels: null },
    } as unknown as SessionKernelContext;
    const { container } = render(<ArtifactsSidebar ctx={ctx} />);
    await act(async () => {});
    expect(container.textContent).not.toContain("正在读取会话消息");
    expect(container.querySelector("[data-artifact-list-loading]")).toBeNull();
  });
});

// 需求9（2026-12-04 装包后第七轮反馈第 6 条：「产物中心，当产物很多的时候，下方的看不到，无法滚动」）。
// 实测两处：文件清单浮层没有限高、没有滚动区，产物一多就伸出面板外被裁掉；相对路径写的文件预览打不开。
describe("ArtifactsSidebar 产物很多时（需求9）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  const demos = Array.from({ length: 40 }, (_, i) => `demo-${String(i + 1).padStart(2, "0")}.txt`);
  const ctxWith = (messages: PluginMessage[]): SessionKernelContext =>
    ({ ...makeCtx("session-A"), messages }) as unknown as SessionKernelContext;
  const listButton = (container: HTMLElement) =>
    container.querySelector('button[title="会话产出"]') as HTMLButtonElement | null;

  it("相对路径写的文件，预览按项目根补全后的位置去读", async () => {
    invokeMock.mockReset().mockResolvedValue({ content: "<html></html>", truncated: false, size: 13 });
    render(<ArtifactsSidebar ctx={ctxWith(writes(["docs/page.html"]))} />);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("read_text_file", { path: "E:/JishuTest/docs/page.html" }),
    );
  });

  it("文件清单浮层限高（按面板下沿量），清单在浮层里自己滚，标题留在滚动区外", async () => {
    const { container } = render(<ArtifactsSidebar ctx={ctxWith(writes(demos))} />);
    await act(async () => {}); // 等自动打开的那个产物的读取落定
    const button = listButton(container);
    expect(button).not.toBeNull();
    fireEvent.mouseEnter(button as HTMLButtonElement);
    const popover = container.querySelector("[data-artifact-list]");
    expect(popover).not.toBeNull();
    // jsdom 不排版：这里只认「限高是量出来写上去的」（以 px 结尾），真实高度由 CG-1 / CG-6 在 dev 上量。
    expect((popover as HTMLElement).style.maxHeight).toMatch(/^\d+(\.\d+)?px$/);
    const scroller = popover?.querySelector("[data-artifact-list-scroll]");
    expect(scroller).not.toBeNull();
    expect(scroller).toHaveClass("min-h-0", "overflow-y-auto");
    expect(scroller?.querySelectorAll("button")).toHaveLength(40);
    expect(scroller).toHaveTextContent("demo-40.txt");
    expect(scroller).not.toHaveTextContent("会话产出");
    expect(popover).toHaveTextContent("会话产出");
  });

  it("标签条横向滚动、标签不被压扁（打开的标签多时滚得到最后一个）", async () => {
    const { container } = render(<ArtifactsSidebar ctx={ctxWith(writes(demos))} />);
    await act(async () => {});
    const strip = container.querySelector("div.overflow-x-auto");
    expect(strip).not.toBeNull();
    expect(strip?.firstElementChild).toHaveClass("shrink-0");
  });

  it("预览正文自己是滚动区（文本 / Markdown），不把面板撑高", () => {
    const base = { file: "a.txt", reloadKey: "1", isUrl: false, loading: false, error: null };
    const { container, rerender } = render(
      <ArtifactPreviewBody {...base} loaded={{ kind: "text", content: "x", dataUrl: null, truncated: false }} />,
    );
    expect(container.querySelector("pre")).toHaveClass("min-h-0", "flex-1", "overflow-auto");
    rerender(
      <ArtifactPreviewBody {...base} file="a.md" loaded={{ kind: "markdown", content: "x", dataUrl: null, truncated: false }} />,
    );
    expect(container.querySelector(".markdown-prose")?.parentElement).toHaveClass("min-h-0", "flex-1", "overflow-auto");
  });
});
