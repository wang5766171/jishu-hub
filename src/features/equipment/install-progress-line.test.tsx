/**
 * 需求14：安装进度行组件（各安装入口共用）。
 * 守的是：无在途渲染 null；在途显示「安装中 · Ns」；后端事件到达后显示
 * 走到哪一步；等得久了（超过 30 秒）给一句说明（需求陈述 3）。
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 事件替身：handler 用 hoisted holder 持久保存（订阅是模块级一次性的）。
const captured = vi.hoisted(() => ({
  handler: null as null | ((event: { payload: { source: string; stage: string } }) => void),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(
    (_event: string, handler: (event: { payload: { source: string; stage: string } }) => void) => {
      captured.handler = handler;
      return Promise.resolve(() => {});
    },
  ),
}));

import { InstallProgressLine } from "./install-progress-line";
import { beginInstallProgress, endInstallProgress, resetInstallProgressForTest } from "./install-progress";

function emitProgress(source: string, stage: string): void {
  captured.handler?.({ payload: { source, stage } });
}

beforeEach(() => {
  resetInstallProgressForTest();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("安装进度行（需求14）", () => {
  it("没有在途安装：渲染 null，什么都没有", () => {
    const { container } = render(<InstallProgressLine ref="pi:npm:none" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("在途即显示「安装中 · Ns」（数据挂在模块级在途状态上）", async () => {
    render(<InstallProgressLine ref="pi:npm:pkg-a" />);
    beginInstallProgress("pi:npm:pkg-a");
    expect(await screen.findByText(/安装中/)).toBeInTheDocument();
    expect(screen.getByText(/· 0s/)).toBeInTheDocument();
    endInstallProgress("pi:npm:pkg-a");
    await waitFor(() => {
      expect(screen.queryByText(/安装中/)).not.toBeInTheDocument();
    });
  });

  it("后端步骤事件到达：显示走到哪一步（下载 / 试装载）", async () => {
    render(<InstallProgressLine ref="pi:npm:pkg-b" />);
    beginInstallProgress("pi:npm:pkg-b");
    emitProgress("npm:pkg-b@1.0.0", "download");
    expect(await screen.findByText(/当前：下载/)).toBeInTheDocument();
    emitProgress("npm:pkg-b@1.0.0", "probe");
    await waitFor(() => {
      expect(screen.getByText(/当前：试装载/)).toBeInTheDocument();
      expect(screen.queryByText(/当前：下载/)).not.toBeInTheDocument();
    });
  });

  it("等得久了（超过 30 秒）给一句说明，让人知道不是卡死", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["Date", "setInterval", "clearInterval"] });
    render(<InstallProgressLine ref="pi:npm:pkg-c" />);
    beginInstallProgress("pi:npm:pkg-c");
    expect(await screen.findByText(/安装中/)).toBeInTheDocument();
    expect(screen.queryByText(/不是卡死/)).not.toBeInTheDocument();
    // 半分钟内没有说明；30 秒后出现（秒数跳动由组件内的 1s interval 驱动）。
    act(() => {
      vi.advanceTimersByTime(29_000);
    });
    expect(screen.queryByText(/不是卡死/)).not.toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(screen.getByText(/不是卡死/)).toBeInTheDocument();
    expect(screen.getByText(/31s/)).toBeInTheDocument();
  });
});
