/**
 * 问号提示（从页面目录 `components/ui/help-hint.tsx` 搬到能力基座，v0.10.1 评审 P1）：搬的时候不再经页面目录的
 * 基础件（`components/ui/popover`），直接用 Radix。这里守它搬前搬后是同一个行为：点问号出说明、按 Esc 收、点外面收。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HelpHint } from "./help-hint";

afterEach(cleanup);

describe("问号提示", () => {
  it("问号钮有读屏名字；点了弹出说明；按 Esc 收起，再点又能弹", async () => {
    render(<HelpHint content="按模型价目记，不套套餐价格" />);
    const trigger = screen.getByRole("button", { name: "帮助" });
    expect(screen.queryByText("按模型价目记，不套套餐价格")).toBeNull();
    fireEvent.click(trigger);
    expect(await screen.findByText("按模型价目记，不套套餐价格")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByText("按模型价目记，不套套餐价格")).toBeNull());
    fireEvent.click(trigger);
    expect(await screen.findByText("按模型价目记，不套套餐价格")).toBeTruthy();
  });

  it("点问号不把点击传给外面（宿主那一行点一下是别的动作）", () => {
    const outer = vi.fn();
    render(
      <button type="button" onClick={outer}>
        <HelpHint content="说明" />
      </button>,
    );
    fireEvent.click(screen.getByRole("button", { name: "帮助" }));
    expect(outer).not.toHaveBeenCalled();
  });
});
