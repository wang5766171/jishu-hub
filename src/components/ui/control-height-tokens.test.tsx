/**
 * 基础控件的高度走几何令牌（v0.10.1 需求1 A1-3；评审 P2-9）。
 *
 * 控件三档高度（`--control-h-sm/md/lg`）和密度倍率是这一版落地的，但基础 `Button` / `Input` 还写着 Tailwind 的
 * `h-9` / `h-8`——密度三档（外观偏好，D-7）对它们不生效。这里守：每一档都接令牌，密度才对整套控件一起生效。
 * 令牌本身的定义与登记在 src/theme-tokens.test.ts，编译出来的规则在 src/ui-tokens.test.ts。
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Button } from "./button";
import { Input } from "./input";

afterEach(cleanup);

describe("基础控件的高度接控件高度令牌", () => {
  it("Button 的每一档（文字钮和图标钮）都走 --control-h-*，密度倍率对它们生效", () => {
    const sizes = ["default", "sm", "xs", "lg", "icon", "icon-sm", "icon-xs", "icon-lg"] as const;
    const { container } = render(
      <>
        {sizes.map((size) => (
          // 没有文字的那几档靠 title 找得到
          <Button key={size} size={size} title={size}>
            {size}
          </Button>
        ))}
      </>,
    );
    const expected: Record<(typeof sizes)[number], string> = {
      default: "h-(--control-h-lg)",
      sm: "h-(--control-h-md)",
      xs: "h-(--control-h-xs)",
      lg: "h-(--control-h-xl)",
      icon: "size-(--control-h-lg)",
      "icon-sm": "size-(--control-h-md)",
      "icon-xs": "size-(--control-h-xs)",
      "icon-lg": "size-(--control-h-xl)",
    };
    for (const button of container.querySelectorAll("button")) {
      const size = button.getAttribute("data-size") as (typeof sizes)[number];
      expect(button, size).toHaveClass(expected[size]);
      // 不再是写死的 Tailwind 档位
      expect(button.className, size).not.toMatch(/(?:^|\s)(?:h|size)-\d+(?:\s|$)/);
    }
  });

  it("Input 的高度走 --control-h-lg（和默认按钮一样高）", () => {
    const { container } = render(<Input title="输入框" />);
    const input = container.querySelector("input") as HTMLElement;
    expect(input).toHaveClass("h-(--control-h-lg)");
    expect(input.className).not.toMatch(/(?:^|\s)h-\d+(?:\s|$)/);
  });
});
