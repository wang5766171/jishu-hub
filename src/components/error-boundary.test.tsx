/**
 * 整页报错的文案走 i18n（v0.10.0 收口批 C5）：此前标题与两个按钮是写死的英文，
 * 中文界面整页报错时也显示 "Something went wrong / Retry / Reload Page"。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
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
    const texts = document.body.innerText ?? "";
    expect(/[\u4e00-\u9fff]/.test(texts.replace("exploded", ""))).toBe(false);
  });

  it("整页报错的原因原文照常显示（技术信息不翻译）", async () => {
    await i18n.changeLanguage("zh");
    renderCrashed();
    expect(screen.getByText("exploded")).toBeInTheDocument();
  });
});
