/**
 * v0.10.0 需求7 单测：首次关闭弹窗 + 设置项。
 * 用户原话：「首次关闭，支持最小化到托盘，默认支持记住此操作，可以取消勾选，设置中支持调整此设置」
 * 对应用例 tests/06-测试清单.md CU-12。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeCommand = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-invoke", () => ({ invokeCommand }));

type Handler = (event: { payload: unknown }) => void;
const listenMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => listenMock(...args),
}));

import { WindowLifecycleGuard } from "./window-lifecycle-guard";
import { CloseBehaviorSetting } from "./close-behavior-setting";

let handler: Handler | null = null;
const emitClose = async (payload: unknown) => {
  await act(async () => {
    handler?.({ payload });
  });
};
const callsOf = (cmd: string) => invokeCommand.mock.calls.filter(([c]) => c === cmd).map(([, args]) => args);

beforeEach(() => {
  invokeCommand.mockReset();
  handler = null;
  listenMock.mockReset();
  listenMock.mockImplementation(async (_event: string, fn: Handler) => {
    handler = fn;
    return () => {};
  });
});
afterEach(() => cleanup());

describe("首次关闭弹窗（需求7）", () => {
  it("CU-12a 收到关闭请求 → 弹窗、「记住我的选择」默认勾上；点「最小化到托盘」→ 记住并托盘，弹窗关", async () => {
    render(<WindowLifecycleGuard />);
    await waitFor(() => expect(handler).not.toBeNull());
    expect(screen.queryByText("要关闭 Jishu Hub 吗？")).toBeNull();
    await emitClose({ trayUnavailable: false });
    expect(await screen.findByText("要关闭 Jishu Hub 吗？")).toBeTruthy();
    expect(screen.getByLabelText("记住我的选择")).toHaveProperty("checked", true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "最小化到托盘" }));
    });
    await waitFor(() => expect(screen.queryByText("要关闭 Jishu Hub 吗？")).toBeNull());
    expect(callsOf("resolve_close_request")).toEqual([{ choice: "tray", remember: true }]);
  });

  it("CU-12b 取消勾选后选「直接退出」→ 不记住；点「取消」→ 弹窗关、什么都不发", async () => {
    render(<WindowLifecycleGuard />);
    await waitFor(() => expect(handler).not.toBeNull());
    await emitClose({ trayUnavailable: false });
    await act(async () => {
      fireEvent.click(screen.getByLabelText("记住我的选择"));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "直接退出" }));
    });
    await waitFor(() => expect(callsOf("resolve_close_request")).toEqual([{ choice: "quit", remember: false }]));

    invokeCommand.mockClear();
    await emitClose({ trayUnavailable: false });
    await screen.findByText("要关闭 Jishu Hub 吗？");
    // 再弹一次时勾选回到默认（勾上）
    expect(screen.getByLabelText("记住我的选择")).toHaveProperty("checked", true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "取消" }));
    });
    await waitFor(() => expect(screen.queryByText("要关闭 Jishu Hub 吗？")).toBeNull());
    expect(invokeCommand).not.toHaveBeenCalled();
  });

  it("CU-12c 托盘建不出来 → 托盘按钮置灰并说明原因，仍可直接退出", async () => {
    render(<WindowLifecycleGuard />);
    await waitFor(() => expect(handler).not.toBeNull());
    await emitClose({ trayUnavailable: true });
    expect(await screen.findByText(/建不出托盘图标/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "最小化到托盘" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "直接退出" })).not.toBeDisabled();
  });

  it("CU-12d 后端报错 → 弹窗不关，错误显示在弹窗里", async () => {
    invokeCommand.mockImplementation(async (cmd: string) => {
      if (cmd === "resolve_close_request") throw new Error("设置文件写入失败");
      return null;
    });
    render(<WindowLifecycleGuard />);
    await waitFor(() => expect(handler).not.toBeNull());
    await emitClose({ trayUnavailable: false });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "最小化到托盘" }));
    });
    expect(await screen.findByText("设置文件写入失败")).toBeTruthy();
    expect(screen.getByText("要关闭 Jishu Hub 吗？")).toBeTruthy();
  });
});

describe("设置项「关闭窗口时」（需求7）", () => {
  it("CU-12e 读回当前行为并选中；换一项就保存；保存失败回退并显示错误", async () => {
    invokeCommand.mockImplementation(async (cmd: string) => {
      if (cmd === "window_close_behavior_get") return "tray";
      if (cmd === "window_close_behavior_set") return "quit";
      return null;
    });
    render(<CloseBehaviorSetting />);
    expect(await screen.findByRole("radio", { name: "最小化到托盘" })).toHaveProperty("checked", true);
    expect(screen.getByRole("radio", { name: "每次问我" })).toHaveProperty("checked", false);
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "直接退出" }));
    });
    await waitFor(() => expect(screen.getByRole("radio", { name: "直接退出" })).toHaveProperty("checked", true));
    expect(callsOf("window_close_behavior_set")).toEqual([{ behavior: "quit" }]);

    cleanup();
    invokeCommand.mockImplementation(async (cmd: string) => {
      if (cmd === "window_close_behavior_get") return "ask";
      if (cmd === "window_close_behavior_set") throw new Error("设置文件写入失败");
      return null;
    });
    render(<CloseBehaviorSetting />);
    await waitFor(() => expect(screen.getByRole("radio", { name: "每次问我" })).toHaveProperty("checked", true));
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "最小化到托盘" }));
    });
    expect(await screen.findByText("设置文件写入失败")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "每次问我" })).toHaveProperty("checked", true);
  });
});
