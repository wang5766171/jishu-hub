/**
 * v0.10.0 需求7 单测：首次关闭弹窗 + 设置项。
 * 用户原话：「首次关闭，支持最小化到托盘，默认支持记住此操作，可以取消勾选，设置中支持调整此设置」
 * 退出保护——用户原话：「另外在退出的时候判断当前有没有正在执行的任务，如果有的话弹窗提醒」
 * 对应用例 tests/06-测试清单.md CU-12（首次关闭与设置）、CU-13（退出保护弹窗）。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

/** 事件名 → 处理函数（两个事件各一个）。 */
const handlers = new Map<string, Handler>();
const emit = async (name: string, payload: unknown) => {
  await act(async () => {
    handlers.get(name)?.({ payload });
  });
};
const emitClose = (payload: unknown) => emit("close-requested", payload);
const callsOf = (cmd: string) => invokeCommand.mock.calls.filter(([c]) => c === cmd).map(([, args]) => args);

beforeEach(() => {
  invokeCommand.mockReset();
  handlers.clear();
  listenMock.mockReset();
  listenMock.mockImplementation(async (event: string, fn: Handler) => {
    handlers.set(event, fn);
    return () => {};
  });
});
afterEach(() => cleanup());

describe("首次关闭弹窗（需求7）", () => {
  it("CU-12a 收到关闭请求 → 弹窗、「记住我的选择」默认勾上；点「最小化到托盘」→ 记住并托盘，弹窗关", async () => {
    render(<WindowLifecycleGuard />);
    await waitFor(() => expect(handlers.has("close-requested")).toBe(true));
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
    await waitFor(() => expect(handlers.has("close-requested")).toBe(true));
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
    await waitFor(() => expect(handlers.has("close-requested")).toBe(true));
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
    await waitFor(() => expect(handlers.has("close-requested")).toBe(true));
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
    // 「窗口」是外观页里的二级标题：h3、16 像素、加粗（和「系统配色」「我的配色」同一个件）
    expect(screen.getByRole("heading", { level: 3, name: "窗口" })).toHaveClass("text-base", "font-semibold");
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

  it("读回来之前不画三个没选中的单选钮；读失败了才画出来并写明原因（v0.10.1 需求1 A2-3）", async () => {
    let release!: (value: string) => void;
    invokeCommand.mockImplementation((cmd: string) =>
      cmd === "window_close_behavior_get" ? new Promise<string>((resolve) => { release = resolve; }) : Promise.resolve(null),
    );
    const first = render(<CloseBehaviorSetting />);
    // 后端还没回：标题和说明在，单选钮不画——画了就是「三个都没选中」，看着像没设置过
    expect(screen.getByRole("heading", { level: 3, name: "窗口" })).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(document.querySelector("[data-close-behavior-loading]")).not.toBeNull();
    await act(async () => {
      release("tray");
    });
    expect(await screen.findByRole("radio", { name: "最小化到托盘" })).toHaveProperty("checked", true);
    expect(document.querySelector("[data-close-behavior-loading]")).toBeNull();
    first.unmount();

    invokeCommand.mockImplementation((cmd: string) =>
      cmd === "window_close_behavior_get" ? Promise.reject(new Error("设置文件读不出来")) : Promise.resolve(null),
    );
    render(<CloseBehaviorSetting />);
    expect(await screen.findByText("设置文件读不出来")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "每次问我" })).toBeTruthy();
  });
});

describe("退出保护弹窗（需求7）", () => {
  const ITEMS = [
    { kind: "task", title: "重构登录", detail: "步骤 1 梳理现状 · D:/repo" },
    { kind: "session", title: "20251202", detail: "Claude Code · hub" },
  ];

  it("CU-13a 有在跑的 → 弹窗列出清单；点「仍然退出」→ 带令牌确认，弹窗关", async () => {
    render(<WindowLifecycleGuard />);
    await waitFor(() => expect(handlers.has("quit-confirm-requested")).toBe(true));
    await emit("quit-confirm-requested", { token: "tok-1", items: ITEMS });
    expect(await screen.findByText("还有任务在执行，确定要退出吗？")).toBeTruthy();
    const list = screen.getByText("还有任务在执行，确定要退出吗？").closest('[role="dialog"]') as HTMLElement;
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(list.textContent).toContain("重构登录");
    expect(list.textContent).toContain("Claude Code · hub");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "仍然退出" }));
    });
    await waitFor(() => expect(screen.queryByText("还有任务在执行，确定要退出吗？")).toBeNull());
    expect(callsOf("confirm_quit")).toEqual([{ token: "tok-1" }]);
  });

  it("CU-13b 点「继续等待」→ 这次退出作废（带令牌）", async () => {
    render(<WindowLifecycleGuard />);
    await waitFor(() => expect(handlers.has("quit-confirm-requested")).toBe(true));
    await emit("quit-confirm-requested", { token: "tok-2", items: ITEMS });
    await screen.findByText("还有任务在执行，确定要退出吗？");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "继续等待" }));
    });
    await waitFor(() => expect(screen.queryByText("还有任务在执行，确定要退出吗？")).toBeNull());
    expect(callsOf("cancel_quit")).toEqual([{ token: "tok-2" }]);
    expect(callsOf("confirm_quit")).toHaveLength(0);
  });

  it("CU-13c 令牌失效（后端报错）→ 弹窗不关，错误显示在弹窗里", async () => {
    invokeCommand.mockImplementation(async (cmd: string) => {
      if (cmd === "confirm_quit") throw new Error("这次退出请求已经失效，请重新操作");
      return null;
    });
    render(<WindowLifecycleGuard />);
    await waitFor(() => expect(handlers.has("quit-confirm-requested")).toBe(true));
    await emit("quit-confirm-requested", { token: "tok-3", items: ITEMS });
    await screen.findByText("还有任务在执行，确定要退出吗？");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "仍然退出" }));
    });
    expect(await screen.findByText("这次退出请求已经失效，请重新操作")).toBeTruthy();
    expect(screen.getByText("还有任务在执行，确定要退出吗？")).toBeTruthy();
  });

  it("一页纸批注第 7 条：任务步骤下次启动会自动接着跑时，弹窗不说「不会自动接着跑」；后端没说会接着跑时还是原句", async () => {
    render(<WindowLifecycleGuard />);
    await waitFor(() => expect(handlers.has("quit-confirm-requested")).toBe(true));
    await emit("quit-confirm-requested", { token: "tok-4", items: ITEMS, stepsAutoResume: true });
    await screen.findByText("还有任务在执行，确定要退出吗？");
    const dialog = screen.getByText("还有任务在执行，确定要退出吗？").closest('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("下次启动会自动接着跑");
    expect(dialog.textContent).not.toContain("不会自动接着跑");
    // 老后端 / 开关关着：没带这个字段 → 原句。
    await emit("quit-confirm-requested", { token: "tok-5", items: ITEMS });
    await waitFor(() => expect(screen.getByText("还有任务在执行，确定要退出吗？")).toBeTruthy());
    const plain = screen.getByText("还有任务在执行，确定要退出吗？").closest('[role="dialog"]') as HTMLElement;
    expect(plain.textContent).toContain("下次启动不会自动接着跑");
    expect(plain.textContent).not.toContain("会自动接着跑（");
  });
});
