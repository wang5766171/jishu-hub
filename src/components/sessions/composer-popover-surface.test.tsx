/**
 * 输入区两个下拉的面（v0.10.1 评审 P2-15）：模型菜单、思考档。
 *
 * E121 把光效的用法定成了三档，其中「飘着的胶囊和弹层用『突出』」：hairline 档的描边（l3）、突出那一档的投影，
 * 浮层材质走 backdrop-menu。全应用的弹层都照这个接了令牌，输入区这两个下拉还写着 Tailwind 默认的
 * `border-border` + `shadow-lg`，和别的弹层不是一个样子。
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ModelPickerMenu } from "./model-picker-menu";
import { ThinkingLevelSelect } from "./thinking-level-select";

afterEach(cleanup);

/** 浮层面的那一套类名（和产物中心清单、能力中心清单同一个写法）。 */
const SURFACE = ["border-l3", "shadow-prominent", "backdrop-menu"];
const NOT_SURFACE = /\bshadow-lg\b|\bshadow-xl\b|\bborder-border\b/;

describe("输入区两个下拉的弹层接令牌（E121「突出」那一档）", () => {
  it("模型菜单：描边、投影、材质都是令牌，不是 Tailwind 默认的那一套", () => {
    const { container } = render(
      <ModelPickerMenu
        options={[{ value: "a/b", label: "模型甲" }]}
        value="a/b"
        label="模型甲"
        ariaLabel="模型"
        open
        onOpenChange={() => {}}
        onSelect={() => {}}
      />,
    );
    const menu = container.querySelector("[data-model-menu]") as HTMLElement;
    expect(menu).toBeTruthy();
    for (const cls of SURFACE) expect(menu, cls).toHaveClass(cls);
    expect(menu.className).not.toMatch(NOT_SURFACE);
  });

  it("思考档：描边、投影、材质都是令牌", () => {
    const { container } = render(<ThinkingLevelSelect levels={["low", "high"]} value="low" onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /思考/ }));
    // 弹出来的那一层（往上弹：bottom-full）。改前改后都按长相找，不靠新加的标记
    const menu = container.querySelector(".bottom-full") as HTMLElement;
    expect(menu).toBeTruthy();
    for (const cls of SURFACE) expect(menu, cls).toHaveClass(cls);
    expect(menu.className).not.toMatch(NOT_SURFACE);
  });
});
