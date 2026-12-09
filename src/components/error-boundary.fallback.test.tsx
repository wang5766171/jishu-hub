/**
 * 整页报错的边界页不依赖组件库（v0.10.1 评审 P2-12）。
 *
 * 这一页是 React 树里某一块抛了异常以后画的。以前是纯原生元素，零依赖；需求1 A3-1 改成三段式的时候用上了
 * 组件库（`Button`、`ErrorNotice`）——组件库或翻译层自己出问题时，这一页也跟着画不出来。
 * 这里让组件库的两个模块一加载就抛，边界页照样得画出来，而且还是三段式。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { ErrorBoundary } from "./error-boundary";

// 组件库坏了：这两个模块一被加载就抛
vi.mock("@/components/ui/button", () => {
  throw new Error("组件库坏了（button）");
});
vi.mock("@/components/ui/error-notice", () => {
  throw new Error("组件库坏了（error-notice）");
});

function Boom(): never {
  throw new Error("exploded");
}

function renderCrashed() {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  const view = render(
    <ErrorBoundary>
      <Boom />
    </ErrorBoundary>,
  );
  spy.mockRestore();
  return view;
}

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage("zh");
});

describe("边界页不依赖组件库", () => {
  it("组件库的模块一加载就抛的时候，边界页照样画得出来：标题、原因、怎么办、两颗钮", async () => {
    await i18n.changeLanguage("zh");
    renderCrashed();
    expect(screen.getByRole("heading", { name: "界面出了点问题" })).toBeInTheDocument();
    expect(screen.getByText("exploded")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新加载界面" })).toBeInTheDocument();
  });

  it("还是三段式，段名和原来一样（和全局兜底页共用的那一套 data-error-part）", async () => {
    await i18n.changeLanguage("zh");
    renderCrashed();
    const notice = document.querySelector('[role="alert"][data-error-notice]') as HTMLElement;
    expect(notice).toBeTruthy();
    const parts = [...notice.querySelectorAll("[data-error-part]")].map((el) => el.getAttribute("data-error-part"));
    expect(parts).toEqual(["what", "why", "how", "action", "details"]);
    expect(notice.querySelector('[data-error-part="how"]')?.textContent).toMatch(/重试/);
    const details = notice.querySelector('[data-error-part="details"]') as HTMLDetailsElement;
    expect(details).not.toHaveAttribute("open");
    expect(details.querySelector("[data-error-details-text]")?.textContent).toMatch(/exploded/);
    // 技术信息当文字写，不进 HTML
    expect(details.querySelector("pre b")).toBeNull();
  });

  it("页面上只有原生元素：没有组件库的按钮和数据属性", async () => {
    await i18n.changeLanguage("zh");
    renderCrashed();
    for (const button of screen.getAllByRole("button")) {
      expect(button.tagName).toBe("BUTTON");
      expect(button).not.toHaveAttribute("data-slot");
      expect(button).not.toHaveAttribute("data-variant");
    }
  });
});
