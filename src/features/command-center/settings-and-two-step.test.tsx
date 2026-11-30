/**
 * 指挥台设置（v0.10.0 需求2）：疑似卡住阈值（分钟）与并行上限的页面内校验与保存，
 * 以及两段式按钮本身。
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandCenterProvider } from "./use-command-center";
import { SettingsForm, validateSettingsInput } from "./components/settings-popover";
import { TwoStepButton, TWO_STEP_ARMED_MS } from "./components/two-step-button";
import { argsOf, installBackend } from "./__fixtures__/mock-backend";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/hooks/use-invoke", () => ({
  invokeCommand: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));

const stuck = () => screen.getByRole("spinbutton", { name: "疑似卡住阈值" });
const parallel = () => screen.getByRole("spinbutton", { name: "并行上限" });

async function openForm() {
  render(
    <CommandCenterProvider>
      <SettingsForm />
    </CommandCenterProvider>,
  );
  // 已存设置到达后填进输入框。
  await waitFor(() => expect((stuck() as HTMLInputElement).value).not.toBe(""));
  expect((parallel() as HTMLInputElement).value).not.toBe("");
}

describe("指挥台设置", () => {
  beforeEach(() => installBackend(invokeMock));

  it("按已存设置填入：秒换成分钟", async () => {
    installBackend(invokeMock, {
      settings: { stuck_threshold_secs: 1800, max_parallel_steps: 5, dispatch_timeout_secs: 300, confirm_plan: true },
    });
    await openForm();
    expect(stuck()).toHaveValue(30);
    expect(parallel()).toHaveValue(5);
  });

  it("保存：分钟换算成秒，没在这里展示的那一项（分派超时）原样带回", async () => {
    installBackend(invokeMock, {
      settings: { stuck_threshold_secs: 600, max_parallel_steps: 3, dispatch_timeout_secs: 300, confirm_plan: true },
    });
    await openForm();
    fireEvent.change(stuck(), { target: { value: "15" } });
    fireEvent.change(parallel(), { target: { value: "6" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(argsOf(invokeMock, "command_center_settings_set")).toEqual([
      {
        settings: {
          stuck_threshold_secs: 900,
          max_parallel_steps: 6,
          dispatch_timeout_secs: 300,
          confirm_plan: true,
        },
      },
    ]));
    expect(await screen.findByText("已保存")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["120", "3", "疑似卡住阈值需在 1 到 60 分钟之间"],
    ["0", "3", "疑似卡住阈值需在 1 到 60 分钟之间"],
    ["", "3", "疑似卡住阈值需在 1 到 60 分钟之间"],
    ["2.5", "3", "疑似卡住阈值需在 1 到 60 分钟之间"],
    ["10", "9", "并行上限需在 1 到 8 之间"],
    ["10", "0", "并行上限需在 1 到 8 之间"],
  ])("越界 / 非整数值（%s 分钟、并行 %s）被拒：页面内提示、不发请求", async (stuckValue, parallelValue, message) => {
    await openForm();
    fireEvent.change(stuck(), { target: { value: stuckValue } });
    fireEvent.change(parallel(), { target: { value: parallelValue } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(argsOf(invokeMock, "command_center_settings_set")).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("后端拒绝（越界被拒）：页面内提示后端的原话", async () => {
    installBackend(invokeMock);
    const impl = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
      cmd === "command_center_settings_set" ? Promise.reject("「疑似卡住」的判定时间需在 60 到 3600 秒之间") : impl(cmd, args),
    );
    await openForm();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("「疑似卡住」的判定时间需在 60 到 3600 秒之间");
  });

  it("validateSettingsInput：整数与范围", () => {
    expect(validateSettingsInput("10", "3")).toEqual({ stuckMinutes: 10, parallel: 3 });
    expect(validateSettingsInput(" 60 ", "8")).toEqual({ stuckMinutes: 60, parallel: 8 });
    expect(validateSettingsInput("61", "3")).toEqual({ stuckMinutes: null, parallel: 3 });
    expect(validateSettingsInput("10", "1.5")).toEqual({ stuckMinutes: 10, parallel: null });
    expect(validateSettingsInput("-1", "abc")).toEqual({ stuckMinutes: null, parallel: null });
  });
});

describe("两段式按钮", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("第一次点击只进入待确认态，第二次才执行；约 4 秒后自动退回", async () => {
    vi.useFakeTimers();
    const onConfirm = vi.fn();
    render(<TwoStepButton label="取消任务" onConfirm={onConfirm} />);
    const button = screen.getByRole("button", { name: "取消任务" });

    fireEvent.click(button);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "取消任务" })).toBeNull();
    expect(screen.getByRole("button", { name: "再点一次确认" })).toBeInTheDocument();

    // 超时自动退回。
    await act(async () => {
      vi.advanceTimersByTime(TWO_STEP_ARMED_MS + 100);
    });
    expect(screen.getByRole("button", { name: "取消任务" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "取消任务" }));
    fireEvent.click(screen.getByRole("button", { name: "再点一次确认" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    // 执行后退回原样。
    expect(screen.getByRole("button", { name: "取消任务" })).toBeInTheDocument();
  });

  it("变成不可用时待确认态退回", async () => {
    vi.useFakeTimers();
    const onConfirm = vi.fn();
    const { rerender } = render(<TwoStepButton label="跳过" onConfirm={onConfirm} />);
    fireEvent.click(screen.getByRole("button", { name: "跳过" }));
    expect(screen.getByRole("button", { name: "再点一次确认" })).toBeInTheDocument();

    rerender(<TwoStepButton label="跳过" onConfirm={onConfirm} disabled />);
    expect(screen.getByRole("button", { name: "跳过" })).toBeDisabled();
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

describe("设置里的「建任务后先确认分派方案」开关（v0.10.0 评审 R1）", () => {
  beforeEach(() => installBackend(invokeMock));

  const confirmSwitch = () => screen.getByRole("switch", { name: "建任务后先确认分派方案" });

  it("缺省开着；关掉后保存写入 confirm_plan:false（其余设置不变）", async () => {
    await openForm();
    expect(confirmSwitch()).toHaveAttribute("aria-checked", "true");

    fireEvent.click(confirmSwitch());
    expect(confirmSwitch()).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(argsOf(invokeMock, "command_center_settings_set")).toEqual([
        { settings: { stuck_threshold_secs: 600, max_parallel_steps: 3, dispatch_timeout_secs: 600, confirm_plan: false } },
      ]),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("已经是关的：开关反映已存的设置，保存写回 true", async () => {
    installBackend(invokeMock, {
      settings: { stuck_threshold_secs: 600, max_parallel_steps: 3, dispatch_timeout_secs: 600, confirm_plan: false },
    });
    await openForm();
    expect(confirmSwitch()).toHaveAttribute("aria-checked", "false");
    fireEvent.click(confirmSwitch());
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(argsOf(invokeMock, "command_center_settings_set")).toEqual([
        { settings: { stuck_threshold_secs: 600, max_parallel_steps: 3, dispatch_timeout_secs: 600, confirm_plan: true } },
      ]),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  it("旧档案里没有 confirm_plan：按默认开显示", async () => {
    installBackend(invokeMock);
    const impl = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "command_center_settings_get") {
        return Promise.resolve({ stuck_threshold_secs: 600, max_parallel_steps: 3, dispatch_timeout_secs: 600 });
      }
      return impl(cmd, args);
    });
    await openForm();
    expect(confirmSwitch()).toHaveAttribute("aria-checked", "true");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});
