/**
 * 整页报错的文案走 i18n（v0.10.0 收口批 C5）：此前标题与两个按钮是写死的英文，
 * 中文界面整页报错时也显示 "Something went wrong / Retry / Reload Page"。
 * v0.10.1 需求1 A3-1：边界页改成「错误三段式」（出了什么事 / 原因原文 / 怎么办 + 技术信息），原有行为不回退。
 * v0.10.1 评审 P2-12：这一页只用原生元素、不依赖组件库（那一半在 error-boundary.fallback.test.tsx 里守）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import i18n from "@/i18n";
import { ErrorBoundary } from "./error-boundary";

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

describe("ErrorBoundary 文案走 i18n", () => {
  it("中文界面：标题与两个按钮都是中文", async () => {
    await i18n.changeLanguage("zh");
    renderCrashed();
    expect(screen.getByRole("heading", { name: "界面出了点问题" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新加载界面" })).toBeInTheDocument();
    for (const name of ["Something went wrong", "Retry", "Reload Page"]) {
      expect(screen.queryByText(name)).toBeNull();
    }
  });

  it("英文界面：全英文，不漏中文", async () => {
    await i18n.changeLanguage("en");
    renderCrashed();
    expect(screen.getByRole("heading", { name: "Something went wrong" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reload interface" })).toBeInTheDocument();
    const texts = (document.body.innerText || document.body.textContent || "") as string;
    expect(/[\u4e00-\u9fff]/.test(texts.replace("exploded", ""))).toBe(false);
  });

  it("整页报错的原因原文照常显示（技术信息不翻译）", async () => {
    await i18n.changeLanguage("zh");
    renderCrashed();
    expect(screen.getByText("exploded")).toBeInTheDocument();
  });

  it("CU-34① 边界页是三段式：出了什么事 / 原因原文 / 怎么办 / 两颗钮 / 技术信息默认收起", async () => {
    await i18n.changeLanguage("zh");
    renderCrashed();
    const notice = document.querySelector("[data-error-notice]") as HTMLElement;
    const parts = [...notice.querySelectorAll("[data-error-part]")].map((el) => el.getAttribute("data-error-part"));
    expect(parts).toEqual(["what", "why", "how", "action", "details"]);
    expect(notice.querySelector('[data-error-part="what"]')).toHaveTextContent("界面出了点问题");
    expect(notice.querySelector('[data-error-part="why"]')).toHaveTextContent("exploded");
    expect(notice.querySelector('[data-error-part="how"]')?.textContent).toMatch(/重试/);
    expect(notice.querySelector('[data-error-part="action"]')).toHaveTextContent("重试");
    expect(notice.querySelector('[data-error-part="action"]')).toHaveTextContent("重新加载界面");
    // 技术信息默认收起；原因原文在上面照常显示，这里放的是堆栈
    const details = notice.querySelector('[data-error-part="details"]') as HTMLDetailsElement;
    expect(details).not.toHaveAttribute("open");
    expect(details.querySelector("[data-error-details-text]")?.textContent).toMatch(/exploded/);
  });

  it("CU-34① 「重试」是主按钮、「重新加载界面」是描边的次级按钮；点「重试」重新渲染孩子", async () => {
    await i18n.changeLanguage("zh");
    // 第一次渲染抛异常；之后不抛了（边界页的「重试」只是重新渲染孩子，孩子自己得不再抛）
    let shouldThrow = true;
    function Flaky(): ReactNode {
      if (shouldThrow) throw new Error("exploded");
      return <p>恢复了</p>;
    }
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <ErrorBoundary>
        <Flaky />
      </ErrorBoundary>,
    );
    spy.mockRestore();
    // 两颗钮是原生元素（v0.10.1 评审 P2-12：这一页不依赖组件库），主 / 次按长相分：主按钮是实底，次按钮带描边
    const retry = screen.getByRole("button", { name: "重试" });
    const reload = screen.getByRole("button", { name: "重新加载界面" });
    expect(retry.className).toMatch(/\bbg-primary\b/);
    expect(retry.className).not.toMatch(/\bborder-l2\b/);
    expect(reload.className).toMatch(/\bborder-l2\b/);
    expect(reload.className).not.toMatch(/\bbg-primary\b/);

    shouldThrow = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(screen.getByText("恢复了")).toBeInTheDocument();
    expect(document.querySelector("[data-error-notice]")).toBeNull();
  });
});
