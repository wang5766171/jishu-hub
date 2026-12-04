/** 修复22：会话切换（含切到新对话）收起产物侧栏——真实组件渲染测试。
 * 用户实测：A 会话 HTML 预览后点「新对话」，右半空白占位（侧栏 openId 未清）。 */
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArtifactsSidebar } from "./artifacts";
import { ArtifactPreviewBody } from "./artifact-preview";
import type { PluginMessage, SessionKernelContext } from "../types";
import * as panelActivation from "../../shell/panel-activation";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }));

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

describe("ArtifactsSidebar 会话切换收起", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("A 会话切到新对话（sessionId → null）时收起面板", async () => {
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
});

// 需求9（2026-12-04 装包后第七轮反馈第 6 条：「产物中心，当产物很多的时候，下方的看不到，无法滚动」）。
// 实测两处：文件清单浮层没有限高、没有滚动区，产物一多就伸出面板外被裁掉；相对路径写的文件预览打不开。
describe("ArtifactsSidebar 产物很多时（需求9）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const writes = (paths: string[]): PluginMessage[] => [
    {
      role: "assistant",
      blocks: paths.map((path, i) => ({ type: "tool_use", text: "write", id: `t${i}`, input: { path, content: "x" } })),
    },
  ];
  const ctxWith = (messages: PluginMessage[]): SessionKernelContext =>
    ({ ...makeCtx("session-A"), messages }) as unknown as SessionKernelContext;
  const demos = Array.from({ length: 40 }, (_, i) => `demo-${String(i + 1).padStart(2, "0")}.txt`);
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
