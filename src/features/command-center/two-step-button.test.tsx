/**
 * 两段式按钮（第一次点击只进入待确认态，第二次才执行）。
 *
 * 这个文件原先还测指挥台设置浮层（疑似卡住阈值 / 并行上限）。v0.10.0 一页纸批注第 5 条起设置
 * 搬到了插件中心「任务指挥台」卡的配置面，浮层和它的两条命令一起删了；那部分用例随之删掉，
 * 配置怎么读写的用例在 Rust `command_center/settings.rs` 末尾。
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TwoStepButton, TWO_STEP_ARMED_MS } from "./components/two-step-button";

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
