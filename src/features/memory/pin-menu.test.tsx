/**
 * 右键钉入（v0.10.0 需求1 §3.5 形态一，MG-11/12）：找消息行、整条消息的可见文字、
 * 来源消息号、菜单项与轻提示；以及选择菜单组件里的两种落点。
 */
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/types";
import { SelectionContextMenu } from "@/components/selection-context-menu";
import { buildOriginMessageId, getPinContext, parseOriginMessageIndex, rowVisibleText, setPinContext } from "./pin-context";
import { findMessageRow, MessageMenuItems, pinFailureKind, PinSelectionItem } from "./pin-menu";
import { PinNoticeHost } from "./pin-notice";
import { useSessionPinnedEntry } from "./use-session-pinned-entry";
import { MemoryBackend } from "./__fixtures__/memory-backend";

const invokeMock = vi.fn();
vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (...args: unknown[]) => invokeMock(...args),
}));

function install(backend: MemoryBackend) {
  invokeMock.mockReset();
  invokeMock.mockImplementation((command: string, args?: Record<string, unknown>) => {
    try {
      return Promise.resolve(backend.respond(command, args));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err.message : String(err));
    }
  });
}

function message(role: string, text: string, extra: Record<string, unknown> = {}): Message {
  return { role, content: [{ type: "text", text, ...extra }], timestamp: null };
}

const IMAGE_BLOCK = "\n\n<!--JISHU_HUB_IMAGES_BEGIN-->\n[用户在本次对话中上传了以下文件…]\nC:/a.png\n<!--JISHU_HUB_IMAGES_END-->";

describe("rowVisibleText", () => {
  const messages: Message[] = [
    message("user", "端口是多少？" + IMAGE_BLOCK, { tool_ids: [] }),
    message("assistant", "## 结论\n\n服务端口是 **48080**，不是 8080。"),
    message("assistant", "另外记得改防火墙。"),
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }], timestamp: null },
    message("user", "谢谢"),
  ];

  it("用户行：取可见正文，内部注入块不出现", () => {
    expect(rowVisibleText(messages, 0)).toBe("端口是多少？");
  });

  it("助手行：整组消息的可见文字（Markdown 语法符号去掉），并入的工具结果不算文字", () => {
    const text = rowVisibleText(messages, 1);
    expect(text).toBe("结论\n\n服务端口是 48080，不是 8080。\n\n另外记得改防火墙。");
  });

  it("被并入助手组的工具结果消息不是行首，取不到", () => {
    expect(rowVisibleText(messages, 3)).toBeNull();
  });

  it("越界下标返回 null", () => {
    expect(rowVisibleText(messages, 99)).toBeNull();
    expect(rowVisibleText(messages, -1)).toBeNull();
  });
});

describe("来源消息号", () => {
  it("会话号 + 消息下标，可反解出下标", () => {
    expect(buildOriginMessageId("s1", 42)).toBe("s1:42");
    expect(parseOriginMessageIndex("s1:42")).toBe(42);
    expect(parseOriginMessageIndex("2026-11-29T10:00:00.000Z:7")).toBe(7);
    expect(parseOriginMessageIndex(null)).toBeNull();
    expect(parseOriginMessageIndex("nocolon")).toBeNull();
  });
});

describe("findMessageRow", () => {
  function mount(innerHtml: string): { container: HTMLElement; target: HTMLElement } {
    const container = document.createElement("div");
    container.innerHTML = innerHtml;
    document.body.appendChild(container);
    return { container, target: container.querySelector<HTMLElement>("[data-target]") ?? container };
  }

  it("用户行：下标 + role = user", () => {
    const { container, target } = mount(`<div data-message-stream><div data-message-index="4" data-user-message="true"><span data-target>文字</span></div></div>`);
    expect(findMessageRow(target)).toEqual({ messageIndex: 4, role: "user" });
    container.remove();
  });

  it("助手行（平铺渲染、没有消息流包装也能找到）", () => {
    const { container, target } = mount(`<div data-message-index="9"><span data-target>文字</span></div>`);
    expect(findMessageRow(target)).toEqual({ messageIndex: 9, role: "assistant" });
    container.remove();
  });

  it("不在消息行里 / 非元素目标 / 下标非法 → null", () => {
    const { container, target } = mount(`<div><span data-target>文字</span></div><div data-message-index="abc"></div>`);
    expect(findMessageRow(target)).toBeNull();
    expect(findMessageRow(document.createTextNode("x"))).toBeNull();
    expect(findMessageRow(null)).toBeNull();
    expect(findMessageRow(container.querySelector("[data-message-index]"))).toBeNull();
    container.remove();
  });
});

