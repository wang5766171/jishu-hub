/**
 * 「窗口」设置页（v0.10.1 需求1 E-1）：「关闭窗口时」从外观页底部提出来、和外观平级的一页。
 * 设置项自己还是那一个组件，这里看它成页以后的样子，以及「窗口」这个标题在一页里不重复出现。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { WindowPage } from "./window-page";
import { CloseBehaviorSetting } from "@/features/window-lifecycle/close-behavior-setting";
import { focusMainAction } from "@/components/skip-to-main";

const api = vi.hoisted(() => ({ getCloseBehavior: vi.fn(), setCloseBehavior: vi.fn() }));
vi.mock("@/features/window-lifecycle/api", () => api);

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  api.getCloseBehavior.mockReset().mockResolvedValue("ask");
  api.setCloseBehavior.mockReset().mockImplementation(async (next: string) => next);
});

afterEach(async () => {
  // 先卸载再换语言：不然挂着的事还在，换语言会让它们重画
  cleanup();
  await i18n.changeLanguage("zh");
});

describe("窗口页", () => {
  it("页面标题是「窗口」，下面是「关闭窗口时」三选一；「窗口」这个标题只出现一次", async () => {
    render(<WindowPage />);
    expect(screen.getByRole("heading", { level: 2, name: "窗口" })).toBeTruthy();
    expect(screen.getAllByRole("heading", { name: "窗口" })).toHaveLength(1);
    await waitFor(() => expect(screen.getAllByRole("radio")).toHaveLength(3));
    expect(screen.getByText("关闭窗口时")).toBeTruthy();
    expect(api.getCloseBehavior).toHaveBeenCalledTimes(1);
  });

  it("选一个就存一个", async () => {
    render(<WindowPage />);
    await waitFor(() => expect(screen.getAllByRole("radio")).toHaveLength(3));
    fireEvent.click(screen.getByRole("radio", { name: "最小化到托盘" }));
    await waitFor(() => expect(api.setCloseBehavior).toHaveBeenCalledWith("tray"));
  });

  it("这一页只有三个单选钮、没有文本输入框：「跳到主内容」不会把它当成主操作落进来", async () => {
    render(<WindowPage />);
    await waitFor(() => expect(screen.getAllByRole("radio")).toHaveLength(3));
    expect(document.querySelectorAll("[data-main-action], textarea, input:not([type='radio'])")).toHaveLength(0);
    // 单独渲染这一页：页面上没有输入框、也没有主内容区域，「跳到主内容」无处可落
    expect(focusMainAction()).toBe(false);
  });

  it("英文界面是英文", async () => {
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    render(<WindowPage />);
    expect(screen.getByRole("heading", { level: 2, name: "Window" })).toBeTruthy();
    await waitFor(() => expect(screen.getAllByRole("radio")).toHaveLength(3));
    expect(screen.getByText("When closing the window")).toBeTruthy();
  });
});

describe("设置项自己（当「一组设置」画时的默认样子）", () => {
  it("不传参时带「窗口」这个组名；窗口页传了 showGroupTitle={false} 才不画", async () => {
    render(<CloseBehaviorSetting />);
    expect(screen.getByRole("heading", { level: 3, name: "窗口" })).toBeTruthy();
    await waitFor(() => expect(screen.getAllByRole("radio")).toHaveLength(3));
  });
});

describe("弹窗里指路的那句话跟着新位置走", () => {
  it("「记住了以后可以在…里改」写的是「管理 → 外观与排版 → 窗口」", () => {
    expect(i18n.t("window.closeRememberHint")).toBe("记住了以后可以在「管理 → 外观与排版 → 窗口」里改。");
    expect(i18n.t("manage.groupAppearanceTypography")).toBe("外观与排版");
    expect(i18n.t("manage.menuWindow")).toBe("窗口");
  });
});
