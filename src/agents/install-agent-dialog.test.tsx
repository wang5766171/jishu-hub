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

/**
 * 安装方式按数据画，不按身份（v0.10.1 E4 第一节）：npm 卡问 `install_hint`，
 * 内置运行时卡问「无 install_hint 且有 native_install_command」，原生包管理器卡
 * 只在 npm 方式与原生方式并存时画。三个内置的实际数据组合互不重叠，各守一条。
 */
describe("InstallAgentDialog：安装方式按数据画（不按身份）", () => {
  beforeEach(() => {
    invokeCommand.mockReset();
    invokeCommand.mockImplementation((cmd: string) => {
      if (cmd === "check_environment") return Promise.resolve({ node_installed: true, node_version: "v22.19.0" });
      if (cmd === "check_prerequisite") return Promise.resolve(true);
      return Promise.resolve({});
    });
  });

  it("只有 install_hint：只画 npm 卡；内置运行时卡与原生包管理器卡都不画", async () => {
    render(<InstallAgentDialog open agent={agent({})} onOpenChange={vi.fn()} onInstalled={vi.fn()} />);

    await screen.findByText("通过 NPM 安装");
    expect(screen.queryByText("安装内置运行时")).toBeNull();
    expect(screen.queryByText("通过 choco 安装")).toBeNull();
  });

  it("install_hint 与原生包管理器并存：npm 卡与原生卡都画，不画内置运行时卡", async () => {
    render(
      <InstallAgentDialog
        open
        agent={agent({ native_install_command: "winget install some-agent", install_package_manager: "winget" })}
        onOpenChange={vi.fn()}
        onInstalled={vi.fn()}
      />,
    );

    await screen.findByText("通过 NPM 安装");
    expect(screen.getByText("通过 winget 安装")).toBeInTheDocument();
    expect(screen.queryByText("安装内置运行时")).toBeNull();
  });

  it("只有 native_install_command（无 install_hint）：只画内置运行时卡；npm 卡与原生卡都不画", async () => {
    render(
      <InstallAgentDialog
        open
        agent={agent({ install_hint: null, native_install_command: "jishu-hub-internal-install" })}
        onOpenChange={vi.fn()}
        onInstalled={vi.fn()}
      />,
    );

    await screen.findByText("安装内置运行时");
    expect(screen.queryByText("通过 NPM 安装")).toBeNull();
    expect(screen.queryByText("通过 choco 安装")).toBeNull();
  });

  it("内置运行时卡：整卡不出现 npm install && npm run build 这句命令（实际安装不走 npm）", async () => {
    render(
      <InstallAgentDialog
        open
        agent={agent({ install_hint: null, native_install_command: "jishu-hub-internal-install" })}
        onOpenChange={vi.fn()}
        onInstalled={vi.fn()}
      />,
    );

    await screen.findByText("安装内置运行时");
    expect(screen.queryByText("npm install && npm run build")).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("npm install && npm run build");
  });
});