describe("pinFailureKind", () => {
  it("按结构化前缀分类", () => {
    expect(pinFailureKind("PIN_DUPLICATE: 这条内容已在对话记忆中")).toBe("duplicate");
    expect(pinFailureKind("PIN_TRANSIENT: 会话号尚未解析")).toBe("transient");
    expect(pinFailureKind("PIN_EMPTY: 钉入内容不能为空")).toBe("empty");
    expect(pinFailureKind(new Error("磁盘写入失败"))).toBe("failed");
  });
});

describe("菜单项与轻提示", () => {
  let backend: MemoryBackend;

  beforeEach(() => {
    backend = new MemoryBackend();
    install(backend);
    setPinContext({ sessionId: "s1" });
  });

  it("「钉入对话记忆」：钉选中的文字，不带来源消息号；出轻提示「已钉入」", async () => {
    const onDone = vi.fn();
    render(
      <>
        <PinNoticeHost />
        <PinSelectionItem text="选中的文字" onDone={onDone} />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "钉入对话记忆" }));
    await waitFor(() => expect(backend.lastCall("memory_pin_add")).toEqual({ sessionId: "s1", content: "选中的文字", origin: "selection", originMessageId: undefined }));
    expect(await screen.findByRole("status")).toHaveTextContent("已钉入");
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("重复钉入：「已在钉住内容中」", async () => {
    backend.seedPins("s1", [{ id: "p1", summary: "s", content: "同样的文字", added_at: 1, origin_message_id: null, origin: "selection" }]);
    render(
      <>
        <PinNoticeHost />
        <PinSelectionItem text="同样的文字" />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "钉入对话记忆" }));
    expect(await screen.findByRole("status")).toHaveTextContent("已在钉住内容中");
  });

  it("会话尚未就绪（没有登记会话上下文）：「会话尚未就绪，稍后再试」，不调用后端", async () => {
    setPinContext({ sessionId: null });
    render(
      <>
        <PinNoticeHost />
        <PinSelectionItem text="文字" />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "钉入对话记忆" }));
    expect(await screen.findByRole("status")).toHaveTextContent("会话尚未就绪，稍后再试");
    expect(backend.callCount("memory_pin_add")).toBe(0);
  });

  it("首轮临时会话号被后端拒绝（PIN_TRANSIENT）：同样提示稍后再试", async () => {
    setPinContext({ sessionId: "pending-abc" });
    render(
      <>
        <PinNoticeHost />
        <PinSelectionItem text="文字" />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "钉入对话记忆" }));
    expect(await screen.findByRole("status")).toHaveTextContent("会话尚未就绪，稍后再试");
  });

  it("整条消息菜单：「钉入整条消息」带来源消息号；「复制」写剪贴板；取不到文字时钉入不可用", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const onDone = vi.fn();
    const row = { messageIndex: 42, role: "user" as const };
    const { rerender } = render(
      <>
        <PinNoticeHost />
        <MessageMenuItems row={row} text="整条消息的可见文字" onDone={onDone} />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "钉入整条消息" }));
    await waitFor(() => expect(backend.lastCall("memory_pin_add")).toEqual({ sessionId: "s1", content: "整条消息的可见文字", origin: "message", originMessageId: "s1:42" }));
    expect(await screen.findByRole("status")).toHaveTextContent("已钉入");

    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("整条消息的可见文字"));

    rerender(
      <>
        <PinNoticeHost />
        <MessageMenuItems row={row} text={null} onDone={onDone} />
      </>,
    );
    expect(screen.getByRole("button", { name: "钉入整条消息" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "复制" })).toBeDisabled();
  });
});

