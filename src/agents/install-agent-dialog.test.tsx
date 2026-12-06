/**
 * 安装智能体弹窗的两个收尾按钮（v0.10.1 需求1 A2-3）：随应用自动安装的那一种只有「关闭」，
 * 要自己装的那一种有「取消」——都是描边的次级按钮；点了只关弹窗，不发安装。
 * 这台机器上智能体全都装了，真实界面上弹不出这个窗，所以它的样子由这里守。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InstallAgentDialog } from "./InstallAgentDialog";
import type { AgentStatus } from "./types";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

/** 只填这个弹窗读的字段（够画出两种形态）。 */
const agent = (over: Partial<AgentStatus>): AgentStatus =>
  ({
    id: "agent-x",
    display_name: "某个智能体",
    icon: "",
    logo_path: null,
    install_hint: "npm i -g something",
    native_install_command: null,
    install_package_manager: null,
    auto_installed: false,
    health: { installed: false, version: null, error: null },
    ...over,
  }) as AgentStatus;

describe("InstallAgentDialog：收尾按钮是描边的次级按钮", () => {
  beforeEach(() => {
    invokeCommand.mockReset();
    invokeCommand.mockImplementation((cmd: string) => {
      if (cmd === "check_environment") return Promise.resolve({ node_installed: true, node_version: "v22.0.0" });
      if (cmd === "check_prerequisite") return Promise.resolve(true);
      return Promise.resolve({});
    });
  });

  it("随应用自动安装的那一种：只有「关闭」，描边；点了关弹窗", async () => {
    const onOpenChange = vi.fn();
    render(<InstallAgentDialog open agent={agent({ auto_installed: true })} onOpenChange={onOpenChange} onInstalled={vi.fn()} />);

    const close = await screen.findByRole("button", { name: "关闭" });
    expect(close).toHaveAttribute("data-variant", "outline");
    fireEvent.click(close);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("要自己装的那一种：「取消」描边；点了关弹窗，不发安装", async () => {
    const onOpenChange = vi.fn();
    render(<InstallAgentDialog open agent={agent({})} onOpenChange={onOpenChange} onInstalled={vi.fn()} />);

    const cancel = await screen.findByRole("button", { name: "取消" });
    expect(cancel).toHaveAttribute("data-variant", "outline");
    expect(cancel).toBeEnabled();
    fireEvent.click(cancel);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    const commands = invokeCommand.mock.calls.map((call) => call[0]);
    expect(commands.every((cmd) => cmd === "check_environment" || cmd === "check_prerequisite")).toBe(true);
  });
});
