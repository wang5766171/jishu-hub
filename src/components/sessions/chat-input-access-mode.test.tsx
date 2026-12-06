/**
 * 输入框上的访问权限入口（v0.10.0 D5）：真实模式读到之前入口禁用、不开菜单，显示中性的
 * 「读取中…」；读失败显示「未知」但照常可开菜单；读到后显示真实模式。
 * 任何状态下入口都不显示「完全访问」这个占位值。
 */
import type { ComponentProps } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatInput } from "./chat-input";

const invokeCommand = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand,
}));

vi.mock("@/hooks/use-stream-store", () => ({
  streamStore: {
    start: vi.fn(),
    alias: vi.fn(),
    getState: vi.fn(),
    drop: vi.fn(),
  },
  useIsSessionStreaming: () => false,
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

const OPTIONS = [
  { value: "full", label: "完全访问", description: "所有工具直接执行，无需确认" },
  { value: "full-approve", label: "变更前审批", description: "写文件、执行命令等每次都需确认" },
  { value: "readonly", label: "只读模式", description: "仅允许读取和搜索，禁止写入" },
];

type Props = ComponentProps<typeof ChatInput>;

/** 挂一个可切换的入口；入口按 title 找（它的可访问名随显示的文字变）。 */
function mount(props: Partial<Props> = {}) {
  const onAccessModeChange = vi.fn();
  const utils = render(
    <ChatInput
      sessionId="session-1"
      projectPath="D:\\project"
      agentId="jishu-self"
      accessModeLabel="变更前审批"
      accessModeTitle="访问权限"
      accessModeReadOnly={false}
      accessModeOptions={OPTIONS}
      accessModeValue="full-approve"
      accessModeStatus="ready"
      onAccessModeChange={onAccessModeChange}
      {...props}
    />,
  );
  const trigger = () => screen.getByTitle("访问权限");
  /** 菜单里的某个选项（按它的说明文字找，不会和入口本身混淆）。 */
  const option = (description: string) => screen.getByText(description).closest("button") as HTMLButtonElement;
  return { ...utils, trigger, option, onAccessModeChange };
}

describe("访问权限入口（D5）", () => {
  beforeEach(() => {
    invokeCommand.mockReset();
    invokeCommand.mockResolvedValue(null);
  });

  it("读取中：显示「读取中…」、入口禁用、点了也不开菜单；页面上没有「完全访问」", async () => {
    const { trigger, option } = mount({ accessModeLabel: "读取中…", accessModeValue: undefined, accessModeStatus: "loading" });
    const button = trigger();
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveTextContent("读取中…");

    fireEvent.click(button);
    expect(screen.queryByText("写文件、执行命令等每次都需确认")).toBeNull();
    expect(screen.queryByText("仅允许读取和搜索，禁止写入")).toBeNull();
    // 「完全访问」既不在入口上，也不在（没打开的）菜单里。
    expect(document.body.textContent).not.toContain("完全访问");
    expect(option).toThrow();
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("读失败：显示「未知」、入口可用，点开菜单仍能选", async () => {
    const { trigger, option, onAccessModeChange } = mount({ accessModeLabel: "未知", accessModeValue: undefined, accessModeStatus: "error" });
    const button = trigger();
    expect(button).not.toBeDisabled();
    expect(button).toHaveTextContent("未知");
    expect(button).toHaveAttribute("data-access-mode-status", "error");
    expect(document.body.textContent).not.toContain("完全访问");

    fireEvent.click(button);
    fireEvent.click(option("仅允许读取和搜索，禁止写入"));
    expect(onAccessModeChange).toHaveBeenCalledWith("readonly");
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("读到之后：显示真实模式，菜单里勾的是它", async () => {
    const { trigger, option } = mount();
    const button = trigger();
    expect(button).not.toBeDisabled();
    expect(button).toHaveTextContent("变更前审批");
    expect(button).toHaveAttribute("data-access-mode-status", "ready");

    fireEvent.click(button);
    // 当前档高亮（bg-active）；别的档不高亮。
    expect(option("写文件、执行命令等每次都需确认").className).toContain("bg-active");
    expect(option("仅允许读取和搜索，禁止写入").className).not.toContain("bg-active");
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("没有要显示的文字时不渲染入口", async () => {
    mount({ accessModeLabel: undefined });
    expect(screen.queryByTitle("访问权限")).toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("只读入口（智能体不支持切换）点了不开菜单", async () => {
    const { trigger } = mount({ accessModeReadOnly: true });
    fireEvent.click(trigger());
    expect(screen.queryByText("写文件、执行命令等每次都需确认")).toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
  });

  // v0.10.1 需求1 A2-2：浮层一律 Esc 可关。走查 UI-P1-5：这两个菜单原来只有「点外面」一种关法。
  it("权限菜单开着时按 Esc：菜单关", async () => {
    const { trigger } = mount();
    fireEvent.click(trigger());
    expect(screen.getByText("仅允许读取和搜索，禁止写入")).toBeInTheDocument();
    // 真人是在页面里按的：从 body 上派发，事件经过 document 再到 window
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByText("仅允许读取和搜索，禁止写入")).toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("「+」菜单开着时按 Esc：菜单关", async () => {
    mount();
    fireEvent.click(screen.getByTitle("添加上下文"));
    expect(screen.getByText("输入素材")).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByText("输入素材")).toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("菜单没开着时按 Esc：不出事（输入区照常在）", async () => {
    mount();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.getByTitle("添加上下文")).toBeInTheDocument();
    await act(async () => {
      await Promise.resolve();
    });
  });
});