describe("useSessionPinnedEntry（会话页的接入点）", () => {
  it("把当前会话号与取行文字的回调登记进上下文；换会话收起钉住页面；卸载时清掉", () => {
    const messagesRef = { current: [message("user", "第一条"), message("user", "第二条")] as Message[] };
    const { result, rerender, unmount } = renderHook(
      ({ session, isNew }: { session: string | null; isNew: boolean }) => useSessionPinnedEntry(session, isNew, messagesRef),
      { initialProps: { session: "s1", isNew: false } },
    );
    expect(result.current.activeSessionId).toBe("s1");
    expect(getPinContext().sessionId).toBe("s1");
    expect(getPinContext().resolveRowText?.(1)).toBe("第二条");

    act(() => result.current.openPinnedPage());
    expect(result.current.pinnedPageOpen).toBe(true);
    // 换会话：页面收起，上下文跟着换
    rerender({ session: "s2", isNew: false });
    expect(result.current.pinnedPageOpen).toBe(false);
    expect(getPinContext().sessionId).toBe("s2");

    // 新会话占位号：还没有真实会话号，上下文登记为空（右键钉入提示稍后再试）
    rerender({ session: "new", isNew: true });
    expect(result.current.activeSessionId).toBeNull();
    expect(getPinContext().sessionId).toBeNull();

    act(() => result.current.openPinnedPage());
    expect(result.current.pinnedPageOpen).toBe(true);
    act(() => result.current.closePinnedPage());
    expect(result.current.pinnedPageOpen).toBe(false);

    unmount();
    expect(getPinContext().sessionId).toBeNull();
  });
});

describe("SelectionContextMenu 里的钉入落点", () => {
  let backend: MemoryBackend;
  let row: HTMLElement;
  let inner: HTMLElement;
  let plain: HTMLElement;
  const selection = { toString: () => "" };

  beforeEach(() => {
    backend = new MemoryBackend();
    install(backend);
    setPinContext({ sessionId: "s1", resolveRowText: (index) => (index === 7 ? "第七条的可见文字" : null) });
    Object.defineProperty(window, "getSelection", { value: () => selection, configurable: true });
    selection.toString = () => "";
    row = document.createElement("div");
    row.setAttribute("data-message-index", "7");
    inner = document.createElement("span");
    inner.textContent = "消息里的文字";
    row.appendChild(inner);
    plain = document.createElement("div");
    plain.textContent = "消息区以外的文字";
    document.body.append(row, plain);
  });

  afterEach(() => {
    row.remove();
    plain.remove();
    setPinContext(null);
  });

  it("选中文字右键：菜单里有「钉入对话记忆」，点击钉入选中的部分", async () => {
    selection.toString = () => "被选中的一段";
    render(<SelectionContextMenu />);
    fireEvent.contextMenu(inner, { clientX: 10, clientY: 10 });
    fireEvent.click(await screen.findByRole("button", { name: "钉入对话记忆" }));
    await waitFor(() => expect(backend.lastCall("memory_pin_add")).toEqual({ sessionId: "s1", content: "被选中的一段", origin: "selection", originMessageId: undefined }));
    expect(await screen.findByRole("status")).toHaveTextContent("已钉入");
  });

  it("没选中文字在消息上右键：「钉入整条消息」+「复制」，钉入带来源消息号", async () => {
    render(<SelectionContextMenu />);
    fireEvent.contextMenu(inner, { clientX: 10, clientY: 10 });
    expect(await screen.findByRole("button", { name: "钉入整条消息" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "钉入对话记忆" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "钉入整条消息" }));
    await waitFor(() => expect(backend.lastCall("memory_pin_add")).toEqual({ sessionId: "s1", content: "第七条的可见文字", origin: "message", originMessageId: "s1:7" }));
    expect(await screen.findByRole("status")).toHaveTextContent("已钉入");

    // 同一条消息再钉一次：按来源消息号判重，提示已在钉住内容中
    fireEvent.contextMenu(inner, { clientX: 10, clientY: 10 });
    fireEvent.click(await screen.findByRole("button", { name: "钉入整条消息" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("已在钉住内容中"));
    expect(backend.state.pins.get("s1")).toHaveLength(1);
  });

  it("消息区以外右键不拦截原生菜单（不出自绘菜单）", () => {
    render(<SelectionContextMenu />);
    fireEvent.contextMenu(plain, { clientX: 10, clientY: 10 });
    expect(screen.queryByRole("button", { name: "钉入整条消息" })).toBeNull();
    expect(screen.queryByRole("button", { name: "复制" })).toBeNull();
  });

  it("没有打开会话时，选中文字的菜单里不给「钉入对话记忆」", async () => {
    setPinContext({ sessionId: null });
    selection.toString = () => "被选中的一段";
    render(<SelectionContextMenu />);
    fireEvent.contextMenu(inner, { clientX: 10, clientY: 10 });
    await waitFor(() => expect(screen.getByRole("button", { name: /^复制（被选中的一段）/ })).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "钉入对话记忆" })).toBeNull();
  });
});
