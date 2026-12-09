/**
 * 会话钉住页面（v0.10.0 需求1 §3.5 形态二，MG-13/14）：清单、手动添加、编辑、
 * 两段式移除、转为项目记忆、预算警告条。后端用 __fixtures__/memory-backend 的内存替身。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { SessionPinnedPage } from "./session-pinned-page";
import { clearAllDrafts } from "./drafts";
import { MemoryBackend, makePinnedItem } from "./__fixtures__/memory-backend";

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

function typeInto(element: HTMLElement, value: string) {
  fireEvent.change(element, { target: { value } });
}

describe("SessionPinnedPage", () => {
  let backend: MemoryBackend;
  const onBack = vi.fn();

  beforeEach(() => {
    clearAllDrafts();
    backend = new MemoryBackend();
    backend.seedPins("s1", [
      makePinnedItem("p1", { summary: "API 重试策略结论", content: "重试三次，指数退避。", origin: "selection" }),
      makePinnedItem("p2", { summary: "端口是 48080", content: "服务端口是 48080，不是 8080。", origin: "message", origin_message_id: "s1:42" }),
    ]);
    install(backend);
    onBack.mockReset();
  });

  it("渲染清单（摘要）、条数与预算行；「返回会话」是描边按钮、箭头是图标，点了回到会话；本页没有任何持久记忆", async () => {
    render(<SessionPinnedPage sessionId="s1" projectPath="/p" onBack={onBack} />);
    expect(await screen.findByRole("option", { name: /API 重试策略结论/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /端口是 48080/ })).toBeInTheDocument();
    // v0.10.1 需求1 B3-1：摘要被截断时悬浮提示给完整摘要
    expect(screen.getByRole("option", { name: /API 重试策略结论/ })).toHaveAttribute("title", "API 重试策略结论");
    expect(screen.getByTestId("pin-count")).toHaveTextContent("(2)");
    expect(screen.getByTestId("pin-budget")).toHaveTextContent("4000");
    expect(backend.lastCall("memory_pin_list")).toEqual({ sessionId: "s1" });
    expect(backend.callCount("memory_list")).toBe(0);

    // v0.10.1 需求1 A2-3：和弹窗底栏的「取消」是同一种次级按钮；箭头不再是文字里的「←」
    const back = screen.getByRole("button", { name: "返回会话" });
    expect(back).toHaveAttribute("data-variant", "outline");
    expect(back.querySelector("svg")).not.toBeNull();
    expect(back).toHaveTextContent(/^返回会话$/);
    expect(back).toHaveAttribute("title", "返回会话");

    fireEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(document.querySelector("[role='dialog']")).toBeNull();
  });

  it("英文界面下同一个按钮叫 Back to chat", async () => {
    await i18n.changeLanguage("en");
    try {
      render(<SessionPinnedPage sessionId="s1" projectPath="/p" onBack={onBack} />);
      const back = await screen.findByRole("button", { name: "Back to chat" });
      expect(back).toHaveAttribute("data-variant", "outline");
      expect(back.textContent).toBe("Back to chat");
    } finally {
      await i18n.changeLanguage("zh");
    }
  });

  // v0.10.1 评审 P2-2（D9 丙的通例：没读到 / 读不到就是不知道）：标题行里的条数在清单读到之前写的是「(0)」。
  it("清单还在读：标题里的条数写「(–)」，不写「(0)」；读到以后才是真实条数", async () => {
    let release!: () => void;
    const base = invokeMock.getMockImplementation()!;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      const result = await base(command, args);
      if (command === "memory_pin_list") await gate;
      return result;
    });
    render(<SessionPinnedPage sessionId="s1" projectPath="/p" onBack={onBack} />);
    expect(screen.getByTestId("pin-count")).toHaveTextContent("(–)");
    expect(screen.getByTestId("pin-count")).not.toHaveTextContent("(0)");
    release();
    await waitFor(() => expect(screen.getByTestId("pin-count")).toHaveTextContent("(2)"));
  });

  it("清单读失败：条数写「(–)」，列表区不写空态说明；说出原因并给「重试」，点了重新读", async () => {
    let failing = true;
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      const result = await base(command, args);
      if (command === "memory_pin_list" && failing) throw new Error("钉住清单读不出来");
      return result;
    });
    render(<SessionPinnedPage sessionId="s1" projectPath="/p" onBack={onBack} />);
    const retry = await screen.findByRole("button", { name: "重试" });
    expect(screen.getByTestId("pin-count"), "读失败也是「不知道」").toHaveTextContent("(–)");
    expect(screen.getByRole("alert")).toHaveTextContent("读取失败：钉住清单读不出来");
    // 读不到清单不等于一条都没钉住：列表区不写空态说明
    expect(screen.queryByText("在对话里选中重要内容后右键钉入，或点「＋手动添加」")).toBeNull();

    failing = false;
    const callsBefore = backend.callCount("memory_pin_list");
    fireEvent.click(retry);
    await waitFor(() => expect(backend.callCount("memory_pin_list")).toBeGreaterThan(callsBefore));
    await waitFor(() => expect(screen.getByTestId("pin-count")).toHaveTextContent("(2)"));
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(await screen.findByRole("option", { name: /API 重试策略结论/ })).toBeInTheDocument();
  });

  it("没有钉住内容时给空态说明", async () => {
    backend.seedPins("s1", []);
    render(<SessionPinnedPage sessionId="s1" projectPath="/p" onBack={onBack} />);
    expect(await screen.findByText("在对话里选中重要内容后右键钉入，或点「＋手动添加」")).toBeInTheDocument();
  });

  it("手动添加：保存后 memory_pin_add（origin = manual），清单与条数即时更新", async () => {
    render(<SessionPinnedPage sessionId="s1" projectPath="/p" onBack={onBack} />);
    await screen.findByRole("option", { name: /API 重试策略结论/ });

    fireEvent.click(screen.getByRole("button", { name: "＋手动添加" }));
    expect(screen.getByRole("option", { name: "新建钉住内容" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();

    typeInto(screen.getByLabelText("摘要"), "上线检查清单");
    typeInto(screen.getByLabelText("内容"), "上线前跑一遍回归。");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(backend.lastCall("memory_pin_add")).toEqual({ sessionId: "s1", summary: "上线检查清单", content: "上线前跑一遍回归。", origin: "manual" }),
    );
    expect(await screen.findByRole("option", { name: /上线检查清单/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("pin-count")).toHaveTextContent("(3)");
    expect(screen.getByTestId("pin-notice")).toHaveTextContent("已钉入");
  });

  it("编辑一条：保存后 memory_pin_update 只带改动的字段", async () => {
    render(<SessionPinnedPage sessionId="s1" projectPath="/p" onBack={onBack} />);
    fireEvent.click(await screen.findByRole("option", { name: /端口是 48080/ }));
    const content = await screen.findByLabelText("内容");
    expect(content).toHaveValue("服务端口是 48080，不是 8080。");
    typeInto(screen.getByLabelText("摘要"), "端口纠正");
    typeInto(content, "服务端口是 48080。");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(backend.lastCall("memory_pin_update")).toEqual({ sessionId: "s1", id: "p2", summary: "端口纠正", content: "服务端口是 48080。" }),
    );
    expect(await screen.findByRole("option", { name: /端口纠正/ })).toBeInTheDocument();
    // 元信息：钉入时间与来源
    expect(document.body.textContent).toContain("来自整条消息");
    expect(document.body.textContent).toContain("来自第 42 条消息");
  });

  it("Ctrl+S 保存", async () => {
    render(<SessionPinnedPage sessionId="s1" projectPath="/p" onBack={onBack} />);
    fireEvent.click(await screen.findByRole("option", { name: /API 重试策略结论/ }));
    const content = await screen.findByLabelText("内容");
    typeInto(content, "重试三次。");
    fireEvent.keyDown(content, { key: "s", ctrlKey: true });
    await waitFor(() => expect(backend.lastCall("memory_pin_update")).toMatchObject({ sessionId: "s1", id: "p1", content: "重试三次。" }));
  });

  it("移除是两段式：第二次点击才调用 memory_pin_remove，条目消失", async () => {
    render(<SessionPinnedPage sessionId="s1" projectPath="/p" onBack={onBack} />);
    fireEvent.click(await screen.findByRole("option", { name: /API 重试策略结论/ }));
    await screen.findByLabelText("内容");

    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    expect(backend.callCount("memory_pin_remove")).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "再点一次确认移除" }));
    await waitFor(() => expect(backend.lastCall("memory_pin_remove")).toEqual({ sessionId: "s1", id: "p1" }));
    await waitFor(() => expect(screen.queryByRole("option", { name: /API 重试策略结论/ })).toBeNull());
    expect(screen.getByTestId("pin-count")).toHaveTextContent("(1)");
    expect(screen.getByTestId("pin-notice")).toHaveTextContent("已移除");
    expect(document.querySelector("[role='dialog']")).toBeNull();
  });

  it("转为项目记忆是两段式：调用 memory_pin_to_project，钉住条目移除，提示带新文件名", async () => {
    render(<SessionPinnedPage sessionId="s1" projectPath="/p" onBack={onBack} />);
    fireEvent.click(await screen.findByRole("option", { name: /API 重试策略结论/ }));
    await screen.findByLabelText("内容");

    fireEvent.click(screen.getByRole("button", { name: "转为项目记忆" }));
    expect(backend.callCount("memory_pin_to_project")).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "再点一次确认转入" }));
    await waitFor(() => expect(backend.lastCall("memory_pin_to_project")).toEqual({ sessionId: "s1", id: "p1", projectPath: "/p" }));
    await waitFor(() => expect(screen.queryByRole("option", { name: /API 重试策略结论/ })).toBeNull());
    expect(screen.getByTestId("pin-notice")).toHaveTextContent("已转为项目记忆「API 重试策略结论.md」");
    // 落在项目层
    expect(backend.state.topics.has(`project|/p|API 重试策略结论.md`)).toBe(true);
  });

  it("没有项目时「转为项目记忆」不可用", async () => {
    render(<SessionPinnedPage sessionId="s1" projectPath={null} onBack={onBack} />);
    fireEvent.click(await screen.findByRole("option", { name: /端口是 48080/ }));
    await screen.findByLabelText("内容");
    expect(screen.getByRole("button", { name: "转为项目记忆" })).toBeDisabled();
  });

  it("超预算：页面内黄色警告条，不阻止钉入", async () => {
    backend.seedPins("s1", [makePinnedItem("big", { content: "大".repeat(4500) })]);
    render(<SessionPinnedPage sessionId="s1" projectPath="/p" onBack={onBack} />);
    expect(await screen.findByTestId("pin-over-budget")).toHaveTextContent("钉住内容较多，会占用每次对话的可用篇幅");
    expect(screen.getByRole("button", { name: "＋手动添加" })).toBeEnabled();
    expect(document.querySelector("[role='dialog']")).toBeNull();
  });

  it("单条超限：保存后编辑区上方出警告条，建议拆分", async () => {
    render(<SessionPinnedPage sessionId="s1" projectPath="/p" onBack={onBack} />);
    await screen.findByRole("option", { name: /API 重试策略结论/ });
    fireEvent.click(screen.getByRole("button", { name: "＋手动添加" }));
    typeInto(screen.getByLabelText("内容"), "长".repeat(8100));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByTestId("pin-single-over-limit")).toHaveTextContent("建议拆成几条分别钉住");
  });

  it("重复内容被拒：显示原因，不崩溃", async () => {
    render(<SessionPinnedPage sessionId="s1" projectPath="/p" onBack={onBack} />);
    await screen.findByRole("option", { name: /API 重试策略结论/ });
    fireEvent.click(screen.getByRole("button", { name: "＋手动添加" }));
    typeInto(screen.getByLabelText("内容"), "重试三次，指数退避。");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("已有内容相同的钉住内容")).toBeInTheDocument();
    expect(backend.state.pins.get("s1")).toHaveLength(2);
  });
});
