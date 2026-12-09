/**
 * 个性化指令页（v0.10.0 需求1，MG-6）：页面内编辑 → 保存；总开关；历史与回滚；
 * 未保存离开提示与草稿恢复。后端用 __fixtures__/memory-backend 的内存替身，走真实语义。
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryInstructionPage } from "@/pages/memory-instruction-page";
import { clearAllDrafts } from "./drafts";
import { MemoryBackend, makeInstruction } from "./__fixtures__/memory-backend";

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

describe("MemoryInstructionPage", () => {
  let backend: MemoryBackend;

  beforeEach(() => {
    clearAllDrafts();
    backend = new MemoryBackend();
    backend.state.instruction = makeInstruction("回答用简体中文。", []);
    install(backend);
  });

  it("渲染已保存的指令；改动后「保存」变为可用并有未保存提示，保存把正文交给后端", async () => {
    render(<MemoryInstructionPage />);
    const editor = await screen.findByLabelText("个性化指令正文");
    expect(editor).toHaveValue("回答用简体中文。");
    const save = screen.getByRole("button", { name: "保存" });
    expect(save).toBeDisabled();
    expect(screen.queryByText("有未保存的修改")).toBeNull();

    typeInto(editor, "回答用简体中文。\n不要用 TODO 注释占位。");
    expect(screen.getByText("有未保存的修改")).toBeInTheDocument();
    expect(screen.getByTestId("memory-instruction-unsaved")).toBeInTheDocument();
    expect(save).toBeEnabled();

    fireEvent.click(save);
    await waitFor(() => expect(backend.lastCall("memory_instruction_save")).toEqual({ content: "回答用简体中文。\n不要用 TODO 注释占位。" }));
    await waitFor(() => expect(screen.queryByText("有未保存的修改")).toBeNull());
    expect(await screen.findByText("已保存，下次对话起生效")).toBeInTheDocument();
    expect(backend.state.instruction.content).toBe("回答用简体中文。\n不要用 TODO 注释占位。");
  });

  it("Ctrl+S 同样保存", async () => {
    render(<MemoryInstructionPage />);
    const editor = await screen.findByLabelText("个性化指令正文");
    typeInto(editor, "新指令");
    fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
    await waitFor(() => expect(backend.lastCall("memory_instruction_save")).toEqual({ content: "新指令" }));
  });

  it("总开关把 instructions_enabled 写进机制设置", async () => {
    render(<MemoryInstructionPage />);
    const toggle = await screen.findByRole("switch", { name: "总开关" });
    expect(toggle).toHaveAttribute("data-state", "checked");
    expect(screen.getByText("关闭后 AI 不再遵守以下规则")).toBeInTheDocument();

    fireEvent.click(toggle);
    await waitFor(() => {
      const args = backend.lastCall("memory_settings_set");
      expect(args?.settings).toMatchObject({ instructions_enabled: false, inject_mode: "threshold", inject_threshold_percent: 50 });
    });
    await waitFor(() => expect(toggle).toHaveAttribute("data-state", "unchecked"));
    expect(screen.getByTestId("memory-instruction-info")).toHaveTextContent("总开关已关闭");
  });

  it("后端拒绝时开关退回原位并显示原因", async () => {
    backend.overrides.memory_settings_set = () => {
      throw new Error("写入失败");
    };
    render(<MemoryInstructionPage />);
    const toggle = await screen.findByRole("switch", { name: "总开关" });
    fireEvent.click(toggle);
    expect(await screen.findByText("写入失败")).toBeInTheDocument();
    await waitFor(() => expect(toggle).toHaveAttribute("data-state", "checked"));
  });

  it("历史面板列出旧版本；回滚是两段式，确认后调用回滚命令", async () => {
    backend.state.instruction = makeInstruction("第三版", [
      { saved_at: 3, content: "第二版", chars: 3 },
      { saved_at: 2, content: "第一版", chars: 3 },
    ]);
    render(<MemoryInstructionPage />);
    await screen.findByLabelText("个性化指令正文");
    expect(screen.queryByTestId("memory-history-panel")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "历史" }));
    const panel = await screen.findByTestId("memory-history-panel");
    expect(panel).toHaveTextContent("第二版");
    expect(panel).toHaveTextContent("第一版");
    const firstVersion = panel.querySelector<HTMLElement>("[data-memory-history='0']");
    if (!firstVersion) throw new Error("历史面板里没有第一版");

    fireEvent.click(within(firstVersion).getByRole("button", { name: "回滚" }));
    expect(backend.callCount("memory_instruction_restore")).toBe(0);
    fireEvent.click(within(firstVersion).getByRole("button", { name: "再点一次确认回滚" }));
    await waitFor(() => expect(backend.lastCall("memory_instruction_restore")).toEqual({ index: 0 }));
    expect(await screen.findByLabelText("个性化指令正文")).toHaveValue("第二版");
    expect(await screen.findByText("已回滚")).toBeInTheDocument();
  });

  it("有未保存的修改时回滚不可用", async () => {
    backend.state.instruction = makeInstruction("当前版", [{ saved_at: 1, content: "旧版", chars: 2 }]);
    render(<MemoryInstructionPage />);
    const editor = await screen.findByLabelText("个性化指令正文");
    typeInto(editor, "没保存的修改");
    fireEvent.click(screen.getByRole("button", { name: "历史" }));
    expect(await screen.findByRole("button", { name: "回滚" })).toBeDisabled();
    expect(screen.getByText("有未保存的修改：先保存或放弃，才能回滚")).toBeInTheDocument();
  });

  // v0.10.1 评审 P1：验收口径「所有浮层与表单 Esc 可关」。「历史」是折叠面板当浮层用的，原来只有再点一次按钮才关。
  it("「历史」面板按 Esc 关；关了以后再点「历史」还能打开", async () => {
    backend.state.instruction = makeInstruction("当前版", [{ saved_at: 1, content: "旧版", chars: 2 }]);
    render(<MemoryInstructionPage />);
    await screen.findByLabelText("个性化指令正文");
    fireEvent.click(screen.getByRole("button", { name: "历史" }));
    const panel = await screen.findByTestId("memory-history-panel");
    expect(panel).toHaveTextContent("旧版");

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("memory-history-panel")).toBeNull());

    // 关了之后该回来的状态回来：触发钮的展开态跟着收，再点一次照旧能开
    expect(screen.getByRole("button", { name: "历史" })).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(screen.getByRole("button", { name: "历史" }));
    expect(await screen.findByTestId("memory-history-panel")).toHaveTextContent("旧版");
  });

  it("焦点在历史面板里时按 Esc：面板关，焦点回到「历史」钮（不掉到页面根上）", async () => {
    backend.state.instruction = makeInstruction("当前版", [{ saved_at: 1, content: "旧版", chars: 2 }]);
    render(<MemoryInstructionPage />);
    await screen.findByLabelText("个性化指令正文");
    const trigger = screen.getByRole("button", { name: "历史" });
    fireEvent.click(trigger);
    const panel = await screen.findByTestId("memory-history-panel");
    const rollback = within(panel).getByRole("button", { name: "回滚" });
    rollback.focus();
    expect(document.activeElement).toBe(rollback);

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("memory-history-panel")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("不保存就离开：有未保存提示；回来后草稿还在并提示已恢复", async () => {
    const first = render(<MemoryInstructionPage />);
    const editor = await screen.findByLabelText("个性化指令正文");
    typeInto(editor, "没保存就走开的修改");
    expect(screen.getByText("有未保存的修改")).toBeInTheDocument();
    expect(backend.callCount("memory_instruction_save")).toBe(0);
    first.unmount();

    render(<MemoryInstructionPage />);
    expect(await screen.findByLabelText("个性化指令正文")).toHaveValue("没保存就走开的修改");
    expect(screen.getByTestId("memory-instruction-restored")).toHaveTextContent("已恢复上次未保存的修改");
    expect(screen.getByRole("button", { name: "保存" })).toBeEnabled();
  });

  it("放弃修改回到已保存的正文并清掉草稿", async () => {
    render(<MemoryInstructionPage />);
    const editor = await screen.findByLabelText("个性化指令正文");
    typeInto(editor, "临时改动");
    fireEvent.click(screen.getByRole("button", { name: "放弃修改" }));
    expect(editor).toHaveValue("回答用简体中文。");
    expect(screen.queryByText("有未保存的修改")).toBeNull();
  });

  it("空态给三个示例，点击把文字填进编辑区", async () => {
    backend.state.instruction = makeInstruction("", []);
    render(<MemoryInstructionPage />);
    const editor = await screen.findByLabelText("个性化指令正文");
    const examples = screen.getByTestId("memory-instruction-examples");
    expect(withinExamples(examples, "回答用中文")).toBeInTheDocument();
    fireEvent.click(withinExamples(examples, "回答用中文"));
    expect(editor).toHaveValue("回答用简体中文。");
    expect(screen.queryByTestId("memory-instruction-examples")).toBeNull();
  });

  it("「复制」把当前正文写进剪贴板", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<MemoryInstructionPage />);
    await screen.findByLabelText("个性化指令正文");
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("回答用简体中文。"));
    expect(await screen.findByText("已复制")).toBeInTheDocument();
  });

  it("底部信息条报字数；页面里没有任何确认弹窗", async () => {
    render(<MemoryInstructionPage />);
    await screen.findByLabelText("个性化指令正文");
    expect(screen.getByTestId("memory-instruction-info")).toHaveTextContent("当前 8 字");
    expect(document.querySelector("[role='dialog']")).toBeNull();
  });
});

function withinExamples(container: HTMLElement, name: string): HTMLElement {
  const buttons = [...container.querySelectorAll("button")];
  const hit = buttons.find((button) => button.textContent === name);
  if (!hit) throw new Error(`示例里没有「${name}」`);
  return hit;
}
