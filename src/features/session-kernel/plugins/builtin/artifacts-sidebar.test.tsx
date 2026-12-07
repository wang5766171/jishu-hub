/** 修复22：智能体自己弹开的产物侧栏，切会话（含切到新对话）时收起——真实组件渲染测试。
 * 用户实测：A 会话 HTML 预览后点「新对话」，右半空白占位（侧栏 openId 未清）。
 * v0.10.1 需求1 B1-4 起分「谁弹开的」：只有插件自己弹开的才在这里收，人点开的不收（见下面一组）。 */
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactsSidebar } from "./artifacts";
import { ArtifactPreviewBody } from "./artifact-preview";
import type { PluginMessage, SessionKernelContext } from "../types";
import * as panelActivation from "../../shell/panel-activation";
import { openSessionSidebar, resetSessionSidebarForTest } from "../../shell/session-sidebar";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }));

const artifactsOccupant = { id: "session.artifacts", titleKey: "sessionPlugins.artifacts.panelTitle", titleFallback: "产物中心" };
/** 智能体调 preview_html 时面板是自己弹开的（插件请求展开）。 */
const openedByPlugin = () => openSessionSidebar(artifactsOccupant, { requested: true });
/** 人从能力中心点开的。 */
const openedByUser = () => openSessionSidebar(artifactsOccupant);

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
    openedByPlugin();
    const closeSpy = vi.fn();
    const spy = vi
      .spyOn(panelActivation, "requestPanelClose")
      .mockImplementation(() => undefined);
    // 经 ctx.closePanel 走 requestPanelClose——mock 模块函数捕获调用。
    const ctxA = { ...makeCtx("session-A"), closePanel: closeSpy } as SessionKernelContext;
    const { rerender } = render(<ArtifactsSidebar ctx={ctxA} />);
    // 切到新对话。
    const ctxNew = { ...makeCtx(null), closePanel: closeSpy } as SessionKernelContext;
    await act(async () => {
      rerender(<ArtifactsSidebar ctx={ctxNew} />);
    });
    expect(closeSpy).toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled(); // ctx.closePanel 由壳层接线，此处直调 mock
  });

  it("v0.10.1 需求1 B1-4：人自己点开的产物中心，切到没有产物的会话不收起，给一句空态（面板自己不收）", async () => {
    openedByUser();
    const closeSpy = vi.fn();
    const { rerender, container } = render(<ArtifactsSidebar ctx={{ ...makeCtx("session-A"), messages: writes(["docs/a.html"]), closePanel: closeSpy } as SessionKernelContext} />);
    await act(async () => {});
    rerender(<ArtifactsSidebar ctx={{ ...makeCtx("session-B"), closePanel: closeSpy } as SessionKernelContext} />);
    await act(async () => {});
    expect(closeSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain("尚未检测到本会话的产物文件");
    // 归属换成「新对话」面板自己也不收。真机上点「新对话」时它还是会消失，但那是页面那一层的事：
    // 新对话页不渲染右侧栏的宿主，没人能画就收掉（session-sidebar-layer 的收尾），不留空白的让位。
    rerender(<ArtifactsSidebar ctx={{ ...makeCtx(null), closePanel: closeSpy } as SessionKernelContext} />);
    await act(async () => {});
    expect(closeSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain("尚未检测到本会话的产物文件");
  });

  it("v0.10.1 需求1 B1-4：空态里有一个「关闭」钮，点了面板自己收（人点开的面板不再自动收，得给个出口）", async () => {
    openedByUser();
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
