/**
 * v0.10.0 需求8 装包后反馈（智能体引擎更新横幅）。对应 docs/v0.10.0/需求8-合并pi上游v1.7.0/tests/06-测试清单.md §四 CG-5 / CG-6 / CG-7。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentRuntimeBanner } from "./agent-runtime-banner";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    // 只认本用例用到的插值：{{expected}} / {{error}}。
    t: (key: string, opts?: Record<string, string>) =>
      opts?.error !== undefined
        ? `${key}:{error=${opts.error}}`
        : opts?.expected !== undefined
          ? `${key}:{expected=${opts.expected}}`
          : key,
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));

const MISMATCH = {
  state: "mismatch",
  recorded: "1.5.0-15",
  expected: "1.7.0-15",
  last_error: null,
};

describe("需求8 装包后反馈：智能体引擎更新横幅写明失败原因", () => {
  beforeEach(() => {
    invokeCommand.mockReset();
  });

  afterEach(() => {
    vi.clearAllTimers();
  });

  it("CG-5 「一键更新」被拒：横幅写明原因，按钮恢复可点", async () => {
    invokeCommand.mockImplementation((command: string) =>
      command === "agent_runtime_status"
        ? Promise.resolve(MISMATCH)
        : Promise.reject("有 2 个智能体会话正在运行，更新会打断它们"),
    );
    render(<AgentRuntimeBanner />);
    const bannerText = await screen.findByText(/agentRuntime\.bannerText/);
    expect(bannerText).toBeTruthy();
    expect(screen.queryByText(/agentRuntime\.installFailed/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "agentRuntime.updateNow" }));

    await waitFor(() =>
      expect(
        screen.getByText(/agentRuntime\.installFailed:\{error=有 2 个智能体会话正在运行/),
      ).toBeTruthy(),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "agentRuntime.updateNow" })).toBeTruthy(),
    );
    expect(invokeCommand).toHaveBeenCalledWith("agent_runtime_init");
  });

  it("CG-6 自动更新没成功：状态里的 last_error 直接显示在横幅上", async () => {
    invokeCommand.mockImplementation((command: string) =>
      command === "agent_runtime_status"
        ? Promise.resolve({ ...MISMATCH, last_error: "disk full" })
        : Promise.resolve("installed"),
    );
    render(<AgentRuntimeBanner />);
    await screen.findByText(/agentRuntime\.bannerText/);
    expect(screen.getByText(/agentRuntime\.installFailed:\{error=disk full/)).toBeTruthy();
  });

  it("CG-7 更新成功：先显示「已更新」，随后横幅消失", async () => {
    invokeCommand.mockImplementation((command: string) =>
      command === "agent_runtime_status"
        ? Promise.resolve(MISMATCH)
        : Promise.resolve("installed"),
    );
    render(<AgentRuntimeBanner />);
    await screen.findByText(/agentRuntime\.bannerText/);

    fireEvent.click(screen.getByRole("button", { name: "agentRuntime.updateNow" }));

    // 点完之后的那次状态查询报 ready。
    invokeCommand.mockImplementation((command: string) =>
      command === "agent_runtime_status"
        ? Promise.resolve({ ...MISMATCH, state: "ready", last_error: null })
        : Promise.resolve("installed"),
    );
    await waitFor(() =>
      expect(screen.getByText(/agentRuntime\.updatedToast/)).toBeTruthy(),
    );
    await waitFor(
      () => expect(screen.queryByText(/agentRuntime\.updatedToast/)).toBeNull(),
      { timeout: 6000 },
    );
  });
});
